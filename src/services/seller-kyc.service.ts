import { Prisma } from '@prisma/client';
import type { BankAccountStatus, KycRejectReason, KycSubmissionKind } from '@prisma/client';
import { prisma } from '../db/prisma.js';
import { KYC_BANKS, normalizeCnic, normalizeIban } from '../config/kyc.js';
import { cnicFingerprint, decryptKyc, encryptKyc } from '../security/kyc-crypto.js';
import { isAuthenticatedAsset, isOwnKycPublicId } from './kyc-storage.service.js';
import { dispatchEmail, sendBankChangeRequestedEmail } from './email.service.js';

/**
 * The seller side of KYC (spec 6.5 and 6.12): what the seller sees of their own verification, and
 * sending documents, whether for the first time, because an admin asked for new ones, or as an
 * appeal against a pause.
 *
 * Global constraints that shape this file:
 * - A CNIC number, an IBAN or an image public id is never logged, returned, or put in an error or
 *   audit metadata. Only the last four digits leave.
 * - A Prisma error from a KYC write can carry those values (the exclusion constraint's detail names
 *   the fingerprint and the other account; a validation error prints its arguments), so it never
 *   leaves this module: it becomes a KycOperationError that names only the operation and the
 *   Prisma error code. kyc-review.service.ts follows the same rule through kycTransaction.
 * - Lock order: the user row first, then the KYC rows.
 */

export type KycState = 'NOT_SUBMITTED' | 'PENDING' | 'REJECTED' | 'APPROVED' | 'REVERIFY_REQUIRED';

export interface SellerBankAccountSummary {
  bankName: string;
  /** Null only once the row is purged, five years after the account ended (spec 6.8). */
  accountTitle: string | null;
  ibanLast4: string | null;
  status: BankAccountStatus;
}

export interface KycStatusDto {
  state: KycState;
  underReview: boolean;
  kind: KycSubmissionKind | null;
  submittedAt: string | null;
  rejectReason: KycRejectReason | null;
  rejectNote: string | null;
  reverifyReason: KycRejectReason | null;
  reverifyNote: string | null;
  cnicLast4: string | null;
  paused: boolean;
  pauseReason: string | null;
  appealPending: boolean;
  bank: SellerBankAccountSummary | null;
  pendingBank: SellerBankAccountSummary | null;
  banks: string[];
}

export interface SubmitKycInput {
  cnicNumber: string;
  cnicFrontPublicId: string;
  cnicBackPublicId: string;
  bankName: string;
  bankNameOther?: string;
  accountTitle: string;
  iban: string;
}

export type SubmitKycResult =
  | { kind: 'ok'; status: KycStatusDto }
  | { kind: 'not-seller' }
  | { kind: 'kyc-pending' }
  | { kind: 'kyc-approved' }
  | { kind: 'cnic-in-use' }
  | { kind: 'cnic-changed' }
  | { kind: 'bad-image' };

/**
 * A KYC write that failed for a reason the caller cannot act on. Carries the operation's name only:
 * the original error may hold a public id or a fingerprint, so it is dropped, not attached.
 */
export class KycOperationError extends Error {
  /** The Prisma error code (P2034 and the like) when there was one: a fixed code, never a value. */
  readonly code?: string;

  constructor(readonly operation: string, cause?: unknown) {
    super(`KYC operation failed: ${operation}`);
    this.name = 'KycOperationError';
    if (cause instanceof Prisma.PrismaClientKnownRequestError) this.code = cause.code;
  }
}

/** One KYC write transaction: whatever it throws leaves as a KycOperationError (see above). */
export async function kycTransaction<T>(operation: string, write: (tx: Prisma.TransactionClient) => Promise<T>): Promise<T> {
  try {
    return await prisma.$transaction(write);
  } catch (error) {
    throw new KycOperationError(operation, error);
  }
}

/** The statuses in which a CNIC belongs to its account (the exclusion constraint's own list). */
const HOLDING_STATUSES = ['PENDING', 'APPROVED', 'REVERIFY_REQUIRED'] as const;

/** The name of the hand-written exclusion constraint (migration 20261208120000_seller_kyc). */
const ONE_HOLDER_CONSTRAINT = 'SellerVerification_cnic_one_holder';

const BANK_CHANGE_REPLACED_NOTE = 'Replaced by your new verification';

function summary(row: { bankName: string; bankNameOther: string | null; accountTitle: string | null; ibanLast4: string | null; status: BankAccountStatus }): SellerBankAccountSummary {
  return {
    bankName: row.bankName === 'OTHER' && row.bankNameOther ? row.bankNameOther : row.bankName,
    accountTitle: row.accountTitle,
    ibanLast4: row.ibanLast4,
    status: row.status,
  };
}

/**
 * The reason an admin gave when they paused this account's selling: the `reason` in the metadata
 * of the latest SELLER_REVOKED audit entry (B5's revokeSeller writes it there).
 */
export async function latestPauseReason(userId: string): Promise<string | null> {
  const entry = await prisma.auditLog.findFirst({
    where: { action: 'SELLER_REVOKED', entityId: userId },
    orderBy: { createdAt: 'desc' },
    select: { metadata: true },
  });
  const metadata = entry?.metadata;
  if (metadata && typeof metadata === 'object' && !Array.isArray(metadata)) {
    const reason = (metadata as Record<string, unknown>).reason;
    return typeof reason === 'string' ? reason : null;
  }
  return null;
}

/** The seller's own KYC state (GET /seller/kyc). */
export async function getKycStatus(userId: string): Promise<KycStatusDto> {
  const [user, rows, banks] = await Promise.all([
    prisma.user.findUnique({ where: { id: userId }, select: { sellerRevokedAt: true } }),
    prisma.sellerVerification.findMany({
      where: { userId },
      orderBy: { submittedAt: 'desc' },
      select: {
        status: true,
        kind: true,
        submittedAt: true,
        rejectReason: true,
        rejectNote: true,
        reverifyReason: true,
        reverifyNote: true,
        cnicLast4: true,
        bankAccountId: true,
      },
    }),
    prisma.sellerBankAccount.findMany({
      where: { userId },
      orderBy: { submittedAt: 'desc' },
      select: { id: true, bankName: true, bankNameOther: true, accountTitle: true, ibanLast4: true, status: true },
    }),
  ]);

  const paused = Boolean(user?.sellerRevokedAt);
  const pending = rows.find((r) => r.status === 'PENDING');
  const reverify = rows.find((r) => r.status === 'REVERIFY_REQUIRED');
  const approved = rows.find((r) => r.status === 'APPROVED');
  // The row the seller page describes: normally the newest. But a seller who is not paused and
  // holds an APPROVED row can list (the gate checks exactly that), so a newer appeal row, left
  // waiting or rejected when an admin restored selling through B5 instead, must not make the
  // page say "rejected" or "under review" while the server refuses a new submission.
  const latest = !paused && !reverify && approved ? approved : rows[0];

  let state: KycState;
  if (reverify) state = 'REVERIFY_REQUIRED';
  else if (!latest) state = 'NOT_SUBMITTED';
  else if (latest.status === 'PENDING' || latest.status === 'APPROVED' || latest.status === 'REJECTED') state = latest.status;
  // SUPERSEDED and ENDED are never the newest row of a live seller: a superseded row is always
  // followed by the one that replaced it, and ENDED rows belong to a deleted account.
  else state = 'NOT_SUBMITTED';

  const approvedBank = banks.find((b) => b.status === 'APPROVED');
  const latestBank = latest ? banks.find((b) => b.id === latest.bankAccountId) : undefined;
  const bankChange = banks.find((b) => b.status === 'PENDING' && b.id !== pending?.bankAccountId);

  return {
    state,
    underReview: state === 'REVERIFY_REQUIRED' && pending !== undefined,
    kind: latest?.kind ?? null,
    submittedAt: latest?.submittedAt.toISOString() ?? null,
    rejectReason: latest?.status === 'REJECTED' ? latest.rejectReason : null,
    rejectNote: latest?.status === 'REJECTED' ? latest.rejectNote : null,
    reverifyReason: reverify?.reverifyReason ?? null,
    reverifyNote: reverify?.reverifyNote ?? null,
    cnicLast4: latest?.cnicLast4 ?? null,
    paused,
    pauseReason: paused ? await latestPauseReason(userId) : null,
    appealPending: paused && pending?.kind === 'APPEAL',
    bank: approvedBank ? summary(approvedBank) : latestBank ? summary(latestBank) : null,
    pendingBank: bankChange && approvedBank ? summary(bankChange) : null,
    banks: [...KYC_BANKS],
  };
}

/** True when the account has an APPROVED verification: the listing gate (spec 6.6). */
export async function hasApprovedKyc(userId: string, tx: Prisma.TransactionClient = prisma): Promise<boolean> {
  return (await tx.sellerVerification.count({ where: { userId, status: 'APPROVED' } })) > 0;
}

/** True when the account may ask for a KYC upload signature: enrolled, or paused (to appeal). */
export async function mayUploadKyc(userId: string): Promise<boolean> {
  const user = await prisma.user.findUnique({ where: { id: userId }, select: { isSeller: true, sellerRevokedAt: true } });
  return Boolean(user && (user.isSeller || user.sellerRevokedAt));
}

function isOneHolderViolation(error: unknown): boolean {
  return (
    (error instanceof Prisma.PrismaClientUnknownRequestError || error instanceof Prisma.PrismaClientKnownRequestError) &&
    error.message.includes(ONE_HOLDER_CONSTRAINT)
  );
}

type Decision =
  | { kind: 'ok'; verificationId: string }
  | { kind: 'not-seller' | 'kyc-pending' | 'kyc-approved' | 'cnic-in-use' | 'cnic-changed' | 'bad-image' };

/**
 * Sends identity documents (POST /seller/kyc). Which kind of submission it is follows from the
 * account, under a lock on the user row:
 * - any PENDING verification → refused (`kyc-pending`): an appeal or re-verification waiting counts;
 * - paused → an APPEAL; against an APPROVED or REVERIFY_REQUIRED row, the CNIC must be the same;
 * - a REVERIFY_REQUIRED row exists → a REVERIFY with the same CNIC (not "the latest row": after a
 *   rejected re-verification the latest row is REJECTED, and the same CNIC is still required);
 * - an APPROVED row → refused (`kyc-approved`);
 * - enrolled → FIRST; otherwise `not-seller`.
 */
export async function submitKyc(userId: string, input: SubmitKycInput): Promise<SubmitKycResult> {
  const cnic = normalizeCnic(input.cnicNumber);
  if (cnic === null) throw new Error('submitKyc: the CNIC was not validated'); // validateBody guarantees it
  const iban = normalizeIban(input.iban);
  const front = input.cnicFrontPublicId;
  const back = input.cnicBackPublicId;

  // The photos: this caller's own, in this environment's KYC folder, two different ones, and real
  // authenticated assets. The Cloudinary lookups run before the transaction, so no row lock is held
  // across a network call. Whether an id is already used by a row is checked under the lock below.
  if (front === back || !isOwnKycPublicId(front, userId) || !isOwnKycPublicId(back, userId)) {
    return { kind: 'bad-image' };
  }
  const [frontOk, backOk] = await Promise.all([isAuthenticatedAsset(front), isAuthenticatedAsset(back)]);
  if (!frontOk || !backOk) return { kind: 'bad-image' };

  const fingerprint = cnicFingerprint(cnic);

  let decision: Decision;
  try {
    decision = await prisma.$transaction(async (tx): Promise<Decision> => {
      const [user] = await tx.$queryRaw<Array<{ id: string; isSeller: boolean; sellerRevokedAt: Date | null }>>`
        SELECT id, "isSeller", "sellerRevokedAt" FROM "User" WHERE id = ${userId} FOR UPDATE
      `;
      if (!user) return { kind: 'not-seller' };

      const rows = await tx.sellerVerification.findMany({
        where: { userId },
        select: { status: true, cnicFingerprint: true },
      });
      if (rows.some((r) => r.status === 'PENDING')) return { kind: 'kyc-pending' };

      const approved = rows.find((r) => r.status === 'APPROVED');
      const reverify = rows.find((r) => r.status === 'REVERIFY_REQUIRED');
      let kind: KycSubmissionKind;
      if (user.sellerRevokedAt) {
        kind = 'APPEAL';
        const held = reverify ?? approved;
        if (held && held.cnicFingerprint !== fingerprint) return { kind: 'cnic-changed' };
      } else if (reverify) {
        kind = 'REVERIFY';
        if (reverify.cnicFingerprint !== fingerprint) return { kind: 'cnic-changed' };
      } else if (approved) {
        return { kind: 'kyc-approved' };
      } else if (user.isSeller) {
        kind = 'FIRST';
      } else {
        return { kind: 'not-seller' };
      }

      // A photo already on any row is never reused: rejecting the new row would delete images a
      // kept row still points at.
      const reused = await tx.sellerVerification.count({
        where: { OR: [{ cnicFrontPublicId: { in: [front, back] } }, { cnicBackPublicId: { in: [front, back] } }] },
      });
      if (reused > 0) return { kind: 'bad-image' };

      // Another account holds this CNIC. Two submissions racing past this check are stopped by the
      // exclusion constraint, caught below.
      const heldElsewhere = await tx.sellerVerification.count({
        where: { cnicFingerprint: fingerprint, userId: { not: userId }, status: { in: [...HOLDING_STATUSES] } },
      });
      if (heldElsewhere > 0) return { kind: 'cnic-in-use' };

      const now = new Date();
      // A bank change still waiting is replaced by the account sent with these documents (one
      // PENDING bank row per account).
      await tx.sellerBankAccount.updateMany({
        where: { userId, status: 'PENDING' },
        data: { status: 'REJECTED', rejectNote: BANK_CHANGE_REPLACED_NOTE, reviewedAt: now, ibanEncrypted: null },
      });

      const bank = await tx.sellerBankAccount.create({
        data: {
          userId,
          bankName: input.bankName,
          bankNameOther: input.bankName === 'OTHER' ? (input.bankNameOther ?? null) : null,
          accountTitle: input.accountTitle,
          ibanEncrypted: encryptKyc(iban, { field: 'iban', userId }),
          ibanLast4: iban.slice(-4),
        },
        select: { id: true },
      });
      const verification = await tx.sellerVerification.create({
        data: {
          userId,
          kind,
          cnicEncrypted: encryptKyc(cnic, { field: 'cnic', userId }),
          cnicFingerprint: fingerprint,
          cnicLast4: cnic.slice(-4),
          cnicFrontPublicId: front,
          cnicBackPublicId: back,
          bankAccountId: bank.id,
        },
        select: { id: true },
      });
      await tx.auditLog.create({
        data: {
          actorUserId: userId,
          action: 'SELLER_KYC_SUBMITTED',
          entityType: 'SellerVerification',
          entityId: verification.id,
          metadata: { kind },
        },
      });
      await tx.notification.create({
        data:
          kind === 'APPEAL'
            ? {
                userId,
                type: 'SELLER_APPEAL_RECEIVED',
                title: 'Appeal received',
                message: 'We have your new documents. An admin will review your appeal, and we will tell you the result.',
              }
            : {
                userId,
                type: 'SELLER_KYC_SUBMITTED',
                title: 'Identity documents received',
                message: 'We have your CNIC and payout account. An admin will review them, and we will tell you the result.',
              },
      });
      return { kind: 'ok', verificationId: verification.id };
    });
  } catch (error) {
    if (isOneHolderViolation(error)) return { kind: 'cnic-in-use' };
    throw new KycOperationError('submitKyc', error);
  }

  if (decision.kind !== 'ok') return { kind: decision.kind };
  return { kind: 'ok', status: await getKycStatus(userId) };
}

export interface BankChangeInput {
  bankName: string;
  bankNameOther?: string;
  accountTitle: string;
  iban: string;
}

export type BankChangeResult = { kind: 'ok'; status: KycStatusDto } | { kind: 'not-approved' | 'change-pending' | 'same-iban' };

/** The words the seller is shown, in-app and by email, when a change is asked for. */
export const BANK_CHANGE_SECURITY_NOTICE = "If this wasn't you, contact support.";

/**
 * A new payout account for a verified seller (POST /seller/bank-account, spec 6.5). It waits as a
 * PENDING bank row for an admin; payouts keep using the APPROVED one until then. Allowed only with
 * an APPROVED verification and no PENDING bank row (a change, or documents, already waiting).
 * The seller is warned by email and in-app, because a changed payout account is what an account
 * takeover goes for.
 */
export async function requestBankChange(userId: string, input: BankChangeInput): Promise<BankChangeResult> {
  const iban = normalizeIban(input.iban);
  let outcome: { kind: 'ok'; email: string; name: string } | { kind: 'not-approved' | 'change-pending' | 'same-iban' };
  try {
    outcome = await prisma.$transaction(async (tx) => {
      const [user] = await tx.$queryRaw<Array<{ email: string; name: string }>>`
        SELECT email, name FROM "User" WHERE id = ${userId} FOR UPDATE
      `;
      if (!user || !(await hasApprovedKyc(userId, tx))) return { kind: 'not-approved' as const };
      if ((await tx.sellerBankAccount.count({ where: { userId, status: 'PENDING' } })) > 0) {
        return { kind: 'change-pending' as const };
      }
      const current = await tx.sellerBankAccount.findFirst({ where: { userId, status: 'APPROVED' }, select: { ibanEncrypted: true } });
      if (current?.ibanEncrypted && decryptKyc(current.ibanEncrypted, { field: 'iban', userId }) === iban) return { kind: 'same-iban' as const };

      const row = await tx.sellerBankAccount.create({
        data: {
          userId,
          bankName: input.bankName,
          bankNameOther: input.bankName === 'OTHER' ? (input.bankNameOther ?? null) : null,
          accountTitle: input.accountTitle,
          ibanEncrypted: encryptKyc(iban, { field: 'iban', userId }),
          ibanLast4: iban.slice(-4),
        },
        select: { id: true },
      });
      await tx.auditLog.create({
        data: { actorUserId: userId, action: 'SELLER_BANK_CHANGE_REQUESTED', entityType: 'SellerBankAccount', entityId: row.id },
      });
      await tx.notification.create({
        data: {
          userId,
          type: 'SELLER_BANK_CHANGE_REQUESTED',
          title: 'Payout account change requested',
          message: `A change to your payout bank account (ending ${iban.slice(-4)}) was requested. ${BANK_CHANGE_SECURITY_NOTICE}`,
        },
      });
      return { kind: 'ok' as const, email: user.email, name: user.name };
    });
  } catch (error) {
    throw new KycOperationError('requestBankChange', error);
  }

  if (outcome.kind !== 'ok') return { kind: outcome.kind };
  dispatchEmail(sendBankChangeRequestedEmail({ email: outcome.email, name: outcome.name }, iban.slice(-4)), `bank-change-requested (${userId})`);
  return { kind: 'ok', status: await getKycStatus(userId) };
}
