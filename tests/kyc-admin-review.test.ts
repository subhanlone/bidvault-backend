/**
 * Admins review identity submissions (seller KYC spec 6.7): the queue, the detail with the
 * decrypted numbers and short-lived photo links, approve and reject.
 *
 * Submissions come from freshly enrolled sellers through the real POST /seller/kyc, each with its
 * own CNIC. Cloudinary is mocked: an id is "an authenticated asset", a private link is a fixed
 * string, and deleting records the ids it was asked for.
 */
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';
import request from 'supertest';
import { hash } from '@node-rs/bcrypt';
import { Prisma } from '@prisma/client';
import { resData, resError, type Paginated } from './helpers/api.js';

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
    privateImageUrl: vi.fn((publicId: string) => `https://private.example.invalid/${publicId.endsWith('front') ? 'front' : 'back'}`),
    listKycUploads: vi.fn(() => Promise.resolve([])),
  };
});

const { createApp } = await import('../src/app.js');
const { prisma } = await import('../src/db/prisma.js');
const { redisConnection } = await import('../src/infra/redis.js');
const { takeViolations } = await import('../src/middleware/response-contract.js');
const { seedWorld } = await import('./helpers/world.js');
const { signAccessToken } = await import('../src/utils/jwt.js');
const { SELLER_TERMS_VERSION } = await import('../src/config/seller.js');
const { encryptKyc, cnicFingerprint } = await import('../src/security/kyc-crypto.js');
const storage = await import('../src/services/kyc-storage.service.js');

type World = Awaited<ReturnType<typeof seedWorld>>;
interface QueueItem {
  id: string;
  userId: string;
  name: string;
  email: string;
  kind: string;
  submittedAt: string;
  attempt: number;
  paused: boolean;
  pauseReason: string | null;
}
interface Detail {
  id: string;
  kind: string;
  status: string;
  cnicNumber: string | null;
  cnicFrontUrl: string | null;
  cnicBackUrl: string | null;
  bank: { bankName: string; isOtherBank: boolean; accountTitle: string | null; iban: string | null };
  accountName: string;
  rejectReason: string | null;
  rejectNote: string | null;
  reverifyReason: string | null;
  reverifyNote: string | null;
  earlier: Array<{ id: string; kind: string; status: string; rejectReason: string | null; rejectNote: string | null; submittedAt: string }>;
  warnings: Array<{ kind: string; at: string }>;
}

const app = createApp();
const api = (path: string) => `/api/v1${path}`;
const auth = (token: string) => ({ Authorization: `Bearer ${token}` });
const IBAN = 'PK36SCBL0000001123456702';

const LISTING = {
  title: 'Review Spec Item',
  category: 'Electronics & Gadgets',
  condition: 'USED',
  description: 'An item listed after the review specs approve the seller.',
  startPrice: 1_000,
  minIncrement: 100,
  durationDays: 5,
  attributes: { brand: 'Canon', model: 'AE-1' },
};

let w: World;
let counter = 0;

interface Seller {
  id: string;
  token: string;
  cnic: string;
  name: string;
}

async function enrolFreshSeller(): Promise<Seller> {
  counter += 1;
  const name = `Review Seller ${counter}`;
  const user = await prisma.user.create({
    data: {
      name,
      email: `review-seller-${counter}-${Date.now()}@example.test`,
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
  return { id: user.id, token, name, cnic: `37405${String(counter).padStart(7, '0')}5` };
}

/** The seller sends documents through the real route; returns the new verification's id. */
async function submitFor(s: Seller): Promise<string> {
  const res = await request(app).post(api('/seller/kyc')).set(auth(s.token)).send({
    cnicNumber: s.cnic,
    cnicFrontPublicId: `bidvault/kyc/test/kyc-${s.id}-${crypto.randomUUID()}-front`,
    cnicBackPublicId: `bidvault/kyc/test/kyc-${s.id}-${crypto.randomUUID()}-back`,
    bankName: 'Meezan Bank Limited',
    accountTitle: s.name,
    iban: IBAN,
  });
  expect(res.status).toBe(201);
  return (await prisma.sellerVerification.findFirstOrThrow({ where: { userId: s.id, status: 'PENDING' } })).id;
}

const admin = () => auth(w.admin.token);
const approve = (id: string) => request(app).post(api(`/admin/seller-verifications/${id}/approve`)).set(admin()).send({});
const reject = (id: string, body: object = { reason: 'IMAGE_UNCLEAR' }) =>
  request(app).post(api(`/admin/seller-verifications/${id}/reject`)).set(admin()).send(body);
const detail = (id: string) => request(app).get(api(`/admin/seller-verifications/${id}`)).set(admin());

beforeAll(async () => {
  await prisma.$connect();
});

beforeEach(async () => {
  vi.spyOn(console, 'error').mockImplementation(() => undefined);
  vi.mocked(storage.isAuthenticatedAsset).mockResolvedValue(true);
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

describe('the queue', () => {
  it('lists PENDING submissions oldest first, with their kind, for admins only', async () => {
    const first = await enrolFreshSeller();
    const second = await enrolFreshSeller();
    const a = await submitFor(first);
    const b = await submitFor(second);
    await prisma.sellerVerification.update({ where: { id: a }, data: { submittedAt: new Date(Date.now() - 60_000) } });

    const res = await request(app).get(api('/admin/seller-verifications?status=PENDING')).set(admin());
    expect(res.status).toBe(200);
    const items = resData<Paginated<QueueItem>>(res).items;
    expect(items.map((i) => i.id)).toEqual([a, b]);
    expect(items[0]).toMatchObject({ userId: first.id, name: first.name, kind: 'FIRST', attempt: 1, paused: false, pauseReason: null });
    expect(JSON.stringify(res.body)).not.toContain(first.cnic);

    expect((await request(app).get(api('/admin/seller-verifications')).set(auth(w.buyer.token))).status).toBe(403);
    expect((await request(app).get(api('/admin/seller-verifications')).set(auth(w.seller.token))).status).toBe(403);
  });

  it('pages with a cursor and finds a seller by name or email', async () => {
    const sellers = [await enrolFreshSeller(), await enrolFreshSeller(), await enrolFreshSeller()];
    for (const s of sellers) await submitFor(s);
    const page1 = resData<Paginated<QueueItem>>(await request(app).get(api('/admin/seller-verifications?limit=2')).set(admin()));
    expect(page1.items).toHaveLength(2);
    expect(page1.nextCursor).not.toBeNull();
    const page2 = resData<Paginated<QueueItem>>(
      await request(app).get(api(`/admin/seller-verifications?limit=2&cursor=${page1.nextCursor}`)).set(admin()),
    );
    expect(page2.items.map((i) => i.userId)).toEqual([sellers[2].id]);

    const found = resData<Paginated<QueueItem>>(
      await request(app).get(api(`/admin/seller-verifications?q=${encodeURIComponent(sellers[1].name)}`)).set(admin()),
    );
    expect(found.items.map((i) => i.userId)).toEqual([sellers[1].id]);
  });
});

describe('the detail', () => {
  it('decrypts the CNIC and IBAN, links the photos privately, and records that it was opened', async () => {
    const s = await enrolFreshSeller();
    const id = await submitFor(s);
    const res = await detail(id);
    expect(res.status).toBe(200);
    expect(res.headers['cache-control']).toBe('no-store');
    const d = resData<Detail>(res);
    expect(d.cnicNumber).toBe(s.cnic);
    expect(d.bank).toEqual({ bankName: 'Meezan Bank Limited', isOtherBank: false, accountTitle: s.name, iban: IBAN });
    expect(d.cnicFrontUrl).toBe('https://private.example.invalid/front');
    expect(d.cnicBackUrl).toBe('https://private.example.invalid/back');
    expect(d.accountName).toBe(s.name);
    expect(d.warnings).toEqual([]);

    const viewed = await prisma.auditLog.findMany({ where: { action: 'SELLER_KYC_VIEWED', entityId: id } });
    expect(viewed).toHaveLength(1);
    expect(viewed[0].actorUserId).toBe(w.admin.id);
    const metadata = JSON.stringify(viewed[0].metadata ?? null);
    expect(metadata).not.toContain(s.cnic.slice(-4));
    expect(metadata).not.toContain(IBAN.slice(-4));
  });

  it('shows the row\'s own decision, only the attempts before it (with id and kind), and marks a typed bank name', async () => {
    const s = await enrolFreshSeller();
    const typed = await request(app).post(api('/seller/kyc')).set(auth(s.token)).send({
      cnicNumber: s.cnic,
      cnicFrontPublicId: `bidvault/kyc/test/kyc-${s.id}-${crypto.randomUUID()}-front`,
      cnicBackPublicId: `bidvault/kyc/test/kyc-${s.id}-${crypto.randomUUID()}-back`,
      bankName: 'OTHER',
      bankNameOther: 'A Small Local Bank',
      accountTitle: s.name,
      iban: IBAN,
    });
    expect(typed.status).toBe(201);
    const first = (await prisma.sellerVerification.findFirstOrThrow({ where: { userId: s.id, status: 'PENDING' } })).id;
    expect((await reject(first, { reason: 'OTHER', note: 'The account title is cut off.' })).status).toBe(200);
    const second = await submitFor(s);

    const older = resData<Detail>(await detail(first));
    expect(older).toMatchObject({ rejectReason: 'OTHER', rejectNote: 'The account title is cut off.', reverifyReason: null, reverifyNote: null });
    expect(older.bank).toMatchObject({ bankName: 'A Small Local Bank', isOtherBank: true });
    expect(older.earlier).toEqual([]);

    const newer = resData<Detail>(await detail(second));
    expect(newer).toMatchObject({ rejectReason: null, rejectNote: null });
    expect(newer.bank.isOtherBank).toBe(false);
    expect(newer.earlier).toEqual([
      expect.objectContaining({ id: first, kind: 'FIRST', status: 'REJECTED', rejectReason: 'OTHER', rejectNote: 'The account title is cut off.' }),
    ]);
  });

  it('warns when the CNIC was seen on another account\'s ended or rejected row', async () => {
    const s = await enrolFreshSeller();
    const old = await enrolFreshSeller();
    for (const status of ['ENDED', 'REJECTED'] as const) {
      const bank = await prisma.sellerBankAccount.create({
        data: { userId: old.id, status: 'ENDED', bankName: 'Meezan Bank Limited', accountTitle: 'Old', ibanLast4: '6702' },
      });
      await prisma.sellerVerification.create({
        data: {
          userId: old.id, status, kind: 'FIRST', cnicFingerprint: cnicFingerprint(s.cnic), cnicLast4: s.cnic.slice(-4),
          cnicEncrypted: status === 'ENDED' ? encryptKyc(s.cnic, { field: 'cnic', userId: old.id }) : null, bankAccountId: bank.id,
        },
      });
    }
    const d = resData<Detail>(await detail(await submitFor(s)));
    expect(d.warnings.map((x) => x.kind).sort()).toEqual(['cnic-seen-on-ended', 'cnic-seen-on-rejected']);
  });

  it('is 404 for an unknown id', async () => {
    expect((await detail('no-such-verification')).status).toBe(404);
  });
});

describe('approve', () => {
  it('approves the documents and their bank account; the seller can list at once', async () => {
    const s = await enrolFreshSeller();
    const id = await submitFor(s);
    expect((await request(app).post(api('/listings')).set(auth(s.token)).send(LISTING)).status).toBe(403);

    const res = await approve(id);
    expect(res.status).toBe(200);
    const row = await prisma.sellerVerification.findUniqueOrThrow({ where: { id }, include: { bankAccount: true } });
    expect(row.status).toBe('APPROVED');
    expect(row.reviewedById).toBe(w.admin.id);
    expect(row.bankAccount.status).toBe('APPROVED');
    expect(await prisma.notification.count({ where: { userId: s.id, type: 'SELLER_KYC_APPROVED' } })).toBe(1);
    expect(await prisma.auditLog.count({ where: { action: 'SELLER_KYC_APPROVED', entityId: id } })).toBe(1);

    expect((await request(app).post(api('/listings')).set(auth(s.token)).send(LISTING)).status).toBe(201);
  });
});

describe('reject', () => {
  it('rejects the documents and their bank account, deletes the photos and clears the numbers', async () => {
    const s = await enrolFreshSeller();
    const id = await submitFor(s);
    const before = await prisma.sellerVerification.findUniqueOrThrow({ where: { id } });

    const res = await reject(id, { reason: 'NAME_MISMATCH', note: 'The account title is a different person.' });
    expect(res.status).toBe(200);

    const row = await prisma.sellerVerification.findUniqueOrThrow({ where: { id }, include: { bankAccount: true } });
    expect(row).toMatchObject({
      status: 'REJECTED', rejectReason: 'NAME_MISMATCH', rejectNote: 'The account title is a different person.',
      cnicEncrypted: null, cnicFrontPublicId: null, cnicBackPublicId: null, reviewedById: w.admin.id,
    });
    expect(row.cnicFingerprint).toBe(before.cnicFingerprint);
    expect(row.bankAccount.status).toBe('REJECTED');
    expect(row.bankAccount.ibanEncrypted).toBeNull();
    expect(vi.mocked(storage.deleteKycImages)).toHaveBeenCalledWith([before.cnicFrontPublicId, before.cnicBackPublicId]);

    const note = await prisma.notification.findFirstOrThrow({ where: { userId: s.id, type: 'SELLER_KYC_REJECTED' } });
    expect(note.message).toContain('The account title is a different person.');
    const status = resData<{ state: string; rejectReason: string }>(await request(app).get(api('/seller/kyc')).set(auth(s.token)));
    expect(status).toMatchObject({ state: 'REJECTED', rejectReason: 'NAME_MISMATCH' });
  });

  it('OTHER without a note is refused', async () => {
    const s = await enrolFreshSeller();
    const res = await reject(await submitFor(s), { reason: 'OTHER' });
    expect(res.status).toBe(400);
    expect(resError(res).details?.note).toBeDefined();
  });

  it('a photo delete that fails is logged by verification id only, and the rejection stands', async () => {
    const s = await enrolFreshSeller();
    const id = await submitFor(s);
    const before = await prisma.sellerVerification.findUniqueOrThrow({ where: { id } });
    vi.mocked(storage.deleteKycImages).mockRejectedValueOnce(new storage.KycStorageError('deleteKycImages'));
    expect((await reject(id)).status).toBe(200);
    await vi.waitFor(() => expect(vi.mocked(console.error)).toHaveBeenCalled());
    const logged = JSON.stringify(vi.mocked(console.error).mock.calls);
    expect(logged).toContain(id);
    expect(logged).not.toContain(before.cnicFrontPublicId!);
    expect((await prisma.sellerVerification.findUniqueOrThrow({ where: { id } })).status).toBe('REJECTED');
  });
});

describe('one decision per submission', () => {
  it('a database failure during a decision is logged by operation and code only, never its message', async () => {
    const s = await enrolFreshSeller();
    const id = await submitFor(s);
    const leaky = new Prisma.PrismaClientKnownRequestError(`write failed for CNIC ${s.cnic}`, { code: 'P2034', clientVersion: 'test' });
    vi.spyOn(prisma, '$transaction').mockRejectedValueOnce(leaky);

    const res = await approve(id);
    expect(res.status).toBe(500);
    const logged = JSON.stringify(vi.mocked(console.error).mock.calls);
    expect(logged).toContain('KycOperationError');
    expect(logged).toContain('approveVerification');
    expect(logged).toContain('P2034');
    expect(logged).not.toContain(s.cnic);
  });

  it('a second decision on the same submission is refused', async () => {
    const s = await enrolFreshSeller();
    const id = await submitFor(s);
    expect((await approve(id)).status).toBe(200);
    const again = await reject(id);
    expect(again.status).toBe(409);
    expect((await prisma.sellerVerification.findUniqueOrThrow({ where: { id } })).status).toBe('APPROVED');
  });

  it('two approvals at once: one 200, one 409', async () => {
    const s = await enrolFreshSeller();
    const id = await submitFor(s);
    const results = await Promise.all([approve(id), approve(id)]);
    expect(results.map((r) => r.status).sort()).toEqual([200, 409]);
    expect(await prisma.notification.count({ where: { userId: s.id, type: 'SELLER_KYC_APPROVED' } })).toBe(1);
  });

  it('an unknown id is 404', async () => {
    expect((await approve('no-such-verification')).status).toBe(404);
    expect((await reject('no-such-verification')).status).toBe(404);
  });
});
