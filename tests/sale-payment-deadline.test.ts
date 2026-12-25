/**
 * The payment deadline and a buyer who is paying on Safepay (design doc 2026-12-25, section 6.4): nobody
 * loses their deposit while their payment may still arrive, or because Safepay never let them pay.
 */
import { afterAll, beforeEach, describe, expect, it, vi } from 'vitest';
import type { SafepayConfig } from '../src/config/safepay.js';
import { fetchTracker, PAID, resetSafepay, trackers } from './helpers/safepay-fake.js';
import { SAFEPAY_TEST_CONFIG } from './helpers/safepay-config.js';

const safepayConfig = vi.hoisted(() => vi.fn<() => SafepayConfig | null>());
vi.mock('../src/config/safepay.js', () => ({ safepayConfig }));
vi.mock('../src/services/safepay.service.js', async (original) => (await import('./helpers/safepay-fake.js')).fakeSafepay(original));

const { prisma } = await import('../src/db/prisma.js');
const { redisConnection } = await import('../src/infra/redis.js');
const { SafepayUnavailableError } = await import('../src/services/safepay.service.js');
const { startSaleCheckout } = await import('../src/services/sale-payment.service.js');
const { voidOverduePayment } = await import('../src/services/auction-control.service.js');
const { seedWorld } = await import('./helpers/world.js');
const { givenOpenSalePayment, givenUnpaidSale } = await import('./helpers/sale-payment.js');

const MINUTE = 60 * 1000;
const HOUR = 60 * MINUTE;

let w: Awaited<ReturnType<typeof seedWorld>>;
/** The buyer's time to pay ran out a minute ago; their 5,000 deposit is at stake. */
let sale: { id: string; auctionId: string };

beforeEach(async () => {
  vi.spyOn(console, 'error').mockImplementation(() => undefined);
  resetSafepay();
  safepayConfig.mockReturnValue(SAFEPAY_TEST_CONFIG);
  w = await seedWorld();
  sale = await givenUnpaidSale(w, { finalAmount: 21_000, depositApplied: 5_000, dueInMs: -MINUTE });
});

afterAll(async () => {
  vi.restoreAllMocks();
  await prisma.$disconnect();
  redisConnection.disconnect();
});

const started = (linkAgeMs: number, payerId = w.buyer.id) => givenOpenSalePayment(sale.id, payerId, { amountPkr: 16_000, linkAgeMs });
const row = () => prisma.auctionTransaction.findUniqueOrThrow({ where: { id: sale.id } });
const deposit = () => prisma.auctionDeposit.findUniqueOrThrow({ where: { auctionId_bidderId: { auctionId: sale.auctionId, bidderId: w.buyer.id } } });
const entries = () => prisma.ledgerEntry.count({ where: { transactionId: sale.id } });

async function expectUntouched() {
  expect(await row()).toMatchObject({ status: 'PENDING' });
  expect(await deposit()).toMatchObject({ status: 'APPLIED' });
}
async function expectVoided(fate: 'FORFEITED' | 'RETURNING') {
  expect(await row()).toMatchObject({ status: 'VOIDED' });
  expect(await deposit()).toMatchObject({ status: fate });
  expect(await entries()).toBe(fate === 'FORFEITED' ? 1 : 0);
}

describe('an overdue sale', () => {
  it('whose payment did go through is completed, and nothing is kept', async () => {
    const { tracker } = await started(70 * MINUTE);
    trackers.set(tracker, { ...PAID, amountPaisa: 1_600_000 });
    expect(await voidOverduePayment(sale.id)).toEqual({ kind: 'paid' });
    expect(await row()).toMatchObject({ status: 'COMPLETED', paymentReference: tracker });
    expect(await deposit()).toMatchObject({ status: 'APPLIED' });
    expect(await entries()).toBe(0);
  });

  it('waits while the buyer still has a working link, and no longer', async () => {
    const { paymentId } = await started(30 * MINUTE);
    expect(await voidOverduePayment(sale.id)).toEqual({ kind: 'waiting' });
    await expectUntouched();
    const linkAge = (ms: number) => prisma.safepayPayment.update({ where: { id: paymentId }, data: { linkIssuedAt: new Date(Date.now() - ms) } });
    await linkAge(64 * MINUTE);
    expect(await voidOverduePayment(sale.id)).toEqual({ kind: 'waiting' });
    await linkAge(66 * MINUTE);
    expect(await voidOverduePayment(sale.id)).toEqual({ kind: 'ok' });
    await expectVoided('FORFEITED');
  });

  it('waits while Safepay cannot say whether they paid, however old the link', async () => {
    await started(5 * HOUR);
    fetchTracker.mockRejectedValueOnce(new SafepayUnavailableError('down'));
    expect(await voidOverduePayment(sale.id)).toEqual({ kind: 'waiting' });
    await expectUntouched();
    expect(await voidOverduePayment(sale.id)).toEqual({ kind: 'ok' });
  });

  it('asks about a payment we had given up on, too', async () => {
    const { paymentId, tracker } = await started(5 * HOUR);
    await prisma.safepayPayment.update({ where: { id: paymentId }, data: { status: 'CLOSED' } });
    trackers.set(tracker, { ...PAID, amountPaisa: 1_600_000 });
    expect(await voidOverduePayment(sale.id)).toEqual({ kind: 'paid' });
  });

  it('waits while a payment of the wrong amount is with an admin or on its way back, then gives the deposit back', async () => {
    const { paymentId, tracker } = await started(5 * HOUR);
    trackers.set(tracker, { ...PAID, amountPaisa: 1 });
    expect(await voidOverduePayment(sale.id)).toEqual({ kind: 'waiting' });
    expect(await voidOverduePayment(sale.id)).toEqual({ kind: 'waiting' });
    await prisma.safepayPayment.update({ where: { id: paymentId }, data: { refundStatus: 'PENDING' } });
    expect(await voidOverduePayment(sale.id)).toEqual({ kind: 'waiting' });
    await expectUntouched();
    // They could not pay again before it was back, and then their time was over.
    await prisma.safepayPayment.update({ where: { id: paymentId }, data: { refundStatus: 'DONE', refundedAt: new Date() } });
    expect(await voidOverduePayment(sale.id)).toEqual({ kind: 'ok' });
    await expectVoided('RETURNING');
  });

  it('keeps the deposit when that wrong payment was back in time to pay again', async () => {
    const { paymentId } = await started(5 * HOUR);
    await prisma.safepayPayment.update({
      where: { id: paymentId }, data: { status: 'CLOSED', refundStatus: 'DONE', refundedAt: new Date(Date.now() - 4 * HOUR) },
    });
    expect(await voidOverduePayment(sale.id)).toEqual({ kind: 'ok' });
    await expectVoided('FORFEITED');
  });

  it('gives the deposit back when Safepay did not let them start paying', async () => {
    await prisma.auctionTransaction.update({ where: { id: sale.id }, data: { safepayRefusedAt: new Date(Date.now() - HOUR) } });
    expect(await voidOverduePayment(sale.id)).toEqual({ kind: 'ok' });
    await expectVoided('RETURNING');
  });

  it('keeps it when a later start did work', async () => {
    await prisma.auctionTransaction.update({
      where: { id: sale.id }, data: { safepayRefusedAt: new Date(), paymentDueAt: new Date(Date.now() + MINUTE) },
    });
    expect(await startSaleCheckout(sale.id, w.buyer.id, { deliveryAddress: '12 Canal Road, Lahore', deliveryPhone: '0321 7654321' })).toMatchObject({ kind: 'ok' });
    const longAgo = new Date(Date.now() - 2 * HOUR);
    await prisma.auctionTransaction.update({ where: { id: sale.id }, data: { paymentDueAt: longAgo } });
    await prisma.safepayPayment.updateMany({ where: { transactionId: sale.id }, data: { linkIssuedAt: longAgo } });
    expect(await voidOverduePayment(sale.id)).toEqual({ kind: 'ok' });
    await expectVoided('FORFEITED');
  });

  it("is not held up by an earlier winner's payment", async () => {
    await started(MINUTE, w.otherBuyer.id);
    expect(await voidOverduePayment(sale.id)).toEqual({ kind: 'ok' });
    await expectVoided('FORFEITED');
    expect(fetchTracker).not.toHaveBeenCalled();
  });

  it('that nobody started to pay for is voided as before', async () => {
    expect(await voidOverduePayment(sale.id)).toEqual({ kind: 'ok' });
    await expectVoided('FORFEITED');
  });
});

it('a sale that still has time is left alone, and Safepay is not asked', async () => {
  await prisma.auctionTransaction.update({ where: { id: sale.id }, data: { paymentDueAt: new Date(Date.now() + HOUR) } });
  await started(MINUTE);
  expect(await voidOverduePayment(sale.id)).toEqual({ kind: 'wrong-state' });
  expect(await voidOverduePayment('nope')).toEqual({ kind: 'not-found' });
  await expectUntouched();
  expect(fetchTracker).not.toHaveBeenCalled();
});
