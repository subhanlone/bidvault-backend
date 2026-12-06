/**
 * The worker's check of three derived values (DB concepts review F4, consistency.service.ts):
 * User.ledgerBalance against the ledger, Auction.bidCount and Auction.currentBid against the bids.
 * It reports and never rewrites; GET /health carries the counts.
 */
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it, vi, type MockInstance } from 'vitest';
import request from 'supertest';
import { resData } from './helpers/api.js';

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
const { findDerivedValueDrift, runConsistencyCheck, CONSISTENCY_REPORT_KEY } = await import(
  '../src/services/consistency.service.js'
);
const { confirmDelivery } = await import('../src/services/fulfillment.service.js');

type World = Awaited<ReturnType<typeof seedWorld>>;

const app = createApp();
const api = (path: string) => `/api/v1${path}`;
const auth = (token: string) => ({ Authorization: `Bearer ${token}` });
const NO_DRIFT = { ledgerBalance: [], bidCount: [], currentBid: [] };

let w: World;
let errors: MockInstance<typeof console.error>;

beforeAll(async () => {
  await prisma.$connect();
});

beforeEach(async () => {
  errors = vi.spyOn(console, 'error').mockImplementation(() => undefined);
  w = await seedWorld();
  await redisConnection.del(CONSISTENCY_REPORT_KEY);
});

afterEach(async () => {
  expect(takeViolations()).toEqual([]);
  vi.restoreAllMocks();
  await redisConnection.del(CONSISTENCY_REPORT_KEY);
});

afterAll(async () => {
  await prisma.$disconnect();
  redisConnection.disconnect();
});

describe('finding drift', () => {
  it('finds none in data the app wrote', async () => {
    expect(await findDerivedValueDrift()).toEqual(NO_DRIFT);
  });

  it('finds none after a real bid and a real payout', async () => {
    const live = await prisma.auction.findUniqueOrThrow({ where: { id: w.liveAuctionId } });
    await request(app)
      .post(api(`/auctions/${w.liveAuctionId}/bids`))
      .set(auth(w.otherBuyer.token))
      .send({ amount: live.currentBid + live.minIncrement })
      .expect(201);

    await prisma.auctionTransaction.update({ where: { id: w.transactionId }, data: { status: 'SHIPPED' } });
    expect((await confirmDelivery(w.transactionId)).kind).toBe('ok');
    expect((await prisma.user.findUniqueOrThrow({ where: { id: w.seller.id } })).ledgerBalance).toBe(8_000);

    expect(await findDerivedValueDrift()).toEqual(NO_DRIFT);
  });

  it('names a seller whose balance is not the sum of their ledger', async () => {
    await prisma.user.update({ where: { id: w.seller.id }, data: { ledgerBalance: 500 } });
    expect(await findDerivedValueDrift()).toEqual({ ...NO_DRIFT, ledgerBalance: [w.seller.id] });
  });

  it('names an auction whose bidCount is not its number of bids', async () => {
    await prisma.auction.update({ where: { id: w.liveAuctionId }, data: { bidCount: 2 } });
    expect(await findDerivedValueDrift()).toEqual({ ...NO_DRIFT, bidCount: [w.liveAuctionId] });
  });

  it('names an auction whose currentBid is not its highest bid', async () => {
    await prisma.auction.update({ where: { id: w.liveAuctionId }, data: { currentBid: 22_000 } });
    expect(await findDerivedValueDrift()).toEqual({ ...NO_DRIFT, currentBid: [w.liveAuctionId] });
  });

  it('expects startPrice as currentBid on an auction with no bids', async () => {
    const live = await prisma.auction.findUniqueOrThrow({ where: { id: w.liveAuctionId } });
    await prisma.bid.deleteMany({ where: { auctionId: live.id } });
    await prisma.auction.update({ where: { id: live.id }, data: { bidCount: 0, currentBid: live.startPrice } });
    expect(await findDerivedValueDrift()).toEqual(NO_DRIFT);

    await prisma.auction.update({ where: { id: live.id }, data: { currentBid: live.startPrice + 1 } });
    expect(await findDerivedValueDrift()).toEqual({ ...NO_DRIFT, currentBid: [live.id] });
  });

  it('still counts a bid whose account was deleted', async () => {
    await prisma.bid.updateMany({ where: { auctionId: w.liveAuctionId }, data: { buyerId: null } });
    expect(await findDerivedValueDrift()).toEqual(NO_DRIFT);
  });
});

describe('the check the worker runs', () => {
  it('logs the rows, stores the counts and changes nothing', async () => {
    await prisma.user.update({ where: { id: w.seller.id }, data: { ledgerBalance: 500 } });
    await prisma.auction.update({ where: { id: w.liveAuctionId }, data: { bidCount: 5 } });

    const report = await runConsistencyCheck(new Date('2026-12-07T10:00:00Z'));

    expect(report).toEqual({ checkedAt: '2026-12-07T10:00:00.000Z', ledgerBalance: 1, bidCount: 1, currentBid: 0 });
    expect(JSON.parse((await redisConnection.get(CONSISTENCY_REPORT_KEY))!)).toEqual(report);
    const logged = errors.mock.calls.map((c) => String(c[0])).join('\n');
    expect(logged).toContain(w.seller.id);
    expect(logged).toContain(w.liveAuctionId);
    expect((await prisma.user.findUniqueOrThrow({ where: { id: w.seller.id } })).ledgerBalance).toBe(500);
    expect((await prisma.auction.findUniqueOrThrow({ where: { id: w.liveAuctionId } })).bidCount).toBe(5);
  });

  it('logs nothing when all is well', async () => {
    await runConsistencyCheck();
    expect(errors).not.toHaveBeenCalled();
  });
});

describe('GET /health', () => {
  const health = async () => {
    const res = await request(app).get(api('/health')).expect(200);
    return resData<{ consistency: unknown }>(res).consistency;
  };

  it('is null before the worker has checked', async () => {
    expect(await health()).toBeNull();
  });

  it('carries the latest report', async () => {
    await prisma.auction.update({ where: { id: w.liveAuctionId }, data: { currentBid: 30_000 } });
    const report = await runConsistencyCheck();
    expect(await health()).toEqual(report);
    expect(report.currentBid).toBe(1);
  });

  it('is null when what is stored is not a report', async () => {
    await redisConnection.set(CONSISTENCY_REPORT_KEY, '{"checkedAt":"yesterday"}');
    expect(await health()).toBeNull();
    await redisConnection.set(CONSISTENCY_REPORT_KEY, 'not json');
    expect(await health()).toBeNull();
  });
});
