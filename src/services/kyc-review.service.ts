import type { BankAccountStatus, KycRejectReason, KycStatus, KycSubmissionKind, Prisma } from '@prisma/client';
import { prisma } from '../db/prisma.js';
import { decryptKyc, type KycCipherContext } from '../security/kyc-crypto.js';
import { escapeLike } from '../utils/escape-like.js';
import { decodeCursor, slicePage } from '../utils/pagination.js';
import { deleteKycImages, privateImageUrl } from './kyc-storage.service.js';
import { KycOperationError, kycTransaction, latestPauseReason } from './seller-kyc.service.js';
import {
  dispatchEmail,
  sendAppealRejectedEmail,
  sendBankChangeApprovedEmail,
  sendBankChangeRejectedEmail,
  sendKycApprovedEmail,
  sendKycRejectedEmail,
  sendKycReverifyRequestedEmail,
  sendSellingRestoredEmail,
} from './email.service.js';
import { restoreSellerInTx } from './seller-admin.service.js';
import { invalidateUserStatusCache } from './user-status.service.js';

/**
 * The admin side of KYC (spec 6.7): the queue, the detail (the only place the numbers are
 * decrypted, and every opening is audited), approve and reject.
 *
 * Every decision follows the Global Constraints' lock order: the user row first, then the
 * verification row, then the status is checked again. B5's revoke and the account deletion take
 * the user row first too, so the order is one and the same everywhere.
 */

/** What a reason means, in the words the seller is shown (emails and notifications). */
export const KYC_REASON_TEXT: Record<KycRejectReason, string> = {
  IMAGE_UNCLEAR: 'The CNIC photos were not clear enough to read.',
  CNIC_NUMBER_MISMATCH: 'The CNIC number you typed does not match the card.',
  CNIC_EXPIRED: 'The CNIC has expired.',
  NAME_MISMATCH: 'The bank account title does not match the name on the CNIC.',
  IBAN_INVALID: 'The IBAN could not be matched to an account in your name.',
  OTHER: 'An administrator could not accept the documents.',
};

/** The reason, then the admin's note when there is one. */
export function reasonWithNote(reason: KycRejectReason, note: string | null | undefined): string {
  return note ? `${KYC_REASON_TEXT[reason]} ${note}` : KYC_REASON_TEXT[reason];
}

export interface KycQueueItem {
  id: string;
  userId: string;
  name: string;
  email: string;
  kind: KycSubmissionKind;
  submittedAt: string;
  /** Which submission of this account this is: 1 for the first. */
  attempt: number;
  paused: boolean;
  pauseReason: string | null;
}

export interface KycQueuePage {
  items: KycQueueItem[];
  nextCursor: string | null;
}

/**
 * The queue for one status, oldest first so the longest wait is answered first. Searches the
 * account's name and email (never a document number: those are encrypted).
 */
export async function listVerifications(q: { status: KycStatus; search?: string; cursor?: string; limit: number }): Promise<KycQueuePage> {
  const filters: Prisma.SellerVerificationWhereInput = { status: q.status };
  if (q.search) {
    const term = escapeLike(q.search);
    filters.user = {
      OR: [{ name: { contains: term, mode: 'insensitive' } }, { email: { contains: term, mode: 'insensitive' } }],
    };
  }
  const cursor = decodeCursor(q.cursor);
  const where: Prisma.SellerVerificationWhereInput = cursor
    ? {
        AND: [
          filters,
          {
            OR: [
              { submittedAt: { gt: new Date(cursor.sortValue) } },
              { submittedAt: new Date(cursor.sortValue), id: { gt: cursor.id } },
            ],
          },
        ],
      }
    : filters;

  const rows = await prisma.sellerVerification.findMany({
    where,
    orderBy: [{ submittedAt: 'asc' }, { id: 'asc' }],
    take: q.limit + 1,
    select: {
      id: true,
      userId: true,
      kind: true,
      submittedAt: true,
      user: { select: { name: true, email: true, sellerRevokedAt: true } },
    },
  });
  const { pageRows, nextCursor } = slicePage(rows, q.limit, (r) => r.submittedAt, (r) => r.id);

  const items = await Promise.all(
    pageRows.map(async (r): Promise<KycQueueItem> => {
      const paused = r.user.sellerRevokedAt !== null;
      return {
        id: r.id,
        userId: r.userId,
        name: r.user.name,
        email: r.user.email,
        kind: r.kind,
        submittedAt: r.submittedAt.toISOString(),
        attempt: await prisma.sellerVerification.count({ where: { userId: r.userId, submittedAt: { lte: r.submittedAt } } }),
        paused,
        pauseReason: paused ? await latestPauseReason(r.userId) : null,
      };
    }),
  );
  return { items, nextCursor };
}

export interface KycDetail {
  id: string;
  kind: KycSubmissionKind;
  status: KycStatus;
  /** Null once the row was rejected or purged: the number is cleared then. */
  cnicNumber: string | null;
  cnicFrontUrl: string | null;
  cnicBackUrl: string | null;
  /**
   * bankName is the seller's own text when they picked OTHER (isOtherBank), so the admin knows it
   * is not from the list. accountTitle and iban are null once the row is purged (spec 6.8).
   */
  bank: BankAccountView;
  /** The name on the BidVault account, to compare with the CNIC photo and the account title. */
  accountName: string;
  paused: boolean;
  pauseReason: string | null;
  /** This row's own decision, when it has one. */
  rejectReason: KycRejectReason | null;
  rejectNote: string | null;
  reverifyReason: KycRejectReason | null;
  reverifyNote: string | null;
  /** The account's attempts before this one, newest first (spec 6.7: "earlier attempts with their reasons"). */
  earlier: Array<{
    id: string;
    kind: KycSubmissionKind;
    status: KycStatus;
    rejectReason: KycRejectReason | null;
    rejectNote: string | null;
    submittedAt: string;
  }>;
  warnings: Array<{ kind: 'cnic-seen-on-ended' | 'cnic-seen-on-rejected'; at: string }>;
}

function decrypt(stored: string | null, context: KycCipherContext): string | null {
  if (stored === null) return null;
  try {
    return decryptKyc(stored, context);
  } catch {
    // A failed decryption carries nothing useful to log, and the stored value is not logged.
    throw new KycOperationError('decrypt');
  }
}

/**
 * One submission in full, for the admin who decides it. Decrypts the CNIC and IBAN and signs
 * five-minute photo links; writes SELLER_KYC_VIEWED (who and which, never what was shown).
 */
export async function getVerificationDetail(id: string, adminId: string): Promise<KycDetail | null> {
  const row = await prisma.sellerVerification.findUnique({
    where: { id },
    include: { bankAccount: true, user: { select: { name: true, sellerRevokedAt: true } } },
  });
  if (!row) return null;

  const [earlier, seenElsewhere] = await Promise.all([
    prisma.sellerVerification.findMany({
      where: { userId: row.userId, id: { not: row.id }, submittedAt: { lt: row.submittedAt } },
      orderBy: { submittedAt: 'desc' },
      select: { id: true, kind: true, status: true, rejectReason: true, rejectNote: true, submittedAt: true },
    }),
    row.cnicFingerprint
      ? prisma.sellerVerification.findMany({
          where: { cnicFingerprint: row.cnicFingerprint, userId: { not: row.userId }, status: { in: ['ENDED', 'REJECTED'] } },
          orderBy: { submittedAt: 'desc' },
          select: { status: true, submittedAt: true },
        })
      : Promise.resolve([]),
  ]);

  await prisma.auditLog.create({
    data: { actorUserId: adminId, action: 'SELLER_KYC_VIEWED', entityType: 'SellerVerification', entityId: row.id },
  });

  const paused = row.user.sellerRevokedAt !== null;
  return {
    id: row.id,
    kind: row.kind,
    status: row.status,
    cnicNumber: decrypt(row.cnicEncrypted, { field: 'cnic', userId: row.userId }),
    cnicFrontUrl: row.cnicFrontPublicId ? privateImageUrl(row.cnicFrontPublicId) : null,
    cnicBackUrl: row.cnicBackPublicId ? privateImageUrl(row.cnicBackPublicId) : null,
    bank: bankView(row.bankAccount, row.userId),
    accountName: row.user.name,
    paused,
    pauseReason: paused ? await latestPauseReason(row.userId) : null,
    rejectReason: row.rejectReason,
    rejectNote: row.rejectNote,
    reverifyReason: row.reverifyReason,
    reverifyNote: row.reverifyNote,
    earlier: earlier.map((e) => ({ ...e, submittedAt: e.submittedAt.toISOString() })),
    warnings: seenElsewhere.map((s) => ({
      kind: s.status === 'ENDED' ? ('cnic-seen-on-ended' as const) : ('cnic-seen-on-rejected' as const),
      at: s.submittedAt.toISOString(),
    })),
  };
}

export type KycDecisionResult = { kind: 'ok' } | { kind: 'not-found' } | { kind: 'conflict'; message: string };

const ALREADY_DECIDED = 'This submission has already been decided.';

interface LockedVerification {
  id: string;
  userId: string;
  status: KycStatus;
  kind: KycSubmissionKind;
  bankAccountId: string;
  cnicFrontPublicId: string | null;
  cnicBackPublicId: string | null;
}

interface LockedOwner {
  isSeller: boolean;
  sellerRevokedAt: Date | null;
}

/**
 * Locks the user row, then the verification row (the Global Constraints' order). Returns both, or
 * null when the row is gone or not this user's.
 */
async function lockRow(
  tx: Prisma.TransactionClient,
  id: string,
  userId: string,
): Promise<{ row: LockedVerification; user: LockedOwner } | null> {
  const [user] = await tx.$queryRaw<LockedOwner[]>`
    SELECT "isSeller", "sellerRevokedAt" FROM "User" WHERE id = ${userId} FOR UPDATE
  `;
  const [row] = await tx.$queryRaw<LockedVerification[]>`
    SELECT id, "userId", status, kind, "bankAccountId", "cnicFrontPublicId", "cnicBackPublicId"
    FROM "SellerVerification" WHERE id = ${id} FOR UPDATE
  `;
  if (!user || !row || row.userId !== userId) return null;
  return { row, user };
}

/** lockRow, and the verification only while it is still PENDING. */
async function lockPending(
  tx: Prisma.TransactionClient,
  id: string,
  userId: string,
): Promise<{ row: LockedVerification; user: LockedOwner } | null> {
  const locked = await lockRow(tx, id, userId);
  return locked && locked.row.status === 'PENDING' ? locked : null;
}

async function ownerOf(id: string): Promise<{ userId: string; email: string; name: string } | null> {
  const row = await prisma.sellerVerification.findUnique({
    where: { id },
    select: { userId: true, user: { select: { email: true, name: true } } },
  });
  return row ? { userId: row.userId, email: row.user.email, name: row.user.name } : null;
}

/**
 * Approves a PENDING submission and the bank account sent with it.
 *
 * The partial unique indexes allow one APPROVED verification and one APPROVED bank row per
 * account and are checked per statement, so a row leaving APPROVED moves out BEFORE the new one
 * moves in: an earlier APPROVED or REVERIFY_REQUIRED verification becomes SUPERSEDED and an
 * earlier APPROVED bank row becomes REPLACED first.
 *
 * An APPEAL from a paused seller also lifts the pause, in this same transaction (spec 6.12): B5's
 * restore runs first, through restoreSellerInTx, and a refusal ends the transaction before anything
 * is written. If an admin already restored selling through B5 while the appeal waited, there is
 * nothing to lift: the documents are approved as an ordinary KYC approval.
 */
export async function approveVerification(id: string, adminId: string): Promise<KycDecisionResult> {
  const owner = await ownerOf(id);
  if (!owner) return { kind: 'not-found' };

  const now = new Date();
  let restored = false;
  const outcome = await kycTransaction('approveVerification', async (tx): Promise<KycDecisionResult> => {
    const locked = await lockPending(tx, id, owner.userId);
    if (!locked) return { kind: 'conflict', message: ALREADY_DECIDED };
    const { row, user } = locked;

    if (row.kind === 'APPEAL' && !user.isSeller) {
      const restore = await restoreSellerInTx(tx, row.userId, adminId, { notify: false });
      if (restore.kind === 'not-found') return { kind: 'conflict', message: 'The seller account was not found.' };
      if (restore.kind === 'refused') return { kind: 'conflict', message: restore.message };
      restored = true;
    }

    await tx.sellerVerification.updateMany({
      where: { userId: row.userId, id: { not: row.id }, status: { in: ['APPROVED', 'REVERIFY_REQUIRED'] } },
      data: { status: 'SUPERSEDED' },
    });
    await tx.sellerBankAccount.updateMany({
      where: { userId: row.userId, id: { not: row.bankAccountId }, status: 'APPROVED' },
      data: { status: 'REPLACED' },
    });
    await tx.sellerVerification.update({
      where: { id: row.id },
      data: { status: 'APPROVED', reviewedAt: now, reviewedById: adminId },
    });
    await tx.sellerBankAccount.update({
      where: { id: row.bankAccountId },
      data: { status: 'APPROVED', reviewedAt: now, reviewedById: adminId },
    });
    await tx.auditLog.create({
      data: {
        actorUserId: adminId,
        action: restored ? 'SELLER_APPEAL_APPROVED' : 'SELLER_KYC_APPROVED',
        entityType: 'SellerVerification',
        entityId: row.id,
        metadata: { kind: row.kind },
      },
    });
    await tx.notification.create({
      data: restored
        ? {
            userId: row.userId,
            type: 'SELLER_APPEAL_APPROVED',
            title: 'You can sell again',
            message: 'An admin accepted your appeal and your new documents. Selling is restored: you can list items again.',
          }
        : {
            userId: row.userId,
            type: 'SELLER_KYC_APPROVED',
            title: 'Your identity is verified',
            message: 'An admin approved your documents and payout account. You can list items.',
          },
    });
    return { kind: 'ok' };
  });

  if (outcome.kind !== 'ok') return outcome;
  if (restored) {
    invalidateUserStatusCache(owner.userId);
    dispatchEmail(sendSellingRestoredEmail(owner), `appeal-approved (${id})`);
  } else {
    dispatchEmail(sendKycApprovedEmail(owner), `kyc-approved (${id})`);
  }
  return outcome;
}

/**
 * Rejects a PENDING submission and the bank account sent with it. The numbers and photo ids are
 * cleared and the photos deleted (after commit; a failed delete is logged by id only and the
 * orphan sweep retries it). The fingerprint stays until the retention purge, so the one-CNIC
 * warnings keep working.
 */
export async function rejectVerification(
  id: string,
  adminId: string,
  reason: KycRejectReason,
  note?: string,
): Promise<KycDecisionResult> {
  const owner = await ownerOf(id);
  if (!owner) return { kind: 'not-found' };

  const now = new Date();
  const rejectNote = note ?? null;
  let photos: string[] = [];
  let appeal = false;
  const outcome = await kycTransaction('rejectVerification', async (tx): Promise<KycDecisionResult> => {
    const locked = await lockPending(tx, id, owner.userId);
    if (!locked) return { kind: 'conflict', message: ALREADY_DECIDED };
    const { row } = locked;
    appeal = row.kind === 'APPEAL';
    photos = [row.cnicFrontPublicId, row.cnicBackPublicId].filter((p): p is string => p !== null);

    await tx.sellerVerification.update({
      where: { id: row.id },
      data: {
        status: 'REJECTED',
        rejectReason: reason,
        rejectNote,
        reviewedAt: now,
        reviewedById: adminId,
        cnicEncrypted: null,
        cnicFrontPublicId: null,
        cnicBackPublicId: null,
      },
    });
    await tx.sellerBankAccount.update({
      where: { id: row.bankAccountId },
      data: { status: 'REJECTED', rejectReason: reason, rejectNote, reviewedAt: now, reviewedById: adminId, ibanEncrypted: null },
    });
    await tx.auditLog.create({
      data: { actorUserId: adminId, action: 'SELLER_KYC_REJECTED', entityType: 'SellerVerification', entityId: row.id, metadata: { kind: row.kind, reason } },
    });
    // A rejected appeal leaves the seller paused; a rejected re-verification leaves the earlier row
    // REVERIFY_REQUIRED. Either way the seller may send again.
    await tx.notification.create({
      data: appeal
        ? {
            userId: row.userId,
            type: 'SELLER_APPEAL_REJECTED',
            title: 'Your appeal was not accepted',
            message: `${reasonWithNote(reason, rejectNote)} Selling stays paused. You can appeal again with new documents from your seller page.`,
          }
        : {
            userId: row.userId,
            type: 'SELLER_KYC_REJECTED',
            title: 'Your documents were not accepted',
            message: `${reasonWithNote(reason, rejectNote)} You can send new documents from your seller page.`,
          },
    });
    return { kind: 'ok' };
  });

  if (outcome.kind === 'ok') {
    removePhotos(id, photos);
    const send = appeal ? sendAppealRejectedEmail : sendKycRejectedEmail;
    dispatchEmail(send(owner, KYC_REASON_TEXT[reason], rejectNote ?? undefined), `${appeal ? 'appeal' : 'kyc'}-rejected (${id})`);
  }
  return outcome;
}

/** What a rejected bank change is told when a re-verification takes its place (spec 6.12). */
export const BANK_CHANGE_REVERIFY_NOTE = 'Replaced by re-verification';

/**
 * An admin asks a verified seller for new documents (spec 6.12). Only on an APPROVED row of a seller
 * who is not paused: a paused seller's way back is the appeal. The row becomes REVERIFY_REQUIRED, so
 * the listing gate closes; the approved bank account stays. A bank change still waiting is rejected,
 * so the new documents can carry their own bank account.
 */
export async function requestReverification(
  id: string,
  adminId: string,
  reason: KycRejectReason,
  note?: string,
): Promise<KycDecisionResult> {
  const owner = await ownerOf(id);
  if (!owner) return { kind: 'not-found' };

  const now = new Date();
  const reverifyNote = note ?? null;
  const outcome = await kycTransaction('requestReverification', async (tx): Promise<KycDecisionResult> => {
    const locked = await lockRow(tx, id, owner.userId);
    if (!locked) return { kind: 'not-found' };
    const { row, user } = locked;
    if (user.sellerRevokedAt) {
      return { kind: 'conflict', message: 'Selling is paused on this account; the seller can appeal with new documents instead.' };
    }
    if (row.status !== 'APPROVED') {
      return { kind: 'conflict', message: 'Only an approved verification can be sent back for new documents.' };
    }

    // At most one: the partial unique index allows one PENDING bank row per user.
    const waitingChange = await tx.sellerBankAccount.findFirst({
      where: { userId: row.userId, status: 'PENDING', verifications: { none: {} } },
      select: { id: true, ibanLast4: true },
    });
    if (waitingChange) {
      await tx.sellerBankAccount.update({
        where: { id: waitingChange.id },
        data: { status: 'REJECTED', rejectNote: BANK_CHANGE_REVERIFY_NOTE, reviewedAt: now, reviewedById: adminId, ibanEncrypted: null },
      });
      await tx.notification.create({
        data: {
          userId: row.userId,
          type: 'SELLER_BANK_CHANGE_REJECTED',
          title: 'Payout account change cancelled',
          message: `Your waiting change to the bank account${waitingChange.ibanLast4 ? ` ending ${waitingChange.ibanLast4}` : ''} was cancelled because we asked for new identity documents. Send the bank account you want with them.`,
        },
      });
    }
    await tx.sellerVerification.update({
      where: { id: row.id },
      data: {
        status: 'REVERIFY_REQUIRED',
        reverifyReason: reason,
        reverifyNote,
        reverifyRequestedAt: now,
        reverifyRequestedById: adminId,
      },
    });
    await tx.auditLog.create({
      data: {
        actorUserId: adminId,
        action: 'SELLER_KYC_REVERIFY_REQUESTED',
        entityType: 'SellerVerification',
        entityId: row.id,
        metadata: { reason },
      },
    });
    await tx.notification.create({
      data: {
        userId: row.userId,
        type: 'SELLER_KYC_REVERIFY_REQUESTED',
        title: 'New identity documents needed',
        message: `${reasonWithNote(reason, reverifyNote)} Send new photos of the same CNIC from your seller page; until then you cannot list new items.`,
      },
    });
    return { kind: 'ok' };
  });

  if (outcome.kind === 'ok') {
    dispatchEmail(sendKycReverifyRequestedEmail(owner, KYC_REASON_TEXT[reason], reverifyNote ?? undefined), `kyc-reverify (${id})`);
  }
  return outcome;
}

/** Deletes a decided row's photos in the background; a failure names the row, never a public id. */
export function removePhotos(verificationId: string, publicIds: string[]): void {
  if (publicIds.length === 0) return;
  void deleteKycImages(publicIds).catch((error: unknown) => {
    console.error(`[kyc] photo delete failed for verification ${verificationId} (${error instanceof Error ? error.name : 'unknown'}); the orphan sweep will retry`);
  });
}

// ---- bank account changes (spec 6.5, 6.7) -------------------------------------------------------
//
// A "bank change" is a bank row no verification points at: one a verified seller sent on its own
// through POST /seller/bank-account. The bank row sent WITH identity documents is decided with
// those documents, through the verification, and is not found here.

const BANK_CHANGE: Prisma.SellerBankAccountWhereInput = { verifications: { none: {} } };

function shownBankName(row: { bankName: string; bankNameOther: string | null }): string {
  return row.bankName === 'OTHER' && row.bankNameOther ? row.bankNameOther : row.bankName;
}

/** A bank row as the admin sees it in a detail view: the full IBAN, decrypted. */
function bankView(
  r: { bankName: string; bankNameOther: string | null; accountTitle: string | null; ibanEncrypted: string | null },
  userId: string,
): BankAccountView {
  return {
    bankName: shownBankName(r),
    isOtherBank: r.bankName === 'OTHER',
    accountTitle: r.accountTitle,
    iban: decrypt(r.ibanEncrypted, { field: 'iban', userId }),
  };
}

export interface BankChangeQueueItem {
  id: string;
  userId: string;
  name: string;
  email: string;
  submittedAt: string;
  bankName: string;
  /** Null only once the row is purged, five years after the account ended (spec 6.8). */
  accountTitle: string | null;
  ibanLast4: string | null;
}

/** The bank changes in one status, oldest first; searches the seller's name and email. */
export async function listBankChanges(q: {
  status: BankAccountStatus;
  search?: string;
  cursor?: string;
  limit: number;
}): Promise<{ items: BankChangeQueueItem[]; nextCursor: string | null }> {
  const filters: Prisma.SellerBankAccountWhereInput = { ...BANK_CHANGE, status: q.status };
  if (q.search) {
    const term = escapeLike(q.search);
    filters.user = {
      OR: [{ name: { contains: term, mode: 'insensitive' } }, { email: { contains: term, mode: 'insensitive' } }],
    };
  }
  const cursor = decodeCursor(q.cursor);
  const where: Prisma.SellerBankAccountWhereInput = cursor
    ? {
        AND: [
          filters,
          {
            OR: [
              { submittedAt: { gt: new Date(cursor.sortValue) } },
              { submittedAt: new Date(cursor.sortValue), id: { gt: cursor.id } },
            ],
          },
        ],
      }
    : filters;
  const rows = await prisma.sellerBankAccount.findMany({
    where,
    orderBy: [{ submittedAt: 'asc' }, { id: 'asc' }],
    take: q.limit + 1,
    select: {
      id: true,
      userId: true,
      submittedAt: true,
      bankName: true,
      bankNameOther: true,
      accountTitle: true,
      ibanLast4: true,
      user: { select: { name: true, email: true } },
    },
  });
  const { pageRows, nextCursor } = slicePage(rows, q.limit, (r) => r.submittedAt, (r) => r.id);
  return {
    items: pageRows.map((r) => ({
      id: r.id,
      userId: r.userId,
      name: r.user.name,
      email: r.user.email,
      submittedAt: r.submittedAt.toISOString(),
      bankName: shownBankName(r),
      accountTitle: r.accountTitle,
      ibanLast4: r.ibanLast4,
    })),
    nextCursor,
  };
}

interface BankAccountView {
  bankName: string;
  /** True when bankName is what the seller typed after picking OTHER, not a name from the list. */
  isOtherBank: boolean;
  /** Null once the row is purged. */
  accountTitle: string | null;
  /** Null once the row was rejected or purged. */
  iban: string | null;
}

export interface BankChangeDetail {
  id: string;
  status: BankAccountStatus;
  submittedAt: string;
  rejectReason: KycRejectReason | null;
  rejectNote: string | null;
  /** The name on the BidVault account, to compare with both account titles. */
  accountName: string;
  requested: BankAccountView;
  /** The account payouts go to now; null if there is none (the account ended). */
  current: BankAccountView | null;
}

/**
 * One bank change in full: the new account and the current one, both decrypted. Writes
 * SELLER_BANK_VIEWED (who and which, never what was shown).
 */
export async function getBankChangeDetail(id: string, adminId: string): Promise<BankChangeDetail | null> {
  const row = await prisma.sellerBankAccount.findFirst({
    where: { id, ...BANK_CHANGE },
    include: { user: { select: { name: true } } },
  });
  if (!row) return null;
  const current = await prisma.sellerBankAccount.findFirst({
    where: { userId: row.userId, status: 'APPROVED', id: { not: row.id } },
  });

  await prisma.auditLog.create({
    data: { actorUserId: adminId, action: 'SELLER_BANK_VIEWED', entityType: 'SellerBankAccount', entityId: row.id },
  });

  return {
    id: row.id,
    status: row.status,
    submittedAt: row.submittedAt.toISOString(),
    rejectReason: row.rejectReason,
    rejectNote: row.rejectNote,
    accountName: row.user.name,
    requested: bankView(row, row.userId),
    current: current ? bankView(current, row.userId) : null,
  };
}

interface LockedBankRow {
  id: string;
  userId: string;
  status: BankAccountStatus;
  // Set on every PENDING row: only rows of an ended account are purged, and those are ENDED first.
  ibanLast4: string;
}

/**
 * Locks the user row, then this bank row and the account's APPROVED one (the Global Constraints'
 * order), and returns this row only while it is still a PENDING change of this user.
 */
async function lockPendingChange(tx: Prisma.TransactionClient, id: string, userId: string): Promise<LockedBankRow | null> {
  await tx.$queryRaw`SELECT id FROM "User" WHERE id = ${userId} FOR UPDATE`;
  const rows = await tx.$queryRaw<LockedBankRow[]>`
    SELECT id, "userId", status, "ibanLast4" FROM "SellerBankAccount"
    WHERE id = ${id} OR ("userId" = ${userId} AND status = 'APPROVED')
    ORDER BY id
    FOR UPDATE
  `;
  const row = rows.find((r) => r.id === id);
  if (!row || row.userId !== userId || row.status !== 'PENDING') return null;
  return row;
}

async function bankChangeOwner(id: string): Promise<{ userId: string; email: string; name: string } | null> {
  const row = await prisma.sellerBankAccount.findFirst({
    where: { id, ...BANK_CHANGE },
    select: { userId: true, user: { select: { email: true, name: true } } },
  });
  return row ? { userId: row.userId, email: row.user.email, name: row.user.name } : null;
}

const CHANGE_ALREADY_DECIDED = 'This bank account change has already been decided.';

/**
 * Approves a PENDING bank change: the account's APPROVED row becomes REPLACED first (the partial
 * unique index is checked per statement), then this row becomes APPROVED. Payouts use it from now.
 */
export async function approveBankChange(id: string, adminId: string): Promise<KycDecisionResult> {
  const owner = await bankChangeOwner(id);
  if (!owner) return { kind: 'not-found' };

  const now = new Date();
  let ibanLast4 = '';
  const outcome = await kycTransaction('approveBankChange', async (tx): Promise<KycDecisionResult> => {
    const row = await lockPendingChange(tx, id, owner.userId);
    if (!row) return { kind: 'conflict', message: CHANGE_ALREADY_DECIDED };
    ibanLast4 = row.ibanLast4;

    await tx.sellerBankAccount.updateMany({
      where: { userId: row.userId, id: { not: row.id }, status: 'APPROVED' },
      data: { status: 'REPLACED' },
    });
    await tx.sellerBankAccount.update({
      where: { id: row.id },
      data: { status: 'APPROVED', reviewedAt: now, reviewedById: adminId },
    });
    await tx.auditLog.create({
      data: { actorUserId: adminId, action: 'SELLER_BANK_CHANGE_APPROVED', entityType: 'SellerBankAccount', entityId: row.id },
    });
    await tx.notification.create({
      data: {
        userId: row.userId,
        type: 'SELLER_BANK_CHANGE_APPROVED',
        title: 'New payout account approved',
        message: `Payouts now go to your bank account ending ${row.ibanLast4}.`,
      },
    });
    return { kind: 'ok' };
  });

  if (outcome.kind === 'ok') dispatchEmail(sendBankChangeApprovedEmail(owner, ibanLast4), `bank-change-approved (${id})`);
  return outcome;
}

/** Rejects a PENDING bank change with a bank reason; the IBAN is cleared, the last four stay. */
export async function rejectBankChange(
  id: string,
  adminId: string,
  reason: KycRejectReason,
  note?: string,
): Promise<KycDecisionResult> {
  const owner = await bankChangeOwner(id);
  if (!owner) return { kind: 'not-found' };

  const now = new Date();
  const rejectNote = note ?? null;
  const outcome = await kycTransaction('rejectBankChange', async (tx): Promise<KycDecisionResult> => {
    const row = await lockPendingChange(tx, id, owner.userId);
    if (!row) return { kind: 'conflict', message: CHANGE_ALREADY_DECIDED };

    await tx.sellerBankAccount.update({
      where: { id: row.id },
      data: { status: 'REJECTED', rejectReason: reason, rejectNote, reviewedAt: now, reviewedById: adminId, ibanEncrypted: null },
    });
    await tx.auditLog.create({
      data: { actorUserId: adminId, action: 'SELLER_BANK_CHANGE_REJECTED', entityType: 'SellerBankAccount', entityId: row.id, metadata: { reason } },
    });
    await tx.notification.create({
      data: {
        userId: row.userId,
        type: 'SELLER_BANK_CHANGE_REJECTED',
        title: 'New payout account not accepted',
        message: `${reasonWithNote(reason, rejectNote)} Payouts keep going to your current account.`,
      },
    });
    return { kind: 'ok' };
  });

  if (outcome.kind === 'ok') {
    dispatchEmail(sendBankChangeRejectedEmail(owner, KYC_REASON_TEXT[reason], rejectNote ?? undefined), `bank-change-rejected (${id})`);
  }
  return outcome;
}
