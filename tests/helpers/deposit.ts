import { prisma } from '../../src/db/prisma.js';
import type { World } from './world.js';

let counter = 0;

/** A live auction of the world's seller that needs a deposit (5,000 at the default start price), with no bids. */
export async function givenDepositAuction(w: World, over: { startPrice?: number; depositAmount?: number; endsInMs?: number } = {}): Promise<{ id: string }> {
  const startPrice = over.startPrice ?? 20_000;
  const item = {
    sellerId: w.seller.id,
    title: 'Deposit Probe',
    category: 'Electronics & Gadgets',
    condition: 'NEW' as const,
    description: 'Seeded by the bidder deposit suites.',
    startPrice,
    minIncrement: 500,
  };
  const listing = await prisma.listing.create({
    data: { ...item, listingCode: `TEST-DEP-${Date.now()}-${++counter}`, durationDays: 1, status: 'APPROVED' },
  });
  return prisma.auction.create({
    data: {
      ...item,
      listingId: listing.id,
      currentBid: startPrice,
      status: 'ACTIVE',
      startTime: new Date(Date.now() - 60 * 60 * 1000),
      endTime: new Date(Date.now() + (over.endsInMs ?? 24 * 60 * 60 * 1000)),
      depositAmount: over.depositAmount ?? 5_000,
      forfeitPlatformPercent: 10,
    },
    select: { id: true },
  });
}

/** A deposit whose checkout was started and not paid. `linkAgeMs`: how long ago its last link was made. */
export async function givenOpenDeposit(auctionId: string, bidderId: string, linkAgeMs = 0) {
  const at = new Date(Date.now() - linkAgeMs);
  const tracker = `track_open_${++counter}`;
  const deposit = await prisma.auctionDeposit.create({
    data: { auctionId, bidderId, amount: 5_000, payments: { create: { tracker, amountPaisa: 500_000, linkIssuedAt: at, createdAt: at } } },
    include: { payments: true },
  });
  return { depositId: deposit.id, paymentId: deposit.payments[0].id, tracker };
}

/** A deposit that has been paid, so its bidder may bid. */
export async function givenHeldDeposit(auctionId: string, bidderId: string): Promise<{ depositId: string; paymentId: string; tracker: string }> {
  const open = await givenOpenDeposit(auctionId, bidderId);
  await prisma.auctionDeposit.update({ where: { id: open.depositId }, data: { status: 'HELD' } });
  await prisma.safepayPayment.update({
    where: { id: open.paymentId },
    data: { status: 'PAID', paidAt: new Date(), feePaisa: 31_675, cardHint: 'Visa •••1005' },
  });
  return open;
}
