import type { DepositStatus } from '@prisma/client';
import { clientOrigins } from '../config/env.js';
import { safepayConfig } from '../config/safepay.js';
import { prisma } from '../db/prisma.js';
import { depositOnItsWay, pkr, wayBack } from './deposit-texts.js';
import { isSafepayError, openPayment, queueReturns, recordOutcome, settleWith, type OpenPayment, type SettleResult } from './safepay-payment.service.js';
import { createCheckoutUrl, SafepayUnavailableError, type TrackerView } from './safepay.service.js';

/**
 * The bidder's security deposit: paying it and learning that it was paid (design doc 2026-12-23,
 * sections 6.2 and 6.3).
 *
 * Money is only ever believed from what Safepay answers when asked (`settleWith`); `settleDeposit` says what
 * the answer means for a deposit.
 *
 * Safepay is never called while a row lock is held.
 */

export type DepositView = { amount: number; status: DepositStatus; cardHint?: string };

/** The viewer's own deposit on an auction, or null when they never started one. */
export async function viewerDeposit(auctionId: string, userId: string): Promise<DepositView | null> {
  const deposit = await prisma.auctionDeposit.findUnique({
    where: { auctionId_bidderId: { auctionId, bidderId: userId } },
    // The first payment to arrive is the one the deposit rests on; a later one only goes back.
    include: { payments: { where: { status: 'PAID' }, orderBy: { paidAt: 'asc' }, take: 1, select: { cardHint: true } } },
  });
  if (!deposit) return null;
  const cardHint = deposit.payments[0]?.cardHint;
  return { amount: deposit.amount, status: deposit.status, ...(cardHint ? { cardHint } : {}) };
}

// ── Paying ──────────────────────────────────────────────────────────────────────────────────────

export type StartDepositResult =
  | { kind: 'ok'; checkoutUrl: string }
  | { kind: 'not-found' | 'own-auction' | 'not-live' | 'no-deposit' | 'already-paid' | 'needs-admin' | 'not-configured' | 'gateway-error' };

export async function startDepositCheckout(auctionId: string, bidderId: string): Promise<StartDepositResult> {
  // Read without a lock: the auction can end a moment later whatever is done here, and
  // settleDeposit decides again, under the lock, when the money arrives.
  const auction = await prisma.auction.findUnique({
    where: { id: auctionId },
    select: { sellerId: true, status: true, endTime: true, depositAmount: true },
  });
  if (!auction) return { kind: 'not-found' };
  if (auction.sellerId === bidderId) return { kind: 'own-auction' };
  if (auction.status !== 'ACTIVE' || auction.endTime <= new Date()) return { kind: 'not-live' };
  if (auction.depositAmount === null) return { kind: 'no-deposit' };
  if (!safepayConfig()) return { kind: 'not-configured' };

  const key = { auctionId, bidderId };
  await prisma.auctionDeposit.createMany({ data: { ...key, amount: auction.depositAmount }, skipDuplicates: true });
  const deposit = await prisma.auctionDeposit.findUniqueOrThrow({ where: { auctionId_bidderId: key } });
  if (deposit.status !== 'PENDING') return { kind: 'already-paid' };

  // Safepay took a sum we did not ask for. Until it has gone back, taking more is wrong.
  const stuck = await prisma.safepayPayment.count({ where: { depositId: deposit.id, refundStatus: { in: ['NEEDS_ADMIN', 'PENDING'] } } });
  if (stuck > 0) return { kind: 'needs-admin' };

  try {
    // The latest one, closed or not. Has it been paid since? Then no second payment is opened. One
    // that has been sent back is over.
    const last = await prisma.safepayPayment.findFirst({
      where: { depositId: deposit.id, refundStatus: null },
      orderBy: { createdAt: 'desc' },
      select: { id: true, tracker: true, status: true },
    });
    if (last) {
      const result = await settleWith(last.tracker, settleDeposit);
      if (result === 'open' && last.status === 'OPEN') return await linkTo(auctionId, last);
      if (result === 'mismatch') return { kind: 'needs-admin' };
      if (result === 'returning') return { kind: 'not-live' };
      const now = await prisma.auctionDeposit.findUniqueOrThrow({ where: { id: deposit.id }, select: { status: true } });
      if (now.status !== 'PENDING') return { kind: 'already-paid' };
    }
    return await linkTo(auctionId, await openPayment({ depositId: deposit.id }, deposit.amount));
  } catch (err) {
    if (!isSafepayError(err)) throw err;
    console.error(`[deposit] checkout for deposit ${deposit.id} failed: ${err.message}`);
    return { kind: 'gateway-error' };
  }
}

async function linkTo(auctionId: string, payment: OpenPayment): Promise<StartDepositResult> {
  // Before the link is made, so the sweep never closes a payment that has a working link.
  const renewed = await prisma.safepayPayment.updateMany({ where: { id: payment.id, status: 'OPEN' }, data: { linkIssuedAt: new Date() } });
  if (renewed.count === 0) throw new SafepayUnavailableError('the payment was settled or closed while its link was being made');
  const page = `${clientOrigins[0]}/auctions/${auctionId}`;
  const checkoutUrl = await createCheckoutUrl({
    tracker: payment.tracker, returnUrl: `${page}?deposit=return`, cancelUrl: `${page}?deposit=cancelled`,
  });
  return { kind: 'ok', checkoutUrl };
}

// ── Learning the outcome ────────────────────────────────────────────────────────────────────────

/**
 * Safepay has answered about a deposit's payment: what that means, decided from how the auction stands
 * now. Only `settleWith` calls this.
 */
export async function settleDeposit(paymentId: string, view: TrackerView): Promise<SettleResult> {
  const { depositId } = await prisma.safepayPayment.findUniqueOrThrow({ where: { id: paymentId }, select: { depositId: true } });
  if (depositId === null) return 'unknown';
  const { auctionId, bidderId } = await prisma.auctionDeposit.findUniqueOrThrow({ where: { id: depositId }, select: { auctionId: true, bidderId: true } });

  return prisma.$transaction(async (tx) => {
    // Auction, then deposit, then payment: bidding and closing also start at the auction.
    const [auction] = await tx.$queryRaw<Array<{ status: string; endTime: Date; title: string }>>`
      SELECT status, "endTime", title FROM "Auction" WHERE id = ${auctionId} FOR UPDATE
    `;
    await tx.$queryRaw`SELECT id FROM "AuctionDeposit" WHERE id = ${depositId} FOR UPDATE`;
    const deposit = await tx.auctionDeposit.findUniqueOrThrow({ where: { id: depositId } });
    const now = new Date();
    const outcome = await recordOutcome(tx, 'DEPOSIT', paymentId, bidderId, view, now);
    if (outcome !== 'PAID') return outcome;

    const live = auction.status === 'ACTIVE' && auction.endTime > now;
    if (live && deposit.status === 'PENDING') {
      await tx.auctionDeposit.update({ where: { id: deposit.id }, data: { status: 'HELD' } });
      return 'held';
    }

    await queueReturns(tx, [paymentId], now);
    const late = deposit.status === 'PENDING';
    if (late) await tx.auctionDeposit.update({ where: { id: deposit.id }, data: { status: 'RETURNING' } });
    await tx.notification.create({
      data: {
        userId: deposit.bidderId,
        type: 'DEPOSIT_RETURNING',
        title: late ? 'Your deposit is on its way back' : 'Your second deposit payment is on its way back',
        message: late
          ? `"${auction.title}" ended before your payment arrived. ${depositOnItsWay({ amount: deposit.amount, cardHint: view.cardHint })}`
          : `You paid the deposit for "${auction.title}" twice. The second ${pkr(deposit.amount)} is on its way back ${wayBack(view.cardHint)}.`,
      },
    });
    return 'returning';
  });
}

/** What the auction page asks after Safepay sends the bidder back: settle now, then what is stored. */
export async function confirmDeposit(auctionId: string, bidderId: string): Promise<DepositView | null> {
  const deposit = await prisma.auctionDeposit.findUnique({
    where: { auctionId_bidderId: { auctionId, bidderId } },
    // A closed one too: it may have been paid just before we gave up on it.
    include: { payments: { where: { refundStatus: null, status: { not: 'PAID' } }, orderBy: { linkIssuedAt: 'desc' }, take: 1 } },
  });
  if (!deposit) return null;
  if (deposit.status === 'PENDING' && deposit.payments.length > 0) {
    try {
      await settleWith(deposit.payments[0].tracker, settleDeposit);
    } catch (err) {
      if (!isSafepayError(err)) throw err;
      console.error(`[deposit] confirming deposit ${deposit.id} failed: ${err.message}`);
    }
  }
  return viewerDeposit(auctionId, bidderId);
}
