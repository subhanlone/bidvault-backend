/**
 * What a deposit payment means (design doc 2026-12-23, 6.3): one function decides, always from what
 * Safepay says now, whoever asked -- the return page, the webhook or the worker's sweep.
 */
import { afterAll, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';
import { fetchTracker, PAID, resetSafepay, trackers } from './helpers/safepay-fake.js';

vi.mock('../src/services/safepay.service.js', async (original) => (await import('./helpers/safepay-fake.js')).fakeSafepay(original));

const { prisma } = await import('../src/db/prisma.js');
const { redisConnection } = await import('../src/infra/redis.js');
const { SafepayTrackerMissingError, SafepayUnavailableError } = await import('../src/services/safepay.service.js');
const { confirmDeposit, settleDepositPayment, sweepOpenDepositPayments, viewerDeposit } = await import('../src/services/deposit.service.js');
const { cancelAuction } = await import('../src/services/auction-control.service.js');
const { closeAuction } = await import('../src/workers/close-auction.js');
const { seedWorld } = await import('./helpers/world.js');
const { givenDepositAuction, givenHeldDeposit, givenOpenDeposit } = await import('./helpers/deposit.js');

const HOUR = 60 * 60 * 1000;
let w: Awaited<ReturnType<typeof seedWorld>>;

beforeAll(async () => {
  await prisma.$connect();
});

beforeEach(async () => {
  vi.spyOn(console, 'error').mockImplementation(() => undefined);
  resetSafepay();
  w = await seedWorld();
});

afterAll(async () => {
  vi.restoreAllMocks();
  await prisma.$disconnect();
  redisConnection.disconnect();
});

const deposit = (id: string) => prisma.auctionDeposit.findUniqueOrThrow({ where: { id } });
const payment = (id: string) => prisma.safepayPayment.findUniqueOrThrow({ where: { id } });
const notices = (type: 'DEPOSIT_RETURNING' | 'DEPOSIT_NEEDS_ADMIN') => prisma.notification.findMany({ where: { type } });

describe('settleDepositPayment', () => {
  it('paid at the very moment the auction ends: the money goes back, once, whichever comes first', async () => {
    const { id } = await givenDepositAuction(w);
    const open = await givenOpenDeposit(id, w.buyer.id);
    trackers.set(open.tracker, PAID);
    await Promise.all([closeAuction(id), settleDepositPayment(open.tracker)]);
    // Noticed after the close it is late; noticed before, it was held and the close returned it.
    expect(await deposit(open.depositId)).toMatchObject({ status: 'RETURNING' });
    expect(await payment(open.paymentId)).toMatchObject({ status: 'PAID', refundStatus: 'PENDING', refundTries: 0 });
    expect(await notices('DEPOSIT_RETURNING')).toHaveLength(1);
  });

  it('paid while the auction runs: the deposit is held', async () => {
    const { id } = await givenDepositAuction(w);
    const open = await givenOpenDeposit(id, w.buyer.id);
    trackers.set(open.tracker, PAID);
    await expect(settleDepositPayment(open.tracker)).resolves.toBe('held');
    expect(await deposit(open.depositId)).toMatchObject({ status: 'HELD' });
    const paid = await payment(open.paymentId);
    expect(paid).toMatchObject({ status: 'PAID', feePaisa: 31_675n, cardHint: 'Visa •••1005', refundStatus: null });
    expect(paid.paidAt).toBeInstanceOf(Date);
  });

  it.each([
    ['ended by the clock, not closed yet', { endTime: new Date(Date.now() - 1_000) }],
    ['closed', { status: 'CLOSED' as const }],
    ['cancelled', { status: 'CANCELLED' as const }],
  ])('paid, but the auction is %s: the money goes back and the bidder is told', async (_name, data) => {
    const { id } = await givenDepositAuction(w);
    const open = await givenOpenDeposit(id, w.buyer.id);
    await prisma.auction.update({ where: { id }, data });
    trackers.set(open.tracker, PAID);
    await expect(settleDepositPayment(open.tracker)).resolves.toBe('returning');
    expect(await deposit(open.depositId)).toMatchObject({ status: 'RETURNING' });
    const paid = await payment(open.paymentId);
    expect(paid).toMatchObject({ status: 'PAID', refundStatus: 'PENDING', refundTries: 0 });
    expect(paid.refundNextTryAt).toBeInstanceOf(Date);
    const told = await notices('DEPOSIT_RETURNING');
    expect(told).toHaveLength(1);
    expect(told[0]).toMatchObject({ userId: w.buyer.id });
    expect(told[0].message).toContain('Your deposit of PKR 5,000 is on its way back to your card.');
  });

  it('a second payment for a deposit already held goes back on its own', async () => {
    const { id } = await givenDepositAuction(w);
    const held = await givenHeldDeposit(id, w.buyer.id);
    const second = await prisma.safepayPayment.create({ data: { depositId: held.depositId, tracker: 'track_second', amountPaisa: 500_000, status: 'CLOSED' } });
    trackers.set('track_second', PAID);
    await expect(settleDepositPayment('track_second')).resolves.toBe('returning');
    expect(await deposit(held.depositId)).toMatchObject({ status: 'HELD' });
    expect(await payment(held.paymentId)).toMatchObject({ refundStatus: null });
    expect(await payment(second.id)).toMatchObject({ status: 'PAID', refundStatus: 'PENDING' });
  });

  it.each([['amount', { amountPaisa: 499_999 }], ['currency', { currency: 'USD' }]])('the wrong %s credits nothing and tells the admins and the bidder once', async (_name, wrong) => {
    const { id } = await givenDepositAuction(w);
    const open = await givenOpenDeposit(id, w.buyer.id);
    trackers.set(open.tracker, { ...PAID, ...wrong });
    await expect(settleDepositPayment(open.tracker)).resolves.toBe('mismatch');
    await expect(settleDepositPayment(open.tracker)).resolves.toBe('mismatch');
    expect(await deposit(open.depositId)).toMatchObject({ status: 'PENDING' });
    expect(await payment(open.paymentId)).toMatchObject({ status: 'CLOSED', refundStatus: 'NEEDS_ADMIN' });
    const told = await notices('DEPOSIT_NEEDS_ADMIN');
    expect(told.map((n) => n.userId).sort()).toEqual([w.admin.id, w.buyer.id].sort());
    expect(told.find((n) => n.userId === w.buyer.id)?.message).toContain('Please do not pay again.');
  });

  it.each(['CLOSED', 'RETURNED'] as const)('%s at Safepay: the payment is over and the deposit can be paid again', async (state) => {
    const { id } = await givenDepositAuction(w);
    const open = await givenOpenDeposit(id, w.buyer.id);
    trackers.set(open.tracker, { state });
    await expect(settleDepositPayment(open.tracker)).resolves.toBe('closed');
    expect(await payment(open.paymentId)).toMatchObject({ status: 'CLOSED', refundStatus: null });
    expect(await deposit(open.depositId)).toMatchObject({ status: 'PENDING' });
  });

  it('still open, as after a failed card: nothing is written', async () => {
    const { id } = await givenDepositAuction(w);
    const open = await givenOpenDeposit(id, w.buyer.id);
    const before = await payment(open.paymentId);
    await expect(settleDepositPayment(open.tracker)).resolves.toBe('open');
    expect(await payment(open.paymentId)).toEqual(before);
  });

  it('a tracker that is not ours is not even asked about', async () => {
    await expect(settleDepositPayment('track_unknown')).resolves.toBe('unknown');
    expect(fetchTracker).not.toHaveBeenCalled();
  });

  it('settling twice changes nothing the second time', async () => {
    const { id } = await givenDepositAuction(w);
    const open = await givenOpenDeposit(id, w.buyer.id);
    trackers.set(open.tracker, PAID);
    await settleDepositPayment(open.tracker);
    const before = await payment(open.paymentId);
    await expect(settleDepositPayment(open.tracker)).resolves.toBe('unchanged');
    expect(await payment(open.paymentId)).toEqual(before);
  });

  it('settled at the same moment by two callers: once', async () => {
    const { id } = await givenDepositAuction(w, { endsInMs: -1_000 });
    const open = await givenOpenDeposit(id, w.buyer.id);
    trackers.set(open.tracker, PAID);
    const results = await Promise.all([1, 2, 3].map(() => settleDepositPayment(open.tracker)));
    expect(results.sort()).toEqual(['returning', 'unchanged', 'unchanged']);
    expect(await notices('DEPOSIT_RETURNING')).toHaveLength(1);
  });

  it('a payment we had given up on still counts when Safepay says it was paid', async () => {
    const { id } = await givenDepositAuction(w);
    const open = await givenOpenDeposit(id, w.buyer.id);
    await prisma.safepayPayment.update({ where: { id: open.paymentId }, data: { status: 'CLOSED' } });
    trackers.set(open.tracker, PAID);
    await expect(settleDepositPayment(open.tracker)).resolves.toBe('held');
  });
});

describe('confirmDeposit, asked by the page on return', () => {
  it("settles the caller's own payment and answers what is stored", async () => {
    const { id } = await givenDepositAuction(w);
    const open = await givenOpenDeposit(id, w.buyer.id);
    await expect(confirmDeposit(id, w.buyer.id)).resolves.toEqual({ amount: 5_000, status: 'PENDING' });
    trackers.set(open.tracker, PAID);
    await expect(confirmDeposit(id, w.buyer.id)).resolves.toEqual({ amount: 5_000, status: 'HELD', cardHint: 'Visa •••1005' });
    await expect(confirmDeposit(id, w.otherBuyer.id)).resolves.toBeNull();
  });

  it('answers the stored status while Safepay cannot be reached', async () => {
    const { id } = await givenDepositAuction(w);
    await givenOpenDeposit(id, w.buyer.id);
    fetchTracker.mockRejectedValueOnce(new SafepayUnavailableError('down'));
    await expect(confirmDeposit(id, w.buyer.id)).resolves.toEqual({ amount: 5_000, status: 'PENDING' });
  });

  it('settles one the sweep had already closed, and does not ask again once paid', async () => {
    const { id } = await givenDepositAuction(w);
    const open = await givenOpenDeposit(id, w.buyer.id);
    await prisma.safepayPayment.update({ where: { id: open.paymentId }, data: { status: 'CLOSED' } });
    trackers.set(open.tracker, PAID);
    await expect(confirmDeposit(id, w.buyer.id)).resolves.toMatchObject({ status: 'HELD' });
    fetchTracker.mockClear();
    await confirmDeposit(id, w.buyer.id);
    expect(fetchTracker).not.toHaveBeenCalled();
  });
});

describe('viewerDeposit', () => {
  it("is the viewer's own deposit, or null", async () => {
    const { id } = await givenDepositAuction(w);
    await givenHeldDeposit(id, w.buyer.id);
    await expect(viewerDeposit(id, w.buyer.id)).resolves.toEqual({ amount: 5_000, status: 'HELD', cardHint: 'Visa •••1005' });
    await expect(viewerDeposit(id, w.otherBuyer.id)).resolves.toBeNull();
  });
});

describe('sweepOpenDepositPayments', () => {
  it('settles what was paid while nobody was looking', async () => {
    const { id } = await givenDepositAuction(w);
    const open = await givenOpenDeposit(id, w.buyer.id);
    trackers.set(open.tracker, PAID);
    await expect(sweepOpenDepositPayments()).resolves.toEqual({ checked: 1, closed: 0 });
    expect(await deposit(open.depositId)).toMatchObject({ status: 'HELD' });
  });

  it('gives up two hours after the last link, not after the first', async () => {
    const { id } = await givenDepositAuction(w);
    const stale = await givenOpenDeposit(id, w.buyer.id, 3 * HOUR);
    const renewed = await givenOpenDeposit(id, w.otherBuyer.id, 3 * HOUR);
    await prisma.safepayPayment.update({ where: { id: renewed.paymentId }, data: { linkIssuedAt: new Date(Date.now() - 10 * 60 * 1000) } });
    await expect(sweepOpenDepositPayments()).resolves.toEqual({ checked: 2, closed: 1 });
    expect(await payment(stale.paymentId)).toMatchObject({ status: 'CLOSED' });
    expect(await payment(renewed.paymentId)).toMatchObject({ status: 'OPEN' });
  });

  it('does not close a payment whose link was renewed while Safepay was being asked', async () => {
    const { id } = await givenDepositAuction(w);
    const open = await givenOpenDeposit(id, w.buyer.id, 3 * HOUR);
    fetchTracker.mockImplementationOnce(async () => {
      await prisma.safepayPayment.update({ where: { id: open.paymentId }, data: { linkIssuedAt: new Date() } });
      return { state: 'OPEN', amountPaisa: 500_000, currency: 'PKR', feePaisa: null, cardHint: null };
    });
    await expect(sweepOpenDepositPayments()).resolves.toEqual({ checked: 1, closed: 0 });
    expect(await payment(open.paymentId)).toMatchObject({ status: 'OPEN' });
  });

  it('gets round to every open payment, however many are ahead of it', async () => {
    for (let i = 0; i < 50; i++) await givenOpenDeposit((await givenDepositAuction(w)).id, w.buyer.id);
    const last = await givenOpenDeposit((await givenDepositAuction(w)).id, w.buyer.id);
    trackers.set(last.tracker, PAID);
    await sweepOpenDepositPayments();
    await sweepOpenDepositPayments();
    expect(await deposit(last.depositId)).toMatchObject({ status: 'HELD' });
  });

  it('gives up on a tracker Safepay does not have, but not on a new one', async () => {
    const { id } = await givenDepositAuction(w);
    const old = await givenOpenDeposit(id, w.buyer.id, 3 * HOUR);
    const fresh = await givenOpenDeposit(id, w.otherBuyer.id);
    fetchTracker.mockRejectedValueOnce(new SafepayTrackerMissingError('gone')).mockRejectedValueOnce(new SafepayTrackerMissingError('gone'));
    await expect(sweepOpenDepositPayments()).resolves.toEqual({ checked: 1, closed: 1 });
    expect(await payment(old.paymentId)).toMatchObject({ status: 'CLOSED' });
    expect(await payment(fresh.paymentId)).toMatchObject({ status: 'OPEN' });
  });

  it('asks again, for a day and once an hour, about a payment it gave up on', async () => {
    const { id } = await givenDepositAuction(w);
    const open = await givenOpenDeposit(id, w.buyer.id, 3 * HOUR);
    await expect(sweepOpenDepositPayments()).resolves.toEqual({ checked: 1, closed: 1 });
    trackers.set(open.tracker, PAID);
    await expect(sweepOpenDepositPayments()).resolves.toEqual({ checked: 0, closed: 0 });
    await expect(sweepOpenDepositPayments(new Date(Date.now() + 25 * HOUR))).resolves.toEqual({ checked: 0, closed: 0 });
    await expect(sweepOpenDepositPayments(new Date(Date.now() + 1.1 * HOUR))).resolves.toEqual({ checked: 1, closed: 0 });
    expect(await deposit(open.depositId)).toMatchObject({ status: 'HELD' });
  });

  it('one that Safepay fails on does not stop the others, and stays open', async () => {
    const { id } = await givenDepositAuction(w);
    const first = await givenOpenDeposit(id, w.buyer.id, 3 * HOUR);
    const second = await givenOpenDeposit(id, w.otherBuyer.id);
    trackers.set(second.tracker, PAID);
    fetchTracker.mockRejectedValueOnce(new SafepayUnavailableError('down'));
    await expect(sweepOpenDepositPayments()).resolves.toEqual({ checked: 1, closed: 0 });
    expect(await payment(first.paymentId)).toMatchObject({ status: 'OPEN' });
    expect(await deposit(second.depositId)).toMatchObject({ status: 'HELD' });
  });

  it('a bidder paid, then the seller cancelled before anyone noticed: the money goes back by itself', async () => {
    const { id } = await givenDepositAuction(w);
    const open = await givenOpenDeposit(id, w.buyer.id);
    trackers.set(open.tracker, PAID);
    const cancelled = await cancelAuction(id, { userId: w.seller.id, isAdmin: false, reason: 'Item broke' });
    expect(cancelled.kind).toBe('ok');
    await sweepOpenDepositPayments();
    expect(await deposit(open.depositId)).toMatchObject({ status: 'RETURNING' });
    expect(await payment(open.paymentId)).toMatchObject({ status: 'PAID', refundStatus: 'PENDING' });
  });
});
