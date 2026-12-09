/**
 * Seller KYC spec 6.12: approving an appeal approves the documents AND lifts the pause in ONE
 * transaction. Here the restore half fails, and nothing of the approval may remain.
 */
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';
import request from 'supertest';

vi.mock('resend', () => ({
  Resend: class {
    emails = { send: vi.fn(() => Promise.resolve({ data: { id: 'email_test' }, error: null })) };
  },
}));

vi.mock('../src/services/kyc-storage.service.js', async (importOriginal) => {
  const real = await importOriginal<typeof import('../src/services/kyc-storage.service.js')>();
  return { ...real, isAuthenticatedAsset: vi.fn(() => Promise.resolve(true)), deleteKycImages: vi.fn(() => Promise.resolve()) };
});

vi.mock('../src/services/seller-admin.service.js', async (importOriginal) => {
  const real = await importOriginal<typeof import('../src/services/seller-admin.service.js')>();
  return {
    ...real,
    restoreSellerInTx: vi.fn(() => Promise.reject(new Error('restore failed inside the appeal approval'))),
  };
});

const { createApp } = await import('../src/app.js');
const { prisma } = await import('../src/db/prisma.js');
const { redisConnection } = await import('../src/infra/redis.js');
const { takeViolations } = await import('../src/middleware/response-contract.js');
const { seedWorld } = await import('./helpers/world.js');
const { decryptKyc } = await import('../src/security/kyc-crypto.js');

type World = Awaited<ReturnType<typeof seedWorld>>;

const app = createApp();
const api = (path: string) => `/api/v1${path}`;
const auth = (token: string) => ({ Authorization: `Bearer ${token}` });

let w: World;

beforeAll(async () => {
  await prisma.$connect();
});

beforeEach(async () => {
  vi.spyOn(console, 'error').mockImplementation(() => undefined);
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

describe('approving an appeal is one transaction', () => {
  it('a failed restore leaves the appeal PENDING, the earlier row APPROVED and the seller paused', async () => {
    const earlier = await prisma.sellerVerification.findFirstOrThrow({ where: { userId: w.seller.id, status: 'APPROVED' } });
    const paused = await request(app)
      .post(api(`/admin/users/${w.seller.id}/revoke-seller`))
      .set(auth(w.admin.token))
      .send({ reason: 'Buyers reported fake items.' });
    expect(paused.status).toBe(200);
    const appealed = await request(app).post(api('/seller/kyc')).set(auth(w.seller.token)).send({
      cnicNumber: decryptKyc(earlier.cnicEncrypted!),
      cnicFrontPublicId: `bidvault/kyc/test/kyc-${w.seller.id}-${crypto.randomUUID()}-front`,
      cnicBackPublicId: `bidvault/kyc/test/kyc-${w.seller.id}-${crypto.randomUUID()}-back`,
      bankName: 'Meezan Bank Limited',
      accountTitle: 'Test Seller',
      iban: 'PK36SCBL0000001123456702',
    });
    expect(appealed.status).toBe(201);
    const appeal = await prisma.sellerVerification.findFirstOrThrow({ where: { userId: w.seller.id, status: 'PENDING' } });
    expect(appeal.kind).toBe('APPEAL');

    const res = await request(app).post(api(`/admin/seller-verifications/${appeal.id}/approve`)).set(auth(w.admin.token)).send({});
    expect(res.status).toBe(500);
    // errorHandler answers this 500 after Express has left the admin router, so req.baseUrl is empty
    // and the contract middleware records the route without its /admin prefix as undocumented. A
    // known quirk of response-contract.ts (500s are not in the contract), not a defect of this route.
    expect(takeViolations()).toEqual(['POST /seller-verifications/{id}/approve is served but openapi.json does not document it']);

    expect((await prisma.sellerVerification.findUniqueOrThrow({ where: { id: appeal.id } })).status).toBe('PENDING');
    expect((await prisma.sellerVerification.findUniqueOrThrow({ where: { id: earlier.id } })).status).toBe('APPROVED');
    const user = await prisma.user.findUniqueOrThrow({ where: { id: w.seller.id } });
    expect(user.isSeller).toBe(false);
    expect(user.sellerRevokedAt).not.toBeNull();
    expect(await prisma.auditLog.count({ where: { action: { in: ['SELLER_APPEAL_APPROVED', 'SELLER_KYC_APPROVED'] }, entityId: appeal.id } })).toBe(0);
  });
});
