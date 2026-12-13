/**
 * A seller sends their identity documents (seller KYC spec 6.5 and 6.12): the first submission, a
 * re-verification an admin asked for, and an appeal by a paused seller.
 *
 * Every test enrols its own sellers through enrolFreshSeller() and never uses w.seller or
 * w.otherSeller: the seeded sellers get an approved KYC in a later task, and these tests must not
 * depend on that. Each seller gets its own CNIC.
 *
 * Cloudinary is never called: the storage module is mocked so an image id "exists as an
 * authenticated asset" unless a test says otherwise. Ownership of an id (isOwnKycPublicId) is the
 * real function.
 */
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';
import request from 'supertest';
import { hash } from '@node-rs/bcrypt';
import { Prisma } from '@prisma/client';
import { resData, resError } from './helpers/api.js';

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
    privateImageUrl: vi.fn(() => 'https://example.invalid/private'),
    listKycUploads: vi.fn(() => Promise.resolve([])),
  };
});

const { createApp } = await import('../src/app.js');
const { prisma } = await import('../src/db/prisma.js');
const { redisConnection } = await import('../src/infra/redis.js');
const { takeViolations } = await import('../src/middleware/response-contract.js');
const { seedWorld } = await import('./helpers/world.js');
const { signAccessToken } = await import('../src/utils/jwt.js');
const { encryptKyc, cnicFingerprint } = await import('../src/security/kyc-crypto.js');
const { SELLER_TERMS_VERSION } = await import('../src/config/seller.js');
const storage = await import('../src/services/kyc-storage.service.js');

type World = Awaited<ReturnType<typeof seedWorld>>;
type KycStatus = {
  state: string;
  underReview: boolean;
  kind: string | null;
  paused: boolean;
  pauseReason: string | null;
  appealPending: boolean;
  cnicLast4: string | null;
  rejectReason: string | null;
  reverifyReason: string | null;
  bank: { status: string; ibanLast4: string } | null;
  banks: string[];
};

const app = createApp();
const api = (path: string) => `/api/v1${path}`;
const auth = (token: string) => ({ Authorization: `Bearer ${token}` });

/** A valid Pakistani IBAN (passes mod-97). */
const IBAN = 'PK36SCBL0000001123456702';

let w: World;
let cnicCounter = 0;
let sellerCounter = 0;

/** A CNIC no other test seller holds: 13 digits, unique per call. */
function freshCnic(): string {
  cnicCounter += 1;
  return `42101${String(cnicCounter).padStart(7, '0')}3`;
}

interface Seller {
  id: string;
  token: string;
  cnic: string;
}

/** A brand-new account that enrols as a seller through the real route, with its own CNIC. */
async function enrolFreshSeller(): Promise<Seller> {
  sellerCounter += 1;
  const user = await prisma.user.create({
    data: {
      name: `KYC Seller ${sellerCounter}`,
      email: `kyc-seller-${sellerCounter}-${Date.now()}@example.test`,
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
  return { id: user.id, token, cnic: freshCnic() };
}

const imageId = (userId: string) => `bidvault/kyc/test/kyc-${userId}-${crypto.randomUUID()}`;

function body(s: Seller, overrides: Record<string, unknown> = {}) {
  return {
    cnicNumber: s.cnic,
    cnicFrontPublicId: imageId(s.id),
    cnicBackPublicId: imageId(s.id),
    bankName: 'Standard Chartered Bank (Pakistan) Limited',
    accountTitle: 'KYC Seller',
    iban: IBAN,
    ...overrides,
  };
}

const submit = (s: Seller, payload: object = body(s)) =>
  request(app).post(api('/seller/kyc')).set(auth(s.token)).send(payload);
const status = async (s: Seller) => resData<KycStatus>(await request(app).get(api('/seller/kyc')).set(auth(s.token)));

/** Writes a verification (and its bank row) straight to the database, as an earlier flow would have. */
async function seedRow(
  s: Seller,
  rowStatus: 'PENDING' | 'APPROVED' | 'REJECTED' | 'REVERIFY_REQUIRED' | 'SUPERSEDED',
  kind: 'FIRST' | 'REVERIFY' | 'APPEAL' = 'FIRST',
  cnic: string = s.cnic,
) {
  const bankStatus = rowStatus === 'APPROVED' || rowStatus === 'REVERIFY_REQUIRED' ? 'APPROVED' : rowStatus === 'PENDING' ? 'PENDING' : rowStatus === 'REJECTED' ? 'REJECTED' : 'REPLACED';
  const bank = await prisma.sellerBankAccount.create({
    data: {
      userId: s.id,
      status: bankStatus,
      bankName: 'Meezan Bank Limited',
      accountTitle: 'KYC Seller',
      ibanEncrypted: rowStatus === 'REJECTED' ? null : encryptKyc(IBAN, { field: 'iban', userId: s.id }),
      ibanLast4: IBAN.slice(-4),
    },
  });
  const rejected = rowStatus === 'REJECTED';
  return prisma.sellerVerification.create({
    data: {
      userId: s.id,
      status: rowStatus,
      kind,
      cnicEncrypted: rejected ? null : encryptKyc(cnic, { field: 'cnic', userId: s.id }),
      cnicFingerprint: cnicFingerprint(cnic),
      cnicLast4: cnic.slice(-4),
      cnicFrontPublicId: rejected ? null : imageId(s.id),
      cnicBackPublicId: rejected ? null : imageId(s.id),
      bankAccountId: bank.id,
      ...(rejected && { rejectReason: 'IMAGE_UNCLEAR' as const }),
      ...(rowStatus === 'REVERIFY_REQUIRED' && { reverifyReason: 'CNIC_EXPIRED' as const, reverifyRequestedAt: new Date() }),
    },
  });
}

async function pause(s: Seller, reason: string) {
  await prisma.user.update({ where: { id: s.id }, data: { isSeller: false, sellerRevokedAt: new Date() } });
  await prisma.auditLog.create({
    data: { actorUserId: w.admin.id, action: 'SELLER_REVOKED', entityType: 'User', entityId: s.id, metadata: { reason } },
  });
}

beforeAll(async () => {
  await prisma.$connect();
});

beforeEach(async () => {
  vi.spyOn(console, 'error').mockImplementation(() => undefined);
  vi.mocked(storage.isAuthenticatedAsset).mockResolvedValue(true);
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

describe('first submission', () => {
  it('stores the documents encrypted and answers PENDING without echoing a secret', async () => {
    const s = await enrolFreshSeller();
    s.cnic = '35202-1234567-1';
    const payload = body(s);
    const res = await submit(s, payload);
    expect(res.status).toBe(201);
    expect(resData<KycStatus>(res).state).toBe('PENDING');

    const row = await prisma.sellerVerification.findFirstOrThrow({ where: { userId: s.id } });
    expect(row.cnicEncrypted).not.toContain('3520212345671');
    expect(row.cnicLast4).toBe('5671');
    expect(row.kind).toBe('FIRST');
    expect(row.status).toBe('PENDING');
    const bank = await prisma.sellerBankAccount.findUniqueOrThrow({ where: { id: row.bankAccountId } });
    expect(bank.status).toBe('PENDING');
    expect(bank.ibanEncrypted).not.toContain(IBAN);
    expect(bank.ibanLast4).toBe('6702');

    const text = JSON.stringify(res.body);
    for (const secret of ['3520212345671', '35202-1234567-1', IBAN, payload.cnicFrontPublicId, payload.cnicBackPublicId]) {
      expect(text).not.toContain(secret);
    }

    const audit = await prisma.auditLog.findFirstOrThrow({ where: { action: 'SELLER_KYC_SUBMITTED', entityId: row.id } });
    expect(audit.metadata).toEqual({ kind: 'FIRST' });
    expect(await prisma.notification.count({ where: { userId: s.id, type: 'SELLER_KYC_SUBMITTED' } })).toBe(1);
  });

  it('refuses a second submission while one is waiting', async () => {
    const s = await enrolFreshSeller();
    expect((await submit(s)).status).toBe(201);
    const res = await submit(s);
    expect(res.status).toBe(409);
    expect(resError(res).code).toBe('kyc-pending');
  });

  it('refuses a seller whose identity is already approved', async () => {
    const s = await enrolFreshSeller();
    await seedRow(s, 'APPROVED');
    const res = await submit(s);
    expect(res.status).toBe(409);
    expect(resError(res).code).toBe('kyc-approved');
  });

  it('refuses a buyer who never enrolled as a seller', async () => {
    const res = await request(app).post(api('/seller/kyc')).set(auth(w.buyer.token)).send(
      body({ id: w.buyer.id, token: w.buyer.token, cnic: freshCnic() }),
    );
    expect(res.status).toBe(403);
    expect(resError(res).code).toBe('not-seller');
  });
});

describe('the photos', () => {
  it('refuses an image id outside the caller\'s own KYC folder', async () => {
    const s = await enrolFreshSeller();
    const other = await enrolFreshSeller();
    const theirs = await submit(s, body(s, { cnicFrontPublicId: imageId(other.id) }));
    expect(theirs.status).toBe(422);
    expect(resError(theirs).code).toBe('bad-image');
    const listing = await submit(s, body(s, { cnicBackPublicId: `bidvault/listings/listing-${s.id}-${crypto.randomUUID()}` }));
    expect(listing.status).toBe(422);
    const production = await submit(s, body(s, { cnicFrontPublicId: `bidvault/kyc/production/kyc-${s.id}-${crypto.randomUUID()}` }));
    expect(production.status).toBe(422);
    expect(await prisma.sellerVerification.count({ where: { userId: s.id } })).toBe(0);
  });

  it('refuses an id that is not an authenticated asset', async () => {
    const s = await enrolFreshSeller();
    vi.mocked(storage.isAuthenticatedAsset).mockResolvedValue(false);
    const res = await submit(s);
    expect(res.status).toBe(422);
    expect(resError(res).error).toBe('Take the photos again.');
  });

  it('refuses image ids already used by any row, and front = back', async () => {
    const s = await enrolFreshSeller();
    const superseded = await seedRow(s, 'SUPERSEDED');
    const approved = await seedRow(s, 'REVERIFY_REQUIRED');
    const reusedOld = await submit(s, body(s, { cnicFrontPublicId: superseded.cnicFrontPublicId }));
    expect(reusedOld.status).toBe(422);
    const reusedCurrent = await submit(s, body(s, { cnicBackPublicId: approved.cnicBackPublicId }));
    expect(reusedCurrent.status).toBe(422);
    const same = imageId(s.id);
    const frontIsBack = await submit(s, body(s, { cnicFrontPublicId: same, cnicBackPublicId: same }));
    expect(frontIsBack.status).toBe(422);
    expect(await prisma.sellerVerification.count({ where: { userId: s.id, status: 'PENDING' } })).toBe(0);
  });
});

describe('one CNIC, one account', () => {
  it('cnic-in-use: another account\'s CNIC is refused without naming it anywhere', async () => {
    const a = await enrolFreshSeller();
    const b = await enrolFreshSeller();
    expect((await submit(a)).status).toBe(201);
    const warn = vi.spyOn(console, 'warn').mockImplementation(() => undefined);
    const error = vi.mocked(console.error);
    b.cnic = a.cnic;
    const res = await submit(b);
    expect(res.status).toBe(409);
    expect(resError(res).code).toBe('cnic-in-use');
    expect(resError(res).error).toBe('This CNIC is already linked to another account. Contact support.');
    const seen = JSON.stringify([res.body, warn.mock.calls, error.mock.calls]);
    expect(seen).not.toContain(a.cnic);
    expect(seen).not.toContain(a.id);
  });

  it('concurrent submissions of one CNIC: one 201, one 409', async () => {
    const a = await enrolFreshSeller();
    const b = await enrolFreshSeller();
    b.cnic = a.cnic;
    const results = await Promise.all([submit(a), submit(b)]);
    expect(results.map((r) => r.status).sort()).toEqual([201, 409]);
    const refused = results.find((r) => r.status === 409)!;
    expect(resError(refused).code).toBe('cnic-in-use');
    expect(JSON.stringify(refused.body)).not.toContain(a.id);
  });

  it('the database refuses the second holder when the code check cannot see the first (uncommitted)', async () => {
    const a = await enrolFreshSeller();
    const b = await enrolFreshSeller();
    b.cnic = a.cnic;
    let release!: () => void;
    const released = new Promise<void>((resolve) => { release = resolve; });
    let written!: () => void;
    const aWritten = new Promise<void>((resolve) => { written = resolve; });

    // A's PENDING row, inserted but not committed: B's code check cannot see it, so B reaches its
    // own insert and waits there on the exclusion constraint until A commits.
    const holder = prisma.$transaction(async (tx) => {
      const bank = await tx.sellerBankAccount.create({
        data: { userId: a.id, bankName: 'Meezan Bank Limited', accountTitle: 'KYC Seller', ibanLast4: '6702' },
      });
      await tx.sellerVerification.create({
        data: {
          userId: a.id, kind: 'FIRST', cnicFingerprint: cnicFingerprint(a.cnic), cnicLast4: a.cnic.slice(-4),
          cnicFrontPublicId: imageId(a.id), cnicBackPublicId: imageId(a.id), bankAccountId: bank.id,
        },
      });
      written();
      await released;
    }, { timeout: 20_000 });

    await aWritten;
    const second = submit(b).then((res) => res);
    await vi.waitFor(async () => {
      const [{ n }] = await prisma.$queryRaw<{ n: number }[]>`
        SELECT count(*)::int AS n FROM pg_stat_activity WHERE datname = current_database() AND wait_event_type = 'Lock'`;
      expect(n).toBeGreaterThan(0);
    }, { timeout: 10_000, interval: 50 });
    release();
    await holder;

    const res = await second;
    expect(res.status).toBe(409);
    expect(resError(res).code).toBe('cnic-in-use');
    expect(await prisma.sellerVerification.count({ where: { userId: b.id } })).toBe(0);
  });

  it('a database failure is logged with its safe Prisma code, never its message', async () => {
    const s = await enrolFreshSeller();
    const errors = vi.spyOn(console, 'error').mockImplementation(() => undefined);
    vi.spyOn(prisma, '$transaction').mockRejectedValueOnce(
      new Prisma.PrismaClientKnownRequestError(`write failed for CNIC ${s.cnic}`, { code: 'P2034', clientVersion: 'test' }),
    );

    expect((await submit(s)).status).toBe(500);
    const logged = JSON.stringify(errors.mock.calls);
    expect(logged).toContain('submitKyc');
    expect(logged).toContain('P2034');
    expect(logged).not.toContain(s.cnic);
  });

  it('a CNIC whose holder\'s rows all ended or were rejected is free again', async () => {
    const a = await enrolFreshSeller();
    const b = await enrolFreshSeller();
    await seedRow(a, 'REJECTED');
    b.cnic = a.cnic;
    expect((await submit(b)).status).toBe(201);
  });
});

describe('field checks', () => {
  it('an IBAN failing its checksum and a malformed CNIC are named by field', async () => {
    const s = await enrolFreshSeller();
    const badIban = await submit(s, body(s, { iban: 'PK36SCBL0000001123456703' }));
    expect(badIban.status).toBe(400);
    expect(resError(badIban).details?.iban).toBeDefined();
    const badCnic = await submit(s, body(s, { cnicNumber: '35202-123456-1' }));
    expect(badCnic.status).toBe(400);
    expect(resError(badCnic).details?.cnicNumber).toBeDefined();
  });

  it('OTHER needs the bank\'s name, and an unknown bank is refused', async () => {
    const s = await enrolFreshSeller();
    const other = await submit(s, body(s, { bankName: 'OTHER' }));
    expect(other.status).toBe(400);
    expect(resError(other).details?.bankNameOther).toBeDefined();
    const unknown = await submit(s, body(s, { bankName: 'Bank of Nowhere' }));
    expect(unknown.status).toBe(400);
    expect(resError(unknown).details?.bankName).toBeDefined();
    const named = await submit(s, body(s, { bankName: 'OTHER', bankNameOther: 'A New Microfinance Bank' }));
    expect(named.status).toBe(201);
  });
});

describe('re-verification', () => {
  it('re-verification accepts the same CNIC typed with dashes', async () => {
    const s = await enrolFreshSeller();
    s.cnic = '3520212345672';
    await seedRow(s, 'REVERIFY_REQUIRED');
    const res = await submit(s, body(s, { cnicNumber: '35202-1234567-2' }));
    expect(res.status).toBe(201);
    const row = await prisma.sellerVerification.findFirstOrThrow({ where: { userId: s.id, status: 'PENDING' } });
    expect(row.kind).toBe('REVERIFY');
    const now = await status(s);
    expect(now.state).toBe('REVERIFY_REQUIRED');
    expect(now.underReview).toBe(true);
    expect(now.reverifyReason).toBe('CNIC_EXPIRED');
  });

  it('a different CNIC is cnic-changed', async () => {
    const s = await enrolFreshSeller();
    await seedRow(s, 'REVERIFY_REQUIRED');
    const res = await submit(s, body(s, { cnicNumber: freshCnic() }));
    expect(res.status).toBe(409);
    expect(resError(res).code).toBe('cnic-changed');
    expect(resError(res).error).toBe('Use the same CNIC as before, or contact support.');
  });

  it('after a rejected re-verification, a different CNIC is still cnic-changed', async () => {
    const s = await enrolFreshSeller();
    await seedRow(s, 'REVERIFY_REQUIRED');
    await seedRow(s, 'REJECTED', 'REVERIFY');
    const changed = await submit(s, body(s, { cnicNumber: freshCnic() }));
    expect(changed.status).toBe(409);
    expect(resError(changed).code).toBe('cnic-changed');
    const same = await submit(s);
    expect(same.status).toBe(201);
    expect((await prisma.sellerVerification.findFirstOrThrow({ where: { userId: s.id, status: 'PENDING' } })).kind).toBe('REVERIFY');
  });
});

describe('appeal', () => {
  it('a paused seller sees the reason and may appeal once at a time with the same CNIC', async () => {
    const s = await enrolFreshSeller();
    await seedRow(s, 'APPROVED');
    await pause(s, 'Buyers report items not as described.');

    const before = await status(s);
    expect(before.paused).toBe(true);
    expect(before.pauseReason).toBe('Buyers report items not as described.');
    expect(before.appealPending).toBe(false);

    const changed = await submit(s, body(s, { cnicNumber: freshCnic() }));
    expect(changed.status).toBe(409);
    expect(resError(changed).code).toBe('cnic-changed');

    const res = await submit(s);
    expect(res.status).toBe(201);
    expect((await prisma.sellerVerification.findFirstOrThrow({ where: { userId: s.id, status: 'PENDING' } })).kind).toBe('APPEAL');
    expect(await prisma.notification.count({ where: { userId: s.id, type: 'SELLER_APPEAL_RECEIVED' } })).toBe(1);
    expect(await prisma.notification.count({ where: { userId: s.id, type: 'SELLER_KYC_SUBMITTED' } })).toBe(0);
    expect((await status(s)).appealPending).toBe(true);

    const again = await submit(s);
    expect(again.status).toBe(409);
    expect(resError(again).code).toBe('kyc-pending');
  });

  it('a seller paused before KYC existed may appeal with any CNIC', async () => {
    const s = await enrolFreshSeller();
    await pause(s, 'Paused before KYC.');
    const res = await submit(s);
    expect(res.status).toBe(201);
    expect((await prisma.sellerVerification.findFirstOrThrow({ where: { userId: s.id } })).kind).toBe('APPEAL');
  });

  it('appeal with a pending bank change: the change is rejected and the appeal is taken', async () => {
    const s = await enrolFreshSeller();
    await seedRow(s, 'APPROVED');
    const change = await prisma.sellerBankAccount.create({
      data: { userId: s.id, status: 'PENDING', bankName: 'Meezan Bank Limited', accountTitle: 'KYC Seller', ibanEncrypted: encryptKyc(IBAN, { field: 'iban', userId: s.id }), ibanLast4: '6702' },
    });
    await pause(s, 'Paused with a bank change waiting.');
    const res = await submit(s);
    expect(res.status).toBe(201);
    const after = await prisma.sellerBankAccount.findUniqueOrThrow({ where: { id: change.id } });
    expect(after.status).toBe('REJECTED');
    expect(after.rejectNote).toBe('Replaced by your new verification');
    expect(after.ibanEncrypted).toBeNull();
  });
});

describe('status', () => {
  it('a freshly enrolled seller has NOT_SUBMITTED and gets the bank list', async () => {
    const s = await enrolFreshSeller();
    const now = await status(s);
    expect(now.state).toBe('NOT_SUBMITTED');
    expect(now.underReview).toBe(false);
    expect(now.banks.length).toBeGreaterThan(1);
    expect(now.banks.at(-1)).toBe('OTHER');
    expect(now.bank).toBeNull();
  });

  it('a rejection shows its reason, and the seller may send again', async () => {
    const s = await enrolFreshSeller();
    await seedRow(s, 'REJECTED');
    const now = await status(s);
    expect(now.state).toBe('REJECTED');
    expect(now.rejectReason).toBe('IMAGE_UNCLEAR');
    expect((await submit(s)).status).toBe(201);
  });
});

describe('upload signature', () => {
  it('signs into the caller\'s own folder, for an enrolled or a paused seller only', async () => {
    const s = await enrolFreshSeller();
    const res = await request(app).post(api('/seller/kyc/upload-signature')).set(auth(s.token)).send({});
    expect(res.status).toBe(200);
    const sig = resData<{ folder: string; publicId: string; type: string }>(res);
    expect(sig.folder).toBe('bidvault/kyc/test');
    expect(sig.type).toBe('authenticated');
    expect(storage.isOwnKycPublicId(`${sig.folder}/${sig.publicId}`, s.id)).toBe(true);

    const buyer = await request(app).post(api('/seller/kyc/upload-signature')).set(auth(w.buyer.token)).send({});
    expect(buyer.status).toBe(403);

    await pause(s, 'Paused but may appeal.');
    const paused = await request(app).post(api('/seller/kyc/upload-signature')).set(auth(s.token)).send({});
    expect(paused.status).toBe(200);
  });
});

describe('limits', () => {
  it('submit rate limit: a request refused as invalid (400) does not use up the five', async () => {
    const s = await enrolFreshSeller();
    for (let i = 0; i < 6; i += 1) {
      expect((await submit(s, body(s, { iban: 'PK36SCBL0000001123456703' }))).status).toBe(400);
    }
    expect((await submit(s)).status).toBe(201);
  });

  it('submit rate limit: the sixth POST /seller/kyc in a day is refused', async () => {
    const s = await enrolFreshSeller();
    for (let i = 0; i < 5; i += 1) {
      expect((await submit(s)).status).not.toBe(429);
    }
    expect((await submit(s)).status).toBe(429);
  });
});

describe('enrolment', () => {
  it('needs no age confirmation and records none; the old terms version is refused', async () => {
    const user = await prisma.user.create({
      data: { name: 'Enrol', email: `enrol-${Date.now()}@example.test`, passwordHash: await hash('test-password-123', 4), role: 'BUYER', isEmailVerified: true },
    });
    const token = signAccessToken({ sub: user.id, role: 'BUYER' });
    const old = await request(app).post(api('/seller/enroll')).set(auth(token))
      .send({ acceptTerms: true, termsVersion: '2026-10', confirmAdult: true, city: 'Lahore', province: 'Punjab' });
    expect(old.status).toBe(409);
    const res = await request(app).post(api('/seller/enroll')).set(auth(token))
      .send({ acceptTerms: true, termsVersion: SELLER_TERMS_VERSION, city: 'Lahore', province: 'Punjab' });
    expect(res.status).toBe(200);
    const after = await prisma.user.findUniqueOrThrow({ where: { id: user.id } });
    expect(after.isSeller).toBe(true);
    expect(after.ageConfirmedAt).toBeNull();
    expect(SELLER_TERMS_VERSION).toBe('2026-12');
  });
});
