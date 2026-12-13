/**
 * Seller KYC spec 6.8: when the account ends (deleted by its owner or anonymised by an admin) its
 * KYC rows end with it and are kept for five years; after that the daily purge clears the numbers,
 * the photo ids and the fingerprint. Photos uploaded but never submitted are swept after 24 hours.
 *
 * Cloudinary is mocked: listKycUploads returns what each test says, deleteKycImages records ids.
 */
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';
import request from 'supertest';
import { hash } from '@node-rs/bcrypt';
import { resData } from './helpers/api.js';

vi.mock('resend', () => ({
  Resend: class {
    emails = { send: vi.fn(() => Promise.resolve({ data: { id: 'email_test' }, error: null })) };
  },
}));

vi.mock('../src/services/kyc-storage.service.js', async (importOriginal) => {
  const real = await importOriginal<typeof import('../src/services/kyc-storage.service.js')>();
  return {
    ...real,
    isAuthenticatedAsset: vi.fn(() => Promise.resolve(true)),
    deleteKycImages: vi.fn(() => Promise.resolve()),
    privateImageUrl: vi.fn(() => 'https://private.example.invalid/photo'),
    listKycUploads: vi.fn(() => Promise.resolve([])),
  };
});

const { createApp } = await import('../src/app.js');
const { prisma } = await import('../src/db/prisma.js');
const { redisConnection } = await import('../src/infra/redis.js');
const { takeViolations } = await import('../src/middleware/response-contract.js');
const { seedWorld, PASSWORD } = await import('./helpers/world.js');
const { signAccessToken } = await import('../src/utils/jwt.js');
const { SELLER_TERMS_VERSION } = await import('../src/config/seller.js');
const { KYC_ORPHAN_AGE_MS } = await import('../src/config/kyc.js');
const { encryptKyc, cnicFingerprint } = await import('../src/security/kyc-crypto.js');
const { writeApprovedKyc, writePendingKyc } = await import('./helpers/kyc.js');
const storage = await import('../src/services/kyc-storage.service.js');
const { purgeExpiredKyc, sweepOrphanKycUploads } = await import('../src/services/kyc-retention.service.js');

type World = Awaited<ReturnType<typeof seedWorld>>;

const app = createApp();
const api = (path: string) => `/api/v1${path}`;
const auth = (token: string) => ({ Authorization: `Bearer ${token}` });
const HOUR = 60 * 60 * 1000;
const FIVE_YEARS_MS = 5 * 365.25 * 24 * HOUR;

let w: World;
let counter = 0;

async function freshSeller(): Promise<{ id: string; token: string }> {
  counter += 1;
  const user = await prisma.user.create({
    data: {
      name: `Retention Seller ${counter}`,
      email: `retention-seller-${counter}-${Date.now()}@example.test`,
      passwordHash: await hash(PASSWORD, 4),
      role: 'BUYER',
      isEmailVerified: true,
    },
  });
  const token = signAccessToken({ sub: user.id, role: 'BUYER' });
  const enrolled = await request(app)
    .post(api('/seller/enroll'))
    .set(auth(token))
    .send({ acceptTerms: true, termsVersion: SELLER_TERMS_VERSION, city: 'Lahore', province: 'Punjab' });
  expect(enrolled.status).toBe(200);
  return { id: user.id, token };
}

const cnicFor = (n: number) => `97${String(process.pid % 1000).padStart(3, '0')}${String(n).padStart(8, '0')}`;

function expectAboutFiveYearsFrom(at: Date | null, from: number): void {
  expect(at).not.toBeNull();
  expect(Math.abs(at!.getTime() - (from + FIVE_YEARS_MS))).toBeLessThan(3 * 24 * HOUR);
}

beforeAll(async () => {
  await prisma.$connect();
});

beforeEach(async () => {
  vi.mocked(storage.deleteKycImages).mockReset().mockResolvedValue(undefined);
  vi.mocked(storage.listKycUploads).mockReset().mockResolvedValue([]);
  w = await seedWorld();
});

afterEach(() => {
  expect(takeViolations()).toEqual([]);
  vi.restoreAllMocks();
});

afterAll(async () => {
  await prisma.$disconnect();
  redisConnection.disconnect();
});

describe('the account ends', () => {
  it('deleting the account ends the KYC rows for five years; the CNIC is free and the next account is warned', async () => {
    const s = await freshSeller();
    const cnic = cnicFor(1);
    await writeApprovedKyc(s.id, cnic);
    const startedAt = Date.now();

    const deleted = await request(app).post(api('/auth/delete-account')).set(auth(s.token)).send({ password: PASSWORD });
    expect(deleted.status).toBe(200);

    const row = await prisma.sellerVerification.findFirstOrThrow({ where: { userId: s.id }, include: { bankAccount: true } });
    expect(row.status).toBe('ENDED');
    expect(row.bankAccount.status).toBe('ENDED');
    expectAboutFiveYearsFrom(row.retainUntil, startedAt);
    expectAboutFiveYearsFrom(row.bankAccount.retainUntil, startedAt);
    expect(row.cnicFingerprint).toBe(cnicFingerprint(cnic));
    const user = await prisma.user.findUniqueOrThrow({ where: { id: s.id } });
    expect(user).toMatchObject({ isSeller: false, sellerSince: null, sellerCity: null });

    // The same person, a new account: allowed, and the admin sees where the CNIC was before.
    const next = await freshSeller();
    const submitted = await request(app).post(api('/seller/kyc')).set(auth(next.token)).send({
      cnicNumber: cnic,
      cnicFrontPublicId: `bidvault/kyc/test/kyc-${next.id}-${crypto.randomUUID()}-front`,
      cnicBackPublicId: `bidvault/kyc/test/kyc-${next.id}-${crypto.randomUUID()}-back`,
      bankName: 'Meezan Bank Limited',
      accountTitle: 'Retention Seller',
      iban: 'PK36SCBL0000001123456702',
    });
    expect(submitted.status).toBe(201);
    const pending = await prisma.sellerVerification.findFirstOrThrow({ where: { userId: next.id, status: 'PENDING' } });
    const detail = await request(app).get(api(`/admin/seller-verifications/${pending.id}`)).set(auth(w.admin.token));
    expect(resData<{ warnings: Array<{ kind: string }> }>(detail).warnings.map((x) => x.kind)).toEqual(['cnic-seen-on-ended']);
  });

  it('an admin anonymising the account does the same, and a waiting submission leaves the queue', async () => {
    const s = await freshSeller();
    await writePendingKyc(s.id, cnicFor(2));
    const startedAt = Date.now();

    const res = await request(app)
      .post(api(`/admin/users/${s.id}/anonymize`))
      .set(auth(w.admin.token))
      .send({ reason: 'Support request.' });
    expect(res.status).toBe(200);

    const row = await prisma.sellerVerification.findFirstOrThrow({ where: { userId: s.id }, include: { bankAccount: true } });
    expect(row.status).toBe('ENDED');
    expect(row.bankAccount.status).toBe('ENDED');
    expectAboutFiveYearsFrom(row.retainUntil, startedAt);
    const queue = await request(app).get(api('/admin/seller-verifications')).set(auth(w.admin.token));
    expect(resData<{ items: Array<{ userId: string }> }>(queue).items.map((i) => i.userId)).not.toContain(s.id);
  });

  it('rejected and superseded rows keep their status but get the five years too', async () => {
    const s = await freshSeller();
    const bank = await prisma.sellerBankAccount.create({
      data: { userId: s.id, status: 'REJECTED', bankName: 'Meezan Bank Limited', accountTitle: 'X', ibanLast4: '6702' },
    });
    for (const status of ['REJECTED', 'SUPERSEDED'] as const) {
      await prisma.sellerVerification.create({
        data: { userId: s.id, status, kind: 'FIRST', cnicLast4: '0001', cnicFingerprint: cnicFingerprint(cnicFor(3)), bankAccountId: bank.id },
      });
    }
    expect((await request(app).post(api('/auth/delete-account')).set(auth(s.token)).send({ password: PASSWORD })).status).toBe(200);

    const rows = await prisma.sellerVerification.findMany({ where: { userId: s.id }, orderBy: { status: 'asc' } });
    expect(rows.map((r) => r.status).sort()).toEqual(['REJECTED', 'SUPERSEDED']);
    expect(rows.every((r) => r.retainUntil !== null)).toBe(true);
    expect((await prisma.sellerBankAccount.findUniqueOrThrow({ where: { id: bank.id } })).status).toBe('REJECTED');
  });
});

describe('the five-year purge', () => {
  async function endedRow(userId: string, retainUntil: Date) {
    const bank = await prisma.sellerBankAccount.create({
      data: {
        userId, status: 'ENDED', bankName: 'OTHER', bankNameOther: 'A Small Local Bank', accountTitle: 'Legal Name Of Seller',
        ibanEncrypted: encryptKyc('PK36SCBL0000001123456702', { field: 'iban', userId }), ibanLast4: '6702', rejectNote: 'Title has a typo.', retainUntil,
      },
    });
    return prisma.sellerVerification.create({
      data: {
        userId, status: 'ENDED', kind: 'FIRST', cnicLast4: '0004', cnicEncrypted: encryptKyc(cnicFor(4), { field: 'cnic', userId }),
        cnicFingerprint: cnicFingerprint(cnicFor(4)),
        cnicFrontPublicId: `bidvault/kyc/test/kyc-${userId}-due-front`, cnicBackPublicId: `bidvault/kyc/test/kyc-${userId}-due-back`,
        bankAccountId: bank.id, retainUntil, reviewedAt: new Date('2020-01-01T00:00:00Z'),
        rejectReason: 'OTHER', rejectNote: 'The seller wrote their name as Legal Name.', reverifyReason: 'OTHER', reverifyNote: 'Send the new card.',
      },
    });
  }

  it('clears every personal field of rows past their date, keeping status and dates only', async () => {
    const now = new Date();
    const due = await endedRow(w.buyer.id, new Date(now.getTime() - HOUR));
    const notDue = await endedRow(w.otherSeller.id, new Date(now.getTime() + HOUR));

    expect(await purgeExpiredKyc(now)).toBe(2);

    const purged = await prisma.sellerVerification.findUniqueOrThrow({ where: { id: due.id }, include: { bankAccount: true } });
    expect(purged).toMatchObject({
      status: 'ENDED', cnicEncrypted: null, cnicFingerprint: null, cnicFrontPublicId: null, cnicBackPublicId: null, cnicLast4: null,
      rejectReason: 'OTHER', rejectNote: null, reverifyReason: 'OTHER', reverifyNote: null,
    });
    expect(purged.reviewedAt).toEqual(due.reviewedAt);
    expect(purged.submittedAt).toEqual(due.submittedAt);
    expect(purged.bankAccount).toMatchObject({
      status: 'ENDED', bankName: 'OTHER', bankNameOther: null, accountTitle: null, ibanEncrypted: null, ibanLast4: null, rejectNote: null,
    });
    expect(vi.mocked(storage.deleteKycImages)).toHaveBeenCalledWith([due.cnicFrontPublicId, due.cnicBackPublicId]);

    const untouched = await prisma.sellerVerification.findUniqueOrThrow({ where: { id: notDue.id }, include: { bankAccount: true } });
    expect(untouched.cnicEncrypted).not.toBeNull();
    expect(untouched.cnicFingerprint).not.toBeNull();
    expect(untouched.bankAccount.ibanEncrypted).not.toBeNull();

    // A second run finds nothing left to purge.
    expect(await purgeExpiredKyc(now)).toBe(0);
  });

  it('a photo delete that fails keeps the row as it is, for the next run, and logs no public id', async () => {
    const now = new Date();
    const due = await endedRow(w.buyer.id, new Date(now.getTime() - HOUR));
    vi.mocked(storage.deleteKycImages).mockRejectedValueOnce(new storage.KycStorageError('deleteKycImages'));
    const errors = vi.spyOn(console, 'error').mockImplementation(() => undefined);

    expect(await purgeExpiredKyc(now)).toBe(1); // the bank row has no photos and is purged
    const kept = await prisma.sellerVerification.findUniqueOrThrow({ where: { id: due.id } });
    expect(kept.cnicFrontPublicId).toBe(due.cnicFrontPublicId);
    expect(kept.cnicEncrypted).not.toBeNull();
    const logged = JSON.stringify(errors.mock.calls);
    expect(logged).toContain(due.id);
    expect(logged).not.toContain(due.cnicFrontPublicId!);

    expect(await purgeExpiredKyc(now)).toBe(1);
    expect((await prisma.sellerVerification.findUniqueOrThrow({ where: { id: due.id } })).cnicEncrypted).toBeNull();
  });
});

describe('the orphan sweep', () => {
  it('deletes only uploads older than 24 hours that no verification row points at, superseded rows included', async () => {
    const now = new Date();
    const at = (hoursAgo: number) => new Date(now.getTime() - hoursAgo * HOUR);
    const folder = 'bidvault/kyc/test';
    const approved = await prisma.sellerVerification.findFirstOrThrow({ where: { userId: w.seller.id, status: 'APPROVED' } });
    const superseded = await prisma.sellerVerification.findFirstOrThrow({ where: { userId: w.otherSeller.id, status: 'APPROVED' } });
    await prisma.sellerVerification.update({ where: { id: superseded.id }, data: { status: 'SUPERSEDED' } });

    vi.mocked(storage.listKycUploads).mockResolvedValue([
      { publicId: approved.cnicFrontPublicId!, createdAt: at(30) },
      { publicId: superseded.cnicBackPublicId!, createdAt: at(30) },
      { publicId: `${folder}/kyc-x-recent`, createdAt: at(2) },
      { publicId: `${folder}/kyc-x-exactly-a-day`, createdAt: new Date(now.getTime() - KYC_ORPHAN_AGE_MS) },
      { publicId: `${folder}/kyc-x-abandoned`, createdAt: at(30) },
    ]);

    expect(await sweepOrphanKycUploads(now)).toBe(1);
    expect(vi.mocked(storage.deleteKycImages).mock.calls.flat(2)).toEqual([`${folder}/kyc-x-abandoned`]);
  });

  it('copes with a folder far larger than one query can name (every photo ever kept stays in the listing)', async () => {
    const now = new Date();
    const folder = 'bidvault/kyc/test';
    const approved = await prisma.sellerVerification.findFirstOrThrow({ where: { userId: w.seller.id, status: 'APPROVED' } });
    const many = Array.from({ length: 40_000 }, (_, i) => ({ publicId: `${folder}/kyc-bulk-${i}`, createdAt: new Date(now.getTime() - 2 * KYC_ORPHAN_AGE_MS) }));
    vi.mocked(storage.listKycUploads).mockResolvedValue([
      ...many,
      { publicId: approved.cnicFrontPublicId!, createdAt: new Date(now.getTime() - 2 * KYC_ORPHAN_AGE_MS) },
    ]);

    expect(await sweepOrphanKycUploads(now)).toBe(40_000);
    expect(vi.mocked(storage.deleteKycImages).mock.calls.flat(2)).not.toContain(approved.cnicFrontPublicId);
  });

  it('with nothing to sweep, deletes nothing', async () => {
    expect(await sweepOrphanKycUploads(new Date())).toBe(0);
    expect(vi.mocked(storage.deleteKycImages)).not.toHaveBeenCalled();
  });
});
