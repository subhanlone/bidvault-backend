/**
 * Seller KYC spec 6.12: an admin asks a verified seller for new documents (re-verification), and a
 * seller whose selling was paused appeals with new documents.
 *
 * The seeded seller arrives with an approved KYC (tests/helpers/kyc.ts); its CNIC is read back from
 * the encrypted row, so a re-submission can use the same one. Cloudinary is mocked.
 */
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';
import request from 'supertest';
import { hash } from '@node-rs/bcrypt';
import { resData, resError } from './helpers/api.js';

const sent = vi.hoisted(() => [] as Array<{ to: string; subject: string; html: string }>);
vi.mock('resend', () => ({
  Resend: class {
    emails = {
      send: vi.fn((m: { to: string; subject: string; html: string }) => {
        sent.push(m);
        return Promise.resolve({ data: { id: 'email_test' }, error: null });
      }),
    };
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
const { decryptKyc } = await import('../src/security/kyc-crypto.js');
const { writeApprovedKyc } = await import('./helpers/kyc.js');
const storage = await import('../src/services/kyc-storage.service.js');

type World = Awaited<ReturnType<typeof seedWorld>>;

const app = createApp();
const api = (path: string) => `/api/v1${path}`;
const auth = (token: string) => ({ Authorization: `Bearer ${token}` });

const LISTING = {
  title: 'Appeal Spec Item',
  category: 'Electronics & Gadgets',
  condition: 'USED',
  description: 'An item listed to prove that selling is open again.',
  startPrice: 1_000,
  minIncrement: 100,
  durationDays: 5,
  attributes: { brand: 'Canon', model: 'AE-1' },
};
const NEW_PAYOUT_ACCOUNT = { bankName: 'Meezan Bank Limited', accountTitle: 'Test Seller', iban: 'PK48MEZN0002020101234567' };

let w: World;
let counter = 0;

const admin = () => auth(w.admin.token);
const approvedRow = (userId: string) => prisma.sellerVerification.findFirstOrThrow({ where: { userId, status: 'APPROVED' } });
const pendingRow = (userId: string) => prisma.sellerVerification.findFirstOrThrow({ where: { userId, status: 'PENDING' } });
const askForNewDocuments = (id: string, body: object = { reason: 'CNIC_EXPIRED' }) =>
  request(app).post(api(`/admin/seller-verifications/${id}/request-reverification`)).set(admin()).send(body);
const approve = (id: string) => request(app).post(api(`/admin/seller-verifications/${id}/approve`)).set(admin()).send({});
const reject = (id: string, body: object = { reason: 'IMAGE_UNCLEAR' }) =>
  request(app).post(api(`/admin/seller-verifications/${id}/reject`)).set(admin()).send(body);
const pause = (userId: string) =>
  request(app).post(api(`/admin/users/${userId}/revoke-seller`)).set(admin()).send({ reason: 'Buyers reported fake items.' });
const restore = (userId: string) => request(app).post(api(`/admin/users/${userId}/restore-seller`)).set(admin()).send({});
const list = (token: string) => request(app).post(api('/listings')).set(auth(token)).send(LISTING);
const kycStatus = async (token: string) =>
  resData<{ state: string; rejectReason?: string | null }>(await request(app).get(api('/seller/kyc')).set(auth(token)));

/** The CNIC on the account's APPROVED (or REVERIFY_REQUIRED) row, decrypted. */
async function cnicOf(userId: string): Promise<string> {
  const row = await prisma.sellerVerification.findFirstOrThrow({
    where: { userId, status: { in: ['APPROVED', 'REVERIFY_REQUIRED'] } },
  });
  return decryptKyc(row.cnicEncrypted!, { field: 'cnic', userId });
}

/** New documents through the real route, with the same CNIC as before. */
async function resubmit(userId: string, token: string): Promise<void> {
  const res = await request(app).post(api('/seller/kyc')).set(auth(token)).send({
    cnicNumber: await cnicOf(userId),
    cnicFrontPublicId: `bidvault/kyc/test/kyc-${userId}-${crypto.randomUUID()}-front`,
    cnicBackPublicId: `bidvault/kyc/test/kyc-${userId}-${crypto.randomUUID()}-back`,
    bankName: 'Meezan Bank Limited',
    accountTitle: 'Test Seller',
    iban: 'PK36SCBL0000001123456702',
  });
  expect(res.status).toBe(201);
}

/** A fresh seller with an approved KYC, enrolled through the real route; password is PASSWORD. */
async function freshVerifiedSeller(): Promise<{ id: string; token: string; email: string }> {
  counter += 1;
  const email = `appeal-seller-${counter}-${Date.now()}@example.test`;
  const user = await prisma.user.create({
    data: { name: `Appeal Seller ${counter}`, email, passwordHash: await hash(PASSWORD, 4), role: 'BUYER', isEmailVerified: true },
  });
  const token = signAccessToken({ sub: user.id, role: 'BUYER' });
  const enrolled = await request(app)
    .post(api('/seller/enroll'))
    .set(auth(token))
    .send({ acceptTerms: true, termsVersion: SELLER_TERMS_VERSION, city: 'Lahore', province: 'Punjab' });
  expect(enrolled.status).toBe(200);
  await writeApprovedKyc(user.id, `98${String(process.pid % 1000).padStart(3, '0')}${String(counter).padStart(8, '0')}`);
  return { id: user.id, token, email };
}

/** A verified seller who was paused and has appealed; returns the appeal's id. */
async function pausedWithAppeal(s: { id: string; token: string }): Promise<string> {
  expect((await pause(s.id)).status).toBe(200);
  await resubmit(s.id, s.token);
  const row = await pendingRow(s.id);
  expect(row.kind).toBe('APPEAL');
  return row.id;
}

beforeAll(async () => {
  await prisma.$connect();
});

beforeEach(async () => {
  sent.length = 0;
  vi.mocked(storage.deleteKycImages).mockClear();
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

describe('the admin asks for new documents', () => {
  it('turns the approved row REVERIFY_REQUIRED, closes listing, and tells the seller why', async () => {
    expect((await request(app).post(api('/seller/bank-account')).set(auth(w.seller.token)).send(NEW_PAYOUT_ACCOUNT)).status).toBe(201);
    const id = (await approvedRow(w.seller.id)).id;
    sent.length = 0;

    const res = await askForNewDocuments(id, { reason: 'OTHER', note: 'The photo of the back is cut off.' });
    expect(res.status).toBe(200);
    const row = await prisma.sellerVerification.findUniqueOrThrow({ where: { id }, include: { bankAccount: true } });
    expect(row).toMatchObject({ status: 'REVERIFY_REQUIRED', reverifyReason: 'OTHER', reverifyNote: 'The photo of the back is cut off.' });
    expect(row.reverifyRequestedById).toBe(w.admin.id);
    expect(row.bankAccount.status).toBe('APPROVED');

    const change = await prisma.sellerBankAccount.findFirstOrThrow({ where: { userId: w.seller.id, ibanLast4: '4567' } });
    expect(change).toMatchObject({ status: 'REJECTED', rejectNote: 'Replaced by re-verification', ibanEncrypted: null });

    expect((await list(w.seller.token)).status).toBe(403);
    expect((await kycStatus(w.seller.token)).state).toBe('REVERIFY_REQUIRED');
    const note = await prisma.notification.findFirstOrThrow({ where: { userId: w.seller.id, type: 'SELLER_KYC_REVERIFY_REQUESTED' } });
    expect(note.message).toContain('The photo of the back is cut off.');
    expect(await prisma.auditLog.count({ where: { action: 'SELLER_KYC_REVERIFY_REQUESTED', entityId: id } })).toBe(1);
    await vi.waitFor(() => expect(sent.filter((m) => m.to === w.seller.email)).toHaveLength(1));
    expect(sent.find((m) => m.to === w.seller.email)!.html).toContain('The photo of the back is cut off.');
  });

  it('tells the seller in-app when it cancels their waiting bank change, and says nothing when none waits', async () => {
    expect((await request(app).post(api('/seller/bank-account')).set(auth(w.seller.token)).send(NEW_PAYOUT_ACCOUNT)).status).toBe(201);
    expect((await askForNewDocuments((await approvedRow(w.seller.id)).id)).status).toBe(200);
    const cancelled = await prisma.notification.findMany({ where: { userId: w.seller.id, type: 'SELLER_BANK_CHANGE_REJECTED' } });
    expect(cancelled).toHaveLength(1);
    expect(cancelled[0].message).toContain('4567');
    expect(cancelled[0].message).toMatch(/new identity documents/);

    expect((await askForNewDocuments((await approvedRow(w.otherSeller.id)).id)).status).toBe(200);
    expect(await prisma.notification.count({ where: { userId: w.otherSeller.id, type: 'SELLER_BANK_CHANGE_REJECTED' } })).toBe(0);
  });

  it('is refused for a paused seller, for a row that is not APPROVED, and without a note for OTHER', async () => {
    const id = (await approvedRow(w.seller.id)).id;
    expect((await askForNewDocuments(id, { reason: 'OTHER' })).status).toBe(400);

    expect((await pause(w.seller.id)).status).toBe(200);
    const paused = await askForNewDocuments(id);
    expect(paused.status).toBe(409);
    expect(resError(paused).error).toMatch(/paused/);

    expect((await restore(w.seller.id)).status).toBe(200);
    expect((await askForNewDocuments(id)).status).toBe(200);
    expect((await askForNewDocuments(id)).status).toBe(409);
    expect((await askForNewDocuments('no-such-verification')).status).toBe(404);
  });

  it('new documents approved: listing opens again and the old row is SUPERSEDED, its photos kept', async () => {
    const old = await approvedRow(w.seller.id);
    await askForNewDocuments(old.id);
    await resubmit(w.seller.id, w.seller.token);
    const next = await pendingRow(w.seller.id);
    expect(next.kind).toBe('REVERIFY');

    expect((await approve(next.id)).status).toBe(200);
    const oldNow = await prisma.sellerVerification.findUniqueOrThrow({ where: { id: old.id }, include: { bankAccount: true } });
    expect(oldNow.status).toBe('SUPERSEDED');
    expect(oldNow.cnicFrontPublicId).toBe(old.cnicFrontPublicId);
    expect(oldNow.bankAccount.status).toBe('REPLACED');
    expect(vi.mocked(storage.deleteKycImages)).not.toHaveBeenCalled();
    expect((await list(w.seller.token)).status).toBe(201);
  });

  it('new documents rejected: the old row stays REVERIFY_REQUIRED and the seller may send again', async () => {
    const old = await approvedRow(w.seller.id);
    await askForNewDocuments(old.id);
    await resubmit(w.seller.id, w.seller.token);
    expect((await reject((await pendingRow(w.seller.id)).id)).status).toBe(200);

    expect((await prisma.sellerVerification.findUniqueOrThrow({ where: { id: old.id } })).status).toBe('REVERIFY_REQUIRED');
    await resubmit(w.seller.id, w.seller.token);
    expect((await pendingRow(w.seller.id)).kind).toBe('REVERIFY');
  });

  it('a re-verification approved after the seller was paused leaves the pause in place', async () => {
    await askForNewDocuments((await approvedRow(w.seller.id)).id);
    await resubmit(w.seller.id, w.seller.token);
    expect((await pause(w.seller.id)).status).toBe(200);

    expect((await approve((await pendingRow(w.seller.id)).id)).status).toBe(200);
    const user = await prisma.user.findUniqueOrThrow({ where: { id: w.seller.id } });
    expect(user.isSeller).toBe(false);
    expect(user.sellerRevokedAt).not.toBeNull();
  });
});

describe('a paused seller appeals', () => {
  it('approved: selling is restored in the same step, with one notification and both audits', async () => {
    const s = await freshVerifiedSeller();
    const earlier = await approvedRow(s.id);
    const id = await pausedWithAppeal(s);
    const before = await prisma.notification.count({ where: { userId: s.id } });
    sent.length = 0;

    expect((await approve(id)).status).toBe(200);
    const user = await prisma.user.findUniqueOrThrow({ where: { id: s.id } });
    expect(user.isSeller).toBe(true);
    expect(user.sellerRevokedAt).toBeNull();
    expect((await prisma.sellerVerification.findUniqueOrThrow({ where: { id: earlier.id } })).status).toBe('SUPERSEDED');
    expect((await prisma.sellerVerification.findUniqueOrThrow({ where: { id } })).status).toBe('APPROVED');

    expect(await prisma.auditLog.count({ where: { action: 'SELLER_APPEAL_APPROVED', entityId: id } })).toBe(1);
    expect(await prisma.auditLog.count({ where: { action: 'SELLER_RESTORED', entityId: s.id } })).toBe(1);
    const fresh = await prisma.notification.findMany({ where: { userId: s.id }, orderBy: { createdAt: 'desc' }, take: 5 });
    expect(await prisma.notification.count({ where: { userId: s.id } })).toBe(before + 1);
    expect(fresh[0].type).toBe('SELLER_APPEAL_APPROVED');
    expect(await prisma.notification.count({ where: { userId: s.id, type: 'SELLER_RESTORED' } })).toBe(0);
    await vi.waitFor(() => expect(sent.filter((m) => m.to === s.email).map((m) => m.subject)).toEqual(['You can sell on BidVault again']));

    // At once: the status cache was invalidated, so the 10-second window does not apply.
    expect((await list(s.token)).status).toBe(201);
  });

  it('approved after an admin already restored selling through B5: the documents count as a KYC approval', async () => {
    const s = await freshVerifiedSeller();
    const id = await pausedWithAppeal(s);
    expect((await restore(s.id)).status).toBe(200);

    expect((await approve(id)).status).toBe(200);
    expect((await prisma.sellerVerification.findUniqueOrThrow({ where: { id } })).status).toBe('APPROVED');
    expect(await prisma.auditLog.count({ where: { action: 'SELLER_APPEAL_APPROVED', entityId: id } })).toBe(0);
    expect(await prisma.auditLog.count({ where: { action: 'SELLER_KYC_APPROVED', entityId: id } })).toBe(1);
    expect(await prisma.notification.count({ where: { userId: s.id, type: 'SELLER_KYC_APPROVED' } })).toBe(1);
    expect(await prisma.notification.count({ where: { userId: s.id, type: 'SELLER_APPEAL_APPROVED' } })).toBe(0);
  });

  it('restored through B5 after a rejected appeal: the seller page shows APPROVED, as the listing gate does', async () => {
    const s = await freshVerifiedSeller();
    const id = await pausedWithAppeal(s);
    expect((await reject(id, { reason: 'CNIC_EXPIRED' })).status).toBe(200);
    expect((await restore(s.id)).status).toBe(200);

    expect(await kycStatus(s.token)).toMatchObject({ state: 'APPROVED', rejectReason: null, kind: 'FIRST' });
    expect((await list(s.token)).status).toBe(201);
  });

  it('restored through B5 while an appeal waits: the seller page shows APPROVED, not PENDING', async () => {
    const s = await freshVerifiedSeller();
    await pausedWithAppeal(s);
    expect((await restore(s.id)).status).toBe(200);

    expect(await kycStatus(s.token)).toMatchObject({ state: 'APPROVED', appealPending: false });
    expect((await list(s.token)).status).toBe(201);
  });

  it('rejected: the seller stays paused and sees the reason', async () => {
    const s = await freshVerifiedSeller();
    const id = await pausedWithAppeal(s);
    sent.length = 0;
    expect((await reject(id, { reason: 'CNIC_EXPIRED' })).status).toBe(200);

    const user = await prisma.user.findUniqueOrThrow({ where: { id: s.id } });
    expect(user.isSeller).toBe(false);
    expect(user.sellerRevokedAt).not.toBeNull();
    expect(await kycStatus(s.token)).toMatchObject({ rejectReason: 'CNIC_EXPIRED' });
    expect(await prisma.notification.count({ where: { userId: s.id, type: 'SELLER_APPEAL_REJECTED' } })).toBe(1);
    await vi.waitFor(() => expect(sent.filter((m) => m.to === s.email)).toHaveLength(1));
    expect(sent.find((m) => m.to === s.email)!.subject).toMatch(/appeal/i);

    // They may appeal again.
    await resubmit(s.id, s.token);
    expect((await pendingRow(s.id)).kind).toBe('APPEAL');
  });

  it('approving an appeal while the seller deletes their account never deadlocks', async () => {
    for (let run = 0; run < 10; run += 1) {
      const s = await freshVerifiedSeller();
      const id = await pausedWithAppeal(s);
      const [approval, deletion] = await Promise.all([
        approve(id),
        request(app).post(api('/auth/delete-account')).set(auth(s.token)).send({ password: PASSWORD }),
      ]);
      expect(approval.status, `run ${run}: approve`).not.toBe(500);
      expect(deletion.status, `run ${run}: delete`).not.toBe(500);
    }
  }, 120_000);
});
