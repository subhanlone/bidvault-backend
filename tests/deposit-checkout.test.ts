/**
 * Starting a deposit payment (design doc 2026-12-23, 6.2). Above all: one bidder never ends up with two
 * payable checkouts for one deposit.
 */
import { afterAll, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';
import type { SafepayConfig } from '../src/config/safepay.js';
import { SAFEPAY_TEST_CONFIG } from './helpers/safepay-config.js';
import { createCheckoutUrl, createTracker, fetchTracker, PAID, resetSafepay, trackers } from './helpers/safepay-fake.js';

const safepayConfig = vi.hoisted(() => vi.fn<() => SafepayConfig | null>());
vi.mock('../src/config/safepay.js', () => ({ safepayConfig }));
vi.mock('../src/services/safepay.service.js', async (original) => (await import('./helpers/safepay-fake.js')).fakeSafepay(original));

const { prisma } = await import('../src/db/prisma.js');
const { redisConnection } = await import('../src/infra/redis.js');
const { clientOrigins } = await import('../src/config/env.js');
const { SafepayTrackerMissingError, SafepayUnavailableError } = await import('../src/services/safepay.service.js');
const { startDepositCheckout } = await import('../src/services/deposit.service.js');
const { seedWorld } = await import('./helpers/world.js');
const { givenDepositAuction, givenHeldDeposit, givenOpenDeposit } = await import('./helpers/deposit.js');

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

afterAll(async () => {
  vi.restoreAllMocks();
  await prisma.$disconnect();
  redisConnection.disconnect();
});

const payments = () => prisma.safepayPayment.findMany({ orderBy: { createdAt: 'asc' } });

describe('startDepositCheckout', () => {
  it('opens a payment for the deposit and gives its link', async () => {
    const { id } = await givenDepositAuction(w);
    const result = await startDepositCheckout(id, w.buyer.id);
    expect(result).toEqual({ kind: 'ok', checkoutUrl: expect.stringContaining('https://safepay.test/checkout/track_made_') as string });
    const [deposit] = await prisma.auctionDeposit.findMany({ include: { payments: true } });
    expect(deposit).toMatchObject({ auctionId: id, bidderId: w.buyer.id, amount: 5_000, status: 'PENDING' });
    expect(deposit.payments).toEqual([expect.objectContaining({ status: 'OPEN', amountPaisa: 500_000n })]);
    expect(createTracker).toHaveBeenCalledExactlyOnceWith({ amountPkr: 5_000, depositId: deposit.id });
    expect(createCheckoutUrl).toHaveBeenCalledWith({
      tracker: deposit.payments[0].tracker,
      returnUrl: `${clientOrigins[0]}/auctions/${id}?deposit=return`,
      cancelUrl: `${clientOrigins[0]}/auctions/${id}?deposit=cancelled`,
    });
  });

  it('says why it cannot', async () => {
    const { id } = await givenDepositAuction(w);
    const ended = await givenDepositAuction(w, { endsInMs: -1_000 });
    const cancelled = await givenDepositAuction(w);
    await prisma.auction.update({ where: { id: cancelled.id }, data: { status: 'CANCELLED' } });
    const start = async (auctionId: string, userId = w.buyer.id) => (await startDepositCheckout(auctionId, userId)).kind;

    expect(await start('nope')).toBe('not-found');
    expect(await start(id, w.seller.id)).toBe('own-auction');
    expect(await start(ended.id)).toBe('not-live');
    expect(await start(cancelled.id)).toBe('not-live');
    expect(await start(w.liveAuctionId)).toBe('no-deposit');
    await givenHeldDeposit(id, w.otherBuyer.id);
    expect(await start(id, w.otherBuyer.id)).toBe('already-paid');
    safepayConfig.mockReturnValue(null);
    expect(await start(id)).toBe('not-configured');
    expect(createTracker).not.toHaveBeenCalled();
  });

  it('a second start gives a new link to the same payment', async () => {
    const { id } = await givenDepositAuction(w);
    const open = await givenOpenDeposit(id, w.buyer.id, 90 * 60 * 1000);
    const result = await startDepositCheckout(id, w.buyer.id);
    expect(result).toMatchObject({ kind: 'ok', checkoutUrl: expect.stringContaining(open.tracker) as string });
    expect(createTracker).not.toHaveBeenCalled();
    const [payment, ...rest] = await payments();
    expect(rest).toHaveLength(0);
    expect(Date.now() - payment.linkIssuedAt.getTime()).toBeLessThan(10_000);
  });

  it('finds out first whether the earlier payment went through', async () => {
    const { id } = await givenDepositAuction(w);
    const open = await givenOpenDeposit(id, w.buyer.id);
    trackers.set(open.tracker, PAID);
    await expect(startDepositCheckout(id, w.buyer.id)).resolves.toEqual({ kind: 'already-paid' });
    expect(await prisma.auctionDeposit.findUniqueOrThrow({ where: { id: open.depositId } })).toMatchObject({ status: 'HELD' });
    expect(createCheckoutUrl).not.toHaveBeenCalled();
  });

  it('opens a new payment when Safepay has ended the earlier one', async () => {
    const { id } = await givenDepositAuction(w);
    const open = await givenOpenDeposit(id, w.buyer.id);
    trackers.set(open.tracker, { state: 'CLOSED' });
    expect((await startDepositCheckout(id, w.buyer.id)).kind).toBe('ok');
    expect((await payments()).map((p) => p.status)).toEqual(['CLOSED', 'OPEN']);
  });

  it('finds out first whether a payment we had given up on went through', async () => {
    const { id } = await givenDepositAuction(w);
    const open = await givenOpenDeposit(id, w.buyer.id);
    await prisma.safepayPayment.update({ where: { id: open.paymentId }, data: { status: 'CLOSED' } });
    fetchTracker.mockRejectedValueOnce(new SafepayUnavailableError('down'));
    await expect(startDepositCheckout(id, w.buyer.id)).resolves.toEqual({ kind: 'gateway-error' });
    trackers.set(open.tracker, PAID);
    await expect(startDepositCheckout(id, w.buyer.id)).resolves.toEqual({ kind: 'already-paid' });
    expect(createTracker).not.toHaveBeenCalled();
  });

  it('opens a new payment, not a new link, when the earlier one was given up on', async () => {
    const { id } = await givenDepositAuction(w);
    const open = await givenOpenDeposit(id, w.buyer.id);
    await prisma.safepayPayment.update({ where: { id: open.paymentId }, data: { status: 'CLOSED' } });
    expect((await startDepositCheckout(id, w.buyer.id)).kind).toBe('ok');
    expect((await payments()).map((p) => p.status)).toEqual(['CLOSED', 'OPEN']);
  });

  it('is not stuck for good on a tracker Safepay does not have', async () => {
    const { id } = await givenDepositAuction(w);
    await givenOpenDeposit(id, w.buyer.id, 3 * 60 * 60 * 1000);
    fetchTracker.mockRejectedValueOnce(new SafepayTrackerMissingError('gone'));
    expect((await startDepositCheckout(id, w.buyer.id)).kind).toBe('ok');
    expect((await payments()).map((p) => p.status)).toEqual(['CLOSED', 'OPEN']);
  });

  it('never takes a second payment after one for the wrong amount', async () => {
    const { id } = await givenDepositAuction(w);
    const open = await givenOpenDeposit(id, w.buyer.id);
    trackers.set(open.tracker, { ...PAID, amountPaisa: 1 });
    await expect(startDepositCheckout(id, w.buyer.id)).resolves.toEqual({ kind: 'needs-admin' });
    await expect(startDepositCheckout(id, w.buyer.id)).resolves.toEqual({ kind: 'needs-admin' });
    expect(createTracker).not.toHaveBeenCalled();
  });

  it('two clicks at once end with one payment, and both get a link to it', async () => {
    const { id } = await givenDepositAuction(w);
    const results = await Promise.all([startDepositCheckout(id, w.buyer.id), startDepositCheckout(id, w.buyer.id)]);
    const all = await payments();
    expect(all).toHaveLength(1);
    for (const r of results) expect(r).toMatchObject({ kind: 'ok', checkoutUrl: expect.stringContaining(all[0].tracker) as string });
  });

  it('when Safepay is down it says so and leaves no payment behind', async () => {
    const { id } = await givenDepositAuction(w);
    createTracker.mockRejectedValueOnce(new SafepayUnavailableError('down'));
    await expect(startDepositCheckout(id, w.buyer.id)).resolves.toEqual({ kind: 'gateway-error' });
    expect(await payments()).toHaveLength(0);
    // The next click works.
    expect((await startDepositCheckout(id, w.buyer.id)).kind).toBe('ok');
  });

  it('does not open a second payment while it cannot tell whether the first was paid', async () => {
    const { id } = await givenDepositAuction(w);
    await givenOpenDeposit(id, w.buyer.id);
    fetchTracker.mockRejectedValueOnce(new SafepayUnavailableError('down'));
    await expect(startDepositCheckout(id, w.buyer.id)).resolves.toEqual({ kind: 'gateway-error' });
    expect(await payments()).toHaveLength(1);
    expect(createTracker).not.toHaveBeenCalled();
  });
});
