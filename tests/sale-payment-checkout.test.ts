/** Starting to pay for a won sale on Safepay, and coming back (design doc 2026-12-25, section 6.1). */
import { afterAll, beforeEach, describe, expect, it, vi } from 'vitest';
import type { SafepayConfig } from '../src/config/safepay.js';
import { createCheckoutUrl, createTracker, fetchTracker, PAID, resetSafepay, trackers } from './helpers/safepay-fake.js';
import { SAFEPAY_TEST_CONFIG } from './helpers/safepay-config.js';

const safepayConfig = vi.hoisted(() => vi.fn<() => SafepayConfig | null>());
vi.mock('../src/config/safepay.js', () => ({ safepayConfig }));
vi.mock('../src/services/safepay.service.js', async (original) => (await import('./helpers/safepay-fake.js')).fakeSafepay(original));

const { clientOrigins } = await import('../src/config/env.js');
const { prisma } = await import('../src/db/prisma.js');
const { redisConnection } = await import('../src/infra/redis.js');
const { SafepayRefusedError, SafepayUnavailableError } = await import('../src/services/safepay.service.js');
const { confirmSalePayment, startSaleCheckout } = await import('../src/services/sale-payment.service.js');
const { offerToNextBidder, takedownListing } = await import('../src/services/auction-control.service.js');
const { seedWorld } = await import('./helpers/world.js');
const { givenOpenSalePayment, givenPaidSale, givenUnpaidSale } = await import('./helpers/sale-payment.js');

const HOUR = 60 * 60 * 1000;
const DELIVERY = { deliveryAddress: '12 Canal Road, Lahore', deliveryPhone: '0321 7654321' };

let w: Awaited<ReturnType<typeof seedWorld>>;
let sale: { id: string; auctionId: string };

beforeEach(async () => {
  vi.spyOn(console, 'error').mockImplementation(() => undefined);
  resetSafepay();
  safepayConfig.mockReturnValue(SAFEPAY_TEST_CONFIG);
  w = await seedWorld();
  sale = await givenUnpaidSale(w, { finalAmount: 21_000, depositApplied: 5_000 });
});

afterAll(async () => {
  vi.restoreAllMocks();
  await prisma.$disconnect();
  redisConnection.disconnect();
});

const row = () => prisma.auctionTransaction.findUniqueOrThrow({ where: { id: sale.id } });
const payments = () => prisma.safepayPayment.findMany({ where: { transactionId: sale.id }, orderBy: { createdAt: 'asc' } });
const start = (id = sale.id, buyerId = w.buyer.id, delivery = DELIVERY) => startSaleCheckout(id, buyerId, delivery);
const paid = (tracker: string) => trackers.set(tracker, { ...PAID, amountPaisa: 1_600_000 });
const adminNotices = () => prisma.notification.findMany({ where: { userId: w.admin.id, type: 'PAYMENT_NEEDS_ADMIN' } });

describe('startSaleCheckout', () => {
  it('opens a payment for what the deposit does not cover, and saves where to send the item', async () => {
    const result = await start();
    expect(result).toEqual({ kind: 'ok', checkoutUrl: expect.stringContaining('https://safepay.test/checkout/track_made_') as string });
    const [payment, ...rest] = await payments();
    expect(rest).toEqual([]);
    expect(payment).toMatchObject({ status: 'OPEN', amountPaisa: 1_600_000n, payerId: w.buyer.id, depositId: null });
    expect(createTracker).toHaveBeenCalledExactlyOnceWith({ amountPkr: 16_000, orderId: sale.id });
    const page = `${clientOrigins[0]}/buyer/my-wins?sale=${sale.id}`;
    expect(createCheckoutUrl).toHaveBeenCalledExactlyOnceWith({
      tracker: payment.tracker, returnUrl: `${page}&payment=return`, cancelUrl: `${page}&payment=cancelled`,
    });
    expect(await row()).toMatchObject({ ...DELIVERY, status: 'PENDING', safepayRefusedAt: null });
  });

  it('refuses what cannot be paid, without contacting Safepay or saving an address', async () => {
    expect(await start('nope')).toMatchObject({ kind: 'not-found' });
    expect(await start(sale.id, w.otherBuyer.id)).toMatchObject({ kind: 'forbidden' });
    expect(await start((await givenPaidSale(w)).id)).toMatchObject({ kind: 'already-paid' });
    const voided = await givenUnpaidSale(w);
    await prisma.auctionTransaction.update({ where: { id: voided.id }, data: { status: 'VOIDED' } });
    expect(await start(voided.id)).toMatchObject({ kind: 'not-payable' });
    const removed = await givenUnpaidSale(w);
    const { listingId } = await prisma.auction.findUniqueOrThrow({ where: { id: removed.auctionId } });
    await takedownListing(listingId, w.admin.id, 'Counterfeit');
    expect(await start(removed.id)).toMatchObject({ kind: 'removed', deposit: null });
    safepayConfig.mockReturnValue(null);
    expect(await start()).toMatchObject({ kind: 'not-configured' });
    expect(await row()).toMatchObject({ deliveryAddress: null, safepayRefusedAt: null });
    for (const call of [createTracker, createCheckoutUrl, fetchTracker]) expect(call).not.toHaveBeenCalled();
  });

  it('gives no link once the time to pay has passed, whatever was started before', async () => {
    await givenOpenSalePayment(sale.id, w.buyer.id, { amountPkr: 16_000 });
    await prisma.auctionTransaction.update({ where: { id: sale.id }, data: { paymentDueAt: new Date(Date.now() - 1_000) } });
    expect(await start()).toEqual({ kind: 'too-late' });
    // A row from before paymentDueAt existed is measured from its creation (48 hours by default).
    await prisma.auctionTransaction.update({ where: { id: sale.id }, data: { paymentDueAt: null, createdAt: new Date(Date.now() - 49 * HOUR) } });
    expect(await start()).toEqual({ kind: 'too-late' });
    for (const call of [createTracker, createCheckoutUrl, fetchTracker]) expect(call).not.toHaveBeenCalled();
    await prisma.auctionTransaction.update({ where: { id: sale.id }, data: { createdAt: new Date(Date.now() - 47 * HOUR) } });
    expect(await start()).toMatchObject({ kind: 'ok' });
  });

  it('a second start gives a new link to the same payment, and keeps the newer address', async () => {
    const open = await givenOpenSalePayment(sale.id, w.buyer.id, { amountPkr: 16_000, linkAgeMs: 90 * 60 * 1000 });
    const result = await start(sale.id, w.buyer.id, { ...DELIVERY, deliveryAddress: '7 Mall Road, Lahore' });
    expect(result).toMatchObject({ kind: 'ok', checkoutUrl: expect.stringContaining(open.tracker) as string });
    expect(createTracker).not.toHaveBeenCalled();
    const [payment, ...rest] = await payments();
    expect(rest).toEqual([]);
    expect(Date.now() - payment.linkIssuedAt.getTime()).toBeLessThan(10_000);
    expect(await row()).toMatchObject({ deliveryAddress: '7 Mall Road, Lahore' });
  });

  it('finds out first whether the earlier payment went through, also one we had given up on', async () => {
    const open = await givenOpenSalePayment(sale.id, w.buyer.id, { amountPkr: 16_000 });
    await prisma.safepayPayment.update({ where: { id: open.paymentId }, data: { status: 'CLOSED' } });
    paid(open.tracker);
    expect(await start()).toEqual({ kind: 'already-paid' });
    expect(await row()).toMatchObject({ status: 'COMPLETED', paymentReference: open.tracker });
    expect(createTracker).not.toHaveBeenCalled();
    expect(createCheckoutUrl).not.toHaveBeenCalled();
  });

  it('opens a new payment when Safepay has ended the earlier one', async () => {
    const open = await givenOpenSalePayment(sale.id, w.buyer.id, { amountPkr: 16_000 });
    trackers.set(open.tracker, { state: 'CLOSED' });
    expect(await start()).toMatchObject({ kind: 'ok' });
    expect((await payments()).map((p) => p.status)).toEqual(['CLOSED', 'OPEN']);
  });

  it('never takes a second payment after one for the wrong amount, until that one has gone back', async () => {
    const open = await givenOpenSalePayment(sale.id, w.buyer.id, { amountPkr: 16_000 });
    trackers.set(open.tracker, { ...PAID, amountPaisa: 1 });
    expect(await start()).toEqual({ kind: 'needs-admin' });
    expect(await start()).toEqual({ kind: 'needs-admin' });
    await prisma.safepayPayment.update({ where: { id: open.paymentId }, data: { refundStatus: 'PENDING' } });
    expect(await start()).toEqual({ kind: 'needs-admin' });
    expect(createTracker).not.toHaveBeenCalled();
    await prisma.safepayPayment.update({ where: { id: open.paymentId }, data: { refundStatus: 'DONE', refundedAt: new Date() } });
    expect(await start()).toMatchObject({ kind: 'ok' });
  });

  it('two clicks at once end with one payment, and both get a link to it', async () => {
    const results = await Promise.all([start(), start()]);
    const all = await payments();
    expect(all).toHaveLength(1);
    for (const r of results) expect(r).toMatchObject({ kind: 'ok', checkoutUrl: expect.stringContaining(all[0].tracker) as string });
  });

  it('the next bidder starts a payment of their own, for their whole bid', async () => {
    await givenOpenSalePayment(sale.id, w.buyer.id, { amountPkr: 16_000 });
    await prisma.bid.create({ data: { auctionId: sale.auctionId, buyerId: w.otherBuyer.id, amount: 20_500 } });
    await prisma.auctionTransaction.update({ where: { id: sale.id }, data: { status: 'VOIDED', safepayRefusedAt: new Date() } });
    await offerToNextBidder(sale.id, w.seller.id);
    expect(await row()).toMatchObject({ safepayRefusedAt: null });
    expect(await start(sale.id, w.otherBuyer.id)).toMatchObject({ kind: 'ok' });
    expect(createTracker).toHaveBeenCalledExactlyOnceWith({ amountPkr: 20_500, orderId: sale.id });
    expect((await payments()).map((p) => p.payerId)).toEqual([w.buyer.id, w.otherBuyer.id]);
  });

  it.each([
    ['voided', { status: 'VOIDED' as const }, 'not-payable'],
    ['out of time', { paymentDueAt: new Date(Date.now() - 1_000) }, 'too-late'],
  ])('hands out no link when the sale is %s between "you may pay" and the link', async (_how, data, kind) => {
    const open = await givenOpenSalePayment(sale.id, w.buyer.id, { amountPkr: 16_000, linkAgeMs: HOUR });
    const [before] = await payments();
    fetchTracker.mockImplementationOnce(async () => {
      await prisma.auctionTransaction.update({ where: { id: sale.id }, data });
      return { state: 'OPEN', amountPaisa: 1_600_000, currency: 'PKR', feePaisa: null, cardHint: null };
    });
    expect(await start()).toEqual({ kind });
    expect(createCheckoutUrl).not.toHaveBeenCalled();
    const [after] = await payments();
    expect(after).toMatchObject({ id: open.paymentId, linkIssuedAt: before.linkIssuedAt });
  });

  it('when Safepay is down it says so, remembers it, and forgets it once a start works', async () => {
    createTracker.mockRejectedValueOnce(new SafepayUnavailableError('down'));
    expect(await start()).toEqual({ kind: 'gateway-error' });
    expect(await payments()).toEqual([]);
    expect((await row()).safepayRefusedAt).toBeInstanceOf(Date);
    expect(await adminNotices()).toEqual([]);
    expect(await start()).toMatchObject({ kind: 'ok' });
    expect((await row()).safepayRefusedAt).toBeNull();
  });

  it('does not open a second payment while it cannot tell whether the first was paid', async () => {
    await givenOpenSalePayment(sale.id, w.buyer.id, { amountPkr: 16_000 });
    fetchTracker.mockRejectedValueOnce(new SafepayUnavailableError('down'));
    expect(await start()).toEqual({ kind: 'gateway-error' });
    expect(createTracker).not.toHaveBeenCalled();
    expect((await row()).safepayRefusedAt).toBeInstanceOf(Date);
  });

  it('when Safepay says no, the admins hear of it once', async () => {
    createTracker.mockRejectedValue(new SafepayRefusedError('amount too large'));
    expect(await start()).toEqual({ kind: 'refused' });
    expect(await start()).toEqual({ kind: 'refused' });
    createTracker.mockImplementation(() => Promise.resolve('track_after_refusal'));
    expect((await row()).safepayRefusedAt).toBeInstanceOf(Date);
    expect(await adminNotices()).toMatchObject([{
      title: 'Safepay refused a payment',
      message: `Safepay would not start a payment of PKR 16,000 by Test Buyer for "Sale Payment Probe" (sale ${sale.id}). They cannot pay until this is solved.`,
    }]);
  });
});

describe('confirmSalePayment', () => {
  const confirm = (userId = w.buyer.id, id = sale.id) => confirmSalePayment(id, userId);

  it('answers what Safepay says now', async () => {
    expect(await confirm()).toBe('NONE');
    const open = await givenOpenSalePayment(sale.id, w.buyer.id, { amountPkr: 16_000 });
    expect(await confirm()).toBe('OPEN');
    paid(open.tracker);
    expect(await confirm()).toBe('PAID');
    expect(await row()).toMatchObject({ status: 'COMPLETED' });
    expect(await confirm()).toBe('PAID');
  });

  it('answers what is stored while Safepay cannot be reached', async () => {
    await givenOpenSalePayment(sale.id, w.buyer.id, { amountPkr: 16_000 });
    fetchTracker.mockRejectedValueOnce(new SafepayUnavailableError('down'));
    expect(await confirm()).toBe('OPEN');
  });

  it('a payment Safepay ended can be started again', async () => {
    const open = await givenOpenSalePayment(sale.id, w.buyer.id, { amountPkr: 16_000 });
    trackers.set(open.tracker, { state: 'CLOSED' });
    expect(await confirm()).toBe('NONE');
  });

  it('tells an earlier winner where their late money is, though the sale is no longer theirs', async () => {
    const open = await givenOpenSalePayment(sale.id, w.buyer.id, { amountPkr: 16_000 });
    await prisma.auctionTransaction.update({ where: { id: sale.id }, data: { winnerId: w.otherBuyer.id, depositApplied: 0 } });
    paid(open.tracker);
    expect(await confirm()).toBe('RETURNING');
    const set = (refundStatus: 'NEEDS_ADMIN' | 'DONE') => prisma.safepayPayment.update({ where: { id: open.paymentId }, data: { refundStatus } });
    await set('NEEDS_ADMIN');
    expect(await confirm()).toBe('NEEDS_ADMIN');
    await set('DONE');
    expect(await confirm()).toBe('RETURNED');
    // Nothing of it is the new winner's.
    expect(await confirm(w.otherBuyer.id)).toBe('NONE');
  });

  it('a second payment that goes back does not hide that the sale is paid', async () => {
    const { id, tracker } = await givenPaidSale(w);
    expect(tracker).toBeTruthy();
    const second = await givenOpenSalePayment(id, w.buyer.id);
    trackers.set(second.tracker, { ...PAID, amountPaisa: 2_100_000 });
    expect(await confirm(w.buyer.id, id)).toBe('PAID');
    expect(await prisma.safepayPayment.findUniqueOrThrow({ where: { id: second.paymentId } })).toMatchObject({ refundStatus: 'PENDING' });
  });

  it('tells a stranger nothing', async () => {
    await givenOpenSalePayment(sale.id, w.buyer.id, { amountPkr: 16_000 });
    expect(await confirm(w.otherBuyer.id)).toBeNull();
    expect(await confirm(w.buyer.id, 'nope')).toBeNull();
    expect(fetchTracker).not.toHaveBeenCalled();
  });
});
