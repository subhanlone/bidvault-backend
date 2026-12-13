/**
 * A verified seller changes their payout bank account; the change waits for an admin (seller KYC
 * spec 6.5, 6.7). The seeded seller arrives with an approved KYC (tests/helpers/kyc.ts), whose
 * bank account is the current one.
 */
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';
import request from 'supertest';
import { resData, resError, type Paginated } from './helpers/api.js';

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

const { createApp } = await import('../src/app.js');
const { prisma } = await import('../src/db/prisma.js');
const { redisConnection } = await import('../src/infra/redis.js');
const { takeViolations } = await import('../src/middleware/response-contract.js');
const { seedWorld } = await import('./helpers/world.js');
const { writePendingKyc } = await import('./helpers/kyc.js');

type World = Awaited<ReturnType<typeof seedWorld>>;
interface BankQueueItem {
  id: string;
  userId: string;
  name: string;
  email: string;
  submittedAt: string;
  bankName: string;
  accountTitle: string;
  ibanLast4: string;
}
interface BankDetail {
  id: string;
  status: string;
  accountName: string;
  requested: { bankName: string; isOtherBank: boolean; accountTitle: string | null; iban: string | null };
  current: { bankName: string; isOtherBank: boolean; accountTitle: string | null; iban: string | null } | null;
}

const app = createApp();
const api = (path: string) => `/api/v1${path}`;
const auth = (token: string) => ({ Authorization: `Bearer ${token}` });

/** The seeded seller's current (approved) IBAN, from tests/helpers/kyc.ts. */
const CURRENT_IBAN = 'PK36SCBL0000001123456702';
const NEW_IBAN = 'PK48MEZN0002020101234567';
const NEW_ACCOUNT = { bankName: 'Meezan Bank Limited', accountTitle: 'Test Seller', iban: 'pk48 mezn 0002 0201 0123 4567' };

let w: World;

const requestChange = (token: string, body: object = NEW_ACCOUNT) =>
  request(app).post(api('/seller/bank-account')).set(auth(token)).send(body);
const admin = () => auth(w.admin.token);
const approve = (id: string) => request(app).post(api(`/admin/seller-bank-accounts/${id}/approve`)).set(admin()).send({});
const reject = (id: string, body: object) => request(app).post(api(`/admin/seller-bank-accounts/${id}/reject`)).set(admin()).send(body);

async function pendingChangeId(userId: string): Promise<string> {
  return (await prisma.sellerBankAccount.findFirstOrThrow({ where: { userId, status: 'PENDING' } })).id;
}
async function currentId(userId: string): Promise<string> {
  return (await prisma.sellerBankAccount.findFirstOrThrow({ where: { userId, status: 'APPROVED' } })).id;
}
const sentTo = (email: string) => sent.filter((m) => m.to === email);

beforeAll(async () => {
  await prisma.$connect();
});

beforeEach(async () => {
  sent.length = 0;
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

describe('the seller asks for a change', () => {
  it('creates a PENDING bank row, warns the seller by email and in-app, and keeps the old account', async () => {
    const old = await currentId(w.seller.id);
    const res = await requestChange(w.seller.token);
    expect(res.status).toBe(201);

    const pending = await prisma.sellerBankAccount.findFirstOrThrow({ where: { userId: w.seller.id, status: 'PENDING' } });
    expect(pending).toMatchObject({ bankName: 'Meezan Bank Limited', accountTitle: 'Test Seller', ibanLast4: '4567' });
    expect(pending.ibanEncrypted).not.toContain('4567');
    expect((await prisma.sellerBankAccount.findUniqueOrThrow({ where: { id: old } })).status).toBe('APPROVED');

    const note = await prisma.notification.findFirstOrThrow({ where: { userId: w.seller.id, type: 'SELLER_BANK_CHANGE_REQUESTED' } });
    expect(note.message).toContain("If this wasn't you, contact support.");
    expect(await prisma.auditLog.count({ where: { action: 'SELLER_BANK_CHANGE_REQUESTED', entityId: pending.id } })).toBe(1);

    await vi.waitFor(() => expect(sentTo(w.seller.email)).toHaveLength(1));
    const [mail] = sentTo(w.seller.email);
    expect(mail.html).toContain('4567');
    expect(mail.html).not.toContain('0002020101234567');
    expect(mail.html).toContain('contact support');

    const status = resData<{ pendingBank: { ibanLast4: string } | null }>(
      await request(app).get(api('/seller/kyc')).set(auth(w.seller.token)),
    );
    expect(status.pendingBank?.ibanLast4).toBe('4567');
  });

  it('a second request while one is waiting is refused', async () => {
    expect((await requestChange(w.seller.token)).status).toBe(201);
    const again = await requestChange(w.seller.token, { ...NEW_ACCOUNT, iban: 'PK72HABB0012345678901234' });
    expect(again.status).toBe(409);
    expect(resError(again).code).toBe('bank-change-pending');
  });

  it('is refused without an approved KYC', async () => {
    const res = await requestChange(w.buyer.token);
    expect(res.status).toBe(409);
    expect(resError(res).code).toBe('not-approved');

    // A first submission still waiting is not approved either.
    await prisma.sellerVerification.deleteMany({ where: { userId: w.otherSeller.id } });
    await prisma.sellerBankAccount.deleteMany({ where: { userId: w.otherSeller.id } });
    await writePendingKyc(w.otherSeller.id, '9911000000001');
    const waiting = await requestChange(w.otherSeller.token);
    expect(waiting.status).toBe(409);
    expect(resError(waiting).code).toBe('not-approved');
  });

  it('the current IBAN is refused as a field error', async () => {
    const res = await requestChange(w.seller.token, { ...NEW_ACCOUNT, iban: CURRENT_IBAN });
    expect(res.status).toBe(400);
    expect(resError(res).details?.iban).toEqual(['This is already your payout account.']);
    expect(await prisma.sellerBankAccount.count({ where: { userId: w.seller.id, status: 'PENDING' } })).toBe(0);
  });

  it('an invalid IBAN or a bank outside the list is a field error', async () => {
    const bad = await requestChange(w.seller.token, { ...NEW_ACCOUNT, iban: 'PK00MEZN0002020101234567' });
    expect(bad.status).toBe(400);
    expect(resError(bad).details?.iban).toBeDefined();
    const other = await requestChange(w.seller.token, { ...NEW_ACCOUNT, bankName: 'OTHER' });
    expect(other.status).toBe(400);
    expect(resError(other).details?.bankNameOther).toBeDefined();
  });
});

describe('the admin queue and detail', () => {
  it('lists bank changes only, not the bank rows sent with identity documents', async () => {
    await requestChange(w.seller.token);
    await prisma.sellerVerification.deleteMany({ where: { userId: w.otherSeller.id } });
    await prisma.sellerBankAccount.deleteMany({ where: { userId: w.otherSeller.id } });
    await writePendingKyc(w.otherSeller.id, '9911000000002');

    const res = await request(app).get(api('/admin/seller-bank-accounts?status=PENDING')).set(admin());
    expect(res.status).toBe(200);
    const items = resData<Paginated<BankQueueItem>>(res).items;
    expect(items.map((i) => i.userId)).toEqual([w.seller.id]);
    expect(items[0]).toMatchObject({ bankName: 'Meezan Bank Limited', ibanLast4: '4567' });
    expect(JSON.stringify(res.body)).not.toContain(NEW_IBAN);

    expect((await request(app).get(api('/admin/seller-bank-accounts')).set(auth(w.seller.token))).status).toBe(403);
  });

  it('the detail shows both accounts decrypted and records that it was opened, without digits', async () => {
    await requestChange(w.seller.token);
    const id = await pendingChangeId(w.seller.id);
    const res = await request(app).get(api(`/admin/seller-bank-accounts/${id}`)).set(admin());
    expect(res.status).toBe(200);
    expect(res.headers['cache-control']).toBe('no-store');
    const d = resData<BankDetail>(res);
    expect(d.status).toBe('PENDING');
    expect(d.requested).toEqual({ bankName: 'Meezan Bank Limited', isOtherBank: false, accountTitle: 'Test Seller', iban: NEW_IBAN });
    expect(d.current?.iban).toBe(CURRENT_IBAN);

    const viewed = await prisma.auditLog.findMany({ where: { action: 'SELLER_BANK_VIEWED', entityId: id } });
    expect(viewed).toHaveLength(1);
    expect(viewed[0].actorUserId).toBe(w.admin.id);
    const metadata = JSON.stringify(viewed[0].metadata ?? null);
    expect(metadata).not.toContain('4567');
    expect(metadata).not.toContain('6702');
  });

  it('the detail marks a bank name the seller typed (OTHER)', async () => {
    await requestChange(w.seller.token, { ...NEW_ACCOUNT, bankName: 'OTHER', bankNameOther: 'A Small Local Bank' });
    const d = resData<BankDetail>(await request(app).get(api(`/admin/seller-bank-accounts/${await pendingChangeId(w.seller.id)}`)).set(admin()));
    expect(d.requested).toMatchObject({ bankName: 'A Small Local Bank', isOtherBank: true });
    expect(d.current).toMatchObject({ bankName: 'Meezan Bank Limited', isOtherBank: false });
  });

  it('a bank row sent with identity documents is not a bank change: 404 here', async () => {
    const original = await currentId(w.seller.id);
    expect((await request(app).get(api(`/admin/seller-bank-accounts/${original}`)).set(admin())).status).toBe(404);
    expect((await approve(original)).status).toBe(404);
    expect((await approve('no-such-row')).status).toBe(404);
  });
});

describe('the admin decides', () => {
  it('approve: the new account becomes the payout account and the old one is replaced', async () => {
    const old = await currentId(w.seller.id);
    await requestChange(w.seller.token);
    const id = await pendingChangeId(w.seller.id);
    sent.length = 0;

    const res = await approve(id);
    expect(res.status).toBe(200);
    expect((await prisma.sellerBankAccount.findUniqueOrThrow({ where: { id } })).status).toBe('APPROVED');
    expect((await prisma.sellerBankAccount.findUniqueOrThrow({ where: { id: old } })).status).toBe('REPLACED');
    expect(await prisma.notification.count({ where: { userId: w.seller.id, type: 'SELLER_BANK_CHANGE_APPROVED' } })).toBe(1);
    expect(await prisma.auditLog.count({ where: { action: 'SELLER_BANK_CHANGE_APPROVED', entityId: id } })).toBe(1);
    await vi.waitFor(() => expect(sentTo(w.seller.email)).toHaveLength(1));
    expect(sentTo(w.seller.email)[0].html).toContain('4567');

    // Still verified: the KYC is untouched, and listing stays open.
    expect(await prisma.sellerVerification.count({ where: { userId: w.seller.id, status: 'APPROVED' } })).toBe(1);
  });

  it('reject: only a bank reason is accepted; the IBAN is cleared and the seller is told why', async () => {
    await requestChange(w.seller.token);
    const id = await pendingChangeId(w.seller.id);

    const wrongReason = await reject(id, { reason: 'CNIC_EXPIRED' });
    expect(wrongReason.status).toBe(400);
    expect(resError(wrongReason).details?.reason).toBeDefined();
    expect((await reject(id, { reason: 'OTHER' })).status).toBe(400);
    sent.length = 0;

    const res = await reject(id, { reason: 'IBAN_INVALID' });
    expect(res.status).toBe(200);
    const row = await prisma.sellerBankAccount.findUniqueOrThrow({ where: { id } });
    expect(row).toMatchObject({ status: 'REJECTED', rejectReason: 'IBAN_INVALID', ibanEncrypted: null, reviewedById: w.admin.id });
    expect(row.ibanLast4).toBe('4567');
    expect(await prisma.sellerBankAccount.count({ where: { userId: w.seller.id, status: 'APPROVED' } })).toBe(1);

    const note = await prisma.notification.findFirstOrThrow({ where: { userId: w.seller.id, type: 'SELLER_BANK_CHANGE_REJECTED' } });
    expect(note.message).toContain('IBAN');
    await vi.waitFor(() => expect(sentTo(w.seller.email)).toHaveLength(1));

    // The seller may ask again.
    expect((await requestChange(w.seller.token)).status).toBe(201);
  });

  it('a second decision on the same change is refused', async () => {
    await requestChange(w.seller.token);
    const id = await pendingChangeId(w.seller.id);
    expect((await approve(id)).status).toBe(200);
    expect((await reject(id, { reason: 'NAME_MISMATCH' })).status).toBe(409);
    expect((await approve(id)).status).toBe(409);
  });

  it('two approvals at once: one 200, one 409', async () => {
    await requestChange(w.seller.token);
    const id = await pendingChangeId(w.seller.id);
    const results = await Promise.all([approve(id), approve(id)]);
    expect(results.map((r) => r.status).sort()).toEqual([200, 409]);
    expect(await prisma.sellerBankAccount.count({ where: { userId: w.seller.id, status: 'APPROVED' } })).toBe(1);
  });
});
