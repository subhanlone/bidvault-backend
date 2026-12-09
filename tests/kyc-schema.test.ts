/**
 * The seller KYC tables and the database rules that hold them together (seller KYC spec 6.1).
 *
 * Prisma cannot declare an exclusion constraint or a partial unique index, so both are hand-written
 * in 20261208120000_seller_kyc and Prisma's drift check never sees them. These tests are what notice
 * if one goes missing. Rows are written with Prisma directly: the services come in later tasks.
 *
 * How a refusal is matched. A P2002 message names the fields, not the index (see
 * tests/transaction-previous-winners.test.ts), so the unique-index cases assert the error code. The
 * exclusion constraint is not a unique index, so it surfaces as a raw 23P01 whose message names it.
 */
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';

vi.mock('resend', () => ({
  Resend: class {
    emails = { send: vi.fn(() => Promise.resolve({ data: { id: 'email_test' }, error: null })) };
  },
}));

const { prisma } = await import('../src/db/prisma.js');
const { redisConnection } = await import('../src/infra/redis.js');
const { takeViolations } = await import('../src/middleware/response-contract.js');
const { seedWorld } = await import('./helpers/world.js');

type World = Awaited<ReturnType<typeof seedWorld>>;
let w: World;
let a: string;
let b: string;

beforeAll(async () => {
  await prisma.$connect();
});

beforeEach(async () => {
  w = await seedWorld();
  a = w.seller.id;
  b = w.otherSeller.id;
  // seedWorld gives both sellers an approved KYC; these tests write every row themselves.
  await prisma.sellerVerification.deleteMany({ where: { userId: { in: [a, b] } } });
  await prisma.sellerBankAccount.deleteMany({ where: { userId: { in: [a, b] } } });
});

afterEach(() => {
  expect(takeViolations()).toEqual([]);
});

afterAll(async () => {
  await prisma.$disconnect();
  redisConnection.disconnect();
});

// Obviously fake values: nothing here is a real CNIC, IBAN or public id.
const FINGERPRINT = 'f'.repeat(64);

type BankStatus = 'PENDING' | 'APPROVED' | 'REJECTED' | 'REPLACED' | 'ENDED';
type KycStatus = 'PENDING' | 'APPROVED' | 'REJECTED' | 'REVERIFY_REQUIRED' | 'SUPERSEDED' | 'ENDED';

const bank = (userId: string, status: BankStatus = 'PENDING') =>
  prisma.sellerBankAccount.create({
    data: {
      userId,
      status,
      bankName: 'HBL',
      accountTitle: 'Test Seller',
      ibanEncrypted: 'v1:fake:fake:fake',
      ibanLast4: '0000',
    },
  });

/** A verification needs the bank row it was submitted with, so one is made for it. */
const verification = async (
  userId: string,
  status: KycStatus = 'PENDING',
  fingerprint: string | null = FINGERPRINT,
  kind: 'FIRST' | 'REVERIFY' | 'APPEAL' = 'FIRST',
) => {
  const bankRow = await bank(userId, status === 'APPROVED' ? 'APPROVED' : 'REJECTED');
  return prisma.sellerVerification.create({
    data: {
      userId,
      status,
      kind,
      cnicEncrypted: 'v1:fake:fake:fake',
      cnicFingerprint: fingerprint,
      cnicLast4: '0000',
      cnicFrontPublicId: 'bidvault/kyc/test/kyc-fake-front',
      cnicBackPublicId: 'bidvault/kyc/test/kyc-fake-back',
      bankAccountId: bankRow.id,
    },
  });
};

/** The error a failed write throws, so a test can read its code and message together. */
const refusal = async (write: () => Promise<unknown>) => {
  try {
    await write();
  } catch (e) {
    return e as Error & { code?: string };
  }
  throw new Error('the write was accepted');
};

/** A raw insert for user B, since the exclusion constraint surfaces as a raw 23P01, not a Prisma code. */
const insertForB = async (status: KycStatus, fingerprint: string | null) => {
  const second = await bank(b);
  return prisma.$executeRawUnsafe(
    `INSERT INTO "SellerVerification" ("id", "userId", "status", "kind", "cnicEncrypted", "cnicFingerprint", "cnicLast4",
       "cnicFrontPublicId", "cnicBackPublicId", "bankAccountId")
     VALUES ('kyc-b-probe', $1, '${status}', 'FIRST', 'v1:fake:fake:fake', $2, '0000', 'front', 'back', $3)`,
    b,
    fingerprint,
    second.id,
  );
};

describe('one CNIC, one person (SellerVerification_cnic_one_holder)', () => {
  it.each(['PENDING', 'APPROVED', 'REVERIFY_REQUIRED'] as const)(
    'refuses the same fingerprint on a second user while the first holds it as %s',
    async (heldAs) => {
      await verification(a, heldAs);
      const err = await refusal(() => insertForB('PENDING', FINGERPRINT));
      expect(err.message).toContain('23P01');
      expect(err.message).toContain('SellerVerification_cnic_one_holder');
    },
  );

  it('allows one user to hold one fingerprint twice', async () => {
    await verification(a, 'REVERIFY_REQUIRED');
    await verification(a, 'PENDING', FINGERPRINT, 'REVERIFY');
    expect(await prisma.sellerVerification.count({ where: { userId: a, cnicFingerprint: FINGERPRINT } })).toBe(2);
  });

  it.each(['ENDED', 'SUPERSEDED', 'REJECTED'] as const)('frees the CNIC once the first row is %s', async (over) => {
    await verification(a, over);
    await insertForB('PENDING', FINGERPRINT);
    expect(await prisma.sellerVerification.count({ where: { cnicFingerprint: FINGERPRINT } })).toBe(2);
  });

  it('frees the CNIC when a held row moves to ENDED', async () => {
    const first = await verification(a, 'PENDING');
    await prisma.sellerVerification.update({ where: { id: first.id }, data: { status: 'ENDED' } });
    await insertForB('PENDING', FINGERPRINT);
    expect(await prisma.sellerVerification.count({ where: { cnicFingerprint: FINGERPRINT } })).toBe(2);
  });

  it('holds nothing for a row whose fingerprint is NULL, even in a held status', async () => {
    await verification(a, 'APPROVED', null);
    await insertForB('PENDING', null);
    expect(await prisma.sellerVerification.count({ where: { cnicFingerprint: null } })).toBe(2);
  });
});

describe('at most one PENDING and one APPROVED row per user', () => {
  it('one PENDING verification per user', async () => {
    await verification(a, 'PENDING', 'a'.repeat(64));
    const err = await refusal(() => verification(a, 'PENDING', 'b'.repeat(64)));
    expect(err.code).toBe('P2002');
  });

  it('one APPROVED verification per user', async () => {
    await verification(a, 'APPROVED', 'a'.repeat(64));
    const err = await refusal(() => verification(a, 'APPROVED', 'b'.repeat(64)));
    expect(err.code).toBe('P2002');
  });

  it('does not limit the rows that are over', async () => {
    await verification(a, 'REJECTED', 'a'.repeat(64));
    await verification(a, 'REJECTED', 'b'.repeat(64));
    await verification(a, 'SUPERSEDED', 'c'.repeat(64));
    expect(await prisma.sellerVerification.count({ where: { userId: a } })).toBe(3);
  });

  it('bank rows: a second APPROVED row for the same user is refused', async () => {
    await bank(a, 'APPROVED');
    const err = await refusal(() => bank(a, 'APPROVED'));
    expect(err.code).toBe('P2002');
  });

  it('bank rows: a second PENDING row for the same user is refused', async () => {
    await bank(a, 'PENDING');
    const err = await refusal(() => bank(a, 'PENDING'));
    expect(err.code).toBe('P2002');
  });

  it('bank rows: one APPROVED, one PENDING and any number of finished ones sit together', async () => {
    await bank(a, 'APPROVED');
    await bank(a, 'PENDING');
    await bank(a, 'REJECTED');
    await bank(a, 'REPLACED');
    await bank(b, 'APPROVED');
    expect(await prisma.sellerBankAccount.count({ where: { userId: a } })).toBe(4);
  });
});

describe('the APPROVED swap order (the indexes are checked per statement, not at commit)', () => {
  it('moving the old row out first, then the new row in, succeeds', async () => {
    const old = await bank(a, 'APPROVED');
    const next = await bank(a, 'PENDING');
    await prisma.$transaction([
      prisma.sellerBankAccount.update({ where: { id: old.id }, data: { status: 'REPLACED' } }),
      prisma.sellerBankAccount.update({ where: { id: next.id }, data: { status: 'APPROVED' } }),
    ]);
    const rows = await prisma.sellerBankAccount.findMany({ where: { userId: a }, orderBy: { id: 'asc' } });
    expect(rows.map((r) => [r.id === old.id, r.status])).toEqual(
      expect.arrayContaining([
        [true, 'REPLACED'],
        [false, 'APPROVED'],
      ]),
    );
  });

  it('the reverse order is refused, even inside one transaction', async () => {
    const old = await bank(a, 'APPROVED');
    const next = await bank(a, 'PENDING');
    const err = await refusal(() =>
      prisma.$transaction([
        prisma.sellerBankAccount.update({ where: { id: next.id }, data: { status: 'APPROVED' } }),
        prisma.sellerBankAccount.update({ where: { id: old.id }, data: { status: 'REPLACED' } }),
      ]),
    );
    expect(err.code).toBe('P2002');
  });

  it('holds for verifications too', async () => {
    const old = await verification(a, 'APPROVED');
    const next = await prisma.sellerVerification.create({
      data: {
        userId: a,
        status: 'PENDING',
        kind: 'REVERIFY',
        cnicEncrypted: 'v1:fake:fake:fake',
        cnicFingerprint: FINGERPRINT,
        cnicLast4: '0000',
        cnicFrontPublicId: 'front',
        cnicBackPublicId: 'back',
        bankAccountId: old.bankAccountId,
      },
    });
    const reverse = await refusal(() =>
      prisma.$transaction([
        prisma.sellerVerification.update({ where: { id: next.id }, data: { status: 'APPROVED' } }),
        prisma.sellerVerification.update({ where: { id: old.id }, data: { status: 'SUPERSEDED' } }),
      ]),
    );
    expect(reverse.code).toBe('P2002');
    await prisma.$transaction([
      prisma.sellerVerification.update({ where: { id: old.id }, data: { status: 'SUPERSEDED' } }),
      prisma.sellerVerification.update({ where: { id: next.id }, data: { status: 'APPROVED' } }),
    ]);
    expect((await prisma.sellerVerification.findUniqueOrThrow({ where: { id: next.id } })).status).toBe('APPROVED');
  });
});

describe('foreign keys and defaults', () => {
  it('a verification carries the bank row it was submitted with, and that row cannot be deleted from under it', async () => {
    const v = await verification(a, 'PENDING');
    const err = await refusal(() => prisma.$executeRaw`DELETE FROM "SellerBankAccount" WHERE "id" = ${v.bankAccountId}`);
    expect(err.message).toContain('SellerVerification_bankAccountId_fkey');
  });

  it('a user with KYC rows cannot be deleted (the seeded seller owns other rows too, so use a fresh account)', async () => {
    const fresh = await prisma.user.create({
      data: { name: 'Fresh', email: 'fresh-kyc@test.local', passwordHash: 'x', role: 'BUYER', isEmailVerified: true },
    });
    await verification(fresh.id, 'PENDING');
    const err = await refusal(() => prisma.$executeRaw`DELETE FROM "User" WHERE "id" = ${fresh.id}`);
    expect(err.message).toMatch(/SellerVerification_userId_fkey|SellerBankAccount_userId_fkey/);
  });

  it('stores a bank name outside the list with its own free text', async () => {
    const row = await prisma.sellerBankAccount.create({
      data: {
        userId: a,
        bankName: 'OTHER',
        bankNameOther: 'Small Regional Bank',
        accountTitle: 'Test Seller',
        ibanEncrypted: 'v1:fake:fake:fake',
        ibanLast4: '0000',
      },
    });
    expect(row.status).toBe('PENDING');
    expect(row.bankNameOther).toBe('Small Regional Bank');
    expect(row.submittedAt).toBeInstanceOf(Date);
  });

  it('writes the optional columns as null until a decision is made', async () => {
    const v = await verification(a, 'PENDING');
    const row = await prisma.sellerVerification.findUniqueOrThrow({ where: { id: v.id } });
    expect(row).toMatchObject({
      reviewedAt: null,
      reviewedById: null,
      rejectReason: null,
      rejectNote: null,
      reverifyReason: null,
      reverifyNote: null,
      reverifyRequestedAt: null,
      reverifyRequestedById: null,
      retainUntil: null,
    });
  });
});
