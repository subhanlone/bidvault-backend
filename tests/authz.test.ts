/**
 * Who is allowed to call what — the control the whole product rests on, and the one nothing
 * tested.
 *
 * routes.conformance.test.ts calls every operation once, always with a valid token for the
 * correct role, and asserts the success shape. It contains no 401 and no 403. So every
 * ownership check in this codebase was a single line that a refactor could delete with a
 * green build: the `userId` in the where clause at notifications.routes.ts:34, the
 * `tx.winnerId !== winnerId` at payments.routes.ts:84, the role arrays in requireAuth.
 *
 * Three questions per secured operation:
 *
 *   1. No token            -> 401.
 *   2. Valid token, wrong role -> 403.
 *   3. Right role, someone else's row -> refused, and their data never leaks into a list.
 *
 * (3) is why seedWorld carries a second buyer and a second seller. With one user per role
 * the owner-scoped routes pass trivially, because the only row belongs to the caller.
 *
 * The guard at the bottom fails if openapi.json ever marks an operation as secured that this
 * file does not cover, so the gap cannot quietly reopen.
 */
import { readFileSync } from 'node:fs';
import { afterAll, beforeAll, beforeEach, describe, expect, it } from 'vitest';
import request from 'supertest';
import { resData, type Paginated } from './helpers/api.js';

const { createApp } = await import('../src/app.js');
const { prisma } = await import('../src/db/prisma.js');
const { redisConnection } = await import('../src/infra/redis.js');
const { seedWorld } = await import('./helpers/world.js');
const { SELLER_TERMS_VERSION } = await import('../src/config/seller.js');

type World = Awaited<ReturnType<typeof seedWorld>>;
type Role = 'BUYER' | 'SELLER' | 'ADMIN';
type Method = 'get' | 'post' | 'put' | 'patch' | 'delete';

const app = createApp();
const api = (path: string) => `/api/v1${path}`;
const bearer = (token: string) => ({ Authorization: `Bearer ${token}` });

let w: World;

beforeAll(async () => {
  await prisma.$connect();
});
beforeEach(async () => {
  w = await seedWorld();
});
afterAll(async () => {
  await prisma.$disconnect();
  redisConnection.disconnect();
});

/** One secured operation, as the contract keys it, plus who may call it. */
interface Op {
  method: Method;
  /** The OpenAPI path template, so the drift guard can match it. */
  contractPath: string;
  /** The concrete URL to call, built from the seeded world. */
  url: (w: World) => string;
  allow: Role[];
  body?: (w: World) => object;
}

const OPERATIONS: Op[] = [
  // ---- auth: any authenticated role ----------------------------------------------------
  { method: 'post', contractPath: '/auth/change-password', url: () => '/auth/change-password',
    allow: ['BUYER', 'SELLER', 'ADMIN'],
    body: () => ({ currentPassword: 'test-password-123', newPassword: 'a-new-password-123' }) },
  { method: 'get', contractPath: '/auth/me', url: () => '/auth/me', allow: ['BUYER', 'SELLER', 'ADMIN'] },
  { method: 'get', contractPath: '/auth/me/preferences', url: () => '/auth/me/preferences', allow: ['BUYER', 'SELLER', 'ADMIN'] },
  { method: 'patch', contractPath: '/auth/me/preferences', url: () => '/auth/me/preferences',
    allow: ['BUYER', 'SELLER', 'ADMIN'], body: () => ({ notifyOutbid: false }) },
  // Every role is allowed, so this table only ever exercises the no-token/wrong-role checks
  // below, never a real deletion — see tests/account-deletion.test.ts for the guard and the
  // anonymize behaviour itself.
  { method: 'post', contractPath: '/auth/delete-account', url: () => '/auth/delete-account',
    allow: ['BUYER', 'SELLER', 'ADMIN'], body: () => ({ password: 'test-password-123' }) },

  // ---- auctions -------------------------------------------------------------------------
  { method: 'get', contractPath: '/auctions/mine', url: () => '/auctions/mine', allow: ['BUYER', 'SELLER'] },
  { method: 'get', contractPath: '/auctions/mine/bids', url: () => '/auctions/mine/bids', allow: ['BUYER', 'SELLER'] },
  // D10: the list of bids is for signed-in members; the admin auction monitor reads it too.
  { method: 'get', contractPath: '/auctions/{auctionId}/bids',
    url: (w) => `/auctions/${w.liveAuctionId}/bids`, allow: ['BUYER', 'SELLER', 'ADMIN'] },
  { method: 'post', contractPath: '/auctions/{auctionId}/bids',
    url: (w) => `/auctions/${w.liveAuctionId}/bids`, allow: ['BUYER', 'SELLER'], body: () => ({ amount: 30_000 }) },
  { method: 'post', contractPath: '/auctions/{auctionId}/deposit/checkout',
    url: (w) => `/auctions/${w.liveAuctionId}/deposit/checkout`, allow: ['BUYER', 'SELLER'] },
  { method: 'post', contractPath: '/auctions/{auctionId}/deposit/confirm',
    url: (w) => `/auctions/${w.liveAuctionId}/deposit/confirm`, allow: ['BUYER', 'SELLER'] },
  // Phase 6 (B4): w.liveAuctionId already has a bid, so the 403/401 checks below (which never
  // reach the has-bids business rule) are what this table needs — the bid-free happy path and
  // the ownership check both live in tests/auction-cancellation.test.ts instead.
  // G5: otherSeller's ended auction, so neither the buyer nor the seller probe is its own seller.
  { method: 'post', contractPath: '/auctions/{auctionId}/report',
    url: (w) => `/auctions/${w.otherBuyerWatchedAuctionId}/report`, allow: ['BUYER', 'SELLER'],
    body: () => ({ reason: 'OTHER' }) },
  { method: 'post', contractPath: '/auctions/{auctionId}/cancel',
    url: (w) => `/auctions/${w.liveAuctionId}/cancel`, allow: ['BUYER', 'SELLER'],
    body: () => ({ reason: 'Authz probe' }) },
  // Role gate only, like cancel: the ownership, reserve and expectedBid checks are in
  // tests/end-auction-now.test.ts.
  { method: 'post', contractPath: '/auctions/{auctionId}/end-now',
    url: (w) => `/auctions/${w.liveAuctionId}/end-now`, allow: ['BUYER', 'SELLER'],
    body: () => ({ expectedBid: 21_000 }) },
  // 2026-11-28 live edits. Role gate only, like end-now: ownership, the final-hour lock and the
  // reserve rules are in tests/live-auction-edits.test.ts.
  { method: 'patch', contractPath: '/auctions/{auctionId}/min-increment',
    url: (w) => `/auctions/${w.liveAuctionId}/min-increment`, allow: ['BUYER', 'SELLER'],
    body: () => ({ minIncrement: 2_000 }) },
  { method: 'patch', contractPath: '/auctions/{auctionId}/reserve',
    url: (w) => `/auctions/${w.liveAuctionId}/reserve`, allow: ['BUYER', 'SELLER'],
    body: () => ({ reservePrice: 22_000 }) },

  // ---- listings -------------------------------------------------------------------------
  { method: 'post', contractPath: '/listings/upload-signature', url: () => '/listings/upload-signature', allow: ['SELLER'] },
  { method: 'post', contractPath: '/listings', url: () => '/listings', allow: ['SELLER'],
    body: () => ({
      title: 'Authz probe listing', category: 'Electronics & Gadgets', condition: 'NEW',
      description: 'Submitted by the authorization suite to check the role gate.',
      startPrice: 15_000, minIncrement: 500, durationDays: 3,
      attributes: { brand: 'Probe', model: 'X1' },
    }) },
  { method: 'get', contractPath: '/listings/limits', url: () => '/listings/limits', allow: ['SELLER'] },
  { method: 'get', contractPath: '/listings/mine', url: () => '/listings/mine', allow: ['BUYER', 'SELLER'] },
  { method: 'get', contractPath: '/listings/pending', url: () => '/listings/pending', allow: ['ADMIN'] },
  { method: 'post', contractPath: '/listings/{listingId}/approve',
    url: (w) => `/listings/${w.pendingListingId}/approve`, allow: ['ADMIN'] },
  { method: 'post', contractPath: '/listings/approve-all', url: () => '/listings/approve-all', allow: ['ADMIN'] },
  { method: 'post', contractPath: '/listings/{listingId}/reject',
    url: (w) => `/listings/${w.pendingListingId}/reject`, allow: ['ADMIN'], body: () => ({ reason: 'Authz probe' }) },
  // Phase 6 (A2/B4): w.pendingListingId is PENDING, not REJECTED, so the PATCH's happy path
  // never fires here either — same reasoning as the auction-cancel entry above; the real
  // behaviour is in tests/listing-lifecycle.test.ts.
  { method: 'patch', contractPath: '/listings/{listingId}',
    url: (w) => `/listings/${w.pendingListingId}`, allow: ['SELLER'],
    body: () => ({
      title: 'Authz probe resubmit', category: 'Electronics & Gadgets', condition: 'NEW',
      description: 'Submitted by the authorization suite to check the role gate.',
      startPrice: 15_000, minIncrement: 500, durationDays: 3,
      attributes: { brand: 'Probe', model: 'X1' },
    }) },
  { method: 'delete', contractPath: '/listings/{listingId}',
    url: (w) => `/listings/${w.pendingListingId}`, allow: ['BUYER', 'SELLER'] },

  // ---- watchlist ------------------------------------------------------------------------
  { method: 'get', contractPath: '/watchlist', url: () => '/watchlist', allow: ['BUYER', 'SELLER', 'ADMIN'] },
  { method: 'post', contractPath: '/watchlist/{auctionId}',
    url: (w) => `/watchlist/${w.closedAuctionId}`, allow: ['BUYER', 'SELLER', 'ADMIN'] },
  { method: 'delete', contractPath: '/watchlist/{auctionId}',
    url: (w) => `/watchlist/${w.liveAuctionId}`, allow: ['BUYER', 'SELLER', 'ADMIN'] },

  // ---- payments -------------------------------------------------------------------------
  { method: 'get', contractPath: '/payments/my-wins', url: () => '/payments/my-wins', allow: ['BUYER', 'SELLER'] },
  { method: 'get', contractPath: '/payments/seller-stats', url: () => '/payments/seller-stats', allow: ['BUYER', 'SELLER'] },
  { method: 'get', contractPath: '/payments/my-sales', url: () => '/payments/my-sales', allow: ['BUYER', 'SELLER'] },
  { method: 'get', contractPath: '/payments/earnings', url: () => '/payments/earnings', allow: ['BUYER', 'SELLER'] },
  { method: 'get', contractPath: '/payments/{transactionId}/invoice',
    url: (w) => `/payments/${w.transactionId}/invoice`, allow: ['BUYER', 'SELLER', 'ADMIN'] },
  { method: 'post', contractPath: '/payments/{transactionId}/pay',
    url: (w) => `/payments/${w.transactionId}/pay`, allow: ['BUYER', 'SELLER'],
    body: () => ({ method: 'CARD', cardNumber: '4242424242424242', deliveryAddress: '123 Test Street, Karachi', deliveryPhone: '03001234567' }) },
  { method: 'post', contractPath: '/payments/{transactionId}/checkout',
    url: (w) => `/payments/${w.transactionId}/checkout`, allow: ['BUYER', 'SELLER'],
    body: () => ({ deliveryAddress: '123 Test Street, Karachi', deliveryPhone: '03001234567' }) },
  { method: 'post', contractPath: '/payments/{transactionId}/confirm',
    url: (w) => `/payments/${w.transactionId}/confirm`, allow: ['BUYER', 'SELLER'] },
  { method: 'patch', contractPath: '/payments/{transactionId}/ship',
    url: (w) => `/payments/${w.transactionId}/ship`, allow: ['BUYER', 'SELLER'] },
  { method: 'post', contractPath: '/payments/{transactionId}/confirm-receipt',
    url: (w) => `/payments/${w.transactionId}/confirm-receipt`, allow: ['BUYER', 'SELLER'] },
  { method: 'post', contractPath: '/payments/{transactionId}/dispute',
    url: (w) => `/payments/${w.transactionId}/dispute`, allow: ['BUYER', 'SELLER'],
    body: () => ({ reason: 'Authz probe dispute reason.' }) },
  // FR-02: w.transactionId is PENDING (unpaid), so both end at 409 here; the success paths, the
  // ownership checks and the deadline are in tests/paid-sale-exit.test.ts.
  { method: 'post', contractPath: '/payments/{transactionId}/report-not-shipped',
    url: (w) => `/payments/${w.transactionId}/report-not-shipped`, allow: ['BUYER', 'SELLER'],
    body: () => ({ note: 'Authz probe' }) },
  { method: 'post', contractPath: '/payments/{transactionId}/refund',
    url: (w) => `/payments/${w.transactionId}/refund`, allow: ['BUYER', 'SELLER'],
    body: () => ({ reason: 'Authz probe' }) },
  // w.transactionId has no dispute, so the seller's own call ends at 409 here; the success path,
  // the ownership check and the one-response rule are in tests/dispute-response.test.ts.
  { method: 'post', contractPath: '/payments/{transactionId}/dispute/response',
    url: (w) => `/payments/${w.transactionId}/dispute/response`, allow: ['BUYER', 'SELLER'],
    body: () => ({ response: 'Authz probe dispute response.' }) },
  // Phase 6 (A5): w.transactionId is PENDING, not VOIDED, so neither route's happy path fires
  // here — see tests/payment-deadline-recovery.test.ts for that and the ownership check.
  { method: 'post', contractPath: '/payments/{transactionId}/offer-next-bidder',
    url: (w) => `/payments/${w.transactionId}/offer-next-bidder`, allow: ['BUYER', 'SELLER'] },
  { method: 'post', contractPath: '/payments/{transactionId}/relist',
    url: (w) => `/payments/${w.transactionId}/relist`, allow: ['BUYER', 'SELLER'] },

  // ---- admin ----------------------------------------------------------------------------
  { method: 'get', contractPath: '/admin/analytics', url: () => '/admin/analytics', allow: ['ADMIN'] },
  { method: 'post', contractPath: '/admin/auctions/{auctionId}/cancel',
    url: (w) => `/admin/auctions/${w.liveAuctionId}/cancel`, allow: ['ADMIN'],
    body: () => ({ reason: 'Authz probe' }) },
  { method: 'get', contractPath: '/admin/transactions', url: () => '/admin/transactions', allow: ['ADMIN'] },
  { method: 'get', contractPath: '/admin/transactions/unshipped', url: () => '/admin/transactions/unshipped', allow: ['ADMIN'] },
  { method: 'get', contractPath: '/admin/deposit-returns', url: () => '/admin/deposit-returns', allow: ['ADMIN'] },
  { method: 'post', contractPath: '/admin/deposit-returns/{paymentId}/retry',
    url: () => '/admin/deposit-returns/placeholder-payment-id/retry', allow: ['ADMIN'] },
  { method: 'post', contractPath: '/admin/deposit-returns/{paymentId}/mark-done',
    url: () => '/admin/deposit-returns/placeholder-payment-id/mark-done', allow: ['ADMIN'],
    body: () => ({ note: 'Authz probe' }) },
  { method: 'get', contractPath: '/admin/reports', url: () => '/admin/reports', allow: ['ADMIN'] },
  { method: 'patch', contractPath: '/admin/reports/{reportId}', url: () => '/admin/reports/placeholder-report-id',
    allow: ['ADMIN'], body: () => ({ status: 'DISMISSED' }) },
  { method: 'post', contractPath: '/admin/transactions/{transactionId}/refund',
    url: (w) => `/admin/transactions/${w.transactionId}/refund`, allow: ['ADMIN'],
    body: () => ({ reason: 'Authz probe' }) },
  { method: 'post', contractPath: '/admin/transactions/{transactionId}/void',
    url: (w) => `/admin/transactions/${w.transactionId}/void`, allow: ['ADMIN'],
    body: () => ({ reason: 'Buyer unreachable after repeated attempts.' }) },
  { method: 'get', contractPath: '/admin/disputes', url: () => '/admin/disputes', allow: ['ADMIN'] },
  { method: 'post', contractPath: '/admin/disputes/{disputeId}/resolve',
    url: () => '/admin/disputes/placeholder-dispute-id/resolve', allow: ['ADMIN'],
    body: () => ({ resolution: 'RELEASE', note: 'Authz probe' }) },
  { method: 'get', contractPath: '/admin/users', url: () => '/admin/users?search=test', allow: ['ADMIN'] },
  { method: 'post', contractPath: '/admin/users/{userId}/anonymize',
    url: (w) => `/admin/users/${w.otherBuyer.id}/anonymize`, allow: ['ADMIN'],
    body: () => ({ reason: 'Authz probe' }) },
  // Phase 7 (C2): never actually executed as ADMIN in this table (only the 401/403 checks run
  // here), so reusing otherBuyer.id above is safe -- see tests/account-suspension.test.ts for
  // the real behaviour and the self-suspend/already-suspended guards.
  { method: 'post', contractPath: '/admin/users/{userId}/suspend',
    url: (w) => `/admin/users/${w.otherBuyer.id}/suspend`, allow: ['ADMIN'],
    body: () => ({ reason: 'Authz probe' }) },
  { method: 'post', contractPath: '/admin/users/{userId}/reinstate',
    url: (w) => `/admin/users/${w.otherBuyer.id}/reinstate`, allow: ['ADMIN'] },
  // B5 PR 3b.
  { method: 'post', contractPath: '/admin/users/{userId}/revoke-seller',
    url: (w) => `/admin/users/${w.otherSeller.id}/revoke-seller`, allow: ['ADMIN'],
    body: () => ({ reason: 'Authz probe' }) },
  { method: 'post', contractPath: '/admin/users/{userId}/restore-seller',
    url: (w) => `/admin/users/${w.otherSeller.id}/restore-seller`, allow: ['ADMIN'] },
  { method: 'put', contractPath: '/admin/users/{userId}/seller-limit',
    url: (w) => `/admin/users/${w.otherSeller.id}/seller-limit`, allow: ['ADMIN'],
    body: () => ({ items: 20, value: null }) },
  // Phase 7 (C3): w.pendingListingId is PENDING, not APPROVED, so the happy path never fires
  // here either -- see tests/listing-takedown.test.ts.
  { method: 'post', contractPath: '/admin/listings/{listingId}/takedown',
    url: (w) => `/admin/listings/${w.pendingListingId}/takedown`, allow: ['ADMIN'],
    body: () => ({ reason: 'Authz probe' }) },

  // ---- notifications --------------------------------------------------------------------
  { method: 'get', contractPath: '/notifications', url: () => '/notifications', allow: ['BUYER', 'SELLER', 'ADMIN'] },
  // Any authenticated role may call this; it is scoped by ownership, not by role. A caller
  // who does not own the notification gets 404 rather than 403 — deliberately, since a 403
  // would confirm the id exists. The cross-tenant block below is what covers that.
  { method: 'post', contractPath: '/notifications/{notificationId}/read',
    url: (w) => `/notifications/${w.notificationId}/read`, allow: ['BUYER', 'SELLER', 'ADMIN'] },
  { method: 'post', contractPath: '/notifications/read-all', url: () => '/notifications/read-all',
    allow: ['BUYER', 'SELLER', 'ADMIN'] },

  // ---- reviews ---------------------------------------------------------------------------
  { method: 'post', contractPath: '/reviews', url: () => '/reviews', allow: ['BUYER', 'SELLER'],
    body: (w) => ({ transactionId: w.transactionId, stars: 5 }) },
  // Phase 7 (C6): no seeded review exists, so a nonexistent id is used -- same pattern as the
  // disputes placeholder above. Never reached past the role gate in this table; the real
  // ownership/window/one-reply checks live in tests/review-lifecycle.test.ts.
  { method: 'patch', contractPath: '/reviews/{reviewId}', url: () => '/reviews/placeholder-review-id',
    allow: ['BUYER', 'SELLER'], body: () => ({ stars: 4 }) },
  { method: 'delete', contractPath: '/reviews/{reviewId}', url: () => '/reviews/placeholder-review-id',
    allow: ['BUYER', 'SELLER'] },
  { method: 'post', contractPath: '/reviews/{reviewId}/reply', url: () => '/reviews/placeholder-review-id/reply',
    allow: ['BUYER', 'SELLER'], body: () => ({ reply: 'Authz probe' }) },

  // ---- seller items (read model; ownership scoping and ordering are in tests/seller-items.test.ts) --
  { method: 'get', contractPath: '/seller/items', url: () => '/seller/items?tab=live', allow: ['BUYER', 'SELLER'] },
  { method: 'get', contractPath: '/seller/items/summary', url: () => '/seller/items/summary', allow: ['BUYER', 'SELLER'] },

  // ---- becoming a seller (B5; behaviour is in tests/account-model.test.ts) ------------------------
  // Open to any non-admin: an account that is already a seller just gets its own record back.
  { method: 'post', contractPath: '/seller/limit-request', url: () => '/seller/limit-request', allow: ['SELLER'],
    body: () => ({}) },
  { method: 'post', contractPath: '/seller/enroll', url: () => '/seller/enroll',
    allow: ['BUYER', 'SELLER'],
    body: () => ({
      acceptTerms: true, termsVersion: SELLER_TERMS_VERSION, city: 'Lahore', province: 'Punjab',
    }) },

  // ---- seller KYC (behaviour is in tests/kyc-submit.test.ts) ---------------------------------
  // Open to any non-admin: a paused seller is no longer a seller and must still be able to appeal.
  { method: 'post', contractPath: '/seller/kyc/upload-signature', url: () => '/seller/kyc/upload-signature',
    allow: ['BUYER', 'SELLER'], body: () => ({}) },
  { method: 'get', contractPath: '/seller/kyc', url: () => '/seller/kyc', allow: ['BUYER', 'SELLER'] },
  { method: 'post', contractPath: '/seller/kyc', url: () => '/seller/kyc', allow: ['BUYER', 'SELLER'], body: () => ({}) },
  { method: 'get', contractPath: '/admin/seller-verifications', url: () => '/admin/seller-verifications', allow: ['ADMIN'] },
  { method: 'post', contractPath: '/admin/seller-verifications/{id}/request-reverification',
    url: () => '/admin/seller-verifications/placeholder-id/request-reverification', allow: ['ADMIN'],
    body: () => ({ reason: 'CNIC_EXPIRED' }) },
  { method: 'post', contractPath: '/seller/bank-account', url: () => '/seller/bank-account', allow: ['BUYER', 'SELLER'], body: () => ({}) },
  { method: 'get', contractPath: '/admin/seller-bank-accounts', url: () => '/admin/seller-bank-accounts', allow: ['ADMIN'] },
  { method: 'get', contractPath: '/admin/seller-bank-accounts/{id}', url: () => '/admin/seller-bank-accounts/placeholder-id',
    allow: ['ADMIN'] },
  { method: 'post', contractPath: '/admin/seller-bank-accounts/{id}/approve',
    url: () => '/admin/seller-bank-accounts/placeholder-id/approve', allow: ['ADMIN'], body: () => ({}) },
  { method: 'post', contractPath: '/admin/seller-bank-accounts/{id}/reject',
    url: () => '/admin/seller-bank-accounts/placeholder-id/reject', allow: ['ADMIN'], body: () => ({ reason: 'NAME_MISMATCH' }) },
  { method: 'get', contractPath: '/admin/seller-verifications/{id}', url: () => '/admin/seller-verifications/placeholder-id',
    allow: ['ADMIN'] },
  { method: 'post', contractPath: '/admin/seller-verifications/{id}/approve',
    url: () => '/admin/seller-verifications/placeholder-id/approve', allow: ['ADMIN'], body: () => ({}) },
  { method: 'post', contractPath: '/admin/seller-verifications/{id}/reject',
    url: () => '/admin/seller-verifications/placeholder-id/reject', allow: ['ADMIN'], body: () => ({ reason: 'IMAGE_UNCLEAR' }) },

  // ---- settings --------------------------------------------------------------------------
  { method: 'get', contractPath: '/settings', url: () => '/settings', allow: ['ADMIN'] },
  { method: 'put', contractPath: '/settings', url: () => '/settings', allow: ['ADMIN'],
    body: () => ({ maintenanceMode: false }) },
];

const tokenFor = (w: World, role: Role) =>
  role === 'BUYER' ? w.buyer.token : role === 'SELLER' ? w.seller.token : w.admin.token;

const ALL_ROLES: Role[] = ['BUYER', 'SELLER', 'ADMIN'];

function send(op: Op, world: World, headers?: Record<string, string>) {
  const req = request(app)[op.method](api(op.url(world)));
  if (headers) req.set(headers);
  return op.body ? req.send(op.body(world)) : req.send();
}

// ---- 1. no token -> 401 -------------------------------------------------------------------

describe('unauthenticated access is refused', () => {
  for (const op of OPERATIONS) {
    it(`${op.method.toUpperCase()} ${op.contractPath} -> 401 without a token`, async () => {
      const res = await send(op, w);
      expect(res.status).toBe(401);
      expect(res.body).toMatchObject({ success: false });
    });
  }

  it('a malformed Authorization header is refused, not crashed on', async () => {
    for (const header of ['Bearer', 'Bearer ', 'Basic abc', 'not-a-scheme token', 'Bearer not.a.jwt']) {
      const res = await request(app).get(api('/auth/me')).set({ Authorization: header });
      expect(res.status).toBe(401);
    }
  });

  it('a token signed with the wrong secret is refused', async () => {
    const jwt = (await import('jsonwebtoken')).default;
    const forged = jwt.sign({ sub: w.buyer.id, role: 'ADMIN' }, 'not-the-real-secret', { expiresIn: '15m' });
    const res = await request(app).get(api('/admin/analytics')).set(bearer(forged));
    expect(res.status).toBe(401);
  });
});

// ---- 2. wrong role -> 403 -----------------------------------------------------------------

describe('the wrong role is refused', () => {
  for (const op of OPERATIONS) {
    const denied = ALL_ROLES.filter((r) => !op.allow.includes(r));
    for (const role of denied) {
      it(`${op.method.toUpperCase()} ${op.contractPath} -> 403 for ${role}`, async () => {
        const res = await send(op, w, bearer(tokenFor(w, role)));
        expect(res.status).toBe(403);
      });
    }
  }
});

// ---- 3. right role, someone else's data ---------------------------------------------------

describe('one user cannot reach another user\'s data', () => {
  it('cannot mark another buyer\'s notification read', async () => {
    const res = await request(app)
      .post(api(`/notifications/${w.otherBuyerNotificationId}/read`))
      .set(bearer(w.buyer.token));
    expect(res.status).toBe(404);

    const still = await prisma.notification.findUnique({ where: { id: w.otherBuyerNotificationId } });
    expect(still?.isRead).toBe(false);
  });

  it('read-all does not touch another buyer\'s notifications', async () => {
    await request(app).post(api('/notifications/read-all')).set(bearer(w.buyer.token)).expect(200);
    const other = await prisma.notification.findUnique({ where: { id: w.otherBuyerNotificationId } });
    expect(other?.isRead).toBe(false);
  });

  it('GET /notifications returns only the caller\'s own', async () => {
    const res = await request(app).get(api('/notifications')).set(bearer(w.buyer.token)).expect(200);
    const ids = resData<Array<{ id: string }>>(res).map((n) => n.id);
    expect(ids).not.toContain(w.otherBuyerNotificationId);
  });

  it('cannot pay for another buyer\'s transaction', async () => {
    const res = await request(app)
      .post(api(`/payments/${w.otherBuyerTransactionId}/pay`))
      .set(bearer(w.buyer.token))
      .send({
        method: 'CARD',
        cardNumber: '4242424242424242',
        deliveryAddress: '123 Test Street, Karachi',
        deliveryPhone: '03001234567',
      });
    expect(res.status).toBe(403);
  });

  it('cannot mark another seller\'s transaction shipped', async () => {
    await prisma.auctionTransaction.update({
      where: { id: w.otherBuyerTransactionId },
      data: { status: 'COMPLETED', deliveryAddress: '123 Test Street', deliveryPhone: '03001234567' },
    });
    const res = await request(app)
      .patch(api(`/payments/${w.otherBuyerTransactionId}/ship`))
      .set(bearer(w.seller.token));
    expect(res.status).toBe(403);
  });

  it('cannot confirm receipt on another buyer\'s transaction', async () => {
    await prisma.auctionTransaction.update({
      where: { id: w.otherBuyerTransactionId },
      data: { status: 'SHIPPED', shippedAt: new Date() },
    });
    const res = await request(app)
      .post(api(`/payments/${w.otherBuyerTransactionId}/confirm-receipt`))
      .set(bearer(w.buyer.token));
    expect(res.status).toBe(403);

    const tx = await prisma.auctionTransaction.findUniqueOrThrow({ where: { id: w.otherBuyerTransactionId } });
    expect(tx.status).toBe('SHIPPED');
  });

  it('cannot raise a dispute on another buyer\'s transaction', async () => {
    await prisma.auctionTransaction.update({
      where: { id: w.otherBuyerTransactionId },
      data: { status: 'SHIPPED', shippedAt: new Date() },
    });
    const res = await request(app)
      .post(api(`/payments/${w.otherBuyerTransactionId}/dispute`))
      .set(bearer(w.buyer.token))
      .send({ reason: 'Trying to dispute a sale that is not mine.' });
    expect(res.status).toBe(403);

    const dispute = await prisma.dispute.findUnique({ where: { transactionId: w.otherBuyerTransactionId } });
    expect(dispute).toBeNull();
  });

  it('cannot review another buyer\'s completed purchase', async () => {
    const res = await request(app)
      .post(api('/reviews'))
      .set(bearer(w.buyer.token))
      .send({ transactionId: w.otherBuyerTransactionId, stars: 1, comment: 'not mine' });
    expect(res.status).toBe(403);

    const review = await prisma.sellerReview.findUnique({ where: { transactionId: w.otherBuyerTransactionId } });
    expect(review).toBeNull();
  });

  it('GET /payments/my-wins returns only the caller\'s wins', async () => {
    const res = await request(app).get(api('/payments/my-wins')).set(bearer(w.buyer.token)).expect(200);
    const ids = resData<Array<{ transactionId: string }>>(res).map((t) => t.transactionId);
    expect(ids).toContain(w.transactionId);
    expect(ids).not.toContain(w.otherBuyerTransactionId);
  });

  it('GET /listings/mine returns only the caller\'s listings', async () => {
    const res = await request(app).get(api('/listings/mine')).set(bearer(w.seller.token)).expect(200);
    const ids = resData<Paginated<{ listingId: string }>>(res).items.map((l) => l.listingId);
    expect(ids).not.toContain(w.otherSellerListingId);
  });

  it('GET /auctions/mine returns only the seller auctions, in every status', async () => {
    for (const status of ['ACTIVE', 'CLOSED', 'CANCELLED']) {
      const res = await request(app).get(api(`/auctions/mine?status=${status}`)).set(bearer(w.seller.token)).expect(200);
      const sellers = new Set(resData<Paginated<{ sellerId: string }>>(res).items.map((a) => a.sellerId));
      expect([...sellers].every((id) => id === w.seller.id)).toBe(true);
    }
    const other = await request(app).get(api('/auctions/mine?status=CLOSED')).set(bearer(w.otherSeller.token)).expect(200);
    const otherIds = resData<Paginated<{ auctionId: string }>>(other).items.map((a) => a.auctionId);
    expect(otherIds).not.toContain(w.closedAuctionId);
  });

  it('GET /auctions/mine/bids returns only the caller\'s bids', async () => {
    const res = await request(app).get(api('/auctions/mine/bids')).set(bearer(w.buyer.token)).expect(200);
    const buyerIds = new Set(resData<Paginated<{ buyerId: string }>>(res).items.map((b) => b.buyerId));
    expect([...buyerIds]).toEqual([w.buyer.id]);
  });

  it('GET /watchlist returns only the caller\'s watched auctions', async () => {
    const res = await request(app).get(api('/watchlist')).set(bearer(w.buyer.token)).expect(200);
    const ids = resData<Paginated<{ auctionId: string }>>(res).items.map((a) => a.auctionId);
    expect(ids).toContain(w.liveAuctionId);
    expect(ids).not.toContain(w.otherBuyerWatchedAuctionId);
  });

  it('removing a watch does not remove another buyer\'s', async () => {
    await request(app)
      .delete(api(`/watchlist/${w.otherBuyerWatchedAuctionId}`))
      .set(bearer(w.buyer.token))
      .expect(200);

    const other = await prisma.watchlist.findUnique({
      where: { userId_auctionId: { userId: w.otherBuyer.id, auctionId: w.otherBuyerWatchedAuctionId } },
    });
    expect(other).not.toBeNull();
  });

  it('GET /payments/seller-stats counts only the caller\'s sales', async () => {
    const res = await request(app).get(api('/payments/seller-stats')).set(bearer(w.seller.token)).expect(200);
    // otherSeller has the only COMPLETED transaction in the world; the first seller has none.
    expect(resData(res)).toMatchObject({ itemsSold: 0, totalRevenue: 0 });
  });

  it('a seller cannot bid on their own auction', async () => {
    // Sellers can buy now, so this is the rule the bid path enforces, not a role denial.
    const res = await request(app)
      .post(api(`/auctions/${w.liveAuctionId}/bids`))
      .set(bearer(w.seller.token))
      .send({ amount: 30_000 });
    expect(res.status).toBe(403);

    const selfBid = await prisma.bid.findFirst({ where: { auctionId: w.liveAuctionId, buyerId: w.seller.id } });
    expect(selfBid).toBeNull();
  });
});

// ---- drift guard ---------------------------------------------------------------------------

describe('coverage', () => {
  it('covers every operation openapi.json marks as secured', () => {
    const spec = JSON.parse(
      readFileSync(new URL('../openapi.json', import.meta.url), 'utf8'),
    ) as { paths: Record<string, Record<string, { security?: unknown[] }>> };

    const secured = new Set<string>();
    for (const [path, ops] of Object.entries(spec.paths)) {
      for (const [method, op] of Object.entries(ops)) {
        if (!['get', 'post', 'put', 'patch', 'delete'].includes(method)) continue;
        if (op.security && op.security.length > 0) secured.add(`${method.toUpperCase()} ${path}`);
      }
    }

    const covered = new Set(OPERATIONS.map((o) => `${o.method.toUpperCase()} ${o.contractPath}`));
    const uncovered = [...secured].filter((k) => !covered.has(k)).sort();
    const phantom = [...covered].filter((k) => !secured.has(k)).sort();

    expect(uncovered, 'secured operations with no authorization test').toEqual([]);
    expect(phantom, 'authorization tests for operations the contract does not secure').toEqual([]);
    expect(secured.size).toBeGreaterThan(0);
  });
});
