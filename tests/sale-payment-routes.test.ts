/**
 * Paying for a won sale over HTTP (design doc 2026-12-25, sections 6.1 and 6.2), and who may see where the
 * item goes: the delivery address is saved before the buyer pays, and is the seller's to see only after.
 */
import { afterAll, afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import request from 'supertest';
import type { SafepayConfig } from '../src/config/safepay.js';
import { resData, resError } from './helpers/api.js';
import { SAFEPAY_TEST_CONFIG } from './helpers/safepay-config.js';
import { createTracker, fetchTracker, PAID, resetSafepay, trackers } from './helpers/safepay-fake.js';

const safepayConfig = vi.hoisted(() => vi.fn<() => SafepayConfig | null>());
vi.mock('../src/config/safepay.js', () => ({ safepayConfig }));
vi.mock('../src/services/safepay.service.js', async (original) => (await import('./helpers/safepay-fake.js')).fakeSafepay(original));

const { createApp } = await import('../src/app.js');
const { prisma } = await import('../src/db/prisma.js');
const { redisConnection } = await import('../src/infra/redis.js');
const { takeViolations } = await import('../src/middleware/response-contract.js');
const { SafepayRefusedError, SafepayUnavailableError } = await import('../src/services/safepay.service.js');
const { invalidateUserStatusCache } = await import('../src/services/user-status.service.js');
const { takedownListing } = await import('../src/services/auction-control.service.js');
const { SELLER_ITEM_TABS } = await import('../src/modules/seller-items/seller-item-stage.js');
const { seedWorld } = await import('./helpers/world.js');
const { givenOpenSalePayment, givenPaidSale, givenUnpaidSale } = await import('./helpers/sale-payment.js');

const app = createApp();
const auth = (token: string) => ({ Authorization: `Bearer ${token}` });
const DELIVERY = { deliveryAddress: '12 Canal Road, Lahore', deliveryPhone: '0321 7654321' };

let w: Awaited<ReturnType<typeof seedWorld>>;
let sale: { id: string; auctionId: string };

beforeEach(async () => {
  vi.spyOn(console, 'error').mockImplementation(() => undefined);
  safepayConfig.mockReturnValue(SAFEPAY_TEST_CONFIG);
  resetSafepay();
  w = await seedWorld();
  sale = await givenUnpaidSale(w, { finalAmount: 21_000, depositApplied: 5_000 });
});

afterEach(() => {
  expect(takeViolations()).toEqual([]);
});

afterAll(async () => {
  vi.restoreAllMocks();
  await prisma.$disconnect();
  redisConnection.disconnect();
});

const checkout = (id = sale.id, token = w.buyer.token, body: object = DELIVERY) =>
  request(app).post(`/api/v1/payments/${id}/checkout`).set(auth(token)).send(body);
const confirm = (id = sale.id, token = w.buyer.token) => request(app).post(`/api/v1/payments/${id}/confirm`).set(auth(token));

describe('POST /payments/{transactionId}/checkout', () => {
  it("answers a link to Safepay's page, and the sale stays unpaid", async () => {
    const res = await checkout();
    expect(res.status).toBe(200);
    expect(resData(res)).toEqual({ checkoutUrl: expect.stringContaining('https://safepay.test/checkout/') as string });
    expect(await prisma.auctionTransaction.findUniqueOrThrow({ where: { id: sale.id } })).toMatchObject({ status: 'PENDING', ...DELIVERY });
  });

  const answers = (res: Awaited<ReturnType<typeof checkout>>, status: number, error: string) => {
    expect([res.status, resError(res).error]).toEqual([status, error]);
  };

  it('says why it cannot be paid', async () => {
    answers(await checkout('nope'), 404, 'Transaction not found.');
    answers(await checkout(sale.id, w.otherBuyer.token), 403, 'Forbidden.');
    answers(await checkout((await givenPaidSale(w)).id), 409, 'This purchase has already been paid for.');
    const voided = await givenUnpaidSale(w);
    await prisma.auctionTransaction.update({ where: { id: voided.id }, data: { status: 'VOIDED' } });
    answers(await checkout(voided.id), 409, 'This purchase can no longer be paid.');
    answers(await checkout((await givenUnpaidSale(w, { dueInMs: -1_000 })).id), 409, 'The time to pay for this item has passed.');
  });

  it('says that BidVault removed the item, and where the deposit is', async () => {
    const { listingId } = await prisma.auction.findUniqueOrThrow({ where: { id: sale.auctionId } });
    await takedownListing(listingId, w.admin.id, 'Counterfeit');
    answers(await checkout(), 409, 'BidVault removed this item, so it can no longer be paid for. Your deposit is on its way back to your card.');
  });

  it('says what is wrong on the side of Safepay', async () => {
    createTracker.mockRejectedValueOnce(new SafepayUnavailableError('down'));
    answers(await checkout(), 502, 'Safepay could not start the payment. Try again.');
    createTracker.mockRejectedValueOnce(new SafepayRefusedError('no'));
    answers(await checkout(), 502, 'Safepay could not accept this payment. BidVault has been told.');
    const { tracker } = await givenOpenSalePayment(sale.id, w.buyer.id, { amountPkr: 16_000 });
    trackers.set(tracker, { ...PAID, amountPaisa: 1 });
    answers(await checkout(), 409, 'We are checking your earlier payment. Please do not pay again.');
    safepayConfig.mockReturnValue(null);
    answers(await checkout(), 503, 'Payments are switched off right now.');
  });

  it('needs an address and a phone', async () => {
    const res = await checkout(sale.id, w.buyer.token, { deliveryAddress: 'Lahore' });
    expect(res.status).toBe(400);
    expect(Object.keys(resError(res).details ?? {}).sort()).toEqual(['deliveryAddress', 'deliveryPhone']);
    expect(createTracker).not.toHaveBeenCalled();
  });

  it('is for signed-in buyers in good standing', async () => {
    expect((await request(app).post(`/api/v1/payments/${sale.id}/checkout`).send(DELIVERY)).status).toBe(401);
    await prisma.user.update({ where: { id: w.buyer.id }, data: { status: 'SUSPENDED' } });
    invalidateUserStatusCache(w.buyer.id);
    expect((await checkout()).status).toBe(403);
    expect((await confirm()).status).toBe(403);
    expect(createTracker).not.toHaveBeenCalled();
  });
});

describe('POST /payments/{transactionId}/confirm', () => {
  it('asks Safepay and answers where the payment stands', async () => {
    const { tracker } = await givenOpenSalePayment(sale.id, w.buyer.id, { amountPkr: 16_000 });
    expect(resData(await confirm())).toEqual({ transactionId: sale.id, payment: 'OPEN' });
    trackers.set(tracker, { ...PAID, amountPaisa: 1_600_000 });
    expect(resData(await confirm())).toEqual({ transactionId: sale.id, payment: 'PAID' });
  });

  it('answers 404 for a sale that is not theirs', async () => {
    const res = await confirm(sale.id, w.otherBuyer.token);
    expect([res.status, resError(res).error]).toEqual([404, 'Transaction not found.']);
    expect(fetchTracker).not.toHaveBeenCalled();
  });
});

describe('where the item goes', () => {
  const get = async (path: string, token: string) => resData(await request(app).get(`/api/v1${path}`).set(auth(token)));
  type ItemsPage = { items: Array<{ sale?: { transactionId: string } }> };
  /** My Items shows an item in the tab of its stage, so all are looked through. */
  const itemsSale = async () => {
    const pages = await Promise.all(SELLER_ITEM_TABS.map((tab) => get(`/seller/items?tab=${tab}`, w.seller.token)));
    return (pages as ItemsPage[]).flatMap((page) => page.items).find((i) => i.sale?.transactionId === sale.id)?.sale;
  };
  const sellerSees = async () => ({
    sales: (await get('/payments/my-sales', w.seller.token) as { items: Array<{ transactionId: string }> }).items.find((s) => s.transactionId === sale.id),
    items: await itemsSale(),
    invoice: await get(`/payments/${sale.id}/invoice`, w.seller.token),
  });

  it.each(['PENDING', 'VOIDED'] as const)('is not the seller\'s to see while the sale is %s', async (status) => {
    await checkout();
    await prisma.auctionTransaction.update({ where: { id: sale.id }, data: { status } });
    for (const [where, view] of Object.entries(await sellerSees())) {
      expect(view, where).toBeDefined();
      expect(view, where).not.toHaveProperty('deliveryAddress');
      expect(view, where).not.toHaveProperty('deliveryPhone');
    }
  });

  it('is, once it is paid, and still is after a refund', async () => {
    await checkout();
    for (const status of ['COMPLETED', 'REFUNDED'] as const) {
      await prisma.auctionTransaction.update({ where: { id: sale.id }, data: { status, paidAt: new Date() } });
      for (const [where, view] of Object.entries(await sellerSees())) expect(view, where).toMatchObject(DELIVERY);
    }
  });

  it("is always the buyer's and an admin's to see, also in My Wins to fill the form again", async () => {
    await checkout();
    expect(await get(`/payments/${sale.id}/invoice`, w.buyer.token)).toMatchObject(DELIVERY);
    expect(await get(`/payments/${sale.id}/invoice`, w.admin.token)).toMatchObject(DELIVERY);
    const wins = await get('/payments/my-wins', w.buyer.token) as Array<{ transactionId: string }>;
    expect(wins.find((t) => t.transactionId === sale.id)).toMatchObject(DELIVERY);
  });
});
