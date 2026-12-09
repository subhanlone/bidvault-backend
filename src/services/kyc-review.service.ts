import type { KycRejectReason, KycStatus, KycSubmissionKind, Prisma } from '@prisma/client';
import { prisma } from '../db/prisma.js';
import { decryptKyc } from '../security/kyc-crypto.js';
import { escapeLike } from '../utils/escape-like.js';
import { decodeCursor, slicePage } from '../utils/pagination.js';
import { deleteKycImages, privateImageUrl } from './kyc-storage.service.js';
import { KycOperationError, latestPauseReason } from './seller-kyc.service.js';
import { dispatchEmail, sendKycApprovedEmail, sendKycRejectedEmail } from './email.service.js';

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
  bank: { bankName: string; accountTitle: string; iban: string | null };
  /** The name on the BidVault account, to compare with the CNIC photo and the account title. */
  accountName: string;
  paused: boolean;
  pauseReason: string | null;
  earlier: Array<{ status: KycStatus; rejectReason: KycRejectReason | null; submittedAt: string }>;
  warnings: Array<{ kind: 'cnic-seen-on-ended' | 'cnic-seen-on-rejected'; at: string }>;
}

function decrypt(stored: string | null): string | null {
  if (stored === null) return null;
  try {
    return decryptKyc(stored);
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
      where: { userId: row.userId, id: { not: row.id } },
      orderBy: { submittedAt: 'desc' },
      select: { status: true, rejectReason: true, submittedAt: true },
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
    cnicNumber: decrypt(row.cnicEncrypted),
    cnicFrontUrl: row.cnicFrontPublicId ? privateImageUrl(row.cnicFrontPublicId) : null,
    cnicBackUrl: row.cnicBackPublicId ? privateImageUrl(row.cnicBackPublicId) : null,
    bank: {
      bankName: row.bankAccount.bankName === 'OTHER' && row.bankAccount.bankNameOther ? row.bankAccount.bankNameOther : row.bankAccount.bankName,
      accountTitle: row.bankAccount.accountTitle,
      iban: decrypt(row.bankAccount.ibanEncrypted),
    },
    accountName: row.user.name,
    paused,
    pauseReason: paused ? await latestPauseReason(row.userId) : null,
    earlier: earlier.map((e) => ({ status: e.status, rejectReason: e.rejectReason, submittedAt: e.submittedAt.toISOString() })),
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

/**
 * Locks the user row, then the verification row (the Global Constraints' order), and returns the
 * verification only while it is still PENDING and still this user's.
 */
async function lockPending(tx: Prisma.TransactionClient, id: string, userId: string): Promise<LockedVerification | null> {
  await tx.$queryRaw`SELECT id FROM "User" WHERE id = ${userId} FOR UPDATE`;
  const [row] = await tx.$queryRaw<LockedVerification[]>`
    SELECT id, "userId", status, kind, "bankAccountId", "cnicFrontPublicId", "cnicBackPublicId"
    FROM "SellerVerification" WHERE id = ${id} FOR UPDATE
  `;
  if (!row || row.userId !== userId || row.status !== 'PENDING') return null;
  return row;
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
 */
export async function approveVerification(id: string, adminId: string): Promise<KycDecisionResult> {
  const owner = await ownerOf(id);
  if (!owner) return { kind: 'not-found' };

  const now = new Date();
  const outcome = await prisma.$transaction(async (tx): Promise<KycDecisionResult> => {
    const row = await lockPending(tx, id, owner.userId);
    if (!row) return { kind: 'conflict', message: ALREADY_DECIDED };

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
      data: { actorUserId: adminId, action: 'SELLER_KYC_APPROVED', entityType: 'SellerVerification', entityId: row.id, metadata: { kind: row.kind } },
    });
    await tx.notification.create({
      data: {
        userId: row.userId,
        type: 'SELLER_KYC_APPROVED',
        title: 'Your identity is verified',
        message: 'An admin approved your documents and payout account. You can list items.',
      },
    });
    return { kind: 'ok' };
  });

  if (outcome.kind === 'ok') dispatchEmail(sendKycApprovedEmail(owner), `kyc-approved (${id})`);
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
  const outcome = await prisma.$transaction(async (tx): Promise<KycDecisionResult> => {
    const row = await lockPending(tx, id, owner.userId);
    if (!row) return { kind: 'conflict', message: ALREADY_DECIDED };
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
    await tx.notification.create({
      data: {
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
    dispatchEmail(sendKycRejectedEmail(owner, KYC_REASON_TEXT[reason], rejectNote ?? undefined), `kyc-rejected (${id})`);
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
