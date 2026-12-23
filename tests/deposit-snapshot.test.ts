/**
 * An auction's deposit is decided once, when the auction is created, and copied onto it (design doc
 * 2026-12-23, sections 3 and 5). Both ways an auction comes to exist are covered: an approval and a relist.
 */
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';
import request from 'supertest';
import { resData } from './helpers/api.js';
import type { SafepayConfig } from '../src/config/safepay.js';
import { SAFEPAY_TEST_CONFIG } from './helpers/safepay-config.js';

vi.mock('resend', () => ({
  Resend: class {
    emails = { send: vi.fn(() => Promise.resolve({ data: { id: 'email_test' }, error: null })) };
  },
}));
const safepayConfig = vi.hoisted(() => vi.fn<() => SafepayConfig | null>());
vi.mock('../src/config/safepay.js', () => ({ safepayConfig }));

const { createApp } = await import('../src/app.js');
const { prisma } = await import('../src/db/prisma.js');
const { redisConnection } = await import('../src/infra/redis.js');
const { takeViolations } = await import('../src/middleware/response-contract.js');
const { seedWorld } = await import('./helpers/world.js');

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

/** Approves the seeded pending listing at this start price and returns its auction. */
async function approvedAuction(startPrice: number) {
  await prisma.listing.update({ where: { id: w.pendingListingId }, data: { startPrice } });
  const res = await request(app).post(api(`/listings/${w.pendingListingId}/approve`)).set(auth(w.admin.token));
  expect(res.status).toBe(200);
  return prisma.auction.findUniqueOrThrow({ where: { listingId: w.pendingListingId } });
}

/** Voids the seeded unpaid sale (start price 5,000) and relists it through the seller's route. */
async function relistedAuction() {
  await prisma.auctionTransaction.update({ where: { id: w.transactionId }, data: { status: 'VOIDED' } });
  const res = await request(app).post(api(`/payments/${w.transactionId}/relist`)).set(auth(w.seller.token));
  expect(res.status).toBeLessThan(300);
  return prisma.auction.findFirstOrThrow({ where: { listing: { relistedFromId: { not: null } } } });
}

describe('a new auction', () => {
  it('carries its deposit and the split when a listing is approved', async () => {
    expect(await approvedAuction(20_000)).toMatchObject({ depositAmount: 5_000, forfeitPlatformPercent: 10 });
  });

  it('carries them when a voided sale is relisted', async () => {
    expect(await relistedAuction()).toMatchObject({ depositAmount: 1_000, forfeitPlatformPercent: 10 });
  });

  it('has no deposit while Safepay is not configured', async () => {
    safepayConfig.mockReturnValue(null);
    expect(await approvedAuction(20_000)).toMatchObject({ depositAmount: null, forfeitPlatformPercent: null });
    expect(await relistedAuction()).toMatchObject({ depositAmount: null, forfeitPlatformPercent: null });
  });
});

describe('GET /auctions', () => {
  it('tells everyone, a guest included, what the deposit is', async () => {
    const { id } = await approvedAuction(20_000);
    const one = await request(app).get(api(`/auctions/${id}`));
    expect(resData<{ depositAmount: number | null }>(one).depositAmount).toBe(5_000);
    const list = await request(app).get(api('/auctions'));
    const { items } = resData<{ items: { auctionId: string; depositAmount: number | null }[] }>(list);
    expect(items.find((a) => a.auctionId === id)?.depositAmount).toBe(5_000);
    expect(items.find((a) => a.auctionId === w.liveAuctionId)?.depositAmount).toBeNull();
  });
});
