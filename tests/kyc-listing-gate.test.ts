/**
 * The listing gate (seller KYC spec 6.6): only a seller with an APPROVED verification can put an
 * item up for review, ask for a listing image signature, resubmit a listing, or relist an unpaid
 * sale (decision D2). Everything about what they have already sold carries on without it.
 */
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';
import request from 'supertest';
import { hash } from '@node-rs/bcrypt';
import { resData, resError } from './helpers/api.js';

vi.mock('resend', () => ({
  Resend: class {
    emails = { send: vi.fn(() => Promise.resolve({ data: { id: 'email_test' }, error: null })) };
  },
}));

const { createApp } = await import('../src/app.js');
const { prisma } = await import('../src/db/prisma.js');
const { redisConnection } = await import('../src/infra/redis.js');
const { takeViolations } = await import('../src/middleware/response-contract.js');
const { seedWorld } = await import('./helpers/world.js');
const { givenApprovedKyc, writeApprovedKyc } = await import('./helpers/kyc.js');
const { signAccessToken } = await import('../src/utils/jwt.js');
const { encryptKyc, cnicFingerprint } = await import('../src/security/kyc-crypto.js');
const { SELLER_TERMS_VERSION } = await import('../src/config/seller.js');
const { env } = await import('../src/config/env.js');

type World = Awaited<ReturnType<typeof seedWorld>>;

const app = createApp();
const api = (path: string) => `/api/v1${path}`;
const auth = (token: string) => ({ Authorization: `Bearer ${token}` });

const LISTING = {
  title: 'Gate Spec Item',
  category: 'Electronics & Gadgets',
  condition: 'USED',
  description: 'An item listed by the KYC gate specs.',
  startPrice: 1_000,
  minIncrement: 100,
  durationDays: 5,
  attributes: { brand: 'Canon', model: 'AE-1' },
};

let w: World;
let counter = 0;

async function enrolFreshSeller() {
  counter += 1;
  const user = await prisma.user.create({
    data: {
      name: `Gate Seller ${counter}`,
      email: `gate-seller-${counter}-${Date.now()}@example.test`,
      passwordHash: await hash('test-password-123', 4),
      role: 'BUYER',
      isEmailVerified: true,
    },
  });
  const token = signAccessToken({ sub: user.id, role: 'BUYER' });
  const res = await request(app)
    .post(api('/seller/enroll'))
    .set(auth(token))
    .send({ acceptTerms: true, termsVersion: SELLER_TERMS_VERSION, city: 'Lahore', province: 'Punjab' });
  expect(res.status).toBe(200);
  return { id: user.id, token };
}

/** One verification row in the given status, with its bank row, for `userId`. */
async function kycRow(userId: string, status: 'PENDING' | 'REJECTED' | 'REVERIFY_REQUIRED') {
  counter += 1;
  const cnic = `61101${String(counter).padStart(7, '0')}9`;
  const bank = await prisma.sellerBankAccount.create({
    data: {
      userId,
      status: status === 'REVERIFY_REQUIRED' ? 'APPROVED' : status,
      bankName: 'Meezan Bank Limited',
      accountTitle: 'Gate Seller',
      ibanEncrypted: encryptKyc('PK36SCBL0000001123456702', { field: 'iban', userId }),
      ibanLast4: '6702',
    },
  });
  await prisma.sellerVerification.create({
    data: {
      userId,
      status,
      kind: 'FIRST',
      cnicEncrypted: encryptKyc(cnic, { field: 'cnic', userId }),
      cnicFingerprint: cnicFingerprint(cnic),
      cnicLast4: cnic.slice(-4),
      bankAccountId: bank.id,
    },
  });
}

async function dropKyc(userId: string) {
  await prisma.sellerVerification.deleteMany({ where: { userId } });
  await prisma.sellerBankAccount.deleteMany({ where: { userId } });
}

const createListing = (token: string) => request(app).post(api('/listings')).set(auth(token)).send(LISTING);

function expectKycRequired(res: { status: number; body: unknown }) {
  expect(res.status).toBe(403);
  expect(resError(res).code).toBe('kyc-required');
  expect(resError(res).error).toBe('Verify your identity before listing items.');
}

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

describe('a seller without an approved verification cannot list', () => {
  it('no KYC: creating, signing an image and resubmitting are all refused', async () => {
    const s = await enrolFreshSeller();
    expectKycRequired(await createListing(s.token));
    expectKycRequired(await request(app).post(api('/listings/upload-signature')).set(auth(s.token)).send({}));

    const rejected = await prisma.listing.create({
      data: {
        listingCode: `GATE-REJ-${counter}`, sellerId: s.id, title: 'Rejected Gate Item', category: 'Electronics & Gadgets',
        condition: 'USED', description: 'A listing an admin sent back.', startPrice: 1_000, minIncrement: 100,
        durationDays: 5, status: 'REJECTED', rejectionReason: 'Add a photo.',
      },
    });
    expectKycRequired(
      await request(app).patch(api(`/listings/${rejected.id}`)).set(auth(s.token)).send({ title: 'Rejected Gate Item, fixed' }),
    );
    expect(await prisma.listing.count({ where: { sellerId: s.id, status: 'PENDING' } })).toBe(0);
  });

  it.each(['PENDING', 'REJECTED', 'REVERIFY_REQUIRED'] as const)('%s → 403', async (status) => {
    const s = await enrolFreshSeller();
    await kycRow(s.id, status);
    expectKycRequired(await createListing(s.token));
  });

  it('APPROVED → the listing is taken', async () => {
    const s = await enrolFreshSeller();
    await givenApprovedKyc(s.id);
    expect((await createListing(s.token)).status).toBe(201);
  });

  it('the seeded sellers are verified', async () => {
    expect((await createListing(w.seller.token)).status).toBe(201);
    expect((await createListing(w.otherSeller.token)).status).toBe(201);
  });
});

describe('what was already sold is never gated', () => {
  it('an unverified seller can still ship a paid sale and see their items', async () => {
    await dropKyc(w.seller.id);
    await prisma.auctionTransaction.update({
      where: { id: w.transactionId },
      data: { status: 'COMPLETED', deliveryAddress: '123 Test Street, Karachi', deliveryPhone: '03001234567' },
    });
    const shipped = await request(app).patch(api(`/payments/${w.transactionId}/ship`)).set(auth(w.seller.token));
    expect(shipped.status).toBe(200);
    expect(resData<{ status: string }>(shipped).status).toBe('SHIPPED');
    expect((await request(app).get(api('/seller/items?tab=live')).set(auth(w.seller.token))).status).toBe(200);
  });
});

describe('relisting an unpaid sale (D2)', () => {
  const relist = () => request(app).post(api(`/payments/${w.transactionId}/relist`)).set(auth(w.seller.token));

  beforeEach(async () => {
    await prisma.auctionTransaction.update({ where: { id: w.transactionId }, data: { status: 'VOIDED' } });
  });

  it('is refused without a verification', async () => {
    await dropKyc(w.seller.id);
    expectKycRequired(await relist());
  });

  it('is refused while new documents are required', async () => {
    await dropKyc(w.seller.id);
    await kycRow(w.seller.id, 'REVERIFY_REQUIRED');
    expectKycRequired(await relist());
  });

  it('works as before for a verified seller', async () => {
    const res = await relist();
    expect(res.status).toBe(200);
    expect(resData(res)).toHaveProperty('auctionId');
  });
});

describe('the test fixture', () => {
  it('writeApprovedKyc refuses to run outside KYC_ENV=test', async () => {
    const s = await enrolFreshSeller();
    const saved = env.KYC_ENV;
    env.KYC_ENV = 'development';
    try {
      await expect(writeApprovedKyc(s.id, '4210100000001')).rejects.toThrow(/KYC_ENV/);
    } finally {
      env.KYC_ENV = saved;
    }
    expect(await prisma.sellerVerification.count({ where: { userId: s.id } })).toBe(0);
  });
});
