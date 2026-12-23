/**
 * The winner's deposit when their sale does not go through (design doc 2026-12-23, section 6.6): kept
 * when they do not pay in time, sent back in every other case.
 */
import { afterAll, beforeEach, describe, expect, it, vi } from 'vitest';
import request from 'supertest';
import { resData } from './helpers/api.js';

const mail = vi.hoisted(() => ({ send: vi.fn((_email: { to: string; subject: string; html: string }) => Promise.resolve({ data: { id: 'email_test' }, error: null })) }));
vi.mock('resend', () => ({
  Resend: class {
    emails = mail;
  },
}));

const { createApp } = await import('../src/app.js');
const { prisma } = await import('../src/db/prisma.js');
const { redisConnection } = await import('../src/infra/redis.js');
const { closeAuction } = await import('../src/workers/close-auction.js');
const { offerToNextBidder, relistFromVoidedTransaction, takedownListing, voidOverduePayment } = await import('../src/services/auction-control.service.js');
const { confirmDelivery, markShipped, raiseDispute, refundUnansweredReport, refundUnshippedSale, resolveDispute, NOT_SHIPPED_RESPONSE_DAYS } =
  await import('../src/services/fulfillment.service.js');
const { APPROVED_TEST_CARD } = await import('../src/services/payment-gateway.service.js');
const { seedWorld } = await import('./helpers/world.js');
const { givenDepositAuction, givenHeldDeposit } = await import('./helpers/deposit.js');

const app = createApp();
const auth = (token: string) => ({ Authorization: `Bearer ${token}` });
const HOUR = 60 * 60 * 1000;

type World = Awaited<ReturnType<typeof seedWorld>>;
let w: World;
let auctionId: string;
let saleId: string;

/** Sold to the buyer for 21,000, who paid a 5,000 deposit; otherBuyer was the runner-up at 20,500. */
beforeEach(async () => {
  vi.spyOn(console, 'error').mockImplementation(() => undefined);
  w = await seedWorld();
  auctionId = (await givenDepositAuction(w)).id;
  await givenHeldDeposit(auctionId, w.buyer.id);
  await givenHeldDeposit(auctionId, w.otherBuyer.id);
  await prisma.bid.createMany({
    data: [{ auctionId, buyerId: w.otherBuyer.id, amount: 20_500 }, { auctionId, buyerId: w.buyer.id, amount: 21_000 }],
  });
  await prisma.auction.update({ where: { id: auctionId }, data: { currentBid: 21_000, bidCount: 2 } });
  await closeAuction(auctionId);
  saleId = (await sale()).id;
});

afterAll(async () => {
  vi.restoreAllMocks();
  await prisma.$disconnect();
  redisConnection.disconnect();
});

const sale = () => prisma.auctionTransaction.findUniqueOrThrow({ where: { auctionId } });
const depositOf = (bidderId: string) =>
  prisma.auctionDeposit.findUniqueOrThrow({ where: { auctionId_bidderId: { auctionId, bidderId } }, include: { payments: true } });
const ledger = () => prisma.ledgerEntry.findMany({ where: { transactionId: saleId }, orderBy: { createdAt: 'asc' } });
const balance = async () => (await prisma.user.findUniqueOrThrow({ where: { id: w.seller.id } })).ledgerBalance;
const notices = (userId: string, type: 'DEPOSIT_FORFEITED' | 'DEPOSIT_RETURNING') => prisma.notification.findMany({ where: { userId, type } });
const runOutOfTime = () => prisma.auctionTransaction.update({ where: { id: saleId }, data: { paymentDueAt: new Date(Date.now() - HOUR) } });

async function expectReturned() {
  const deposit = await depositOf(w.buyer.id);
  expect(deposit).toMatchObject({ status: 'RETURNING', payments: [{ refundStatus: 'PENDING' }] });
  expect(await notices(w.buyer.id, 'DEPOSIT_RETURNING')).toHaveLength(1);
  expect(await notices(w.buyer.id, 'DEPOSIT_FORFEITED')).toHaveLength(0);
  expect(await ledger()).toHaveLength(0);
}

describe('the winner does not pay in time', () => {
  beforeEach(runOutOfTime);

  it('loses the deposit: 90% to the seller, 10% to BidVault, and both are told', async () => {
    const before = await balance();
    expect(await voidOverduePayment(saleId)).toEqual({ kind: 'ok' });
    expect(await depositOf(w.buyer.id)).toMatchObject({ status: 'FORFEITED', payments: [{ refundStatus: null }] });
    expect(await ledger()).toMatchObject([{ sellerId: w.seller.id, kind: 'FORFEITED_DEPOSIT', amount: 4_500, platformShare: 500 }]);
    expect(await balance()).toBe(before + 4_500);
    expect((await notices(w.buyer.id, 'DEPOSIT_FORFEITED')).map((n) => n.message))
      .toEqual(['You did not pay for "Deposit Probe" in time, so your deposit of PKR 5,000 was kept.']);
    expect((await notices(w.seller.id, 'DEPOSIT_FORFEITED')).map((n) => n.message)).toEqual([
      'The winner of "Deposit Probe" did not pay. PKR 4,500 of their PKR 5,000 deposit has been added to your earnings; BidVault kept PKR 500.',
    ]);
  });

  it('is only charged for it once', async () => {
    const before = await balance();
    const results = await Promise.all([voidOverduePayment(saleId), voidOverduePayment(saleId)]);
    expect(results.map((r) => r.kind).sort()).toEqual(['ok', 'wrong-state']);
    expect(await ledger()).toHaveLength(1);
    expect(await balance()).toBe(before + 4_500);
  });

  it('gets it back if they are suspended at that moment, because they could not have paid', async () => {
    const before = await balance();
    await prisma.user.update({ where: { id: w.buyer.id }, data: { status: 'SUSPENDED' } });
    await voidOverduePayment(saleId);
    await expectReturned();
    expect(await balance()).toBe(before);
  });

  it('loses it if they were suspended and reinstated before the deadline', async () => {
    await prisma.user.update({ where: { id: w.buyer.id }, data: { status: 'SUSPENDED' } });
    await prisma.user.update({ where: { id: w.buyer.id }, data: { status: 'ACTIVE' } });
    await voidOverduePayment(saleId);
    expect(await depositOf(w.buyer.id)).toMatchObject({ status: 'FORFEITED' });
  });

  it('changes nothing about a sale with no deposit', async () => {
    const before = await prisma.notification.count();
    const seededBalance = await balance();
    await prisma.auctionTransaction.update({ where: { id: w.transactionId }, data: { paymentDueAt: new Date(Date.now() - HOUR) } });
    expect(await voidOverduePayment(w.transactionId)).toEqual({ kind: 'ok' });
    expect(await prisma.ledgerEntry.count({ where: { transactionId: w.transactionId } })).toBe(0);
    expect(await balance()).toBe(seededBalance);
    expect(await prisma.notification.count()).toBe(before);
  });

  it('and the next bidder then pays their whole bid, so the seller is paid twice for one item', async () => {
    const before = await balance();
    await voidOverduePayment(saleId);
    expect(await offerToNextBidder(saleId, w.seller.id)).toEqual({ kind: 'ok' });
    expect(await sale()).toMatchObject({ winnerId: w.otherBuyer.id, finalAmount: 20_500, depositApplied: 0, status: 'PENDING' });

    const paid = await request(app).post(`/api/v1/payments/${saleId}/pay`).set(auth(w.otherBuyer.token))
      .send({ method: 'CARD', cardNumber: APPROVED_TEST_CARD, deliveryAddress: '123 Test Street, Karachi', deliveryPhone: '03001234567' });
    expect(resData<{ status: string }>(paid).status).toBe('COMPLETED');
    await markShipped(saleId, w.seller.id);

    const payoutAt = async () => {
      const res = await request(app).get('/api/v1/seller/items?tab=sold').set(auth(w.seller.token));
      const { items } = resData<{ items: Array<{ sale?: { transactionId: string; payoutAt?: string } }> }>(res);
      const item = items.find((i) => i.sale?.transactionId === saleId);
      expect(item).toBeDefined();
      return item!.sale!.payoutAt;
    };
    expect(await payoutAt()).toBeUndefined();

    expect(await confirmDelivery(saleId, { requireWinnerId: w.otherBuyer.id })).toEqual({ kind: 'ok' });
    expect(await payoutAt()).toBeDefined();
    expect((await ledger()).map((e) => [e.kind, e.amount, e.platformShare])).toEqual([['FORFEITED_DEPOSIT', 4_500, 500], ['SALE', 20_500, 0]]);
    expect(await balance()).toBe(before + 4_500 + 20_500);
  });
});

describe('the item is removed after the deposit was kept', () => {
  const REASON = 'Counterfeit';
  const TAKEN_BACK = "The PKR 4,500 you received from a winner's deposit has been taken back from your earnings.";
  let before: number;
  let listingId: string;

  beforeEach(async () => {
    before = await balance();
    ({ listingId } = await prisma.auction.findUniqueOrThrow({ where: { id: auctionId } }));
    await runOutOfTime();
    expect(await voidOverduePayment(saleId)).toEqual({ kind: 'ok' });
    expect(await balance()).toBe(before + 4_500);
  });

  const depositEarnings = async () => {
    const res = await request(app).get('/api/v1/payments/earnings').set(auth(w.seller.token));
    return resData<{ entries: Array<{ kind: string }> }>(res).entries.filter((e) => e.kind === 'FORFEITED_DEPOSIT');
  };
  const removalNotices = async () =>
    (await prisma.notification.findMany({ where: { userId: w.seller.id, type: 'LISTING_REMOVED' }, orderBy: { createdAt: 'asc' } })).map((n) => n.message);
  const payAsNextBidder = async () => {
    expect(await offerToNextBidder(saleId, w.seller.id)).toEqual({ kind: 'ok' });
    const paid = await request(app).post(`/api/v1/payments/${saleId}/pay`).set(auth(w.otherBuyer.token))
      .send({ method: 'CARD', cardNumber: APPROVED_TEST_CARD, deliveryAddress: '123 Test Street, Karachi', deliveryPhone: '03001234567' });
    expect(resData<{ status: string }>(paid).status).toBe('COMPLETED');
  };

  async function expectGivenBack() {
    expect(await depositOf(w.buyer.id)).toMatchObject({ status: 'RETURNING', payments: [{ refundStatus: 'PENDING' }] });
    expect((await notices(w.buyer.id, 'DEPOSIT_RETURNING')).map((n) => n.message))
      .toEqual(['BidVault removed "Deposit Probe", so the PKR 5,000 deposit you lost is on its way back to your card.']);
    expect(await depositEarnings()).toEqual([]);
  }

  it('goes back to the bidder, and the seller loses their share of it', async () => {
    expect(await depositEarnings()).toHaveLength(1);
    expect(await takedownListing(listingId, w.admin.id, REASON)).toEqual({ kind: 'ok' });
    await expectGivenBack();
    expect(await balance()).toBe(before);
    // The entry is kept, as a record of what happened.
    const entries = await ledger();
    expect(entries).toMatchObject([{ kind: 'FORFEITED_DEPOSIT', amount: 4_500, platformShare: 500 }]);
    expect(entries[0].reversedAt).toBeInstanceOf(Date);
  });

  it('tells the seller in the app and by e-mail, and records it for the admins', async () => {
    mail.send.mockClear();
    await takedownListing(listingId, w.admin.id, REASON);
    expect(await removalNotices()).toEqual([`Your listing "Deposit Probe" was removed by an admin: ${REASON}. ${TAKEN_BACK}`]);
    await vi.waitFor(() => expect(mail.send.mock.calls.some(([m]) => m.subject.startsWith('Your listing has been removed') && m.html.includes('PKR 4,500'))).toBe(true));
    const log = await prisma.auditLog.findFirstOrThrow({ where: { action: 'LISTING_REMOVED', entityId: listingId } });
    expect(log.metadata).toEqual({ reason: REASON, forfeitedDepositsReturned: [{ depositId: (await depositOf(w.buyer.id)).id, amount: 5_000, takenBackFromSeller: 4_500 }] });
  });

  it('goes back too when the next bidder has already paid, who is refunded as well', async () => {
    await payAsNextBidder();
    expect(await takedownListing(listingId, w.admin.id, REASON)).toEqual({ kind: 'ok' });
    await expectGivenBack();
    expect(await sale()).toMatchObject({ status: 'REFUNDED', winnerId: w.otherBuyer.id });
    expect(await balance()).toBe(before);
  });

  it('takes back only the deposit when the next bidder already has the item', async () => {
    await payAsNextBidder();
    await markShipped(saleId, w.seller.id);
    await confirmDelivery(saleId, { requireWinnerId: w.otherBuyer.id });
    expect(await takedownListing(listingId, w.admin.id, REASON)).toEqual({ kind: 'ok' });
    await expectGivenBack();
    expect(await sale()).toMatchObject({ status: 'DELIVERED' });
    expect(await balance()).toBe(before + 20_500);
    expect((await ledger()).map((e) => [e.kind, e.reversedAt !== null])).toEqual([['FORFEITED_DEPOSIT', true], ['SALE', false]]);
  });

  it('goes back when it is the relisted copy that is removed, and only once if both are', async () => {
    const relisted = await relistFromVoidedTransaction(saleId, w.seller.id);
    if (relisted.kind !== 'ok') throw new Error(`relist: ${relisted.kind}`);
    const results = await Promise.all([takedownListing(relisted.listingId, w.admin.id, REASON), takedownListing(listingId, w.admin.id, REASON)]);
    expect(results).toEqual([{ kind: 'ok' }, { kind: 'ok' }]);
    await expectGivenBack();
    expect(await balance()).toBe(before);
    // Whichever removal came first took it back; the other says nothing about money.
    expect((await removalNotices()).filter((m) => m.includes(TAKEN_BACK))).toHaveLength(1);
  });

  it('goes back when only the relisted copy is removed', async () => {
    const relisted = await relistFromVoidedTransaction(saleId, w.seller.id);
    if (relisted.kind !== 'ok') throw new Error(`relist: ${relisted.kind}`);
    expect(await takedownListing(relisted.listingId, w.admin.id, REASON)).toEqual({ kind: 'ok' });
    await expectGivenBack();
    expect(await balance()).toBe(before);
  });

  it('stays kept when another item of the seller is removed', async () => {
    const other = await prisma.auction.findUniqueOrThrow({ where: { id: w.liveAuctionId } });
    expect(await takedownListing(other.listingId, w.admin.id, REASON)).toEqual({ kind: 'ok' });
    expect(await depositOf(w.buyer.id)).toMatchObject({ status: 'FORFEITED', payments: [{ refundStatus: null }] });
    expect(await balance()).toBe(before + 4_500);
    expect((await removalNotices())[0]).not.toContain('taken back');
  });
});

describe('BidVault ends an unpaid sale', () => {
  it('an admin voids it: the deposit goes back', async () => {
    const res = await request(app).post(`/api/v1/admin/transactions/${saleId}/void`).set(auth(w.admin.token)).send({ reason: 'Listed by mistake' });
    expect(res.status).toBe(200);
    await expectReturned();
  });

  it('the listing is taken down: the deposit goes back', async () => {
    const { listingId } = await prisma.auction.findUniqueOrThrow({ where: { id: auctionId } });
    expect(await takedownListing(listingId, w.admin.id, 'Counterfeit')).toEqual({ kind: 'ok' });
    await expectReturned();
  });
});

describe('a paid sale is refunded, and the deposit goes back with it', () => {
  const paidAs = (status: 'COMPLETED' | 'SHIPPED') => prisma.auctionTransaction.update({
    where: { id: saleId },
    data: {
      status, paidAt: new Date(), paymentReference: 'PAY-deposit-test', paymentMethod: 'JAZZCASH', paymentAccountHint: '0300•••567',
      deliveryAddress: '123 Test Street, Karachi', deliveryPhone: '03001234567', ...(status === 'SHIPPED' ? { shippedAt: new Date() } : {}),
    },
  });

  it.each(['seller', 'admin'] as const)('by the %s', async (by) => {
    await paidAs('COMPLETED');
    expect(await refundUnshippedSale(saleId, { by, userId: by === 'seller' ? w.seller.id : w.admin.id, reason: 'Cannot send it' })).toEqual({ kind: 'ok' });
    expect(await sale()).toMatchObject({ status: 'REFUNDED', depositApplied: 5_000 });
    await expectReturned();
  });

  it('by the worker, when the seller never answered the report', async () => {
    await paidAs('COMPLETED');
    await prisma.auctionTransaction.update({
      where: { id: saleId }, data: { notShippedReportedAt: new Date(Date.now() - (NOT_SHIPPED_RESPONSE_DAYS * 24 + 1) * HOUR) },
    });
    expect(await refundUnansweredReport(saleId)).toEqual({ kind: 'ok' });
    await expectReturned();
  });

  it('by a takedown', async () => {
    await paidAs('COMPLETED');
    const { listingId } = await prisma.auction.findUniqueOrThrow({ where: { id: auctionId } });
    expect(await takedownListing(listingId, w.admin.id, 'Counterfeit')).toEqual({ kind: 'ok' });
    await expectReturned();
  });

  it('by a dispute decided for the buyer', async () => {
    await paidAs('SHIPPED');
    expect(await raiseDispute(saleId, w.buyer.id, 'It arrived broken in two.')).toEqual({ kind: 'ok' });
    const dispute = await prisma.dispute.findUniqueOrThrow({ where: { transactionId: saleId } });
    expect(await resolveDispute(dispute.id, w.admin.id, 'REFUND', 'Photos show the damage')).toEqual({ kind: 'ok' });
    await expectReturned();
  });

  it('but a dispute decided for the seller pays them in full and returns nothing', async () => {
    const before = await balance();
    await paidAs('SHIPPED');
    await raiseDispute(saleId, w.buyer.id, 'It arrived broken in two.');
    const dispute = await prisma.dispute.findUniqueOrThrow({ where: { transactionId: saleId } });
    await resolveDispute(dispute.id, w.admin.id, 'RELEASE', 'No damage found');
    expect(await depositOf(w.buyer.id)).toMatchObject({ status: 'APPLIED', payments: [{ refundStatus: null }] });
    expect(await balance()).toBe(before + 21_000);
  });
});
