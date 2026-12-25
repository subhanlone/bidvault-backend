/**
 * A sale paid on Safepay is refunded on Safepay (design doc 2026-12-25, section 6.3): each of the five
 * ways a paid sale is refunded queues the sale's payment beside the deposit, and the worker sends both.
 */
import { afterAll, beforeEach, describe, expect, it, vi } from 'vitest';
import request from 'supertest';
import type { SafepayConfig } from '../src/config/safepay.js';
import { resData } from './helpers/api.js';
import { PAID, refundPayment, resetSafepay, trackers } from './helpers/safepay-fake.js';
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
const { processDueReturns } = await import('../src/services/safepay-return.service.js');
const { SafepayRefusedError } = await import('../src/services/safepay.service.js');
const { takedownListing } = await import('../src/services/auction-control.service.js');
const { raiseDispute, refundUnansweredReport, refundUnshippedSale, resolveDispute, NOT_SHIPPED_RESPONSE_DAYS } =
  await import('../src/services/fulfillment.service.js');
const { seedWorld } = await import('./helpers/world.js');
const { givenPaidSale, givenUnpaidSale } = await import('./helpers/sale-payment.js');

const app = createApp();
const auth = (token: string) => ({ Authorization: `Bearer ${token}` });
const HOUR = 60 * 60 * 1000;

type World = Awaited<ReturnType<typeof seedWorld>>;
let w: World;
/** Sold to the buyer for 21,000: a 5,000 deposit, and 16,000 paid on Safepay. */
let sale: Awaited<ReturnType<typeof givenPaidSale>>;
let depositTracker: string;

const paidOnSafepay = (tracker: string, rupees: number) => trackers.set(tracker, { ...PAID, amountPaisa: rupees * 100 });

beforeEach(async () => {
  resetSafepay();
  mail.send.mockClear();
  safepayConfig.mockReturnValue(SAFEPAY_TEST_CONFIG);
  vi.spyOn(console, 'error').mockImplementation(() => undefined);
  w = await seedWorld();
  sale = await givenPaidSale(w, { finalAmount: 21_000, depositApplied: 5_000 });
  depositTracker = (await prisma.safepayPayment.findFirstOrThrow({ where: { deposit: { auctionId: sale.auctionId } } })).tracker;
  paidOnSafepay(sale.tracker, 16_000);
  paidOnSafepay(depositTracker, 5_000);
});

afterAll(async () => {
  vi.restoreAllMocks();
  await prisma.$disconnect();
  redisConnection.disconnect();
});

const row = () => prisma.auctionTransaction.findUniqueOrThrow({ where: { id: sale.id } });
const payment = () => prisma.safepayPayment.findUniqueOrThrow({ where: { id: sale.paymentId } });
const notices = (userId: string, type: 'PAYMENT_RETURNED' | 'PAYMENT_NEEDS_ADMIN' | 'DEPOSIT_NEEDS_ADMIN') =>
  prisma.notification.findMany({ where: { userId, type } });
const refundBySeller = (id = sale.id) => refundUnshippedSale(id, { by: 'seller', userId: w.seller.id, reason: 'Broken in storage' });
const dispute = async () => {
  await prisma.auctionTransaction.update({ where: { id: sale.id }, data: { status: 'SHIPPED', shippedAt: new Date() } });
  await raiseDispute(sale.id, w.buyer.id, 'It arrived broken in two.');
  return prisma.dispute.findUniqueOrThrow({ where: { transactionId: sale.id } });
};

describe('every way a paid sale is refunded sends its Safepay payment back, beside the deposit', () => {
  it.each<[string, () => Promise<unknown>]>([
    ['by the seller', () => refundBySeller()],
    ['by an admin', () => refundUnshippedSale(sale.id, { by: 'admin', userId: w.admin.id, reason: 'Seller unreachable' })],
    ['by the worker, after an unanswered report', async () => {
      await prisma.auctionTransaction.update({
        where: { id: sale.id }, data: { notShippedReportedAt: new Date(Date.now() - (NOT_SHIPPED_RESPONSE_DAYS * 24 + 1) * HOUR) },
      });
      return refundUnansweredReport(sale.id);
    }],
    ['by a takedown', async () => {
      const { listingId } = await prisma.auction.findUniqueOrThrow({ where: { id: sale.auctionId } });
      return takedownListing(listingId, w.admin.id, 'Counterfeit');
    }],
    ['by a dispute decided for the buyer', async () => resolveDispute((await dispute()).id, w.admin.id, 'REFUND', 'Photos show the damage')],
  ])('%s', async (_by, refund) => {
    expect(await refund()).toEqual({ kind: 'ok' });
    expect(await row()).toMatchObject({ status: 'REFUNDED' });
    expect(await payment()).toMatchObject({ refundStatus: 'PENDING' });
    expect(refundPayment).not.toHaveBeenCalled();

    expect(await processDueReturns()).toMatchObject({ done: 2 });
    expect(new Map(refundPayment.mock.calls)).toEqual(new Map([[sale.tracker, 1_600_000], [depositTracker, 500_000]]));
    expect(await payment()).toMatchObject({ refundStatus: 'DONE' });
    expect(await row()).toMatchObject({ status: 'REFUNDED' });
  });

  it('a dispute decided for the seller sends nothing back', async () => {
    expect(await resolveDispute((await dispute()).id, w.admin.id, 'RELEASE', 'No damage found')).toEqual({ kind: 'ok' });
    expect(await prisma.safepayPayment.count({ where: { refundStatus: { not: null } } })).toBe(0);
  });

  it('a sale paid by the old gateway has nothing at Safepay to send back', async () => {
    const old = await givenUnpaidSale(w);
    await prisma.auctionTransaction.update({
      where: { id: old.id },
      data: { status: 'COMPLETED', paidAt: new Date(), paymentReference: 'PAY-old', paymentMethod: 'CARD', paymentAccountHint: 'Visa •••4242' },
    });
    expect(await refundBySeller(old.id)).toEqual({ kind: 'ok' });
    expect(await processDueReturns()).toEqual({ done: 0, retrying: 0, needsAdmin: 0 });
    expect(refundPayment).not.toHaveBeenCalled();
  });

  it("only the present winner's payment is queued by the refund, not an earlier winner's", async () => {
    const earlier = await prisma.safepayPayment.create({
      data: {
        transactionId: sale.id, payerId: w.otherBuyer.id, tracker: 'track_earlier', amountPaisa: 1_600_000, status: 'PAID', paidAt: new Date(),
      },
    });
    await refundBySeller();
    expect(await prisma.safepayPayment.findUniqueOrThrow({ where: { id: earlier.id } })).toMatchObject({ refundStatus: null });
  });
});

describe("a sale's payment on its way back", () => {
  beforeEach(async () => {
    await refundBySeller();
    // The deposit goes its own way (deposit-return.test.ts); here only the payment is due.
    await prisma.safepayPayment.updateMany({ where: { tracker: depositTracker }, data: { refundStatus: 'DONE' } });
  });

  it('tells the payer once Safepay has sent it, and where', async () => {
    expect(await notices(w.buyer.id, 'PAYMENT_RETURNED')).toEqual([]);
    expect(await processDueReturns()).toEqual({ done: 1, retrying: 0, needsAdmin: 0 });
    expect(await notices(w.buyer.id, 'PAYMENT_RETURNED')).toMatchObject([{
      title: 'Your payment was returned',
      message: 'Safepay has returned your payment of PKR 16,000 for "Sale Payment Probe" to your Visa •••1005. Your bank may take a few days to show it.',
    }]);
  });

  it('is sent once and announced once when two sweeps overlap', async () => {
    const now = new Date();
    await Promise.all([processDueReturns(now), processDueReturns(now)]);
    expect(refundPayment).toHaveBeenCalledTimes(1);
    expect(await notices(w.buyer.id, 'PAYMENT_RETURNED')).toHaveLength(1);
  });

  describe('after the last try failed', () => {
    beforeEach(async () => {
      await prisma.safepayPayment.update({ where: { id: sale.paymentId }, data: { refundTries: 5 } });
      refundPayment.mockRejectedValueOnce(new SafepayRefusedError('Safepay said no'));
      expect(await processDueReturns()).toMatchObject({ needsAdmin: 1 });
    });

    const act = (what: string, body?: object) =>
      request(app).post(`/api/v1/admin/deposit-returns/${sale.paymentId}/${what}`).set(auth(w.admin.token)).send(body);
    const audits = () => prisma.auditLog.findMany({ where: { action: { in: ['PAYMENT_RETURN_RETRIED', 'PAYMENT_RETURN_MARKED_DONE'] } } });

    it('goes to the admins, who see what it was for', async () => {
      const [notice] = await notices(w.admin.id, 'PAYMENT_NEEDS_ADMIN');
      expect(notice.title).toBe('A payment could not be sent back');
      expect(notice.message).toContain('A payment of PKR 16,000 for "Sale Payment Probe" could not be sent back after 6 tries');
      expect(await notices(w.admin.id, 'DEPOSIT_NEEDS_ADMIN')).toEqual([]);

      const res = await request(app).get('/api/v1/admin/deposit-returns').set(auth(w.admin.token));
      expect(resData(res)).toMatchObject({
        items: [{
          kind: 'SALE', paymentId: sale.paymentId, auctionId: sale.auctionId, auctionTitle: 'Sale Payment Probe', bidderName: 'Test Buyer',
          amount: 16_000, tracker: sale.tracker, tries: 6, lastError: 'Safepay said no',
        }],
      });
    });

    it('an admin tries again, on the record', async () => {
      expect((await act('retry')).status).toBe(200);
      expect(await audits()).toMatchObject([
        { action: 'PAYMENT_RETURN_RETRIED', entityType: 'AuctionTransaction', entityId: sale.id, metadata: { paymentId: sale.paymentId } },
      ]);
      expect(await processDueReturns()).toMatchObject({ done: 1 });
    });

    it('an admin marks it done by hand, on the record, and the payer is told', async () => {
      expect((await act('mark-done', { note: 'Refunded in the dashboard' })).status).toBe(200);
      expect(await audits()).toMatchObject([{
        action: 'PAYMENT_RETURN_MARKED_DONE', entityType: 'AuctionTransaction', entityId: sale.id,
        metadata: { paymentId: sale.paymentId, note: 'Refunded in the dashboard' },
      }]);
      expect((await notices(w.buyer.id, 'PAYMENT_RETURNED')).map((n) => n.message)).toEqual([
        'BidVault has returned your payment of PKR 16,000 for "Sale Payment Probe".',
      ]);
    });
  });
});

describe('what people are told about the refund', () => {
  const notice = async (userId: string, type: 'SALE_REFUNDED' | 'DISPUTE_RESOLVED') =>
    prisma.notification.findFirstOrThrow({ where: { userId, type } });
  const mailTo = async (to: string) => {
    await vi.waitFor(() => { expect(mail.send.mock.calls.some(([m]) => m.to === to)).toBe(true); });
    return mail.send.mock.calls.map(([m]) => m).filter((m) => m.to === to).at(-1)!;
  };

  it('the buyer hears that it is on its way, never that it has arrived', async () => {
    await refundUnshippedSale(sale.id, { by: 'admin', userId: w.admin.id, reason: 'Seller unreachable' });
    const { title, message } = await notice(w.buyer.id, 'SALE_REFUNDED');
    expect(title).toBe('Your refund is on its way');
    expect(message).toMatch(/^Your refund of PKR 16,000 for "Sale Payment Probe" is on its way\. Back to: Visa •••1005, through Safepay\./);
    expect(message).toContain('Your deposit of PKR 5,000 goes back to the card you paid it with, through Safepay.');
    const { subject, html } = await mailTo(w.buyer.email);
    expect(subject).toBe('Your refund is on its way — "Sale Payment Probe"');
    expect(html).toContain('PKR 16,000');
    for (const text of [title, message, subject, html]) expect(text).not.toMatch(/refunded|simulated/i);
  });

  it('and the same after a dispute', async () => {
    await resolveDispute((await dispute()).id, w.admin.id, 'REFUND', 'Photos show the damage');
    const { title, message } = await notice(w.buyer.id, 'DISPUTE_RESOLVED');
    expect(title).toBe('Dispute resolved — your refund is on its way');
    const { html } = await mailTo(w.buyer.email);
    for (const text of [title, message, html]) expect(text).not.toMatch(/refunded|simulated/i);
  });

  it('the seller hears of the refund, not of the card or of the way back', async () => {
    await refundUnshippedSale(sale.id, { by: 'admin', userId: w.admin.id, reason: 'Seller unreachable' });
    const { title, message } = await notice(w.seller.id, 'SALE_REFUNDED');
    expect(title).toBe('Sale refunded');
    expect(message).toMatch(/^The buyer of "Sale Payment Probe" was refunded PKR 21,000, their PKR 5,000 deposit included\./);
    const { html } = await mailTo(w.seller.email);
    for (const text of [message, html]) {
      expect(text).not.toMatch(/•••|Safepay|on its way/);
      expect(text).not.toContain(sale.tracker);
    }
  });

  it('a refund by the old gateway is told as before', async () => {
    const old = await givenUnpaidSale(w);
    await prisma.auctionTransaction.update({
      where: { id: old.id },
      data: { status: 'COMPLETED', paidAt: new Date(), paymentReference: 'PAY-old', paymentMethod: 'CARD', paymentAccountHint: 'Visa •••4242' },
    });
    await refundBySeller(old.id);
    const { title, message } = await notice(w.buyer.id, 'SALE_REFUNDED');
    expect(title).toBe('Purchase refunded');
    expect(message).toMatch(/^Refunded PKR 21,000 for "Sale Payment Probe"\. Back to: Visa •••4242\./);
    expect((await mailTo(w.buyer.email)).subject).toBe('Refunded — "Sale Payment Probe"');
  });

  describe('where they look it up', () => {
    const get = async (path: string, token: string) => resData(await request(app).get(`/api/v1${path}`).set(auth(token)));
    const refundIn = async (path: string, token: string) => (await get(path, token) as { refund: object }).refund;
    const setState = (tracker: string, refundStatus: 'PENDING' | 'DONE' | 'NEEDS_ADMIN') =>
      prisma.safepayPayment.update({ where: { tracker }, data: { refundStatus } });
    beforeEach(() => refundBySeller());

    it.each([['PENDING', 'ON_ITS_WAY'], ['DONE', 'SENT'], ['NEEDS_ADMIN', 'DELAYED']] as const)('a payment that is %s reads %s', async (stored, state) => {
      await setState(sale.tracker, stored);
      expect(await refundIn(`/payments/${sale.id}/invoice`, w.buyer.token)).toMatchObject({ state, depositState: 'ON_ITS_WAY' });
      expect(await refundIn(`/payments/${sale.id}/invoice`, w.admin.token)).toMatchObject({ state, depositState: 'ON_ITS_WAY' });
      const wins = await get('/payments/my-wins', w.buyer.token) as Array<{ transactionId: string; refund?: object }>;
      expect(wins.find((t) => t.transactionId === sale.id)?.refund).toMatchObject({ state, depositState: 'ON_ITS_WAY' });
      expect(wins.find((t) => t.transactionId === w.transactionId)).not.toHaveProperty('refund');
    });

    it('the deposit has its own state', async () => {
      await setState(depositTracker, 'DONE');
      expect(await refundIn(`/payments/${sale.id}/invoice`, w.buyer.token)).toMatchObject({ state: 'ON_ITS_WAY', depositState: 'SENT' });
    });

    it('a second payment that went back earlier does not decide it', async () => {
      const { depositId } = await prisma.safepayPayment.findUniqueOrThrow({ where: { tracker: depositTracker } });
      const twice = { status: 'PAID', paidAt: new Date(Date.now() + HOUR), refundStatus: 'DONE', amountPaisa: 1 } as const;
      await prisma.safepayPayment.createMany({
        data: [{ ...twice, depositId, tracker: 'track_twice_1' }, { ...twice, transactionId: sale.id, payerId: w.buyer.id, tracker: 'track_twice_2' }],
      });
      expect(await refundIn(`/payments/${sale.id}/invoice`, w.buyer.token)).toMatchObject({ state: 'ON_ITS_WAY', depositState: 'ON_ITS_WAY' });
    });

    it('a deposit that never counted toward this sale is not mentioned', async () => {
      // A second-chance buyer: their deposit went back when they lost the auction.
      await prisma.auctionTransaction.update({ where: { id: sale.id }, data: { depositApplied: 0 } });
      await setState(depositTracker, 'DONE');
      const refund = await refundIn(`/payments/${sale.id}/invoice`, w.buyer.token);
      expect(refund).toMatchObject({ amount: 21_000, state: 'ON_ITS_WAY' });
      expect(refund).not.toHaveProperty('depositState');
    });

    it("Safepay's own number for the payment is the buyer's, not the seller's", async () => {
      expect(JSON.stringify(await get(`/payments/${sale.id}/invoice`, w.buyer.token))).toContain(sale.tracker);
      expect(JSON.stringify(await get(`/payments/${sale.id}/invoice`, w.seller.token))).not.toContain(sale.tracker);
    });

    it('the seller is told neither', async () => {
      const invoice = await refundIn(`/payments/${sale.id}/invoice`, w.seller.token);
      const items = JSON.stringify(await get('/seller/items', w.seller.token));
      expect(invoice).toMatchObject({ amount: 21_000 });
      for (const text of [JSON.stringify(invoice), items]) expect(text).not.toMatch(/•••|ON_ITS_WAY|depositState/);
    });
  });
});
