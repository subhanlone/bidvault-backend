/**
 * Every documented operation, exercised once against a real database.
 *
 * The point is coverage, not depth: each of the 43 entries in openapi.json gets at least
 * one request that reaches its handler and returns its documented success status. Deep
 * behavioural cases belong in their own files.
 *
 * This is also the substrate the response-contract middleware runs on — once that lands,
 * every request below is checked against its published schema for free, so a route added
 * here is a route whose shape is guarded.
 *
 * A guard at the bottom fails if openapi.json ever documents an operation this file does
 * not touch, so the two cannot drift apart silently.
 */
import { readFileSync } from 'node:fs';
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it } from 'vitest';
import request from 'supertest';
import { resData, resError, type Paginated } from './helpers/api.js';
import { refreshTokenOf } from './helpers/refresh-cookie.js';

const { createApp } = await import('../src/app.js');
const { prisma } = await import('../src/db/prisma.js');
const { redisConnection } = await import('../src/infra/redis.js');
const { seedWorld, PASSWORD } = await import('./helpers/world.js');
const { SELLER_TERMS_VERSION } = await import('../src/config/seller.js');
const { takeViolations, contractSize } = await import('../src/middleware/response-contract.js');
type World = Awaited<ReturnType<typeof seedWorld>>;

const app = createApp();
const api = (path: string) => `/api/v1${path}`;
const auth = (token: string) => ({ Authorization: `Bearer ${token}` } as Record<string, string>);

/** Records which documented operations this file actually reached. */
const covered = new Set<string>();
function hit(method: string, path: string) {
  covered.add(`${method.toUpperCase()} ${path}`);
}

/** `expect.stringContaining` returns `any` (vitest's own asymmetric-matcher type); an
 * explicitly-typed return here gives the cast below a real destination to narrow into. */
function failureContaining(text: string): { success: boolean; error: string } {
  return { success: false, error: expect.stringContaining(text) as string };
}

let w: World;

beforeAll(async () => {
  await prisma.$connect();
});

beforeEach(async () => {
  w = await seedWorld();
});

// The response-contract middleware records any response that does not match the schema
// openapi.json publishes for it. Draining it here turns each of the requests below into a
// schema assertion as well as a status assertion, with no per-test bookkeeping.
afterEach(() => {
  const violations = takeViolations();
  expect(violations, 'the response did not match its published schema').toEqual([]);
});

afterAll(async () => {
  await prisma.$disconnect();
  redisConnection.disconnect();
});

// ---- platform ---------------------------------------------------------------------

describe('platform', () => {
  it('GET /health', async () => {
    hit('get', '/health');
    const res = await request(app).get(api('/health'));
    expect(res.status).toBe(200);
    expect(res.body).toMatchObject({ success: true, data: { status: 'ok' } });
  });

  it('GET /stats', async () => {
    hit('get', '/stats');
    const res = await request(app).get(api('/stats'));
    expect(res.status).toBe(200);
    expect(resData(res)).toHaveProperty('userCount');
  });
});

// ---- auth -------------------------------------------------------------------------

describe('auth', () => {
  it('POST /auth/register', async () => {
    hit('post', '/auth/register');
    const res = await request(app).post(api('/auth/register')).send({
      name: 'Fresh User',
      email: 'fresh@test.local',
      password: 'a-good-password',
      role: 'BUYER',
    });
    expect(res.status).toBe(201);
  });

  it('POST /auth/verify-email', async () => {
    hit('post', '/auth/verify-email');
    // Registration issues the code; read it back rather than guessing.
    await request(app).post(api('/auth/register')).send({
      name: 'Verify Me',
      email: 'verify@test.local',
      password: 'a-good-password',
      role: 'BUYER',
    });
    const user = await prisma.user.findUniqueOrThrow({ where: { email: 'verify@test.local' } });
    const token = await prisma.emailVerificationToken.findFirstOrThrow({
      where: { userId: user.id },
      orderBy: { createdAt: 'desc' },
    });
    const res = await request(app)
      .post(api('/auth/verify-email'))
      .send({ email: 'verify@test.local', otp: token.code });
    expect(res.status).toBe(200);
  });

  it('POST /auth/login', async () => {
    hit('post', '/auth/login');
    const res = await request(app)
      .post(api('/auth/login'))
      .send({ email: w.buyer.email, password: PASSWORD });
    expect(res.status).toBe(200);
    expect(resData(res)).toHaveProperty('accessToken');
  });

  it('POST /auth/refresh', async () => {
    hit('post', '/auth/refresh');
    const login = await request(app)
      .post(api('/auth/login'))
      .send({ email: w.buyer.email, password: PASSWORD });
    const res = await request(app)
      .post(api('/auth/refresh'))
      .send({ refreshToken: refreshTokenOf(login) });
    expect(res.status).toBe(200);
  });

  it('POST /auth/logout', async () => {
    hit('post', '/auth/logout');
    const login = await request(app)
      .post(api('/auth/login'))
      .send({ email: w.buyer.email, password: PASSWORD });
    const res = await request(app)
      .post(api('/auth/logout'))
      .send({ refreshToken: refreshTokenOf(login) });
    expect(res.status).toBe(200);
  });

  it('POST /auth/forgot-password', async () => {
    hit('post', '/auth/forgot-password');
    const res = await request(app).post(api('/auth/forgot-password')).send({ email: w.buyer.email });
    expect(res.status).toBe(200);
  });

  it('POST /auth/verify-reset-otp', async () => {
    hit('post', '/auth/verify-reset-otp');
    await request(app).post(api('/auth/forgot-password')).send({ email: w.buyer.email });
    const code = await prisma.passwordResetToken.findFirstOrThrow({
      where: { userId: w.buyer.id },
      orderBy: { createdAt: 'desc' },
    });
    const res = await request(app)
      .post(api('/auth/verify-reset-otp'))
      .send({ email: w.buyer.email, otp: code.code });
    expect(res.status).toBe(200);
  });

  it('POST /auth/reset-password', async () => {
    hit('post', '/auth/reset-password');
    await request(app).post(api('/auth/forgot-password')).send({ email: w.buyer.email });
    const code = await prisma.passwordResetToken.findFirstOrThrow({
      where: { userId: w.buyer.id },
      orderBy: { createdAt: 'desc' },
    });
    const res = await request(app)
      .post(api('/auth/reset-password'))
      .send({ email: w.buyer.email, otp: code.code, password: 'a-brand-new-password' });
    expect(res.status).toBe(200);
  });

  it('POST /auth/resend-verification', async () => {
    hit('post', '/auth/resend-verification');
    // Must be an *unverified* account, or this takes the neutral exit and never produces
    // the codeExpiresAt branch. The seeded buyer is verified, so register a fresh one.
    await request(app).post(api('/auth/register')).send({
      name: 'Unverified Person',
      email: 'unverified@test.local',
      password: 'a-good-password',
      role: 'BUYER',
    });
    const res = await request(app)
      .post(api('/auth/resend-verification'))
      .send({ email: 'unverified@test.local' });
    expect(res.status).toBe(200);
    expect(resData<{ codeExpiresAt?: string }>(res).codeExpiresAt).toEqual(expect.any(String));
  });

  // Both OTP routes have a neutral early exit that answers without an expiry, so that the
  // response cannot be used to tell whether an account exists. Nothing covered those paths,
  // and OtpIssuedDto declared codeExpiresAt required — so the contract described a response
  // the server never sends. The response-contract middleware caught it; these keep it caught.
  it('POST /auth/forgot-password — unknown address takes the neutral path', async () => {
    const res = await request(app)
      .post(api('/auth/forgot-password'))
      .send({ email: 'nobody-here@test.local' });
    expect(res.status).toBe(200);
    expect(resData<{ codeExpiresAt?: string }>(res).codeExpiresAt).toBeUndefined();
  });

  it('POST /auth/resend-verification — verified account takes the neutral path', async () => {
    // The seeded buyer is already verified, so this is the short-circuit.
    const res = await request(app)
      .post(api('/auth/resend-verification'))
      .send({ email: w.buyer.email });
    expect(res.status).toBe(200);
    // The neutral path carries the same fields as a real resend (registration-enumeration.test.ts),
    // just never a code.
    const data = resData<{ codeExpiresAt?: string; verificationCode?: string }>(res);
    expect(typeof data.codeExpiresAt).toBe('string');
    expect(data.verificationCode).toBeUndefined();
  });

  it('POST /auth/change-password', async () => {
    hit('post', '/auth/change-password');
    const res = await request(app)
      .post(api('/auth/change-password'))
      .set(auth(w.buyer.token))
      .send({ currentPassword: PASSWORD, newPassword: 'another-good-password' });
    expect(res.status).toBe(200);
  });

  it('GET /auth/me', async () => {
    hit('get', '/auth/me');
    const res = await request(app).get(api('/auth/me')).set(auth(w.buyer.token));
    expect(res.status).toBe(200);
    expect(resData<{ user: { email: string } }>(res).user.email).toBe(w.buyer.email);
  });

  it('GET /auth/me/preferences', async () => {
    hit('get', '/auth/me/preferences');
    const res = await request(app).get(api('/auth/me/preferences')).set(auth(w.buyer.token));
    expect(res.status).toBe(200);
  });

  it('PATCH /auth/me/preferences', async () => {
    hit('patch', '/auth/me/preferences');
    const res = await request(app)
      .patch(api('/auth/me/preferences'))
      .set(auth(w.buyer.token))
      .send({ notifyOutbid: false });
    expect(res.status).toBe(200);
  });

  it('POST /auth/delete-account', async () => {
    hit('post', '/auth/delete-account');
    // otherBuyer, not buyer: buyer has a PENDING transaction in this world and would 409. otherBuyer's
    // own purchase is seeded paid-not-shipped, which also refuses deletion, so it is finished first.
    await prisma.auctionTransaction.update({ where: { id: w.otherBuyerTransactionId }, data: { status: 'DELIVERED' } });
    const res = await request(app)
      .post(api('/auth/delete-account'))
      .set(auth(w.otherBuyer.token))
      .send({ password: PASSWORD });
    expect(res.status).toBe(200);
  });
});

// ---- auctions ---------------------------------------------------------------------

describe('auctions', () => {
  it('POST /auctions/{auctionId}/report: made, then already reported, 403 for the own seller', async () => {
    hit('post', '/auctions/{auctionId}/report');
    const send = (token: string) =>
      request(app).post(api(`/auctions/${w.liveAuctionId}/report`)).set(auth(token)).send({ reason: 'COUNTERFEIT' });

    const first = await send(w.buyer.token);
    expect(first.status).toBe(200);
    expect(first.body).toMatchObject({
      success: true,
      data: { alreadyReported: false, report: { auctionId: w.liveAuctionId, status: 'OPEN' } },
    });
    const again = await send(w.buyer.token);
    expect(again.status).toBe(200);
    expect(again.body).toMatchObject({ data: { alreadyReported: true } });
    const own = await send(w.seller.token);
    expect(own.status).toBe(403);
    expect(own.body).toEqual(failureContaining('your own listing'));
  });

  // The deposit's behaviour is in tests/deposit-routes.test.ts and tests/safepay-webhook.test.ts. Safepay
  // is not configured in this file, so these are the answers that never call it.
  it('POST /auctions/{auctionId}/deposit/checkout: 503 while Safepay is not configured', async () => {
    hit('post', '/auctions/{auctionId}/deposit/checkout');
    const { givenDepositAuction } = await import('./helpers/deposit.js');
    const { id } = await givenDepositAuction(w);
    const res = await request(app).post(api(`/auctions/${id}/deposit/checkout`)).set(auth(w.buyer.token));
    expect(res.status).toBe(503);
  });

  it('POST /auctions/{auctionId}/deposit/confirm', async () => {
    hit('post', '/auctions/{auctionId}/deposit/confirm');
    const { givenDepositAuction, givenHeldDeposit } = await import('./helpers/deposit.js');
    const { id } = await givenDepositAuction(w);
    await givenHeldDeposit(id, w.buyer.id);
    const res = await request(app).post(api(`/auctions/${id}/deposit/confirm`)).set(auth(w.buyer.token));
    expect(res.status).toBe(200);
    expect(resData<{ status: string }>(res).status).toBe('HELD');
  });

  it('POST /payments/webhooks/safepay: 404 while Safepay is not configured', async () => {
    hit('post', '/payments/webhooks/safepay');
    const res = await request(app).post(api('/payments/webhooks/safepay')).send({ type: 'payment.succeeded' });
    expect(res.status).toBe(404);
  });

  it('GET /auctions', async () => {
    hit('get', '/auctions');
    const res = await request(app).get(api('/auctions'));
    expect(res.status).toBe(200);
    const page = resData<Paginated<unknown>>(res);
    expect(Array.isArray(page.items)).toBe(true);
    expect(page).toHaveProperty('nextCursor');
  });

  it('GET /auctions — a bad browse parameter answers the 400 ValidationError shape', async () => {
    const res = await request(app).get(api('/auctions')).query({ minPrice: 9_000, maxPrice: 1_000 });
    expect(res.status).toBe(400);
    expect((res.body as { details: Record<string, string[]> }).details).toHaveProperty('minPrice');
  });

  it('GET /sellers/{sellerId}', async () => {
    hit('get', '/sellers/{sellerId}');
    const res = await request(app).get(api(`/sellers/${w.seller.id}`));
    expect(res.status).toBe(200);
    expect(resData<{ id: string }>(res).id).toBe(w.seller.id);
  });

  it('GET /sellers/{sellerId} — someone who is not a seller answers the 404 shape', async () => {
    const res = await request(app).get(api(`/sellers/${w.buyer.id}`));
    expect(res.status).toBe(404);
  });

  it('GET /auctions/facets', async () => {
    hit('get', '/auctions/facets');
    const res = await request(app).get(api('/auctions/facets'));
    expect(res.status).toBe(200);
    expect(resData<{ withBids: number }>(res).withBids).toBeGreaterThanOrEqual(1);
  });

  it('GET /auctions/{auctionId}', async () => {
    hit('get', '/auctions/{auctionId}');
    const res = await request(app).get(api(`/auctions/${w.liveAuctionId}`));
    expect(res.status).toBe(200);
    expect(resData<{ auctionId: string }>(res).auctionId).toBe(w.liveAuctionId);
  });

  it('GET /auctions/{auctionId}/bids', async () => {
    hit('get', '/auctions/{auctionId}/bids');
    const res = await request(app).get(api(`/auctions/${w.liveAuctionId}/bids`)).set(auth(w.buyer.token));
    expect(res.status).toBe(200);
    const page = resData<Paginated<unknown>>(res);
    expect(Array.isArray(page.items)).toBe(true);
    expect(page).toHaveProperty('nextCursor');
  });

  it('POST /auctions/{auctionId}/bids', async () => {
    hit('post', '/auctions/{auctionId}/bids');
    const res = await request(app)
      .post(api(`/auctions/${w.liveAuctionId}/bids`))
      .set(auth(w.buyer.token))
      .send({ amount: 25_000 });
    expect(res.status).toBe(201);
  });

  it('GET /auctions/mine', async () => {
    hit('get', '/auctions/mine');
    const res = await request(app).get(api('/auctions/mine')).set(auth(w.seller.token));
    expect(res.status).toBe(200);
    const page = resData<Paginated<unknown>>(res);
    expect(Array.isArray(page.items)).toBe(true);
    expect(page).toHaveProperty('nextCursor');
  });

  it('GET /auctions/mine/bids', async () => {
    hit('get', '/auctions/mine/bids');
    const res = await request(app).get(api('/auctions/mine/bids')).set(auth(w.buyer.token));
    expect(res.status).toBe(200);
    const page = resData<Paginated<unknown>>(res);
    expect(Array.isArray(page.items)).toBe(true);
    expect(page).toHaveProperty('nextCursor');
  });

  // BV-065: this operation's 400 is validateBody's ValidationErrorBody; the bid-floor
  // rejection below is a business rule the handler checks itself, on the same auction the
  // happy-path test above already bid on (currentBid 21,000, minIncrement 1,000 — 22,000 is
  // the floor). It used to leave the same 400 slot with a body that shape did not describe.
  // The afterEach above turns "no violation recorded" into an assertion for free.
  it('POST /auctions/{auctionId}/bids — below the floor answers 422, not the 400 ValidationError shape', async () => {
    const res = await request(app)
      .post(api(`/auctions/${w.liveAuctionId}/bids`))
      .set(auth(w.buyer.token))
      .send({ amount: 21_500 });
    expect(res.status).toBe(422);
    expect(res.body).toMatchObject(failureContaining('at least PKR'));
  });

  it('POST /auctions/{auctionId}/cancel', async () => {
    hit('post', '/auctions/{auctionId}/cancel');
    // w.liveAuctionId already has a bid (world.ts), and a seller can only cancel a bid-free
    // auction — a fresh one is needed for the happy path this file is scoped to.
    const listing = await prisma.listing.create({
      data: {
        listingCode: 'TEST-CONFORMANCE-CANCEL',
        sellerId: w.seller.id,
        title: 'Bid-Free Conformance Auction',
        category: 'Electronics & Gadgets',
        condition: 'NEW',
        description: 'Created solely to exercise the seller-cancel operation once.',
        startPrice: 5_000,
        minIncrement: 200,
        durationDays: 2,
        status: 'APPROVED',
      },
    });
    const auction = await prisma.auction.create({
      data: {
        listingId: listing.id,
        sellerId: w.seller.id,
        title: listing.title,
        category: listing.category,
        condition: listing.condition,
        description: listing.description,
        startPrice: listing.startPrice,
        minIncrement: listing.minIncrement,
        currentBid: listing.startPrice,
        bidCount: 0,
        status: 'ACTIVE',
        startTime: new Date(),
        endTime: new Date(Date.now() + 2 * 24 * 60 * 60 * 1000),
      },
    });
    const res = await request(app)
      .post(api(`/auctions/${auction.id}/cancel`))
      .set(auth(w.seller.token))
      .send({ reason: 'No longer available.' });
    expect(res.status).toBe(200);
    expect(resData<{ status: string }>(res).status).toBe('CANCELLED');
  });

  it('POST /auctions/{auctionId}/end-now', async () => {
    hit('post', '/auctions/{auctionId}/end-now');
    // w.liveAuctionId has one bid of 21,000 under a 25,000 reserve (world.ts); lower the reserve so
    // the seller may end it. The full behaviour is in tests/end-auction-now.test.ts.
    await prisma.auction.update({ where: { id: w.liveAuctionId }, data: { reservePrice: 20_000 } });
    const res = await request(app)
      .post(api(`/auctions/${w.liveAuctionId}/end-now`))
      .set(auth(w.seller.token))
      .send({ expectedBid: 21_000 });
    expect(res.status).toBe(200);
    expect(resData<{ status: string; sold: boolean }>(res)).toMatchObject({ status: 'CLOSED', sold: true });
  });

  it('PATCH /auctions/{auctionId}/min-increment', async () => {
    hit('patch', '/auctions/{auctionId}/min-increment');
    // The full behaviour (bounds, the final-hour lock) is in tests/live-auction-edits.test.ts.
    const res = await request(app)
      .patch(api(`/auctions/${w.liveAuctionId}/min-increment`))
      .set(auth(w.seller.token))
      .send({ minIncrement: 2_000 });
    expect(res.status).toBe(200);
    expect(resData<{ minIncrement: number }>(res)).toMatchObject({ minIncrement: 2_000 });
  });

  it('PATCH /auctions/{auctionId}/reserve', async () => {
    hit('patch', '/auctions/{auctionId}/reserve');
    // w.liveAuctionId: one bid of 21,000 under a 25,000 reserve, start 20,000 (world.ts).
    const res = await request(app)
      .patch(api(`/auctions/${w.liveAuctionId}/reserve`))
      .set(auth(w.seller.token))
      .send({ reservePrice: 21_000 });
    expect(res.status).toBe(200);
    expect(resData<{ reserveMet: boolean }>(res)).toMatchObject({ reservePrice: 21_000, reserveMet: true });
  });
});

// ---- listings ---------------------------------------------------------------------

describe('listings', () => {
  it('POST /listings', async () => {
    hit('post', '/listings');
    const res = await request(app)
      .post(api('/listings'))
      .set(auth(w.seller.token))
      .send({
        title: 'A Newly Submitted Item',
        category: 'Books & Education',
        condition: 'NEW',
        description: 'Submitted by the conformance suite, long enough to pass validation.',
        startPrice: 3_000,
        minIncrement: 250,
        durationDays: 5,
        // Required by category-attributes.ts for this category.
        attributes: { author: 'A Writer', format: 'Physical' },
      });
    expect(res.status).toBe(201);
  });

  it('GET /listings/limits', async () => {
    hit('get', '/listings/limits');
    const res = await request(app).get(api('/listings/limits')).set(auth(w.seller.token));
    expect(res.status).toBe(200);
    const limits = resData<{ minListingPrice: number; maxBidIncrement: number }>(res);
    expect(Number.isInteger(limits.minListingPrice)).toBe(true);
    expect(Number.isInteger(limits.maxBidIncrement)).toBe(true);
  });

  it('GET /listings/mine', async () => {
    hit('get', '/listings/mine');
    const res = await request(app).get(api('/listings/mine')).set(auth(w.seller.token));
    expect(res.status).toBe(200);
    const page = resData<Paginated<unknown>>(res);
    expect(Array.isArray(page.items)).toBe(true);
    expect(page).toHaveProperty('nextCursor');
  });

  it('GET /listings/pending', async () => {
    hit('get', '/listings/pending');
    const res = await request(app).get(api('/listings/pending')).set(auth(w.admin.token));
    expect(res.status).toBe(200);
    const page = resData<Paginated<unknown>>(res);
    expect(Array.isArray(page.items)).toBe(true);
    expect(page).toHaveProperty('nextCursor');
  });

  it('POST /listings/upload-signature', async () => {
    hit('post', '/listings/upload-signature');
    const res = await request(app)
      .post(api('/listings/upload-signature'))
      .set(auth(w.seller.token));
    expect(res.status).toBe(200);
    expect(resData(res)).toHaveProperty('signature');
  });

  it('POST /listings/{listingId}/approve', async () => {
    hit('post', '/listings/{listingId}/approve');
    const res = await request(app)
      .post(api(`/listings/${w.pendingListingId}/approve`))
      .set(auth(w.admin.token));
    expect(res.status).toBe(200);

    // BV-050: written in the same transaction as the approval itself now, not a best-effort
    // call afterward -- so it exists exactly when the approval that produced it does.
    const entry = await prisma.auditLog.findFirst({
      where: { entityId: w.pendingListingId, action: 'LISTING_APPROVED' },
    });
    expect(entry).not.toBeNull();
    expect(entry?.actorUserId).toBe(w.admin.id);
    expect((entry?.metadata as { auctionId?: string } | null)?.auctionId).toBe(
      resData<{ auctionId: string }>(res).auctionId,
    );
  });

  it('POST /listings/{listingId}/reject', async () => {
    hit('post', '/listings/{listingId}/reject');
    const res = await request(app)
      .post(api(`/listings/${w.pendingListingId}/reject`))
      .set(auth(w.admin.token))
      .send({ reason: 'Does not meet the listing guidelines.' });
    expect(res.status).toBe(200);
  });

  it('POST /listings/approve-all', async () => {
    hit('post', '/listings/approve-all');
    const res = await request(app).post(api('/listings/approve-all')).set(auth(w.admin.token));
    expect(res.status).toBe(200);
  });

  it('PATCH /listings/{listingId}', async () => {
    hit('patch', '/listings/{listingId}');
    const rejected = await prisma.listing.update({
      where: { id: w.pendingListingId },
      data: { status: 'REJECTED', rejectionReason: 'Needs clearer photos.' },
    });
    const res = await request(app)
      .patch(api(`/listings/${rejected.id}`))
      .set(auth(w.seller.token))
      .send({
        title: 'Resubmitted Item',
        category: 'Electronics & Gadgets',
        condition: 'USED',
        description: 'Edited after rejection, resubmitted for another review.',
        startPrice: 12_000,
        minIncrement: 500,
        durationDays: 4,
        attributes: { brand: 'Sony', model: 'A7' },
      });
    expect(res.status).toBe(200);
    expect(resData<{ status: string }>(res).status).toBe('PENDING');
  });

  it('DELETE /listings/{listingId}', async () => {
    hit('delete', '/listings/{listingId}');
    const res = await request(app)
      .delete(api(`/listings/${w.pendingListingId}`))
      .set(auth(w.seller.token));
    expect(res.status).toBe(200);
    expect(resData<{ status: string }>(res).status).toBe('WITHDRAWN');
  });
});

// ---- watchlist --------------------------------------------------------------------

describe('watchlist', () => {
  it('GET /watchlist', async () => {
    hit('get', '/watchlist');
    const res = await request(app).get(api('/watchlist')).set(auth(w.buyer.token));
    expect(res.status).toBe(200);
    expect(resData<Paginated<unknown>>(res).items.length).toBeGreaterThan(0);
  });

  it('POST /watchlist/{auctionId}', async () => {
    hit('post', '/watchlist/{auctionId}');
    const res = await request(app)
      .post(api(`/watchlist/${w.closedAuctionId}`))
      .set(auth(w.buyer.token));
    expect(res.status).toBe(201);
  });

  it('DELETE /watchlist/{auctionId}', async () => {
    hit('delete', '/watchlist/{auctionId}');
    const res = await request(app)
      .delete(api(`/watchlist/${w.liveAuctionId}`))
      .set(auth(w.buyer.token));
    expect(res.status).toBe(200);
  });
});

// ---- payments ---------------------------------------------------------------------

describe('payments', () => {
  it('GET /payments/my-wins', async () => {
    hit('get', '/payments/my-wins');
    const res = await request(app).get(api('/payments/my-wins')).set(auth(w.buyer.token));
    expect(res.status).toBe(200);
    expect(resData<unknown[]>(res).length).toBeGreaterThan(0);
  });

  it('GET /payments/seller-stats', async () => {
    hit('get', '/payments/seller-stats');
    const res = await request(app).get(api('/payments/seller-stats')).set(auth(w.seller.token));
    expect(res.status).toBe(200);
  });

  it('POST /payments/{transactionId}/pay', async () => {
    hit('post', '/payments/{transactionId}/pay');
    const res = await request(app)
      .post(api(`/payments/${w.transactionId}/pay`))
      .set(auth(w.buyer.token))
      .send({ method: 'CARD', cardNumber: '4242424242424242', deliveryAddress: '123 Test Street, Karachi', deliveryPhone: '03001234567' });
    expect(res.status).toBe(200);
    expect(resData<{ status: string }>(res).status).toBe('COMPLETED');
  });

  // Now goes through validateBody like everything else, so a malformed body is a
  // ValidationError, not an ErrorResponse.
  it('POST /payments/{transactionId}/pay — rejects a missing body as a ValidationError', async () => {
    const res = await request(app)
      .post(api(`/payments/${w.transactionId}/pay`))
      .set(auth(w.buyer.token))
      .send({});
    expect(res.status).toBe(400);
    const failure = resError(res);
    expect(failure.error).toBe('Validation error');
    expect(failure.details).toHaveProperty('method');
  });

  // BV-065: the outcome.status branch in the handler can answer 409 for a transaction that
  // is already COMPLETED — a business rule, not a validateBody failure — on the same 400
  // slot ValidationErrorBody had claimed. The afterEach above turns "no violation recorded"
  // into an assertion for free.
  it('POST /payments/{transactionId}/pay — an already-paid transaction answers 409, not 400', async () => {
    await prisma.auctionTransaction.update({
      where: { id: w.transactionId },
      data: { status: 'COMPLETED' },
    });
    const res = await request(app)
      .post(api(`/payments/${w.transactionId}/pay`))
      .set(auth(w.buyer.token))
      .send({ method: 'CARD', cardNumber: '4242424242424242', deliveryAddress: '123 Test Street, Karachi', deliveryPhone: '03001234567' });
    expect(res.status).toBe(409);
    expect(res.body).toMatchObject(failureContaining('already'));
  });

  // Behaviour: tests/sale-payment-routes.test.ts. Safepay is not configured in this file.
  it('POST /payments/{transactionId}/checkout: 503 while Safepay is not configured', async () => {
    hit('post', '/payments/{transactionId}/checkout');
    const res = await request(app).post(api(`/payments/${w.transactionId}/checkout`)).set(auth(w.buyer.token))
      .send({ deliveryAddress: '123 Test Street, Karachi', deliveryPhone: '03001234567' });
    expect(res.status).toBe(503);
  });

  it('POST /payments/{transactionId}/confirm', async () => {
    hit('post', '/payments/{transactionId}/confirm');
    const res = await request(app).post(api(`/payments/${w.transactionId}/confirm`)).set(auth(w.buyer.token));
    expect(res.status).toBe(200);
    expect(resData(res)).toEqual({ transactionId: w.transactionId, payment: 'NONE' });
  });

  it('GET /payments/earnings', async () => {
    hit('get', '/payments/earnings');
    const res = await request(app).get(api('/payments/earnings')).set(auth(w.seller.token));
    expect(res.status).toBe(200);
    expect(resData(res)).toHaveProperty('ledgerBalance');
  });

  it('GET /payments/{transactionId}/invoice', async () => {
    hit('get', '/payments/{transactionId}/invoice');
    const res = await request(app).get(api(`/payments/${w.transactionId}/invoice`)).set(auth(w.buyer.token));
    expect(res.status).toBe(200);
    expect(resData<{ transactionId: string }>(res).transactionId).toBe(w.transactionId);
  });

  it('GET /payments/my-sales', async () => {
    hit('get', '/payments/my-sales');
    const res = await request(app).get(api('/payments/my-sales')).set(auth(w.seller.token));
    expect(res.status).toBe(200);
    expect(
      resData<Paginated<{ transactionId: string }>>(res).items.some(
        (t) => t.transactionId === w.transactionId,
      ),
    ).toBe(true);
  });

  it('PATCH /payments/{transactionId}/ship', async () => {
    hit('patch', '/payments/{transactionId}/ship');
    await prisma.auctionTransaction.update({
      where: { id: w.transactionId },
      data: { status: 'COMPLETED', deliveryAddress: '123 Test Street, Karachi', deliveryPhone: '03001234567' },
    });
    const res = await request(app)
      .patch(api(`/payments/${w.transactionId}/ship`))
      .set(auth(w.seller.token));
    expect(res.status).toBe(200);
    expect(resData<{ status: string }>(res).status).toBe('SHIPPED');
  });

  it('POST /payments/{transactionId}/confirm-receipt', async () => {
    hit('post', '/payments/{transactionId}/confirm-receipt');
    await prisma.auctionTransaction.update({
      where: { id: w.transactionId },
      data: { status: 'SHIPPED', shippedAt: new Date() },
    });
    const res = await request(app)
      .post(api(`/payments/${w.transactionId}/confirm-receipt`))
      .set(auth(w.buyer.token));
    expect(res.status).toBe(200);
    expect(resData<{ status: string }>(res).status).toBe('DELIVERED');
  });

  it('POST /payments/{transactionId}/dispute', async () => {
    hit('post', '/payments/{transactionId}/dispute');
    // A separate transaction (the second seeded buyer's) so this does not collide with the
    // confirm-receipt test's use of w.transactionId — both run against the same fresh world.
    await prisma.auctionTransaction.update({
      where: { id: w.otherBuyerTransactionId },
      data: { status: 'SHIPPED', shippedAt: new Date() },
    });
    const res = await request(app)
      .post(api(`/payments/${w.otherBuyerTransactionId}/dispute`))
      .set(auth(w.otherBuyer.token))
      .send({ reason: 'Item arrived damaged and unusable.' });
    expect(res.status).toBe(200);
    expect(resData<{ status: string }>(res).status).toBe('DISPUTED');
  });

  // FR-02: a paid sale past its ship-by time, the state both routes act on.
  it('POST /payments/{transactionId}/report-not-shipped', async () => {
    hit('post', '/payments/{transactionId}/report-not-shipped');
    await prisma.auctionTransaction.update({
      where: { id: w.transactionId },
      data: {
        status: 'COMPLETED',
        deliveryAddress: '123 Test Street, Karachi',
        deliveryPhone: '03001234567',
        paidAt: new Date(Date.now() - 80 * 60 * 60 * 1000),
        shipByAt: new Date(Date.now() - 8 * 60 * 60 * 1000),
      },
    });
    const res = await request(app)
      .post(api(`/payments/${w.transactionId}/report-not-shipped`))
      .set(auth(w.buyer.token))
      .send({ note: 'Nothing has arrived and there has been no word.' });
    expect(res.status).toBe(200);
    expect(resData<{ transactionId: string }>(res).transactionId).toBe(w.transactionId);
  });

  it('POST /payments/{transactionId}/refund', async () => {
    hit('post', '/payments/{transactionId}/refund');
    await prisma.auctionTransaction.update({
      where: { id: w.transactionId },
      data: {
        status: 'COMPLETED',
        deliveryAddress: '123 Test Street, Karachi',
        deliveryPhone: '03001234567',
        paidAt: new Date(Date.now() - 80 * 60 * 60 * 1000),
        shipByAt: new Date(Date.now() - 8 * 60 * 60 * 1000),
      },
    });
    const res = await request(app)
      .post(api(`/payments/${w.transactionId}/refund`))
      .set(auth(w.seller.token))
      .send({ reason: 'Damaged while packing.' });
    expect(res.status).toBe(200);
    expect(resData<{ status: string }>(res).status).toBe('REFUNDED');
  });

  it('POST /payments/{transactionId}/dispute/response', async () => {
    hit('post', '/payments/{transactionId}/dispute/response');
    await prisma.auctionTransaction.update({ where: { id: w.transactionId }, data: { status: 'DISPUTED' } });
    await prisma.dispute.create({
      data: { transactionId: w.transactionId, raisedByUserId: w.buyer.id, reason: 'Item never arrived.' },
    });
    const res = await request(app)
      .post(api(`/payments/${w.transactionId}/dispute/response`))
      .set(auth(w.seller.token))
      .send({ response: 'Shipped with tracking; the courier marked it delivered.' });
    expect(res.status).toBe(200);
    expect(resData<{ transactionId: string }>(res).transactionId).toBe(w.transactionId);
  });

  it('POST /payments/{transactionId}/offer-next-bidder', async () => {
    hit('post', '/payments/{transactionId}/offer-next-bidder');
    await prisma.bid.create({ data: { auctionId: w.closedAuctionId, buyerId: w.otherBuyer.id, amount: 7_000 } });
    await prisma.auctionTransaction.update({ where: { id: w.transactionId }, data: { status: 'VOIDED' } });
    const res = await request(app)
      .post(api(`/payments/${w.transactionId}/offer-next-bidder`))
      .set(auth(w.seller.token));
    expect(res.status).toBe(200);
    expect(resData<{ status: string }>(res).status).toBe('PENDING');
  });

  it('POST /payments/{transactionId}/relist', async () => {
    hit('post', '/payments/{transactionId}/relist');
    await prisma.auctionTransaction.update({ where: { id: w.transactionId }, data: { status: 'VOIDED' } });
    const res = await request(app)
      .post(api(`/payments/${w.transactionId}/relist`))
      .set(auth(w.seller.token));
    expect(res.status).toBe(200);
    const data = resData(res);
    expect(data).toHaveProperty('listingId');
    expect(data).toHaveProperty('auctionId');
  });
});

// ---- notifications ----------------------------------------------------------------

describe('notifications', () => {
  it('GET /notifications', async () => {
    hit('get', '/notifications');
    const res = await request(app).get(api('/notifications')).set(auth(w.buyer.token));
    expect(res.status).toBe(200);
    expect(resData<unknown[]>(res).length).toBeGreaterThan(0);
  });

  it('POST /notifications/{notificationId}/read', async () => {
    hit('post', '/notifications/{notificationId}/read');
    const res = await request(app)
      .post(api(`/notifications/${w.notificationId}/read`))
      .set(auth(w.buyer.token));
    expect(res.status).toBe(200);
  });

  it('POST /notifications/read-all', async () => {
    hit('post', '/notifications/read-all');
    const res = await request(app).post(api('/notifications/read-all')).set(auth(w.buyer.token));
    expect(res.status).toBe(200);
  });
});

// ---- seller items -----------------------------------------------------------------

describe('seller items', () => {
  it('GET /seller/items', async () => {
    hit('get', '/seller/items');
    // The seeded seller has a live auction, so the live tab is not empty and a real row is validated
    // against the documented SellerItem shape by the response-contract middleware.
    const res = await request(app).get(api('/seller/items?tab=live')).set(auth(w.seller.token));
    expect(res.status).toBe(200);
    const page = resData<Paginated<{ stage: string }>>(res);
    expect(page.items.length).toBeGreaterThan(0);
    expect(page.items.every((i) => i.stage === 'LIVE')).toBe(true);
    expect(page).toHaveProperty('nextCursor');
  });

  it('GET /seller/items/summary', async () => {
    hit('get', '/seller/items/summary');
    const res = await request(app).get(api('/seller/items/summary')).set(auth(w.seller.token));
    expect(res.status).toBe(200);
    expect(resData<{ counts: Record<string, number> }>(res).counts.live).toBe(1);
  });
});

describe('seller account', () => {
  it('POST /seller/limit-request', async () => {
    hit('post', '/seller/limit-request');
    const res = await request(app).post(api('/seller/limit-request')).set(auth(w.seller.token)).send({ note: 'More please.' });
    expect(res.status).toBe(200);
    expect(res.body).toMatchObject({ success: true, data: { alreadyRequested: false } });
  });

  it('POST /seller/enroll', async () => {
    hit('post', '/seller/enroll');
    const res = await request(app).post(api('/seller/enroll')).set(auth(w.buyer.token)).send({
      acceptTerms: true, termsVersion: SELLER_TERMS_VERSION, city: 'Lahore', province: 'Punjab',
    });
    expect(res.status).toBe(200);
    expect(resData<{ user: { isSeller: boolean } }>(res).user.isSeller).toBe(true);
  });
});

describe('seller KYC (behaviour is in tests/kyc-submit.test.ts)', () => {
  it('POST /seller/kyc/upload-signature', async () => {
    hit('post', '/seller/kyc/upload-signature');
    const res = await request(app).post(api('/seller/kyc/upload-signature')).set(auth(w.seller.token)).send({});
    expect(res.status).toBe(200);
    expect(resData<{ type: string }>(res).type).toBe('authenticated');
  });

  it('GET /seller/kyc', async () => {
    hit('get', '/seller/kyc');
    const res = await request(app).get(api('/seller/kyc')).set(auth(w.seller.token));
    expect(res.status).toBe(200);
    expect(resData<{ banks: string[] }>(res).banks.length).toBeGreaterThan(1);
  });

  it('POST /seller/kyc', async () => {
    hit('post', '/seller/kyc');
    // The same id for front and back is refused before any Cloudinary lookup, so this needs no
    // network and still exercises a documented answer of the route.
    const photo = `bidvault/kyc/test/kyc-${w.seller.id}-conformance`;
    const res = await request(app).post(api('/seller/kyc')).set(auth(w.seller.token)).send({
      cnicNumber: '35202-1234567-1', cnicFrontPublicId: photo, cnicBackPublicId: photo,
      bankName: 'Meezan Bank Limited', accountTitle: 'Test Seller', iban: 'PK36SCBL0000001123456702',
    });
    expect(res.status).toBe(422);
    expect(resError(res).code).toBe('bad-image');
  });

  // The admin side (behaviour is in tests/kyc-admin-review.test.ts). A submission is written
  // straight to the database, so nothing here calls Cloudinary: the detail only signs links
  // locally, and the reject case is the already-decided 409, which deletes no photo.
  async function pendingSubmission(): Promise<string> {
    const { givenPendingKyc } = await import('./helpers/kyc.js');
    await givenPendingKyc(w.buyer.id);
    return (await prisma.sellerVerification.findFirstOrThrow({ where: { userId: w.buyer.id, status: 'PENDING' } })).id;
  }

  it('GET /admin/seller-verifications', async () => {
    hit('get', '/admin/seller-verifications');
    const id = await pendingSubmission();
    const res = await request(app).get(api('/admin/seller-verifications')).set(auth(w.admin.token));
    expect(res.status).toBe(200);
    expect(resData<Paginated<{ id: string }>>(res).items.map((i) => i.id)).toEqual([id]);
  });

  it('GET /admin/seller-verifications/{id}', async () => {
    hit('get', '/admin/seller-verifications/{id}');
    const id = await pendingSubmission();
    const res = await request(app).get(api(`/admin/seller-verifications/${id}`)).set(auth(w.admin.token));
    expect(res.status).toBe(200);
    expect(resData<{ status: string }>(res).status).toBe('PENDING');
  });

  it('POST /admin/seller-verifications/{id}/approve', async () => {
    hit('post', '/admin/seller-verifications/{id}/approve');
    const id = await pendingSubmission();
    const res = await request(app).post(api(`/admin/seller-verifications/${id}/approve`)).set(auth(w.admin.token)).send({});
    expect(res.status).toBe(200);
    expect(resData<{ status: string }>(res).status).toBe('APPROVED');
  });

  it('POST /admin/seller-verifications/{id}/reject', async () => {
    hit('post', '/admin/seller-verifications/{id}/reject');
    const id = (await prisma.sellerVerification.findFirstOrThrow({ where: { userId: w.seller.id, status: 'APPROVED' } })).id;
    const res = await request(app)
      .post(api(`/admin/seller-verifications/${id}/reject`))
      .set(auth(w.admin.token))
      .send({ reason: 'IMAGE_UNCLEAR' });
    expect(res.status).toBe(409);
  });

  it('POST /admin/seller-verifications/{id}/request-reverification', async () => {
    hit('post', '/admin/seller-verifications/{id}/request-reverification');
    const id = (await prisma.sellerVerification.findFirstOrThrow({ where: { userId: w.seller.id, status: 'APPROVED' } })).id;
    const res = await request(app)
      .post(api(`/admin/seller-verifications/${id}/request-reverification`))
      .set(auth(w.admin.token))
      .send({ reason: 'CNIC_EXPIRED' });
    expect(res.status).toBe(200);
    expect(resData<{ status: string }>(res).status).toBe('REVERIFY_REQUIRED');
  });

  // Bank account changes (behaviour is in tests/kyc-bank-change.test.ts). The seeded seller has an
  // approved KYC, so it may ask for a change.
  const NEW_PAYOUT_ACCOUNT = { bankName: 'Meezan Bank Limited', accountTitle: 'Test Seller', iban: 'PK48MEZN0002020101234567' };
  async function pendingBankChange(): Promise<string> {
    const res = await request(app).post(api('/seller/bank-account')).set(auth(w.seller.token)).send(NEW_PAYOUT_ACCOUNT);
    expect(res.status).toBe(201);
    return (await prisma.sellerBankAccount.findFirstOrThrow({ where: { userId: w.seller.id, status: 'PENDING' } })).id;
  }

  it('POST /seller/bank-account', async () => {
    hit('post', '/seller/bank-account');
    await pendingBankChange();
  });

  it('GET /admin/seller-bank-accounts', async () => {
    hit('get', '/admin/seller-bank-accounts');
    const id = await pendingBankChange();
    const res = await request(app).get(api('/admin/seller-bank-accounts')).set(auth(w.admin.token));
    expect(res.status).toBe(200);
    expect(resData<Paginated<{ id: string }>>(res).items.map((i) => i.id)).toEqual([id]);
  });

  it('GET /admin/seller-bank-accounts/{id}', async () => {
    hit('get', '/admin/seller-bank-accounts/{id}');
    const id = await pendingBankChange();
    const res = await request(app).get(api(`/admin/seller-bank-accounts/${id}`)).set(auth(w.admin.token));
    expect(res.status).toBe(200);
    expect(resData<{ status: string }>(res).status).toBe('PENDING');
  });

  it('POST /admin/seller-bank-accounts/{id}/approve', async () => {
    hit('post', '/admin/seller-bank-accounts/{id}/approve');
    const id = await pendingBankChange();
    const res = await request(app).post(api(`/admin/seller-bank-accounts/${id}/approve`)).set(auth(w.admin.token)).send({});
    expect(res.status).toBe(200);
    expect(resData<{ status: string }>(res).status).toBe('APPROVED');
  });

  it('POST /admin/seller-bank-accounts/{id}/reject', async () => {
    hit('post', '/admin/seller-bank-accounts/{id}/reject');
    const id = await pendingBankChange();
    const res = await request(app)
      .post(api(`/admin/seller-bank-accounts/${id}/reject`))
      .set(auth(w.admin.token))
      .send({ reason: 'NAME_MISMATCH' });
    expect(res.status).toBe(200);
    expect(resData<{ status: string }>(res).status).toBe('REJECTED');
  });
});

// ---- reviews ----------------------------------------------------------------------

describe('reviews', () => {
  it('POST /reviews', async () => {
    hit('post', '/reviews');
    // BV-047: a review requires DELIVERED (receipt confirmed), not just COMPLETED (paid).
    await prisma.auctionTransaction.update({
      where: { id: w.transactionId },
      data: { status: 'DELIVERED' },
    });
    const res = await request(app)
      .post(api('/reviews'))
      .set(auth(w.buyer.token))
      .send({ transactionId: w.transactionId, stars: 5, comment: 'Smooth transaction.' });
    expect(res.status).toBe(201);
  });

  it('GET /reviews/seller/{sellerId}', async () => {
    hit('get', '/reviews/seller/{sellerId}');
    const res = await request(app).get(api(`/reviews/seller/${w.seller.id}`));
    expect(res.status).toBe(200);
  });

  it('PATCH /reviews/{reviewId} and DELETE /reviews/{reviewId} and POST /reviews/{reviewId}/reply', async () => {
    hit('patch', '/reviews/{reviewId}');
    hit('delete', '/reviews/{reviewId}');
    hit('post', '/reviews/{reviewId}/reply');

    await prisma.auctionTransaction.update({ where: { id: w.transactionId }, data: { status: 'DELIVERED' } });
    const created = await request(app)
      .post(api('/reviews'))
      .set(auth(w.buyer.token))
      .send({ transactionId: w.transactionId, stars: 4, comment: 'Good.' });
    const reviewId = resData<{ reviewId: string }>(created).reviewId;

    const patched = await request(app)
      .patch(api(`/reviews/${reviewId}`))
      .set(auth(w.buyer.token))
      .send({ stars: 5 });
    expect(patched.status).toBe(200);

    const replied = await request(app)
      .post(api(`/reviews/${reviewId}/reply`))
      .set(auth(w.seller.token))
      .send({ reply: 'Thank you!' });
    expect(replied.status).toBe(200);

    const deleted = await request(app).delete(api(`/reviews/${reviewId}`)).set(auth(w.buyer.token));
    expect(deleted.status).toBe(200);
  });
});

// ---- settings ---------------------------------------------------------------------

describe('settings', () => {
  it('GET /settings/public', async () => {
    hit('get', '/settings/public');
    const res = await request(app).get(api('/settings/public'));
    expect(res.status).toBe(200);
    // Exactly what an anonymous visitor needs. The listing limits are sellers' business and live
    // on GET /listings/limits; nothing else may be spread in from the settings row. The seller terms
    // version is what a signed-in non-seller needs before they can enrol, and the three windows
    // (pay, ship by, confirm or dispute) are what the auction page's buying rules quote to anyone
    // considering a bid.
    expect(Object.keys(resData<Record<string, unknown>>(res)).sort()).toEqual([
      'maintenanceMode',
      'paymentDeadlineHours',
      'reviewTimeoutHours',
      'sellerTermsVersion',
      'shipByHours',
      'supportEmail',
    ]);
  });

  it('GET /settings', async () => {
    hit('get', '/settings');
    const res = await request(app).get(api('/settings')).set(auth(w.admin.token));
    expect(res.status).toBe(200);
  });

  it('PUT /settings', async () => {
    hit('put', '/settings');
    const res = await request(app)
      .put(api('/settings'))
      .set(auth(w.admin.token))
      .send({ minListingPrice: 1_500 });
    expect(res.status).toBe(200);
  });
});

// ---- agentic AI -------------------------------------------------------------------

describe('ai', () => {
  it('GET /ai/valuations/{auctionId}: public; the test env has no AI keys, so the feature says it is off', async () => {
    hit('get', '/ai/valuations/{auctionId}');
    const res = await request(app).get(api(`/ai/valuations/${w.liveAuctionId}`));
    expect(res.status).toBe(200);
    expect(res.body).toMatchObject({ success: true, data: { configured: false, status: null, refreshing: false } });
    const missing = await request(app).get(api('/ai/valuations/no-such-auction'));
    expect(missing.status).toBe(404);
  });
});

// ---- admin ------------------------------------------------------------------------

describe('admin', () => {
  it('GET /admin/analytics', async () => {
    hit('get', '/admin/analytics');
    const res = await request(app).get(api('/admin/analytics')).set(auth(w.admin.token));
    expect(res.status).toBe(200);
  });

  it('POST /admin/auctions/{auctionId}/cancel', async () => {
    hit('post', '/admin/auctions/{auctionId}/cancel');
    // Unlike the seller's own cancel route, the admin path works even with bids already on
    // it — w.liveAuctionId (one bid, from world.ts) exercises exactly that.
    const res = await request(app)
      .post(api(`/admin/auctions/${w.liveAuctionId}/cancel`))
      .set(auth(w.admin.token))
      .send({ reason: 'Suspected pricing error.' });
    expect(res.status).toBe(200);
    expect(resData<{ status: string }>(res).status).toBe('CANCELLED');
  });

  // BV-008: the monthly buckets used to be JS Date math over every fetched row -- getFullYear()
  // / getMonth() read in the *server's local* timezone, so a record near a month boundary
  // could land one month off depending on where the process runs. Now it's date_trunc(...
  // AT TIME ZONE 'UTC') in Postgres, which cannot drift with the app server's zone. A fixed
  // relative offset (two months back) rather than a hardcoded date, so this keeps testing
  // something regardless of when it runs.
  it('GET /admin/analytics — buckets revenue and bids by UTC month', async () => {
    const now = new Date();
    const boundary = new Date(Date.UTC(now.getUTCFullYear(), now.getUTCMonth() - 2, 1, 0, 0, 0));
    const monthLabel = boundary.toLocaleString('en-US', { month: 'short', timeZone: 'UTC' });

    await prisma.auctionTransaction.create({
      data: {
        auctionId: w.liveAuctionId,
        winnerId: w.buyer.id,
        sellerId: w.seller.id,
        finalAmount: 77_000,
        status: 'COMPLETED',
        createdAt: boundary,
      },
    });
    await prisma.bid.create({
      data: { auctionId: w.liveAuctionId, buyerId: w.buyer.id, amount: 21_500, createdAt: boundary },
    });

    const res = await request(app).get(api('/admin/analytics')).set(auth(w.admin.token));
    expect(res.status).toBe(200);

    interface RevenueBucket {
      month: string;
      value: number;
      bids: number;
    }
    const bucket = resData<{ monthlyRevenue: RevenueBucket[] }>(res).monthlyRevenue.find(
      (m) => m.month === monthLabel,
    );
    expect(bucket).toBeDefined();
    expect(bucket?.value).toBeGreaterThanOrEqual(77_000);
    expect(bucket?.bids).toBeGreaterThanOrEqual(1);
  });

  it('GET /admin/transactions', async () => {
    hit('get', '/admin/transactions');
    const res = await request(app).get(api('/admin/transactions')).set(auth(w.admin.token));
    expect(res.status).toBe(200);
    expect(
      resData<Array<{ transactionId: string }>>(res).some((tx) => tx.transactionId === w.transactionId),
    ).toBe(true);
  });

  it('GET /admin/reports and PATCH /admin/reports/{reportId}', async () => {
    hit('get', '/admin/reports');
    hit('patch', '/admin/reports/{reportId}');
    const filed = await request(app)
      .post(api(`/auctions/${w.liveAuctionId}/report`))
      .set(auth(w.buyer.token))
      .send({ reason: 'MISLEADING', note: 'The photos are of another model.' });
    const reportId = resData<{ report: { reportId: string } }>(filed).report.reportId;

    const list = await request(app).get(api('/admin/reports')).set(auth(w.admin.token));
    expect(list.status).toBe(200);
    expect(resData<Paginated<{ reportId: string }>>(list).items.map((r) => r.reportId)).toEqual([reportId]);

    const resolved = await request(app)
      .patch(api(`/admin/reports/${reportId}`))
      .set(auth(w.admin.token))
      .send({ status: 'ACTIONED' });
    expect(resolved.status).toBe(200);

    const other = await request(app)
      .patch(api(`/admin/reports/${reportId}`))
      .set(auth(w.admin.token))
      .send({ status: 'DISMISSED' });
    expect(other.status).toBe(409);
    expect(other.body).toEqual(failureContaining('already marked actioned'));
  });

  /** A deposit whose return gave up: the subject of the three routes below. */
  const givenStuckReturn = async () => {
    const { givenDepositAuction, givenHeldDeposit } = await import('./helpers/deposit.js');
    const { depositId, paymentId } = await givenHeldDeposit((await givenDepositAuction(w)).id, w.buyer.id);
    await prisma.auctionDeposit.update({ where: { id: depositId }, data: { status: 'RETURNING' } });
    await prisma.safepayPayment.update({ where: { id: paymentId }, data: { refundStatus: 'NEEDS_ADMIN', refundTries: 6, refundLastError: 'Refused' } });
    return paymentId;
  };

  it('GET /admin/deposit-returns', async () => {
    hit('get', '/admin/deposit-returns');
    const paymentId = await givenStuckReturn();
    const res = await request(app).get(api('/admin/deposit-returns')).set(auth(w.admin.token));
    expect(res.status).toBe(200);
    expect(resData<{ items: Array<{ paymentId: string }> }>(res).items.map((i) => i.paymentId)).toEqual([paymentId]);
  });

  it('POST /admin/deposit-returns/{paymentId}/retry', async () => {
    hit('post', '/admin/deposit-returns/{paymentId}/retry');
    const paymentId = await givenStuckReturn();
    const res = await request(app).post(api(`/admin/deposit-returns/${paymentId}/retry`)).set(auth(w.admin.token));
    expect(res.status).toBe(200);
    expect(resData(res)).toEqual({ paymentId, status: 'PENDING' });
  });

  it('POST /admin/deposit-returns/{paymentId}/mark-done', async () => {
    hit('post', '/admin/deposit-returns/{paymentId}/mark-done');
    const paymentId = await givenStuckReturn();
    const res = await request(app)
      .post(api(`/admin/deposit-returns/${paymentId}/mark-done`))
      .set(auth(w.admin.token))
      .send({ note: 'Refunded in the Safepay dashboard.' });
    expect(res.status).toBe(200);
    expect(resData(res)).toEqual({ paymentId, status: 'DONE' });
  });

  it('GET /admin/transactions/unshipped', async () => {
    hit('get', '/admin/transactions/unshipped');
    await prisma.auctionTransaction.update({
      where: { id: w.transactionId },
      data: {
        status: 'COMPLETED',
        deliveryAddress: '123 Test Street, Karachi',
        deliveryPhone: '03001234567',
        paidAt: new Date(Date.now() - 80 * 60 * 60 * 1000),
        shipByAt: new Date(Date.now() - 8 * 60 * 60 * 1000),
      },
    });
    const res = await request(app).get(api('/admin/transactions/unshipped')).set(auth(w.admin.token));
    expect(res.status).toBe(200);
    expect(
      resData<Array<{ transactionId: string }>>(res).some((tx) => tx.transactionId === w.transactionId),
    ).toBe(true);
  });

  it('POST /admin/transactions/{transactionId}/refund', async () => {
    hit('post', '/admin/transactions/{transactionId}/refund');
    await prisma.auctionTransaction.update({
      where: { id: w.transactionId },
      data: {
        status: 'COMPLETED',
        deliveryAddress: '123 Test Street, Karachi',
        deliveryPhone: '03001234567',
        paidAt: new Date(Date.now() - 80 * 60 * 60 * 1000),
        shipByAt: new Date(Date.now() - 8 * 60 * 60 * 1000),
      },
    });
    const res = await request(app)
      .post(api(`/admin/transactions/${w.transactionId}/refund`))
      .set(auth(w.admin.token))
      .send({ reason: 'Seller unreachable for a week.' });
    expect(res.status).toBe(200);
    expect(resData<{ status: string }>(res).status).toBe('REFUNDED');
  });

  it('POST /admin/transactions/{transactionId}/void', async () => {
    hit('post', '/admin/transactions/{transactionId}/void');
    const res = await request(app)
      .post(api(`/admin/transactions/${w.transactionId}/void`))
      .set(auth(w.admin.token))
      .send({ reason: 'Buyer unreachable after repeated attempts.' });
    expect(res.status).toBe(200);
    expect(resData<{ status: string }>(res).status).toBe('VOIDED');

    const row = await prisma.auctionTransaction.findUniqueOrThrow({ where: { id: w.transactionId } });
    expect(row.status).toBe('VOIDED');

    // Restore PENDING so later tests in this file that depend on w.transactionId are unaffected.
    await prisma.auctionTransaction.update({ where: { id: w.transactionId }, data: { status: 'PENDING' } });
  });

  it('GET /admin/disputes', async () => {
    hit('get', '/admin/disputes');
    await prisma.auctionTransaction.update({ where: { id: w.transactionId }, data: { status: 'DISPUTED' } });
    await prisma.dispute.create({
      data: { transactionId: w.transactionId, raisedByUserId: w.buyer.id, reason: 'Item never arrived.' },
    });
    const res = await request(app).get(api('/admin/disputes')).set(auth(w.admin.token));
    expect(res.status).toBe(200);
    expect(
      resData<Array<{ transactionId: string }>>(res).some((d) => d.transactionId === w.transactionId),
    ).toBe(true);
  });

  it('POST /admin/disputes/{disputeId}/resolve', async () => {
    hit('post', '/admin/disputes/{disputeId}/resolve');
    await prisma.auctionTransaction.update({ where: { id: w.transactionId }, data: { status: 'DISPUTED' } });
    const dispute = await prisma.dispute.create({
      data: { transactionId: w.transactionId, raisedByUserId: w.buyer.id, reason: 'Item never arrived.' },
    });
    const res = await request(app)
      .post(api(`/admin/disputes/${dispute.id}/resolve`))
      .set(auth(w.admin.token))
      .send({ resolution: 'RELEASE', note: 'Seller provided proof of delivery.' });
    expect(res.status).toBe(200);
    expect(resData<{ resolution: string }>(res).resolution).toBe('RELEASE');
  });

  it('GET /admin/users', async () => {
    hit('get', '/admin/users');
    const res = await request(app)
      .get(api(`/admin/users?search=${encodeURIComponent(w.otherSeller.email)}`))
      .set(auth(w.admin.token));
    expect(res.status).toBe(200);
    expect(
      resData<Paginated<{ userId: string }>>(res).items.some((u) => u.userId === w.otherSeller.id),
    ).toBe(true);
  });

  it('POST /admin/users/{userId}/anonymize', async () => {
    hit('post', '/admin/users/{userId}/anonymize');
    // otherSeller's sale is seeded paid-not-shipped and they have a listing in review; deletion is
    // refused until both are finished.
    await prisma.auctionTransaction.update({ where: { id: w.otherBuyerTransactionId }, data: { status: 'DELIVERED' } });
    await prisma.listing.delete({ where: { id: w.otherSellerListingId } });
    const res = await request(app)
      .post(api(`/admin/users/${w.otherSeller.id}/anonymize`))
      .set(auth(w.admin.token))
      .send({ reason: 'Requested via support ticket.' });
    expect(res.status).toBe(200);
    expect(resData<{ status: string }>(res).status).toBe('ANONYMIZED');
  });

  it('POST revoke-seller, restore-seller and PUT seller-limit (B5 PR 3b)', async () => {
    hit('post', '/admin/users/{userId}/revoke-seller');
    hit('post', '/admin/users/{userId}/restore-seller');
    hit('put', '/admin/users/{userId}/seller-limit');

    const revoked = await request(app)
      .post(api(`/admin/users/${w.otherSeller.id}/revoke-seller`))
      .set(auth(w.admin.token))
      .send({ reason: 'Items not as described.' });
    expect(revoked.status).toBe(200);
    expect(revoked.body).toMatchObject({ success: true, data: { sellerStatus: 'REVOKED' } });
    const again = await request(app)
      .post(api(`/admin/users/${w.otherSeller.id}/revoke-seller`))
      .set(auth(w.admin.token))
      .send({ reason: 'Items not as described.' });
    expect(again.status).toBe(409);
    expect(again.body).toEqual(failureContaining('already paused'));

    const restored = await request(app).post(api(`/admin/users/${w.otherSeller.id}/restore-seller`)).set(auth(w.admin.token));
    expect(restored.status).toBe(200);
    expect(restored.body).toMatchObject({ success: true, data: { sellerStatus: 'ACTIVE' } });

    const limited = await request(app)
      .put(api(`/admin/users/${w.otherSeller.id}/seller-limit`))
      .set(auth(w.admin.token))
      .send({ items: 20, value: null });
    expect(limited.status).toBe(200);
    expect(limited.body).toMatchObject({ success: true, data: { items: 20, value: null } });
  });

  it('POST /admin/users/{userId}/suspend and .../reinstate', async () => {
    hit('post', '/admin/users/{userId}/suspend');
    hit('post', '/admin/users/{userId}/reinstate');

    const suspended = await request(app)
      .post(api(`/admin/users/${w.otherBuyer.id}/suspend`))
      .set(auth(w.admin.token))
      .send({ reason: 'Conformance check.' });
    expect(suspended.status).toBe(200);

    const reinstated = await request(app)
      .post(api(`/admin/users/${w.otherBuyer.id}/reinstate`))
      .set(auth(w.admin.token));
    expect(reinstated.status).toBe(200);
  });

  it('POST /admin/listings/{listingId}/takedown', async () => {
    hit('post', '/admin/listings/{listingId}/takedown');
    const listingId = (await prisma.auction.findUniqueOrThrow({ where: { id: w.liveAuctionId } })).listingId;
    const res = await request(app)
      .post(api(`/admin/listings/${listingId}/takedown`))
      .set(auth(w.admin.token))
      .send({ reason: 'Conformance check.' });
    expect(res.status).toBe(200);
    expect(resData<{ status: string }>(res).status).toBe('REMOVED');
  });
});

// ---- the guard --------------------------------------------------------------------

describe('coverage', () => {
  it('touches every operation documented in openapi.json', () => {
    const spec = JSON.parse(
      readFileSync(new URL('../openapi.json', import.meta.url), 'utf8'),
    ) as { paths: Record<string, Record<string, unknown>> };

    const documented: string[] = [];
    for (const [path, ops] of Object.entries(spec.paths)) {
      for (const method of Object.keys(ops)) {
        if (['get', 'post', 'put', 'patch', 'delete'].includes(method)) {
          documented.push(`${method.toUpperCase()} ${path}`);
        }
      }
    }

    const missing = documented.filter((op) => !covered.has(op)).sort();
    expect(
      missing,
      `openapi.json documents ${documented.length} operations; these have no test here:\n` +
        missing.map((m) => `  ${m}`).join('\n'),
    ).toEqual([]);
    expect(covered.size).toBe(documented.length);

    // The middleware builds its own lookup from the same document. If that ever knows about
    // fewer operations than the spec has, some route is being served unchecked.
    expect(contractSize).toBe(documented.length);
  });
});
