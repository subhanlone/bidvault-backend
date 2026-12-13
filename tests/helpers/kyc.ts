/**
 * An approved seller KYC for a test or seeded seller: an APPROVED verification and an APPROVED bank
 * row, written straight to the database with real encryption.
 *
 * The photos are fake public ids under this environment's KYC folder; they were never uploaded.
 * That is safe for the orphan sweep: they live only under `bidvault/kyc/test`, which a sweep in
 * any other environment never lists, and the test environment never runs the worker's sweep
 * against Cloudinary.
 *
 * Kept out of src/ so no fixture ships in the build. scripts/seed-e2e.ts and
 * scripts/e2e-approve-kyc.ts import it the way seed-e2e imports world.ts.
 */
import { randomInt } from 'node:crypto';
import { prisma } from '../../src/db/prisma.js';
import { env } from '../../src/config/env.js';
import { kycFolder } from '../../src/config/kyc.js';
import { cnicFingerprint, encryptKyc } from '../../src/security/kyc-crypto.js';

/** A valid Pakistani IBAN (passes mod-97). */
const TEST_IBAN = 'PK36SCBL0000001123456702';

function databaseName(): string {
  return new URL(env.DATABASE_URL.replace(/^postgres(ql)?:/, 'http:')).pathname.replace(/^\//, '');
}

/**
 * Writes an approved KYC for `userId` with the given 13-digit CNIC. Refuses unless KYC_ENV is
 * `test` and the database is a `_test` one: it fabricates an identity check that never happened.
 */
export async function writeApprovedKyc(userId: string, cnic: string): Promise<void> {
  await writeKyc('writeApprovedKyc', userId, cnic, 'APPROVED');
}

/**
 * Writes a FIRST submission waiting for review (PENDING, with its PENDING bank row), as if the
 * seller had just sent their documents. Same refusals as writeApprovedKyc.
 */
export async function writePendingKyc(userId: string, cnic: string): Promise<void> {
  await writeKyc('writePendingKyc', userId, cnic, 'PENDING');
}

async function writeKyc(caller: string, userId: string, cnic: string, status: 'APPROVED' | 'PENDING'): Promise<void> {
  if (env.KYC_ENV !== 'test') {
    throw new Error(`${caller}: refusing to run with KYC_ENV=${env.KYC_ENV}; it only runs with KYC_ENV=test.`);
  }
  if (!databaseName().endsWith('_test')) {
    throw new Error(`${caller}: refusing a database whose name does not end in _test.`);
  }
  if (!/^\d{13}$/.test(cnic)) throw new Error(`${caller}: the CNIC must be 13 digits.`);

  const reviewedAt = status === 'APPROVED' ? new Date() : null;
  const folder = kycFolder(env.KYC_ENV);
  await prisma.$transaction(async (tx) => {
    const bank = await tx.sellerBankAccount.create({
      data: {
        userId,
        status,
        bankName: 'Meezan Bank Limited',
        accountTitle: 'Test Seller',
        ibanEncrypted: encryptKyc(TEST_IBAN, { field: 'iban', userId }),
        ibanLast4: TEST_IBAN.slice(-4),
        reviewedAt,
      },
      select: { id: true },
    });
    await tx.sellerVerification.create({
      data: {
        userId,
        status,
        kind: 'FIRST',
        cnicEncrypted: encryptKyc(cnic, { field: 'cnic', userId }),
        cnicFingerprint: cnicFingerprint(cnic),
        cnicLast4: cnic.slice(-4),
        cnicFrontPublicId: `${folder}/kyc-${userId}-fixture-front`,
        cnicBackPublicId: `${folder}/kyc-${userId}-fixture-back`,
        bankAccountId: bank.id,
        reviewedAt,
      },
    });
  });
}

/**
 * writeApprovedKyc with a CNIC unique to the call, so two sellers never share one and the
 * one-CNIC exclusion constraint never fires between fixtures. Random rather than counted: the
 * e2e seed and scripts/e2e-approve-kyc.ts are separate processes writing to the same database.
 * The `9900` prefix keeps these apart from the CNICs tests choose themselves.
 */
export async function givenApprovedKyc(userId: string): Promise<void> {
  await writeApprovedKyc(userId, uniqueFixtureCnic());
}

/** givenApprovedKyc's twin: a PENDING first submission with a CNIC unique to the call. */
export async function givenPendingKyc(userId: string): Promise<void> {
  await writePendingKyc(userId, uniqueFixtureCnic());
}

function uniqueFixtureCnic(): string {
  return `9900${String(randomInt(1_000_000_000)).padStart(9, '0')}`;
}
