/**
 * What happens to the bidders' deposits when an auction ends (design doc 2026-12-23, section 6.5): the
 * winner's counts toward the sale, everybody else's goes back, and a cancel reaches people who paid
 * and never bid.
 */
import { afterAll, beforeEach, describe, expect, it, vi } from 'vitest';

const mail = vi.hoisted(() => ({
  send: vi.fn((_message: { to: string | string[]; subject: string; html: string }) => Promise.resolve({ data: { id: 'email_test' }, error: null })),
}));
vi.mock('resend', () => ({
  Resend: class {
    emails = { send: mail.send };
  },
}));

const { prisma } = await import('../src/db/prisma.js');
const { redisConnection } = await import('../src/infra/redis.js');
const { closeAuction } = await import('../src/workers/close-auction.js');
const { cancelAuction, endAuctionNow } = await import('../src/services/auction-control.service.js');
const { seedWorld } = await import('./helpers/world.js');
const { givenDepositAuction, givenHeldDeposit, givenOpenDeposit } = await import('./helpers/deposit.js');

type World = Awaited<ReturnType<typeof seedWorld>>;
let w: World;
let auctionId: string;

beforeEach(async () => {
  w = await seedWorld();
  mail.send.mockClear();
  auctionId = (await givenDepositAuction(w)).id;
});

afterAll(async () => {
  await prisma.$disconnect();
  redisConnection.disconnect();
});

async function givenBid(buyerId: string, amount: number) {
  await prisma.bid.create({ data: { auctionId, buyerId, amount } });
  await prisma.auction.update({ where: { id: auctionId }, data: { currentBid: amount, bidCount: { increment: 1 } } });
}

const depositOf = (bidderId: string) =>
  prisma.auctionDeposit.findUniqueOrThrow({ where: { auctionId_bidderId: { auctionId, bidderId } }, include: { payments: true } });
const returningNotices = (userId: string) => prisma.notification.findMany({ where: { userId, type: 'DEPOSIT_RETURNING' } });

async function expectReturning(bidderId: string) {
  const deposit = await depositOf(bidderId);
  expect(deposit.status).toBe('RETURNING');
  expect(deposit.payments).toMatchObject([{ status: 'PAID', refundStatus: 'PENDING', refundTries: 0 }]);
  expect(deposit.payments[0].refundNextTryAt!.getTime()).toBeLessThanOrEqual(Date.now());
  const notices = await returningNotices(bidderId);
  expect(notices.map((n) => n.message)).toEqual(['Your deposit of PKR 5,000 for "Deposit Probe" is on its way back to your card.']);
}

describe('a sold auction', () => {
  beforeEach(async () => {
    await givenHeldDeposit(auctionId, w.buyer.id);
    await givenHeldDeposit(auctionId, w.otherBuyer.id);
    await givenHeldDeposit(auctionId, w.otherSeller.id);
    await givenBid(w.otherBuyer.id, 20_500);
    await givenBid(w.buyer.id, 21_000);
  });

  const expectSoldToBuyer = async () => {
    expect((await depositOf(w.buyer.id))).toMatchObject({ status: 'APPLIED', payments: [{ status: 'PAID', refundStatus: null }] });
    expect(await returningNotices(w.buyer.id)).toHaveLength(0);
    expect(await prisma.auctionTransaction.findUniqueOrThrow({ where: { auctionId } }))
      .toMatchObject({ winnerId: w.buyer.id, finalAmount: 21_000, depositApplied: 5_000 });
    await expectReturning(w.otherBuyer.id);
    await expectReturning(w.otherSeller.id);
  };

  it('counts the winner\'s deposit toward the sale and sends every other one back', async () => {
    expect(await closeAuction(auctionId)).toMatchObject({ sold: true });
    await expectSoldToBuyer();
  });

  it('does the same when the seller concludes it early', async () => {
    expect(await endAuctionNow(auctionId, w.seller.id, 21_000)).toMatchObject({ kind: 'ok', sold: true });
    await expectSoldToBuyer();
  });

  it('changes nothing the second time', async () => {
    await closeAuction(auctionId);
    expect(await closeAuction(auctionId)).toMatchObject({ alreadyClosed: true });
    await expectSoldToBuyer();
  });

  it('says "to the way you paid" when the deposit was not paid by card', async () => {
    await prisma.safepayPayment.updateMany({ where: { deposit: { bidderId: w.otherBuyer.id } }, data: { cardHint: null } });
    await closeAuction(auctionId);
    expect((await returningNotices(w.otherBuyer.id))[0].message)
      .toBe('Your deposit of PKR 5,000 for "Deposit Probe" is on its way back to the way you paid.');
  });

  it('does not send a second payment back twice', async () => {
    // Paid twice: the second payment was already on its way back while the first one was held.
    const { id } = await depositOf(w.otherBuyer.id);
    const earlier = new Date(Date.now() - 60_000);
    await prisma.safepayPayment.create({
      data: { depositId: id, tracker: 'track_second', amountPaisa: 500_000, status: 'PAID', paidAt: new Date(), refundStatus: 'DONE', refundedAt: earlier },
    });
    await closeAuction(auctionId);
    const second = await prisma.safepayPayment.findUniqueOrThrow({ where: { tracker: 'track_second' } });
    expect(second).toMatchObject({ refundStatus: 'DONE', refundNextTryAt: null });
    expect(await returningNotices(w.otherBuyer.id)).toHaveLength(1);
  });
});

describe('an auction that does not sell', () => {
  beforeEach(async () => {
    await givenHeldDeposit(auctionId, w.buyer.id);
    await givenHeldDeposit(auctionId, w.otherBuyer.id);
  });

  it('returns every deposit when the reserve is not met', async () => {
    await prisma.auction.update({ where: { id: auctionId }, data: { reservePrice: 50_000 } });
    await givenBid(w.buyer.id, 21_000);
    expect(await closeAuction(auctionId)).toMatchObject({ sold: false, reserveMet: false });
    await expectReturning(w.buyer.id);
    await expectReturning(w.otherBuyer.id);
  });

  it('returns every deposit when nobody bid', async () => {
    expect(await closeAuction(auctionId)).toMatchObject({ sold: false });
    await expectReturning(w.buyer.id);
    await expectReturning(w.otherBuyer.id);
  });

  it('leaves a deposit nobody has paid yet for its payment to be settled', async () => {
    await prisma.auctionDeposit.updateMany({ data: { status: 'RETURNED' } });
    await givenOpenDeposit(auctionId, w.otherSeller.id);
    await closeAuction(auctionId);
    expect(await depositOf(w.otherSeller.id)).toMatchObject({ status: 'PENDING', payments: [{ status: 'OPEN', refundStatus: null }] });
    expect(await returningNotices(w.otherSeller.id)).toHaveLength(0);
  });
});

describe('a cancelled auction', () => {
  it('returns every deposit when the seller withdraws it, and tells people who paid and never bid', async () => {
    await givenHeldDeposit(auctionId, w.buyer.id);
    expect(await cancelAuction(auctionId, { userId: w.seller.id, isAdmin: false, reason: 'Withdrawn by the seller' })).toEqual({ kind: 'ok' });
    await expectReturning(w.buyer.id);
    expect(await prisma.notification.count({ where: { userId: w.buyer.id, type: 'AUCTION_CANCELLED' } })).toBe(1);
    await vi.waitFor(() => expect(mail.send.mock.calls.map(([m]) => m.to).flat()).toContain(w.buyer.email));
  });

  it('returns every deposit when an admin cancels it, and tells a bidder who also paid only once', async () => {
    await givenHeldDeposit(auctionId, w.buyer.id);
    await givenHeldDeposit(auctionId, w.otherBuyer.id);
    await givenBid(w.buyer.id, 21_000);
    expect(await cancelAuction(auctionId, { userId: w.admin.id, isAdmin: true, reason: 'Pricing error' })).toEqual({ kind: 'ok' });
    await expectReturning(w.buyer.id);
    await expectReturning(w.otherBuyer.id);
    for (const userId of [w.buyer.id, w.otherBuyer.id]) {
      expect(await prisma.notification.count({ where: { userId, type: 'AUCTION_CANCELLED' } })).toBe(1);
    }
  });
});
