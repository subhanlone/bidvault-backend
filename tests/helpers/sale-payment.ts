import { prisma } from '../../src/db/prisma.js';
import type { World } from './world.js';

let counter = 0;

/** An auction the world's buyer won and has not paid for. `dueInMs`: how long they still have; negative once it has passed. */
export async function givenUnpaidSale(
  w: World,
  over: { finalAmount?: number; depositApplied?: number; dueInMs?: number } = {},
): Promise<{ id: string; auctionId: string }> {
  const finalAmount = over.finalAmount ?? 21_000;
  const item = {
    sellerId: w.seller.id,
    title: 'Sale Payment Probe',
    category: 'Electronics & Gadgets',
    condition: 'NEW' as const,
    description: 'Seeded by the sale payment suites.',
    startPrice: Math.min(20_000, finalAmount),
    minIncrement: 500,
  };
  const listing = await prisma.listing.create({
    data: { ...item, listingCode: `TEST-SALE-${Date.now()}-${++counter}`, durationDays: 1, status: 'APPROVED' },
  });
  const depositApplied = over.depositApplied ?? 0;
  const auction = await prisma.auction.create({
    data: {
      ...item,
      listingId: listing.id,
      currentBid: finalAmount,
      bidCount: 1,
      status: 'CLOSED',
      startTime: new Date(Date.now() - 48 * 60 * 60 * 1000),
      endTime: new Date(Date.now() - 24 * 60 * 60 * 1000),
      ...(depositApplied > 0 ? { depositAmount: depositApplied, forfeitPlatformPercent: 10 } : {}),
      bids: { create: { buyerId: w.buyer.id, amount: finalAmount } },
    },
  });
  if (depositApplied > 0) {
    await prisma.auctionDeposit.create({
      data: {
        auctionId: auction.id, bidderId: w.buyer.id, amount: depositApplied, status: 'APPLIED',
        payments: {
          create: {
            tracker: `track_sale_deposit_${++counter}`, amountPaisa: depositApplied * 100, status: 'PAID', paidAt: new Date(), cardHint: 'Visa •••1005',
          },
        },
      },
    });
  }
  const sale = await prisma.auctionTransaction.create({
    data: {
      auctionId: auction.id, winnerId: w.buyer.id, sellerId: w.seller.id, finalAmount, depositApplied,
      paymentDueAt: new Date(Date.now() + (over.dueInMs ?? 24 * 60 * 60 * 1000)),
    },
  });
  return { id: sale.id, auctionId: auction.id };
}

/** A Safepay payment for a sale, started and not paid. `linkAgeMs`: how long ago its last link was made. */
export async function givenOpenSalePayment(
  saleId: string,
  payerId: string,
  over: { amountPkr?: number; linkAgeMs?: number } = {},
): Promise<{ paymentId: string; tracker: string }> {
  const at = new Date(Date.now() - (over.linkAgeMs ?? 0));
  const tracker = `track_sale_${++counter}`;
  const payment = await prisma.safepayPayment.create({
    data: { transactionId: saleId, payerId, tracker, amountPaisa: (over.amountPkr ?? 21_000) * 100, linkIssuedAt: at, createdAt: at },
  });
  return { paymentId: payment.id, tracker };
}

/** A sale the world's buyer paid on Safepay and the seller has not sent yet. */
export async function givenPaidSale(
  w: World,
  over: { finalAmount?: number; depositApplied?: number } = {},
): Promise<{ id: string; auctionId: string; paymentId: string; tracker: string }> {
  const sale = await givenUnpaidSale(w, over);
  const { finalAmount, depositApplied } = await prisma.auctionTransaction.findUniqueOrThrow({ where: { id: sale.id } });
  const { paymentId, tracker } = await givenOpenSalePayment(sale.id, w.buyer.id, { amountPkr: finalAmount - depositApplied });
  const paidAt = new Date();
  await prisma.safepayPayment.update({ where: { id: paymentId }, data: { status: 'PAID', paidAt, feePaisa: 1_000, cardHint: 'Visa •••1005' } });
  await prisma.auctionTransaction.update({
    where: { id: sale.id },
    data: {
      status: 'COMPLETED', paidAt, shipByAt: new Date(paidAt.getTime() + 72 * 60 * 60 * 1000), paymentReference: tracker,
      paymentMethod: 'SAFEPAY', paymentAccountHint: 'Visa •••1005', deliveryAddress: '12 Canal Road, Lahore', deliveryPhone: '0321 7654321',
    },
  });
  return { ...sale, paymentId, tracker };
}
