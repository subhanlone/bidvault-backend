import type { Prisma } from '@prisma/client';
import { depositReturningMessage, queueReturns } from './deposit.service.js';

/**
 * What becomes of the bidders' deposits (design doc 2026-12-23, sections 6.5 and 6.6). Everything here
 * runs inside the caller's transaction, so a deposit's fate and the auction's or sale's commit together.
 * Nothing here talks to Safepay: money going back is only queued, and the worker sends it
 * (deposit-return.service.ts).
 */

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
  const held = await tx.auctionDeposit.findMany({
    where: { auctionId: auction.id, status: 'HELD' },
    // The one payment it rests on. Any other paid one was a second payment, already going back.
    include: { payments: { where: { status: 'PAID', refundStatus: null } } },
  });
  const winners = held.find((d) => d.bidderId === winnerId);
  if (winners) await tx.auctionDeposit.update({ where: { id: winners.id }, data: { status: 'APPLIED' } });

  const returning = held.filter((d) => d !== winners);
  await tx.auctionDeposit.updateMany({ where: { id: { in: returning.map((d) => d.id) } }, data: { status: 'RETURNING' } });
  await queueReturns(tx, returning.flatMap((d) => d.payments.map((p) => p.id)), now);
  await tx.notification.createMany({
    data: returning.map((d) => ({
      userId: d.bidderId,
      type: 'DEPOSIT_RETURNING' as const,
      title: 'Your deposit is on its way back',
      message: depositReturningMessage(auction.title, d.amount, d.payments[0]?.cardHint ?? null),
    })),
  });

  return { applied: winners?.amount ?? 0 };
}
