import type { Prisma, SafepayPayment } from '@prisma/client';
import { prisma } from '../db/prisma.js';
import { notifyAdmins } from './deposit.service.js';
import { pkr } from './deposit-texts.js';
import { fetchTracker, refundPayment } from './safepay.service.js';

/**
 * Sending deposits back through Safepay (design doc 2026-12-23, section 6.7). A payment is due when its
 * refundStatus is PENDING and its time has come; the worker's sweep is the queue, so nothing is lost
 * while Redis is down.
 *
 * "Returned" is only ever written after Safepay has said so, or an admin has. Safepay is never called
 * while a row lock is held.
 */

/** The gap after each failed try. A sixth failure hands the return to the admins. */
export const RETURN_RETRY_DELAYS_MS = [5, 15, 60, 180, 480].map((m) => m * 60_000);
const MAX_TRIES = RETURN_RETRY_DELAYS_MS.length + 1;

const BATCH = 50;

export async function processDueReturns(now = new Date()): Promise<{ done: number; retrying: number; needsAdmin: number }> {
  const due = await prisma.safepayPayment.findMany({
    where: { refundStatus: 'PENDING', refundNextTryAt: { lte: now } },
    orderBy: { refundNextTryAt: 'asc' },
    take: BATCH,
  });

  const counts = { done: 0, retrying: 0, needsAdmin: 0 };
  for (const payment of due) {
    try {
      const tries = payment.refundTries + 1;
      // The try is counted before it is made, and the next one set: another sweep that read the same
      // row matches nothing here, and a crash from here on is just a failed try.
      const claimed = await prisma.safepayPayment.updateMany({
        where: { id: payment.id, refundStatus: 'PENDING', refundTries: payment.refundTries, refundNextTryAt: payment.refundNextTryAt },
        data: { refundTries: tries, refundNextTryAt: new Date(now.getTime() + (RETURN_RETRY_DELAYS_MS[tries - 1] ?? RETURN_RETRY_DELAYS_MS.at(-1)!)) },
      });
      if (claimed.count === 0) continue;
      counts[await sendBack(payment, tries)]++;
    } catch (err) {
      console.error(`[deposit] return: payment ${payment.id} failed: ${err instanceof Error ? err.message : String(err)}`);
    }
  }
  return counts;
}

async function sendBack(payment: SafepayPayment, tries: number): Promise<'done' | 'retrying' | 'needsAdmin'> {
  let paisa: number;
  try {
    paisa = await refundInFull(payment.tracker);
  } catch (err) {
    // Before an admin is asked to send money by hand: the refund may have gone through and only its
    // answer been lost. Earlier tries need no such look, because the next one starts with it.
    const back = tries >= MAX_TRIES ? await fetchTracker(payment.tracker).catch(() => null) : null;
    if (back?.state !== 'RETURNED') return recordFailure(payment, tries, err instanceof Error ? err.message : String(err));
    paisa = back.amountPaisa;
  }
  await prisma.$transaction(async (tx) => {
    await finishReturn(tx, payment, 'PENDING', {}, (title) =>
      `Safepay has returned your deposit payment of ${pkr(paisa / 100)} for "${title}" ` +
      (payment.cardHint ? `to your ${payment.cardHint}. Your bank may take a few days to show it.` : 'to the way you paid. It may take a few days to arrive.'));
  });
  return 'done';
}

/**
 * The sum that went back. What Safepay holds and not what we asked for: a payment of the wrong amount
 * goes back as it came. A refund whose answer was lost shows here as already returned.
 */
async function refundInFull(tracker: string): Promise<number> {
  const view = await fetchTracker(tracker);
  if (view.state === 'RETURNED') return view.amountPaisa;
  if (view.state !== 'PAID') throw new Error(`Safepay does not show payment ${tracker} as paid, so there is nothing to refund.`);
  if (view.currency !== 'PKR') throw new Error(`Safepay shows payment ${tracker} in ${view.currency}, not PKR.`);
  await refundPayment(tracker, view.amountPaisa);
  return view.amountPaisa;
}

async function recordFailure(payment: SafepayPayment, tries: number, message: string): Promise<'retrying' | 'needsAdmin'> {
  console.error(`[deposit] return: payment ${payment.id}, try ${tries} of ${MAX_TRIES}: ${message}`);
  const givingUp = tries >= MAX_TRIES;
  // A payment of the wrong amount was never counted as PAID. What is written on it says how much was
  // really paid, and an admin sending it back by hand needs that more than the latest failure.
  const wrongAmount = payment.status === 'PAID' ? null : payment.refundLastError;
  await prisma.$transaction(async (tx) => {
    const { count } = await tx.safepayPayment.updateMany({
      where: { id: payment.id, refundStatus: 'PENDING', refundTries: tries },
      data: { refundLastError: wrongAmount ?? message.slice(0, 300), ...(givingUp ? { refundStatus: 'NEEDS_ADMIN' as const, refundNextTryAt: null } : {}) },
    });
    if (count === 0 || !givingUp) return;
    const { auction } = await tx.auctionDeposit.findUniqueOrThrow({ where: { id: payment.depositId }, select: { auction: { select: { title: true } } } });
    await notifyAdmins(
      tx,
      'A deposit could not be sent back',
      (wrongAmount
        ? `${wrongAmount} It was for "${auction.title}" and could not be sent back after ${tries} tries. `
        : `A deposit of ${pkr(payment.amountPaisa / 100)} for "${auction.title}" could not be sent back after ${tries} tries (Safepay payment ${payment.tracker}). `) +
        'Check it in the Safepay dashboard before you send any money by hand, then try again or mark it done in Transactions.',
    );
  });
  return givingUp ? 'needsAdmin' : 'retrying';
}

/**
 * The money is back: the payment, the deposit once none of its payments is still on its way, and the
 * bidder's notice. Only from the given state, so of two runs one finishes it. A second payment for a
 * deposit that still counts goes back without touching that deposit.
 */
async function finishReturn(
  tx: Prisma.TransactionClient,
  payment: Pick<SafepayPayment, 'id' | 'depositId'>,
  from: 'PENDING' | 'NEEDS_ADMIN',
  by: { refundResolvedByAdminId?: string },
  message: (title: string) => string,
): Promise<boolean> {
  // Deposit, then payment: the order every path takes.
  await tx.$queryRaw`SELECT id FROM "AuctionDeposit" WHERE id = ${payment.depositId} FOR UPDATE`;
  const { count } = await tx.safepayPayment.updateMany({
    where: { id: payment.id, refundStatus: from },
    data: { refundStatus: 'DONE', refundedAt: new Date(), refundNextTryAt: null, refundLastError: null, ...by },
  });
  if (count === 0) return false;
  await tx.auctionDeposit.updateMany({
    where: { id: payment.depositId, status: 'RETURNING', payments: { none: { refundStatus: { in: ['PENDING', 'NEEDS_ADMIN'] } } } },
    data: { status: 'RETURNED' },
  });
  const deposit = await tx.auctionDeposit.findUniqueOrThrow({
    where: { id: payment.depositId },
    select: { bidderId: true, auction: { select: { title: true } } },
  });
  await tx.notification.create({
    data: { userId: deposit.bidderId, type: 'DEPOSIT_RETURNED', title: 'Your deposit payment was returned', message: message(deposit.auction.title) },
  });
  return true;
}

// ── What an admin can do about a return that gave up ────────────────────────────────────────────

export type AdminReturnResult = { kind: 'ok' } | { kind: 'not-found' } | { kind: 'wrong-state' };

export async function listStuckReturns() {
  const payments = await prisma.safepayPayment.findMany({
    where: { refundStatus: 'NEEDS_ADMIN' },
    orderBy: { createdAt: 'asc' },
    include: { deposit: { select: { auctionId: true, auction: { select: { title: true } }, bidder: { select: { name: true } } } } },
  });
  return payments.map((p) => ({
    paymentId: p.id,
    auctionId: p.deposit.auctionId,
    auctionTitle: p.deposit.auction.title,
    bidderName: p.deposit.bidder.name,
    amount: p.amountPaisa / 100,
    tracker: p.tracker,
    tries: p.refundTries,
    lastError: p.refundLastError,
    createdAt: p.createdAt.toISOString(),
  }));
}

/** Back in line, with all its tries again. The worker's next sweep sends it. */
export async function retryReturn(paymentId: string, adminId: string): Promise<AdminReturnResult> {
  return decideReturn(paymentId, async (tx, payment) => {
    const { count } = await tx.safepayPayment.updateMany({
      where: { id: payment.id, refundStatus: 'NEEDS_ADMIN' },
      data: { refundStatus: 'PENDING', refundTries: 0, refundNextTryAt: new Date() },
    });
    if (count === 0) return false;
    await auditReturn(tx, payment, adminId, 'DEPOSIT_RETURN_RETRIED');
    return true;
  });
}

/** An admin has returned the money themselves, in Safepay's dashboard or by a bank transfer. */
export async function markReturnDone(paymentId: string, adminId: string, note: string): Promise<AdminReturnResult> {
  return decideReturn(paymentId, async (tx, payment) => {
    // A payment of the wrong amount was never counted as PAID, and ours is not the sum that went back.
    const sum = payment.status === 'PAID' ? ` of ${pkr(payment.amountPaisa / 100)}` : '';
    const finished = await finishReturn(tx, payment, 'NEEDS_ADMIN', { refundResolvedByAdminId: adminId }, (title) =>
      `BidVault has returned your deposit payment${sum} for "${title}".`);
    if (finished) await auditReturn(tx, payment, adminId, 'DEPOSIT_RETURN_MARKED_DONE', note);
    return finished;
  });
}

async function decideReturn(
  paymentId: string,
  decide: (tx: Prisma.TransactionClient, payment: SafepayPayment) => Promise<boolean>,
): Promise<AdminReturnResult> {
  const payment = await prisma.safepayPayment.findUnique({ where: { id: paymentId } });
  if (!payment) return { kind: 'not-found' };
  return { kind: (await prisma.$transaction((tx) => decide(tx, payment))) ? 'ok' : 'wrong-state' };
}

async function auditReturn(
  tx: Prisma.TransactionClient,
  payment: SafepayPayment,
  adminId: string,
  action: 'DEPOSIT_RETURN_RETRIED' | 'DEPOSIT_RETURN_MARKED_DONE',
  note?: string,
): Promise<void> {
  await tx.auditLog.create({
    data: {
      actorUserId: adminId, action, entityType: 'AuctionDeposit', entityId: payment.depositId,
      metadata: { paymentId: payment.id, ...(note ? { note } : {}) },
    },
  });
}
