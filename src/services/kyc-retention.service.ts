import type { Prisma } from '@prisma/client';
import { prisma } from '../db/prisma.js';
import { KYC_ORPHAN_AGE_MS, KYC_RETENTION_YEARS } from '../config/kyc.js';
import { deleteKycImages, listKycUploads } from './kyc-storage.service.js';

/**
 * Seller KYC retention (spec 6.8).
 *
 * - When an account ends (anonymizeUser: the owner's delete-account or an admin's anonymise), every
 *   KYC row of it is kept for five years, and the rows that still counted (waiting, approved, asked
 *   for new documents) end. An ENDED row frees the CNIC for a new account; its fingerprint stays,
 *   so the admin is warned when the same CNIC comes back.
 * - Once a day the worker purges rows past their date (photos, numbers, photo ids, fingerprint),
 *   keeping the row with its status and dates, and deletes uploads no row points at.
 *
 * Nothing here logs a public id, a number or a fingerprint: only row ids, counts and error class
 * names.
 */

/** How many photos one Cloudinary delete call is given at a time (deleteKycImages runs them in parallel). */
const DELETE_CHUNK = 20;
/** The most rows of each table one purge run looks at; the next day's run takes the rest. */
const PURGE_BATCH = 500;
/**
 * How many public ids one "is this photo referenced?" query names. Each id is bound twice (front and
 * back column), and PostgreSQL refuses more than 32,767 bind variables in one statement.
 */
const REFERENCE_CHUNK = 5_000;
/** A bank row past its date still holds something personal while any of these is set (spec 6.8). */
const BANK_PERSONAL_FIELDS_LEFT: Prisma.SellerBankAccountWhereInput[] = [
  { ibanEncrypted: { not: null } },
  { ibanLast4: { not: null } },
  { accountTitle: { not: null } },
  { bankNameOther: { not: null } },
  { rejectNote: { not: null } },
];

function retainUntilFrom(now: Date): Date {
  const until = new Date(now);
  until.setUTCFullYear(until.getUTCFullYear() + KYC_RETENTION_YEARS);
  return until;
}

/**
 * Ends the account's KYC, inside the caller's transaction and after it has locked the user row
 * (anonymizeUser updates the user first), so the lock order is the Global Constraints' one.
 */
export async function endKycForUser(tx: Prisma.TransactionClient, userId: string, now: Date): Promise<void> {
  const retainUntil = retainUntilFrom(now);
  await tx.sellerVerification.updateMany({ where: { userId }, data: { retainUntil } });
  await tx.sellerVerification.updateMany({
    where: { userId, status: { in: ['PENDING', 'APPROVED', 'REVERIFY_REQUIRED'] } },
    data: { status: 'ENDED' },
  });
  await tx.sellerBankAccount.updateMany({ where: { userId }, data: { retainUntil } });
  await tx.sellerBankAccount.updateMany({
    where: { userId, status: { in: ['PENDING', 'APPROVED'] } },
    data: { status: 'ENDED' },
  });
}

function errorName(error: unknown): string {
  return error instanceof Error ? error.name : 'unknown';
}

/**
 * Clears everything personal from the rows past their `retainUntil` (numbers, last four digits,
 * photo ids, fingerprint, account title and the admin's free-text notes; status, reasons and dates
 * stay, spec 6.8), and returns how many rows
 * (verifications and bank accounts together) it cleared. A verification's photos are deleted
 * first; if that fails the row is left exactly as it is, so the next run tries again.
 */
export async function purgeExpiredKyc(now: Date): Promise<number> {
  let purged = 0;

  const verifications = await prisma.sellerVerification.findMany({
    where: {
      retainUntil: { lt: now },
      OR: [
        { cnicEncrypted: { not: null } },
        { cnicFingerprint: { not: null } },
        { cnicFrontPublicId: { not: null } },
        { cnicBackPublicId: { not: null } },
        { cnicLast4: { not: null } },
        { rejectNote: { not: null } },
        { reverifyNote: { not: null } },
      ],
    },
    select: { id: true, cnicFrontPublicId: true, cnicBackPublicId: true },
    orderBy: { id: 'asc' },
    take: PURGE_BATCH,
  });
  for (const row of verifications) {
    const photos = [row.cnicFrontPublicId, row.cnicBackPublicId].filter((p): p is string => p !== null);
    if (photos.length > 0) {
      try {
        await deleteKycImages(photos);
      } catch (error) {
        console.error(`[kyc-sweep] photo delete failed for verification ${row.id} (${errorName(error)}); kept for the next run`);
        continue;
      }
    }
    await prisma.sellerVerification.update({
      where: { id: row.id },
      data: {
        cnicEncrypted: null, cnicFingerprint: null, cnicFrontPublicId: null, cnicBackPublicId: null,
        cnicLast4: null, rejectNote: null, reverifyNote: null,
      },
    });
    purged += 1;
  }

  const banks = await prisma.sellerBankAccount.findMany({
    where: { retainUntil: { lt: now }, OR: BANK_PERSONAL_FIELDS_LEFT },
    select: { id: true },
    orderBy: { id: 'asc' },
    take: PURGE_BATCH,
  });
  if (banks.length > 0) {
    const cleared = await prisma.sellerBankAccount.updateMany({
      where: { id: { in: banks.map((b) => b.id) }, OR: BANK_PERSONAL_FIELDS_LEFT },
      data: { ibanEncrypted: null, ibanLast4: null, accountTitle: null, bankNameOther: null, rejectNote: null },
    });
    purged += cleared.count;
  }

  return purged;
}

/**
 * Deletes uploads in this environment's KYC folder that are older than 24 hours and that no
 * verification row points at, in either photo column and in any status (a SUPERSEDED row's photos
 * are kept, spec 6.12). Returns how many were deleted. An upload exactly 24 hours old is kept.
 */
export async function sweepOrphanKycUploads(now: Date): Promise<number> {
  const old = (await listKycUploads())
    .filter((upload) => now.getTime() - upload.createdAt.getTime() > KYC_ORPHAN_AGE_MS)
    .map((upload) => upload.publicId);
  if (old.length === 0) return 0;

  const kept = new Set<string | null>();
  for (let i = 0; i < old.length; i += REFERENCE_CHUNK) {
    const chunk = old.slice(i, i + REFERENCE_CHUNK);
    const referenced = await prisma.sellerVerification.findMany({
      where: { OR: [{ cnicFrontPublicId: { in: chunk } }, { cnicBackPublicId: { in: chunk } }] },
      select: { cnicFrontPublicId: true, cnicBackPublicId: true },
    });
    for (const r of referenced) {
      kept.add(r.cnicFrontPublicId);
      kept.add(r.cnicBackPublicId);
    }
  }
  const orphans = old.filter((publicId) => !kept.has(publicId));

  let deleted = 0;
  for (let i = 0; i < orphans.length; i += DELETE_CHUNK) {
    const chunk = orphans.slice(i, i + DELETE_CHUNK);
    try {
      await deleteKycImages(chunk);
      deleted += chunk.length;
    } catch (error) {
      console.error(`[kyc-sweep] orphan delete failed for ${chunk.length} upload(s) (${errorName(error)}); the next run retries`);
    }
  }
  return deleted;
}
