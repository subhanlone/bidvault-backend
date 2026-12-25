/**
 * What a sale's Safepay payment means (design doc 2026-12-25, section 6.2): decided in one place, from
 * what Safepay says now, whoever asked -- the return page, the webhook or the worker's sweep.
 */
import { createHmac } from 'node:crypto';
import { afterAll, beforeEach, describe, expect, it, vi } from 'vitest';
import request from 'supertest';
import type { SafepayConfig } from '../src/config/safepay.js';
import { fetchTracker, PAID, resetSafepay, trackers } from './helpers/safepay-fake.js';
import { SAFEPAY_TEST_CONFIG } from './helpers/safepay-config.js';

const mail = vi.hoisted(() => ({ send: vi.fn((_email: { to: string; subject: string; html: string }) => Promise.resolve({ data: { id: 'email_test' }, error: null })) }));
vi.mock('resend', () => ({
  Resend: class {
    emails = mail;
  },
}));
const safepayConfig = vi.hoisted(() => vi.fn<() => SafepayConfig | null>());
vi.mock('../src/config/safepay.js', () => ({ safepayConfig }));
vi.mock('../src/services/safepay.service.js', async (original) => (await import('./helpers/safepay-fake.js')).fakeSafepay(original));

const { createApp } = await import('../src/app.js');
const { prisma } = await import('../src/db/prisma.js');
const { redisConnection } = await import('../src/infra/redis.js');
const { settlePayment, sweepOpenPayments } = await import('../src/services/safepay-settle.service.js');
const { offerToNextBidder, takedownListing } = await import('../src/services/auction-control.service.js');
const { processDueReturns } = await import('../src/services/safepay-return.service.js');
const { seedWorld } = await import('./helpers/world.js');
const { givenOpenSalePayment, givenUnpaidSale } = await import('./helpers/sale-payment.js');

const app = createApp();
const HOUR = 60 * 60 * 1000;

let w: Awaited<ReturnType<typeof seedWorld>>;
/** The buyer won it for 21,000, has 16,000 left to pay after a 5,000 deposit, and is on Safepay's page. */
let sale: { id: string; auctionId: string };
let open: { paymentId: string; tracker: string };

const paid = (tracker: string, rupees = 16_000) => trackers.set(tracker, { ...PAID, amountPaisa: rupees * 100 });

beforeEach(async () => {
  vi.spyOn(console, 'error').mockImplementation(() => undefined);
  resetSafepay();
  mail.send.mockClear();
  safepayConfig.mockReturnValue(SAFEPAY_TEST_CONFIG);
  w = await seedWorld();
  sale = await givenUnpaidSale(w, { finalAmount: 21_000, depositApplied: 5_000 });
  await prisma.auctionTransaction.update({
    where: { id: sale.id }, data: { deliveryAddress: '12 Canal Road, Lahore', deliveryPhone: '0321 7654321', lastPaymentError: 'Your card was declined.' },
  });
  open = await givenOpenSalePayment(sale.id, w.buyer.id, { amountPkr: 16_000 });
});

afterAll(async () => {
  vi.restoreAllMocks();
  await prisma.$disconnect();
  redisConnection.disconnect();
});

const row = () => prisma.auctionTransaction.findUniqueOrThrow({ where: { id: sale.id } });
const payment = (id = open.paymentId) => prisma.safepayPayment.findUniqueOrThrow({ where: { id } });
const notices = (type: 'PAYMENT_RETURNING' | 'PAYMENT_NEEDS_ADMIN', userId = w.buyer.id) => prisma.notification.findMany({ where: { type, userId } });
const mailsTo = (to: string) => mail.send.mock.calls.filter(([m]) => m.to === to);
const voidIt = () => prisma.auctionTransaction.update({ where: { id: sale.id }, data: { status: 'VOIDED' } });
const adminVoid = () => request(app).post(`/api/v1/admin/transactions/${sale.id}/void`).set({ Authorization: `Bearer ${w.admin.token}` }).send({ reason: 'Buyer asked to cancel' });

async function expectReturning(why: string) {
  expect(await payment()).toMatchObject({ status: 'PAID', refundStatus: 'PENDING' });
  expect(await notices('PAYMENT_RETURNING')).toMatchObject([{
    title: 'Your payment is on its way back',
    message: `Your payment of PKR 16,000 for "Sale Payment Probe" arrived, but ${why}. It is on its way back to your card.`,
  }]);
}

describe('settling a sale payment', () => {
  it('paid: the sale is completed, and both sides are told once', async () => {
    paid(open.tracker);
    await expect(settlePayment(open.tracker)).resolves.toBe('paid');
    const done = await row();
    expect(done).toMatchObject({
      status: 'COMPLETED', paymentReference: open.tracker, paymentMethod: 'SAFEPAY', paymentAccountHint: 'Visa •••1005', lastPaymentError: null,
    });
    expect(done.paidAt).toBeInstanceOf(Date);
    expect(done.shipByAt!.getTime()).toBeGreaterThan(done.paidAt!.getTime());
    expect(await payment()).toMatchObject({ status: 'PAID', feePaisa: 31_675n, cardHint: 'Visa •••1005', refundStatus: null });
    await vi.waitFor(() => { expect(mailsTo(w.seller.email)).toHaveLength(1); });
    expect(mailsTo(w.buyer.email)).toHaveLength(1);
    expect(mailsTo(w.seller.email)[0][0].html).toContain('12 Canal Road, Lahore');
  });

  it('paid after the deadline, before the sale was voided: it still counts', async () => {
    await prisma.auctionTransaction.update({ where: { id: sale.id }, data: { paymentDueAt: new Date(Date.now() - HOUR) } });
    paid(open.tracker);
    await expect(settlePayment(open.tracker)).resolves.toBe('paid');
    expect(await row()).toMatchObject({ status: 'COMPLETED' });
  });

  it('paid after the sale was voided: the money goes back', async () => {
    await voidIt();
    paid(open.tracker);
    await expect(settlePayment(open.tracker)).resolves.toBe('returning');
    expect(await row()).toMatchObject({ status: 'VOIDED', paymentReference: null });
    await expectReturning('the sale was cancelled');
    expect(mail.send).not.toHaveBeenCalled();
  });

  it('paid by an earlier winner after the item went to the next bidder: theirs goes back, the new buyer still owes', async () => {
    await prisma.bid.create({ data: { auctionId: sale.auctionId, buyerId: w.otherBuyer.id, amount: 20_500 } });
    await voidIt();
    expect(await offerToNextBidder(sale.id, w.seller.id)).toEqual({ kind: 'ok' });
    paid(open.tracker);
    await expect(settlePayment(open.tracker)).resolves.toBe('returning');
    expect(await row()).toMatchObject({ status: 'PENDING', winnerId: w.otherBuyer.id, paymentReference: null });
    await expectReturning('the item was offered to another bidder');
    expect(await notices('PAYMENT_RETURNING', w.otherBuyer.id)).toEqual([]);

    // And the refund goes to the one who paid.
    expect(await processDueReturns()).toMatchObject({ done: 1 });
    expect(await prisma.notification.count({ where: { type: 'PAYMENT_RETURNED', userId: w.buyer.id } })).toBe(1);
  });

  it('paid after BidVault removed the item: the money goes back', async () => {
    const { listingId } = await prisma.auction.findUniqueOrThrow({ where: { id: sale.auctionId } });
    expect(await takedownListing(listingId, w.admin.id, 'Counterfeit')).toEqual({ kind: 'ok' });
    paid(open.tracker);
    await expect(settlePayment(open.tracker)).resolves.toBe('returning');
    await expectReturning('BidVault removed the item');
  });

  it('paid twice: the second payment goes back and the sale stays paid by the first', async () => {
    await prisma.auctionTransaction.update({
      where: { id: sale.id }, data: { status: 'COMPLETED', paidAt: new Date(), paymentReference: 'track_first', paymentMethod: 'SAFEPAY' },
    });
    paid(open.tracker);
    await expect(settlePayment(open.tracker)).resolves.toBe('returning');
    expect(await row()).toMatchObject({ status: 'COMPLETED', paymentReference: 'track_first' });
    await expectReturning('you had already paid');
  });

  it.each([
    ['amount', { ...PAID, amountPaisa: 1_500_000 }, 'is for PKR 15000, not PKR 16000.'],
    ['currency', { ...PAID, amountPaisa: 1_600_000, currency: 'USD' }, 'is for USD 16000, not PKR 16000.'],
  ])('the wrong %s: nothing is credited and the admins are told', async (_what, view, says) => {
    trackers.set(open.tracker, view);
    await expect(settlePayment(open.tracker)).resolves.toBe('mismatch');
    await expect(settlePayment(open.tracker)).resolves.toBe('mismatch');
    expect(await row()).toMatchObject({ status: 'PENDING', paymentReference: null, safepayRefusedAt: null });
    expect(await payment()).toMatchObject({ status: 'CLOSED', refundStatus: 'NEEDS_ADMIN', refundLastError: `Safepay payment ${open.tracker} ${says}` });
    expect(await notices('PAYMENT_NEEDS_ADMIN', w.admin.id)).toMatchObject([{ title: 'A payment needs you' }]);
    expect(await notices('PAYMENT_NEEDS_ADMIN')).toMatchObject([{
      title: 'We are checking your payment',
      message: 'Safepay reported a different amount from the one we asked for. BidVault is checking it. Please do not pay again.',
    }]);
  });

  it('a price above what a 4-byte column held in paisa', async () => {
    const big = await givenUnpaidSale(w, { finalAmount: 1_900_000_000 });
    await prisma.auctionTransaction.update({ where: { id: big.id }, data: { deliveryAddress: '12 Canal Road, Lahore', deliveryPhone: '0321 7654321' } });
    const bigPayment = await givenOpenSalePayment(big.id, w.buyer.id, { amountPkr: 1_900_000_000 });
    paid(bigPayment.tracker, 1_900_000_000);
    await expect(settlePayment(bigPayment.tracker)).resolves.toBe('paid');
  });

  it('cancelled at Safepay is closed; a failed card, or no try at all, stays open', async () => {
    await expect(settlePayment(open.tracker)).resolves.toBe('open');
    trackers.set(open.tracker, { state: 'CLOSED' });
    await expect(settlePayment(open.tracker)).resolves.toBe('closed');
    expect(await payment()).toMatchObject({ status: 'CLOSED', refundStatus: null });
    expect(await row()).toMatchObject({ status: 'PENDING' });
  });

  it('asked again and again, also at the same moment, it is paid once', async () => {
    paid(open.tracker);
    const results = await Promise.all([1, 2, 3].map(() => settlePayment(open.tracker)));
    expect([...results].sort()).toEqual(['paid', 'unchanged', 'unchanged']);
    await expect(settlePayment(open.tracker)).resolves.toBe('unchanged');
    await vi.waitFor(() => { expect(mailsTo(w.seller.email)).toHaveLength(1); });
    expect(mailsTo(w.buyer.email)).toHaveLength(1);
  });

  it('paid at the moment an admin voids the sale: paid, or voided with the money going back, never both or neither', async () => {
    paid(open.tracker);
    const [settled, voided] = await Promise.all([settlePayment(open.tracker), adminVoid()]);
    const { status } = await row();
    if (settled === 'paid') {
      expect(voided.status).toBe(409);
      expect(status).toBe('COMPLETED');
      expect(await payment()).toMatchObject({ refundStatus: null });
    } else {
      expect(settled).toBe('returning');
      expect(voided.status).toBe(200);
      expect(status).toBe('VOIDED');
      expect(await payment()).toMatchObject({ refundStatus: 'PENDING' });
    }
  });
});

describe('who asks', () => {
  it("Safepay's webhook", async () => {
    paid(open.tracker);
    const body = JSON.stringify({ data: { tracker: open.tracker } });
    const signature = createHmac('sha512', SAFEPAY_TEST_CONFIG.webhookSecret!).update(body).digest('hex');
    const res = await request(app).post('/api/v1/payments/webhooks/safepay').set('Content-Type', 'application/json').set('X-SFPY-SIGNATURE', signature).send(body);
    expect(res.status).toBe(200);
    await vi.waitFor(async () => { expect(await row()).toMatchObject({ status: 'COMPLETED' }); });
  });

  it("the worker's sweep", async () => {
    paid(open.tracker);
    await expect(sweepOpenPayments()).resolves.toEqual({ checked: 1, closed: 0 });
    expect(await row()).toMatchObject({ status: 'COMPLETED' });
    await expect(sweepOpenPayments()).resolves.toEqual({ checked: 0, closed: 0 });
  });

  it('the sweep gives up on one nobody paid, and still finds it paid later', async () => {
    await prisma.safepayPayment.update({ where: { id: open.paymentId }, data: { linkIssuedAt: new Date(Date.now() - 3 * HOUR) } });
    await expect(sweepOpenPayments()).resolves.toEqual({ checked: 1, closed: 1 });
    expect(await payment()).toMatchObject({ status: 'CLOSED' });
    paid(open.tracker);
    await expect(sweepOpenPayments(new Date(Date.now() + 1.1 * HOUR))).resolves.toEqual({ checked: 1, closed: 0 });
    expect(await row()).toMatchObject({ status: 'COMPLETED' });
    expect(fetchTracker).toHaveBeenCalledTimes(2);
  });
});
