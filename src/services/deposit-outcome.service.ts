import type { Prisma } from '@prisma/client';
import { FORFEIT_PLATFORM_PERCENT, splitForfeit } from '../config/deposit.js';
import { depositReturningMessage, forfeitedBuyerMessage, forfeitedSellerMessage, forfeitReturnedMessage, type ForfeitedDeposit, type ReturningDeposit } from './deposit-texts.js';
import { queueReturns } from './safepay-payment.service.js';

/**
 * What becomes of the bidders' deposits (design doc 2026-12-23, sections 6.5 and 6.6). Everything here
 * runs inside the caller's transaction, so a deposit's fate and the auction's or sale's commit together.
 * Nothing here talks to Safepay: money going back is only queued, and the worker sends it
 * (safepay-return.service.ts).
 */

/** The one payment a deposit rests on. Any other paid one was a second payment, already going back. */
const itsPayment = { payments: { where: { status: 'PAID', refundStatus: null } } } satisfies Prisma.AuctionDepositInclude;
type PaidDeposit = Prisma.AuctionDepositGetPayload<{ include: typeof itsPayment }>;

const returning = (d: PaidDeposit): ReturningDeposit => ({ amount: d.amount, cardHint: d.payments[0]?.cardHint ?? null });

/** Queues these deposits to go back and tells each bidder. */
async function sendBack(
  tx: Prisma.TransactionClient, title: string, deposits: PaidDeposit[], now: Date, message = depositReturningMessage,
): Promise<void> {
  await tx.auctionDeposit.updateMany({ where: { id: { in: deposits.map((d) => d.id) } }, data: { status: 'RETURNING' } });
  await queueReturns(tx, deposits.flatMap((d) => d.payments.map((p) => p.id)), now);
  await tx.notification.createMany({
    data: deposits.map((d) => ({
      userId: d.bidderId,
      type: 'DEPOSIT_RETURNING' as const,
      title: 'Your deposit is on its way back',
      message: message(title, returning(d)),
    })),
  });
}

/**
 * The auction is over. The caller holds the auction's lock, which every payment also takes before it
 * can make a deposit HELD, so none slips in behind this. The winner's HELD deposit becomes APPLIED and
 * `applied` is what it takes off their price (0 if they have none, or nobody won); every other HELD
 * one is queued to go back and its bidder told. `returning` has those, by bidder, for the texts about
 * the auction itself.
 */
export async function settleDepositsAtEnd(
  tx: Prisma.TransactionClient,
  auction: { id: string; title: string },
  winnerId: string | null,
  now: Date,
): Promise<{ applied: number; returning: Map<string, ReturningDeposit> }> {
  const held = await tx.auctionDeposit.findMany({ where: { auctionId: auction.id, status: 'HELD' }, include: itsPayment });
  const winners = held.find((d) => d.bidderId === winnerId);
  if (winners) await tx.auctionDeposit.update({ where: { id: winners.id }, data: { status: 'APPLIED' } });

  const others = held.filter((d) => d !== winners);
  await sendBack(tx, auction.title, others, now);
  return { applied: winners?.amount ?? 0, returning: new Map(others.map((d) => [d.bidderId, returning(d)])) };
}

/** The winner's deposit while it counts toward their sale, or null: the sale never had one, or its fate is decided. */
const findApplied = (tx: Prisma.TransactionClient, sale: { auctionId: string; winnerId: string }): Promise<PaidDeposit | null> =>
  tx.auctionDeposit.findFirst({ where: { auctionId: sale.auctionId, bidderId: sale.winnerId, status: 'APPLIED' }, include: itsPayment });

/**
 * The sale is off and not through the winner's fault, or it was paid and is being refunded: their
 * deposit goes back. The caller holds the sale's lock. Null if there was none.
 */
export async function returnAppliedDeposit(
  tx: Prisma.TransactionClient,
  sale: { auctionId: string; winnerId: string; title: string },
  now: Date,
): Promise<ReturningDeposit | null> {
  const deposit = await findApplied(tx, sale);
  if (!deposit) return null;
  await sendBack(tx, sale.title, [deposit], now);
  return returning(deposit);
}

/**
 * The winner did not pay in time: their deposit is kept and split between the seller and BidVault by
 * the percentage the auction was created with. The caller holds the sale's lock. Null if there was none.
 */
export async function forfeitAppliedDeposit(
  tx: Prisma.TransactionClient,
  sale: { id: string; auctionId: string; winnerId: string; sellerId: string; title: string },
): Promise<ForfeitedDeposit | null> {
  const deposit = await findApplied(tx, sale);
  if (!deposit) return null;
  const { forfeitPlatformPercent } = await tx.auction.findUniqueOrThrow({ where: { id: sale.auctionId }, select: { forfeitPlatformPercent: true } });
  const { platformShare, sellerShare } = splitForfeit(deposit.amount, forfeitPlatformPercent ?? FORFEIT_PLATFORM_PERCENT);
  const forfeited = { deposit: deposit.amount, platformShare, sellerShare };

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
        message: forfeitedBuyerMessage(sale.title, forfeited),
      },
      {
        userId: sale.sellerId,
        type: 'DEPOSIT_FORFEITED',
        title: 'You received a deposit',
        message: forfeitedSellerMessage(sale.title, forfeited),
      },
    ],
  });
  return forfeited;
}

/** A kept deposit that was given back after all. The keys are the audit log's. */
export type ReturnedForfeit = { depositId: string; amount: number; takenBackFromSeller: number };

/**
 * An admin has removed the item: it should never have been on sale, so a winner who lost their deposit
 * over it gets it back, and the seller loses their share of it. A relist is the same item sold again,
 * so the auctions it was relisted from count too. The caller has just set the listing REMOVED.
 *
 * Two removals can meet here (the item and its relist), so the deposits are locked: the second waits
 * and finds them no longer kept.
 */
export async function returnForfeitedDeposits(tx: Prisma.TransactionClient, listingId: string, now: Date): Promise<ReturnedForfeit[]> {
  const locked = await tx.$queryRaw<Array<{ id: string }>>`
    WITH RECURSIVE item AS (
      SELECT id, "relistedFromId" FROM "Listing" WHERE id = ${listingId}
      UNION
      SELECT l.id, l."relistedFromId" FROM "Listing" l JOIN item ON l.id = item."relistedFromId"
    )
    SELECT id FROM "AuctionDeposit"
    WHERE status = 'FORFEITED' AND "auctionId" IN (SELECT a.id FROM "Auction" a JOIN item ON a."listingId" = item.id)
    ORDER BY id FOR UPDATE
  `;
  const deposits = await tx.auctionDeposit.findMany({
    where: { id: { in: locked.map((d) => d.id) } },
    include: { ...itsPayment, auction: { select: { title: true } } },
  });

  const returned: ReturnedForfeit[] = [];
  for (const deposit of deposits) {
    const credit = await tx.ledgerEntry.findFirstOrThrow({
      where: { kind: 'FORFEITED_DEPOSIT', reversedAt: null, transaction: { auctionId: deposit.auctionId } },
    });
    await tx.ledgerEntry.update({ where: { id: credit.id }, data: { reversedAt: now } });
    await tx.user.update({ where: { id: credit.sellerId }, data: { ledgerBalance: { decrement: credit.amount } } });
    await sendBack(tx, deposit.auction.title, [deposit], now, forfeitReturnedMessage);
    returned.push({ depositId: deposit.id, amount: deposit.amount, takenBackFromSeller: credit.amount });
  }
  return returned;
}
