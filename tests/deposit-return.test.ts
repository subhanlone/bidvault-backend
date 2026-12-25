/**
 * Sending deposits back (design doc 2026-12-23, section 6.7): the worker's queue is the database, a
 * failed try is repeated with growing gaps, and after six an admin takes over.
 */
import { afterAll, beforeEach, describe, expect, it, vi } from 'vitest';
import request from 'supertest';
import type { SafepayConfig } from '../src/config/safepay.js';
import { resData } from './helpers/api.js';
import { fetchTracker, PAID, refundPayment, resetSafepay, trackers } from './helpers/safepay-fake.js';
import { SAFEPAY_TEST_CONFIG } from './helpers/safepay-config.js';

const safepayConfig = vi.hoisted(() => vi.fn<() => SafepayConfig | null>());
vi.mock('../src/config/safepay.js', () => ({ safepayConfig }));
vi.mock('../src/services/safepay.service.js', async (original) => (await import('./helpers/safepay-fake.js')).fakeSafepay(original));

const { createApp } = await import('../src/app.js');
const { prisma } = await import('../src/db/prisma.js');
const { redisConnection } = await import('../src/infra/redis.js');
const { closeAuction } = await import('../src/workers/close-auction.js');
const { startDepositCheckout } = await import('../src/services/deposit.service.js');
const { settlePayment } = await import('../src/services/safepay-settle.service.js');
const { markReturnDone, processDueReturns, retryReturn, RETURN_RETRY_DELAYS_MS } = await import('../src/services/safepay-return.service.js');
const { SafepayRefusedError, SafepayUnavailableError } = await import('../src/services/safepay.service.js');
const { seedWorld } = await import('./helpers/world.js');
const { givenDepositAuction, givenHeldDeposit, givenOpenDeposit } = await import('./helpers/deposit.js');

const app = createApp();
const auth = (token: string) => ({ Authorization: `Bearer ${token}` });
const minutes = (n: number) => n * 60_000;

type World = Awaited<ReturnType<typeof seedWorld>>;
let w: World;
let auctionId: string;
let due: { depositId: string; paymentId: string; tracker: string };

beforeEach(async () => {
  resetSafepay();
  safepayConfig.mockReturnValue(SAFEPAY_TEST_CONFIG);
  vi.spyOn(console, 'error').mockImplementation(() => undefined);
  w = await seedWorld();
  auctionId = (await givenDepositAuction(w)).id;
  due = await givenHeldDeposit(auctionId, w.buyer.id);
  trackers.set(due.tracker, PAID);
});

afterAll(async () => {
  vi.restoreAllMocks();
  await prisma.$disconnect();
  redisConnection.disconnect();
});

const payment = (id = due.paymentId) => prisma.safepayPayment.findUniqueOrThrow({ where: { id } });
const deposit = () => prisma.auctionDeposit.findUniqueOrThrow({ where: { id: due.depositId } });
const returned = (userId = w.buyer.id) => prisma.notification.findMany({ where: { userId, type: 'DEPOSIT_RETURNED' } });
const forAdmin = () => prisma.notification.findMany({ where: { userId: w.admin.id, type: 'DEPOSIT_NEEDS_ADMIN' } });
const audits = () => prisma.auditLog.findMany({ where: { entityType: 'AuctionDeposit' }, select: { actorUserId: true, action: true, entityId: true, metadata: true } });

describe('a deposit on its way back', () => {
  beforeEach(async () => {
    await closeAuction(auctionId);
  });

  it('is refunded in full, once, and the bidder is told where it went', async () => {
    expect(await processDueReturns()).toEqual({ done: 1, retrying: 0, needsAdmin: 0 });
    expect(refundPayment.mock.calls).toEqual([[due.tracker, 500_000]]);
    expect(await payment()).toMatchObject({ refundStatus: 'DONE', refundTries: 1, refundLastError: null });
    expect((await payment()).refundedAt).not.toBeNull();
    expect(await deposit()).toMatchObject({ status: 'RETURNED' });
    expect((await returned()).map((n) => n.message)).toEqual([
      'Safepay has returned your deposit payment of PKR 5,000 for "Deposit Probe" to your Visa •••1005. Your bank may take a few days to show it.',
    ]);

    expect(await processDueReturns()).toEqual({ done: 0, retrying: 0, needsAdmin: 0 });
    expect(refundPayment).toHaveBeenCalledTimes(1);
  });

  it('names no card when it was not paid by one', async () => {
    await prisma.safepayPayment.update({ where: { id: due.paymentId }, data: { cardHint: null } });
    await processDueReturns();
    expect((await returned())[0].message)
      .toBe('Safepay has returned your deposit payment of PKR 5,000 for "Deposit Probe" to the way you paid. It may take a few days to arrive.');
  });

  it('is only recorded when Safepay has already sent it back', async () => {
    trackers.set(due.tracker, { ...PAID, state: 'RETURNED' });
    expect(await processDueReturns()).toMatchObject({ done: 1 });
    expect(refundPayment).not.toHaveBeenCalled();
    expect(await deposit()).toMatchObject({ status: 'RETURNED' });
  });

  it('is tried again five minutes later when Safepay does not answer', async () => {
    const now = new Date();
    refundPayment.mockRejectedValueOnce(new SafepayUnavailableError('no answer '.repeat(60)));
    expect(await processDueReturns(now)).toEqual({ done: 0, retrying: 1, needsAdmin: 0 });
    const after = await payment();
    expect(after).toMatchObject({ refundStatus: 'PENDING', refundTries: 1, refundNextTryAt: new Date(now.getTime() + minutes(5)) });
    expect(after.refundLastError).toHaveLength(300);
    expect(await deposit()).toMatchObject({ status: 'RETURNING' });

    expect(await processDueReturns(new Date(now.getTime() + minutes(4)))).toEqual({ done: 0, retrying: 0, needsAdmin: 0 });
    expect(await processDueReturns(new Date(now.getTime() + minutes(5)))).toMatchObject({ done: 1 });
  });

  it('is not sent twice when the refund went through and only the answer was lost', async () => {
    refundPayment.mockImplementationOnce((tracker) => {
      trackers.set(tracker, { ...PAID, state: 'RETURNED' });
      return Promise.reject(new SafepayUnavailableError('timeout'));
    });
    await processDueReturns();
    expect(await processDueReturns(new Date(Date.now() + minutes(6)))).toMatchObject({ done: 1 });
    expect(refundPayment).toHaveBeenCalledTimes(1);
    expect(await returned()).toHaveLength(1);
  });

  it('waits 5, 15, 60, 180 and 480 minutes, then goes to the admins', async () => {
    expect(RETURN_RETRY_DELAYS_MS).toEqual([5, 15, 60, 180, 480].map(minutes));
    refundPayment.mockRejectedValue(new SafepayRefusedError('Safepay: refunding a payment failed (400): no'));
    try {
      let now = new Date();
      for (const delay of RETURN_RETRY_DELAYS_MS) {
        expect(await processDueReturns(now)).toMatchObject({ retrying: 1 });
        now = new Date(now.getTime() + delay);
        expect((await payment()).refundNextTryAt).toEqual(now);
      }
      expect(await processDueReturns(now)).toEqual({ done: 0, retrying: 0, needsAdmin: 1 });
      expect(await payment()).toMatchObject({ refundStatus: 'NEEDS_ADMIN', refundTries: 6, refundLastError: 'Safepay: refunding a payment failed (400): no' });
      expect(await deposit()).toMatchObject({ status: 'RETURNING' });
      expect((await forAdmin()).map((n) => n.message)).toEqual([
        `A deposit of PKR 5,000 for "Deposit Probe" could not be sent back after 6 tries (Safepay payment ${due.tracker}). Check it in the Safepay dashboard before you send any money by hand, then try again or mark it done in Transactions.`,
      ]);
      expect(await processDueReturns(new Date(now.getTime() + minutes(10_000)))).toEqual({ done: 0, retrying: 0, needsAdmin: 0 });
    } finally {
      refundPayment.mockImplementation(() => Promise.resolve());
    }
  });

  it('is not handed to an admin when the last try went through and only its answer was lost', async () => {
    await prisma.safepayPayment.update({ where: { id: due.paymentId }, data: { refundTries: 5 } });
    refundPayment.mockImplementationOnce((tracker) => {
      trackers.set(tracker, { ...PAID, state: 'RETURNED' });
      return Promise.reject(new SafepayUnavailableError('timeout'));
    });
    expect(await processDueReturns()).toEqual({ done: 1, retrying: 0, needsAdmin: 0 });
    expect(await deposit()).toMatchObject({ status: 'RETURNED' });
    expect(await forAdmin()).toHaveLength(0);
  });

  it('is sent once and announced once when two sweeps overlap', async () => {
    const [a, b] = await Promise.all([processDueReturns(), processDueReturns()]);
    expect(a.done + b.done).toBe(1);
    expect(refundPayment).toHaveBeenCalledTimes(1);
    expect(await returned()).toHaveLength(1);
  });

  it('does not hold up the others when it fails', async () => {
    const other = (await givenDepositAuction(w)).id;
    const second = await givenHeldDeposit(other, w.otherBuyer.id);
    trackers.set(second.tracker, PAID);
    await closeAuction(other);
    fetchTracker.mockRejectedValueOnce(new SafepayUnavailableError('down'));
    expect(await processDueReturns()).toEqual({ done: 1, retrying: 1, needsAdmin: 0 });
  });
});

describe('a second payment for one deposit', () => {
  const givenSecondPayment = () => prisma.safepayPayment.create({
    data: {
      depositId: due.depositId, tracker: 'track_second', amountPaisa: 500_000, status: 'PAID', paidAt: new Date(), cardHint: 'Mastercard •••0008',
      refundStatus: 'PENDING', refundNextTryAt: new Date(),
    },
  });

  it('goes back without touching the deposit it duplicates', async () => {
    await givenSecondPayment();
    trackers.set('track_second', PAID);
    expect(await processDueReturns()).toMatchObject({ done: 1 });
    expect(refundPayment.mock.calls).toEqual([['track_second', 500_000]]);
    expect(await deposit()).toMatchObject({ status: 'HELD' });
    expect(await payment()).toMatchObject({ refundStatus: null });
    expect((await returned())[0].message).toContain('Mastercard •••0008');
  });

  it('does not make the deposit look returned while the first payment is still on its way', async () => {
    await givenSecondPayment();
    trackers.set('track_second', PAID);
    await closeAuction(auctionId);
    fetchTracker.mockImplementation((tracker) => tracker === due.tracker
      ? Promise.reject(new SafepayUnavailableError('down'))
      : Promise.resolve({ amountPaisa: 500_000, currency: 'PKR', ...PAID }));
    try {
      expect(await processDueReturns()).toEqual({ done: 1, retrying: 1, needsAdmin: 0 });
      expect(await deposit()).toMatchObject({ status: 'RETURNING' });
    } finally {
      fetchTracker.mockImplementation((tracker) =>
        Promise.resolve({ state: 'OPEN', amountPaisa: 500_000, currency: 'PKR', feePaisa: null, cardHint: null, ...trackers.get(tracker) }));
    }
  });
});

describe('what an admin can do', () => {
  beforeEach(async () => {
    await closeAuction(auctionId);
    await prisma.safepayPayment.update({
      where: { id: due.paymentId },
      data: { refundStatus: 'NEEDS_ADMIN', refundTries: 6, refundLastError: 'Safepay said no', refundNextTryAt: null },
    });
  });

  it('sees the returns that need them, and only those', async () => {
    const other = await givenHeldDeposit((await givenDepositAuction(w)).id, w.otherBuyer.id);
    await prisma.safepayPayment.update({ where: { id: other.paymentId }, data: { refundStatus: 'PENDING', refundNextTryAt: new Date() } });
    const res = await request(app).get('/api/v1/admin/deposit-returns').set(auth(w.admin.token));
    expect(res.status).toBe(200);
    const buyer = await prisma.user.findUniqueOrThrow({ where: { id: w.buyer.id } });
    expect(resData(res)).toEqual({
      items: [{
        kind: 'DEPOSIT', paymentId: due.paymentId, auctionId, auctionTitle: 'Deposit Probe', bidderName: buyer.name, amount: 5_000, tracker: due.tracker,
        tries: 6, lastError: 'Safepay said no', createdAt: (await payment()).createdAt.toISOString(),
      }],
    });
  });

  it('tries again from the start, on the record', async () => {
    const res = await request(app).post(`/api/v1/admin/deposit-returns/${due.paymentId}/retry`).set(auth(w.admin.token));
    expect(res.status).toBe(200);
    expect(await payment()).toMatchObject({ refundStatus: 'PENDING', refundTries: 0 });
    expect(await audits()).toEqual([
      { actorUserId: w.admin.id, action: 'DEPOSIT_RETURN_RETRIED', entityId: due.depositId, metadata: { paymentId: due.paymentId } },
    ]);
    expect(await processDueReturns()).toMatchObject({ done: 1 });
    expect(await deposit()).toMatchObject({ status: 'RETURNED' });
  });

  it('marks one done that they returned by hand, on the record, and the bidder is told', async () => {
    const res = await request(app).post(`/api/v1/admin/deposit-returns/${due.paymentId}/mark-done`)
      .set(auth(w.admin.token)).send({ note: 'Refunded in the Safepay dashboard' });
    expect(res.status).toBe(200);
    expect(await payment()).toMatchObject({ refundStatus: 'DONE', refundResolvedByAdminId: w.admin.id });
    expect((await payment()).refundedAt).not.toBeNull();
    expect(await deposit()).toMatchObject({ status: 'RETURNED' });
    expect(await audits()).toEqual([{
      actorUserId: w.admin.id, action: 'DEPOSIT_RETURN_MARKED_DONE', entityId: due.depositId,
      metadata: { paymentId: due.paymentId, note: 'Refunded in the Safepay dashboard' },
    }]);
    expect((await returned()).map((n) => n.message)).toEqual(['BidVault has returned your deposit payment of PKR 5,000 for "Deposit Probe".']);
    expect(refundPayment).not.toHaveBeenCalled();
  });

  it('can do neither to a return that does not need them', async () => {
    await prisma.safepayPayment.update({ where: { id: due.paymentId }, data: { refundStatus: 'PENDING', refundNextTryAt: new Date() } });
    expect(await retryReturn(due.paymentId, w.admin.id)).toEqual({ kind: 'wrong-state' });
    expect(await markReturnDone(due.paymentId, w.admin.id, 'by hand')).toEqual({ kind: 'wrong-state' });
    expect(await retryReturn('nothing', w.admin.id)).toEqual({ kind: 'not-found' });
    expect(await markReturnDone('nothing', w.admin.id, 'by hand')).toEqual({ kind: 'not-found' });
    expect(await audits()).toEqual([]);
    const res = await request(app).post(`/api/v1/admin/deposit-returns/${due.paymentId}/retry`).set(auth(w.admin.token));
    expect(res.status).toBe(409);
  });

  it('must say why when marking one done', async () => {
    const res = await request(app).post(`/api/v1/admin/deposit-returns/${due.paymentId}/mark-done`).set(auth(w.admin.token)).send({ note: 'ok' });
    expect(res.status).toBe(400);
  });
});

describe('a payment Safepay reported with the wrong amount', () => {
  let wrong: { depositId: string; paymentId: string; tracker: string };

  beforeEach(async () => {
    wrong = await givenOpenDeposit(auctionId, w.otherBuyer.id);
    trackers.set(wrong.tracker, { ...PAID, amountPaisa: 400_000 });
    expect(await settlePayment(wrong.tracker)).toBe('mismatch');
  });

  it('goes back as the sum that was really paid, and the bidder can then pay the deposit', async () => {
    expect(await startDepositCheckout(auctionId, w.otherBuyer.id)).toEqual({ kind: 'needs-admin' });
    expect(await retryReturn(wrong.paymentId, w.admin.id)).toEqual({ kind: 'ok' });
    expect(await startDepositCheckout(auctionId, w.otherBuyer.id)).toEqual({ kind: 'needs-admin' });

    expect(await processDueReturns()).toMatchObject({ done: 1 });
    expect(refundPayment.mock.calls).toEqual([[wrong.tracker, 400_000]]);
    expect((await returned(w.otherBuyer.id))[0].message).toContain('PKR 4,000');
    trackers.set(wrong.tracker, { ...PAID, amountPaisa: 400_000, state: 'RETURNED' });
    expect(await startDepositCheckout(auctionId, w.otherBuyer.id)).toMatchObject({ kind: 'ok' });
  });

  it('keeps saying what was really paid when it cannot be sent back, and never states our sum', async () => {
    const what = `Safepay payment ${wrong.tracker} is for PKR 4000, not PKR 5000.`;
    expect((await payment(wrong.paymentId)).refundLastError).toBe(what);
    await retryReturn(wrong.paymentId, w.admin.id);
    await prisma.safepayPayment.update({ where: { id: wrong.paymentId }, data: { refundTries: 5 } });
    await prisma.notification.deleteMany();
    refundPayment.mockRejectedValueOnce(new SafepayRefusedError('Safepay said no'));
    expect(await processDueReturns()).toMatchObject({ needsAdmin: 1 });
    expect((await payment(wrong.paymentId)).refundLastError).toBe(what);
    const [notice] = await forAdmin();
    expect(notice.message).toContain(what);
    expect(notice.message).not.toContain('A deposit of PKR 5,000');
  });

  it('names no sum when an admin returned it by hand, because ours is not the one that was paid', async () => {
    expect(await markReturnDone(wrong.paymentId, w.admin.id, 'by hand')).toEqual({ kind: 'ok' });
    expect((await returned(w.otherBuyer.id)).map((n) => n.message)).toEqual(['BidVault has returned your deposit payment for "Deposit Probe".']);
    expect(await startDepositCheckout(auctionId, w.otherBuyer.id)).toMatchObject({ kind: 'ok' });
  });

  it('is never refunded in another currency', async () => {
    trackers.set(wrong.tracker, { ...PAID, currency: 'USD' });
    await retryReturn(wrong.paymentId, w.admin.id);
    expect(await processDueReturns()).toMatchObject({ retrying: 1 });
    expect(refundPayment).not.toHaveBeenCalled();
  });
});
