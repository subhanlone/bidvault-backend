import type { Prisma } from '@prisma/client';
import { FORFEIT_PLATFORM_PERCENT, splitForfeit } from '../config/deposit.js';
import { depositReturningMessage, pkr, queueReturns } from './deposit.service.js';

/**
 * What becomes of the bidders' deposits (design doc 2026-12-23, sections 6.5 and 6.6). Everything here
 * runs inside the caller's transaction, so a deposit's fate and the auction's or sale's commit together.
 * Nothing here talks to Safepay: money going back is only queued, and the worker sends it
 * (deposit-return.service.ts).
 */

/** The one payment a deposit rests on. Any other paid one was a second payment, already going back. */
const itsPayment = { payments: { where: { status: 'PAID', refundStatus: null } } } satisfies Prisma.AuctionDepositInclude;
type PaidDeposit = Prisma.AuctionDepositGetPayload<{ include: typeof itsPayment }>;

/** Queues these deposits to go back and tells each bidder. */
async function sendBack(tx: Prisma.TransactionClient, title: string, deposits: PaidDeposit[], now: Date): Promise<void> {
  await tx.auctionDeposit.updateMany({ where: { id: { in: deposits.map((d) => d.id) } }, data: { status: 'RETURNING' } });
  await queueReturns(tx, deposits.flatMap((d) => d.payments.map((p) => p.id)), now);
  await tx.notification.createMany({
    data: deposits.map((d) => ({
      userId: d.bidderId,
      type: 'DEPOSIT_RETURNING' as const,
      title: 'Your deposit is on its way back',
      message: depositReturningMessage(title, d.amount, d.payments[0]?.cardHint ?? null),
    })),
  });
}

/**
 * The auction is over. The caller holds the auction's lock, which every payment also takes before it
 * can make a deposit HELD, so none slips in behind this. The winner's HELD deposit becomes APPLIED and
 * `applied` is what it takes off their price (0 if they have none, or nobody won); every other HELD
 * one is queued to go back and its bidder told.
 */
export async function settleDepositsAtEnd(
  tx: Prisma.TransactionClient,
  auction: { id: string; title: string },
  winnerId: string | null,
  now: Date,
): Promise<{ applied: number }> {
  const held = await tx.auctionDeposit.findMany({ where: { auctionId: auction.id, status: 'HELD' }, include: itsPayment });
  const winners = held.find((d) => d.bidderId === winnerId);
  if (winners) await tx.auctionDeposit.update({ where: { id: winners.id }, data: { status: 'APPLIED' } });

  await sendBack(tx, auction.title, held.filter((d) => d !== winners), now);
  return { applied: winners?.amount ?? 0 };
}

/** The winner's deposit while it counts toward their sale, or null: the sale never had one, or its fate is decided. */
const findApplied = (tx: Prisma.TransactionClient, sale: { auctionId: string; winnerId: string }): Promise<PaidDeposit | null> =>
  tx.auctionDeposit.findFirst({ where: { auctionId: sale.auctionId, bidderId: sale.winnerId, status: 'APPLIED' }, include: itsPayment });

/**
 * The sale is off and not through the winner's fault, or it was paid and is being refunded: their
 * deposit goes back. The caller holds the sale's lock. Returns the amount, 0 if there was none.
 */
export async function returnAppliedDeposit(
  tx: Prisma.TransactionClient,
  sale: { auctionId: string; winnerId: string; title: string },
  now: Date,
): Promise<number> {
  const deposit = await findApplied(tx, sale);
  if (!deposit) return 0;
  await sendBack(tx, sale.title, [deposit], now);
  return deposit.amount;
}

/**
 * The winner did not pay in time: their deposit is kept and split between the seller and BidVault by
 * the percentage the auction was created with. The caller holds the sale's lock. Null if there was none.
 */
export async function forfeitAppliedDeposit(
  tx: Prisma.TransactionClient,
  sale: { id: string; auctionId: string; winnerId: string; sellerId: string; title: string },
): Promise<{ deposit: number; platformShare: number; sellerShare: number } | null> {
  const deposit = await findApplied(tx, sale);
  if (!deposit) return null;
  const { forfeitPlatformPercent } = await tx.auction.findUniqueOrThrow({ where: { id: sale.auctionId }, select: { forfeitPlatformPercent: true } });
  const { platformShare, sellerShare } = splitForfeit(deposit.amount, forfeitPlatformPercent ?? FORFEIT_PLATFORM_PERCENT);

  await tx.auctionDeposit.update({ where: { id: deposit.id }, data: { status: 'FORFEITED' } });
  await tx.ledgerEntry.create({
    data: { sellerId: sale.sellerId, transactionId: sale.id, kind: 'FORFEITED_DEPOSIT', amount: sellerShare, platformShare },
  });
  await tx.user.update({ where: { id: sale.sellerId }, data: { ledgerBalance: { increment: sellerShare } } });
  await tx.notification.createMany({
    data: [
      {
        userId: sale.winnerId,
        type: 'DEPOSIT_FORFEITED',
        title: 'Your deposit was kept',
        message: `You did not pay for "${sale.title}" in time, so your deposit of ${pkr(deposit.amount)} was kept.`,
      },
      {
        userId: sale.sellerId,
        type: 'DEPOSIT_FORFEITED',
        title: 'You received a deposit',
        message:
          `The winner of "${sale.title}" did not pay. ${pkr(sellerShare)} of their ${pkr(deposit.amount)} deposit has been added to ` +
          `your earnings; BidVault kept ${pkr(platformShare)}.`,
      },
    ],
  });
  return { deposit: deposit.amount, platformShare, sellerShare };
}
