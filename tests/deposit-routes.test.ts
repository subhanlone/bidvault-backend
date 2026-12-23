/**
 * The deposit over HTTP (design doc 2026-12-23, 6.2 to 6.4): starting and confirming a payment, who sees
 * whose deposit, and that nobody bids without one.
 */
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';
import request from 'supertest';
import type { SafepayConfig } from '../src/config/safepay.js';
import { resData, resError } from './helpers/api.js';
import { SAFEPAY_TEST_CONFIG } from './helpers/safepay-config.js';
import { createTracker, fetchTracker, PAID, resetSafepay, trackers } from './helpers/safepay-fake.js';

const safepayConfig = vi.hoisted(() => vi.fn<() => SafepayConfig | null>());
vi.mock('../src/config/safepay.js', () => ({ safepayConfig }));
vi.mock('../src/services/safepay.service.js', async (original) => (await import('./helpers/safepay-fake.js')).fakeSafepay(original));
vi.mock('resend', () => ({
  Resend: class {
    emails = { send: vi.fn(() => Promise.resolve({ data: { id: 'email_test' }, error: null })) };
  },
}));

const { createApp } = await import('../src/app.js');
const { prisma } = await import('../src/db/prisma.js');
const { redisConnection } = await import('../src/infra/redis.js');
const { takeViolations } = await import('../src/middleware/response-contract.js');
const { SafepayUnavailableError } = await import('../src/services/safepay.service.js');
const { seedWorld } = await import('./helpers/world.js');
const { givenDepositAuction, givenHeldDeposit, givenOpenDeposit } = await import('./helpers/deposit.js');

const app = createApp();
const api = (path: string) => `/api/v1${path}`;
const auth = (token: string) => ({ Authorization: `Bearer ${token}` });

let w: Awaited<ReturnType<typeof seedWorld>>;

beforeAll(async () => {
  await prisma.$connect();
});

beforeEach(async () => {
  vi.spyOn(console, 'error').mockImplementation(() => undefined);
  safepayConfig.mockReturnValue(SAFEPAY_TEST_CONFIG);
  resetSafepay();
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

const bid = (auctionId: string, token = w.buyer.token, amount = 20_000) =>
  request(app).post(api(`/auctions/${auctionId}/bids`)).set(auth(token)).send({ amount });
const checkout = (auctionId: string, token = w.buyer.token) =>
  request(app).post(api(`/auctions/${auctionId}/deposit/checkout`)).set(auth(token));
const confirm = (auctionId: string, token = w.buyer.token) =>
  request(app).post(api(`/auctions/${auctionId}/deposit/confirm`)).set(auth(token));

describe('bidding on an auction that needs a deposit', () => {
  const refused = { error: 'Pay the PKR 5,000 deposit to bid on this auction.', code: 'deposit-required' };

  it('is refused without a deposit, and leaves no bid behind', async () => {
    const { id } = await givenDepositAuction(w);
    const res = await bid(id);
    expect(res.status).toBe(403);
    expect(resError(res)).toMatchObject(refused);
    expect(await prisma.bid.count({ where: { auctionId: id } })).toBe(0);
  });

  it.each(['PENDING', 'RETURNING', 'RETURNED', 'APPLIED', 'FORFEITED'] as const)('is refused with a deposit that is %s', async (status) => {
    const { id } = await givenDepositAuction(w);
    const { depositId } = await givenOpenDeposit(id, w.buyer.id);
    await prisma.auctionDeposit.update({ where: { id: depositId }, data: { status } });
    const res = await bid(id);
    expect(res.status).toBe(403);
    expect(resError(res)).toMatchObject(refused);
  });

  it("is refused on another bidder's deposit, or one's own on another auction", async () => {
    const { id } = await givenDepositAuction(w);
    const other = await givenDepositAuction(w);
    await givenHeldDeposit(id, w.otherBuyer.id);
    await givenHeldDeposit(other.id, w.buyer.id);
    expect((await bid(id)).status).toBe(403);
  });

  it('is allowed once the deposit is held, for every later bid too', async () => {
    const { id } = await givenDepositAuction(w);
    await givenHeldDeposit(id, w.buyer.id);
    expect((await bid(id)).status).toBe(201);
    expect((await bid(id, w.buyer.token, 21_000)).status).toBe(201);
  });

  it('says the auction has ended before it says anything about a deposit', async () => {
    const { id } = await givenDepositAuction(w, { endsInMs: -1_000 });
    const res = await bid(id);
    expect(res.status).toBe(422);
    expect(resError(res).error).toBe('Auction has already ended.');
  });

  it('needs nothing on an auction without a deposit', async () => {
    const res = await bid(w.liveAuctionId, w.otherBuyer.token, 50_000);
    expect(res.status).toBe(201);
  });
});

describe('POST /auctions/{auctionId}/deposit/checkout', () => {
  it('answers the link', async () => {
    const { id } = await givenDepositAuction(w);
    const res = await checkout(id);
    expect(res.status).toBe(200);
    expect(resData<{ checkoutUrl: string }>(res).checkoutUrl).toContain('https://safepay.test/checkout/');
  });

  it('refuses with a status and a sentence for each reason', async () => {
    const { id } = await givenDepositAuction(w);
    const ended = await givenDepositAuction(w, { endsInMs: -1_000 });
    await givenHeldDeposit(id, w.otherBuyer.id);
    const answer = async (auctionId: string, token?: string) => {
      const res = await checkout(auctionId, token);
      return [res.status, resError(res).error];
    };
    expect(await answer('nope')).toEqual([404, 'Auction not found.']);
    expect(await answer(id, w.seller.token)).toEqual([403, 'You cannot bid on your own auction.']);
    expect(await answer(ended.id)).toEqual([422, 'This auction is not taking bids any more.']);
    expect(await answer(w.liveAuctionId)).toEqual([409, 'This auction does not need a deposit.']);
    expect(await answer(id, w.otherBuyer.token)).toEqual([409, 'You have already paid the deposit for this auction.']);
    const other = await givenDepositAuction(w);
    const wrong = await givenOpenDeposit(other.id, w.buyer.id);
    trackers.set(wrong.tracker, { ...PAID, amountPaisa: 1 });
    expect(await answer(other.id)).toEqual([409, 'BidVault is checking your earlier payment. Please do not pay again.']);
    createTracker.mockRejectedValueOnce(new SafepayUnavailableError('down'));
    expect(await answer(id)).toEqual([502, 'Safepay could not start the payment. Try again.']);
    safepayConfig.mockReturnValue(null);
    expect(await answer(id)).toEqual([503, 'Deposits cannot be paid right now. Please try again later.']);
  });

  it('needs a signed-in person who is not an admin', async () => {
    const { id } = await givenDepositAuction(w);
    expect((await request(app).post(api(`/auctions/${id}/deposit/checkout`))).status).toBe(401);
    expect((await checkout(id, w.admin.token)).status).toBe(403);
  });
});

describe('POST /auctions/{auctionId}/deposit/confirm', () => {
  it('settles the payment, and the bidder can bid', async () => {
    const { id } = await givenDepositAuction(w);
    const open = await givenOpenDeposit(id, w.buyer.id);
    expect(resData(await confirm(id))).toEqual({ amount: 5_000, status: 'PENDING' });
    trackers.set(open.tracker, PAID);
    const res = await confirm(id);
    expect(res.status).toBe(200);
    expect(resData(res)).toEqual({ amount: 5_000, status: 'HELD', cardHint: 'Visa •••1005' });
    expect((await bid(id)).status).toBe(201);
  });

  it('answers what is stored while Safepay is down, and 404 with no deposit', async () => {
    const { id } = await givenDepositAuction(w);
    await givenOpenDeposit(id, w.buyer.id);
    fetchTracker.mockRejectedValueOnce(new SafepayUnavailableError('down'));
    const res = await confirm(id);
    expect(res.status).toBe(200);
    expect(resData(res)).toEqual({ amount: 5_000, status: 'PENDING' });
    expect((await confirm(id, w.otherBuyer.token)).status).toBe(404);
  });
});

describe('GET /auctions/{auctionId}', () => {
  it("shows the amount to everyone and a deposit to its owner only", async () => {
    const { id } = await givenDepositAuction(w);
    await givenHeldDeposit(id, w.buyer.id);
    const seen = async (token?: string) => {
      const res = await request(app).get(api(`/auctions/${id}`)).set(token ? auth(token) : {});
      return resData<{ depositAmount: number | null; myDeposit?: unknown }>(res);
    };
    expect(await seen(w.buyer.token)).toMatchObject({ depositAmount: 5_000, myDeposit: { amount: 5_000, status: 'HELD', cardHint: 'Visa •••1005' } });
    for (const token of [undefined, w.otherBuyer.token, w.seller.token, w.admin.token]) {
      const dto = await seen(token);
      expect(dto.depositAmount).toBe(5_000);
      expect(dto).not.toHaveProperty('myDeposit');
    }
  });
});
