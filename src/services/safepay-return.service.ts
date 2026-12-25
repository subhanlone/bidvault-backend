import type { Prisma, SafepayPayment } from '@prisma/client';
import { prisma } from '../db/prisma.js';
import { pkr } from './deposit-texts.js';
import { fetchTracker, refundPayment, toRupees } from './safepay.service.js';
import { notifyAdmins, type PaymentKind } from './safepay-payment.service.js';

/**
 * Sending money back through Safepay, a deposit's or a sale's (design docs 2026-12-23, section 6.7, and
 * 2026-12-25, section 6.3). A payment is due when its refundStatus is PENDING and its time has come; the
 * worker's sweep is the queue, so nothing is lost while Redis is down.
 *
 * "Returned" is only ever written after Safepay has said so, or an admin has. Safepay is never called
 * while a row lock is held.
 */

/** The gap after each failed try. A sixth failure hands the return to the admins. */
export const RETURN_RETRY_DELAYS_MS = [5, 15, 60, 180, 480].map((m) => m * 60_000);
const MAX_TRIES = RETURN_RETRY_DELAYS_MS.length + 1;

const BATCH = 50;

/** What a payment was for, and whose it was. */
type Owner = { kind: PaymentKind; id: string; auctionId: string; title: string; person: { id: string; name: string } };

const withOwner = {
  deposit: { select: { id: true, auctionId: true, auction: { select: { title: true } }, bidder: { select: { id: true, name: true } } } },
  transaction: { select: { id: true, auctionId: true, auction: { select: { title: true } } } },
  payer: { select: { id: true, name: true } },
} satisfies Prisma.SafepayPaymentInclude;

function ownerOf({ id, deposit, transaction, payer }: Prisma.SafepayPaymentGetPayload<{ include: typeof withOwner }>): Owner {
  if (deposit) return { kind: 'DEPOSIT', id: deposit.id, auctionId: deposit.auctionId, title: deposit.auction.title, person: deposit.bidder };
  if (transaction && payer) return { kind: 'SALE', id: transaction.id, auctionId: transaction.auctionId, title: transaction.auction.title, person: payer };
  throw new Error(`Safepay payment ${id} belongs to nothing.`); // SafepayPayment_owner_check refuses such a row
}

const findOwner = async (db: Prisma.TransactionClient, paymentId: string): Promise<Owner> =>
  ownerOf(await db.safepayPayment.findUniqueOrThrow({ where: { id: paymentId }, include: withOwner }));

const nameOf = (kind: PaymentKind) => (kind === 'SALE' ? 'payment' : 'deposit payment');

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
      console.error(`[safepay] return: payment ${payment.id} failed: ${err instanceof Error ? err.message : String(err)}`);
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
    await finishReturn(tx, payment, 'PENDING', {}, ({ kind, title }) =>
      `Safepay has returned your ${nameOf(kind)} of ${pkr(toRupees(paisa))} for "${title}" ` +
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
  console.error(`[safepay] return: payment ${payment.id}, try ${tries} of ${MAX_TRIES}: ${message}`);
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
    const { kind, title } = await findOwner(tx, payment.id);
    const what = kind === 'SALE' ? 'A payment' : 'A deposit';
    await notifyAdmins(
      tx,
      kind,
      `${what} could not be sent back`,
      (wrongAmount
        ? `${wrongAmount} It was for "${title}" and could not be sent back after ${tries} tries. `
        : `${what} of ${pkr(toRupees(payment.amountPaisa))} for "${title}" could not be sent back after ${tries} tries (Safepay payment ${payment.tracker}). `) +
        'Check it in the Safepay dashboard before you send any money by hand, then try again or mark it done in Transactions.',
    );
  });
  return givingUp ? 'needsAdmin' : 'retrying';
}

/**
 * The money is back: the payment, the deposit once none of its payments is still on its way, and the
 * payer's notice. Only from the given state, so of two runs one finishes it. A second payment for a
 * deposit that still counts goes back without touching that deposit, and a sale was already moved on by
 * whatever sent its payment back.
 */
async function finishReturn(
  tx: Prisma.TransactionClient,
  payment: Pick<SafepayPayment, 'id'>,
  from: 'PENDING' | 'NEEDS_ADMIN',
  by: { refundResolvedByAdminId?: string },
  message: (owner: Owner) => string,
): Promise<boolean> {
  const owner = await findOwner(tx, payment.id);
  // What it was for, then the payment: the order every path takes.
  if (owner.kind === 'DEPOSIT') await tx.$queryRaw`SELECT id FROM "AuctionDeposit" WHERE id = ${owner.id} FOR UPDATE`;
  else await tx.$queryRaw`SELECT id FROM "AuctionTransaction" WHERE id = ${owner.id} FOR UPDATE`;
  const { count } = await tx.safepayPayment.updateMany({
    where: { id: payment.id, refundStatus: from },
    data: { refundStatus: 'DONE', refundedAt: new Date(), refundNextTryAt: null, refundLastError: null, ...by },
  });
  if (count === 0) return false;
  if (owner.kind === 'DEPOSIT') {
    await tx.auctionDeposit.updateMany({
      where: { id: owner.id, status: 'RETURNING', payments: { none: { refundStatus: { in: ['PENDING', 'NEEDS_ADMIN'] } } } },
      data: { status: 'RETURNED' },
    });
  }
  await tx.notification.create({
    data: {
      userId: owner.person.id,
      type: owner.kind === 'SALE' ? 'PAYMENT_RETURNED' : 'DEPOSIT_RETURNED',
      title: `Your ${nameOf(owner.kind)} was returned`,
      message: message(owner),
    },
  });
  return true;
}

// ── What an admin can do about a return that gave up ────────────────────────────────────────────

export type AdminReturnResult = { kind: 'ok' } | { kind: 'not-found' } | { kind: 'wrong-state' };

export async function listStuckReturns() {
  const payments = await prisma.safepayPayment.findMany({
    where: { refundStatus: 'NEEDS_ADMIN' },
    orderBy: { createdAt: 'asc' },
    include: withOwner,
  });
  return payments.map((p) => {
    const owner = ownerOf(p);
    return {
      kind: owner.kind,
      paymentId: p.id,
      auctionId: owner.auctionId,
      auctionTitle: owner.title,
      bidderName: owner.person.name,
      amount: toRupees(p.amountPaisa),
      tracker: p.tracker,
      tries: p.refundTries,
      lastError: p.refundLastError,
      createdAt: p.createdAt.toISOString(),
    };
  });
}

/** Back in line, with all its tries again. The worker's next sweep sends it. */
export async function retryReturn(paymentId: string, adminId: string): Promise<AdminReturnResult> {
  return decideReturn(paymentId, async (tx, payment) => {
    const { count } = await tx.safepayPayment.updateMany({
      where: { id: payment.id, refundStatus: 'NEEDS_ADMIN' },
      data: { refundStatus: 'PENDING', refundTries: 0, refundNextTryAt: new Date() },
    });
    if (count === 0) return false;
    await auditReturn(tx, payment, adminId, 'RETRIED');
    return true;
  });
}

/** An admin has returned the money themselves, in Safepay's dashboard or by a bank transfer. */
export async function markReturnDone(paymentId: string, adminId: string, note: string): Promise<AdminReturnResult> {
  return decideReturn(paymentId, async (tx, payment) => {
    // A payment of the wrong amount was never counted as PAID, and ours is not the sum that went back.
    const sum = payment.status === 'PAID' ? ` of ${pkr(toRupees(payment.amountPaisa))}` : '';
    const finished = await finishReturn(tx, payment, 'NEEDS_ADMIN', { refundResolvedByAdminId: adminId }, ({ kind, title }) =>
      `BidVault has returned your ${nameOf(kind)}${sum} for "${title}".`);
    if (finished) await auditReturn(tx, payment, adminId, 'MARKED_DONE', note);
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
  what: 'RETRIED' | 'MARKED_DONE',
  note?: string,
): Promise<void> {
  const { kind, id } = await findOwner(tx, payment.id);
  await tx.auditLog.create({
    data: {
      actorUserId: adminId, entityId: id,
      ...(kind === 'SALE'
        ? { action: `PAYMENT_RETURN_${what}` as const, entityType: 'AuctionTransaction' as const }
        : { action: `DEPOSIT_RETURN_${what}` as const, entityType: 'AuctionDeposit' as const }),
      metadata: { paymentId: payment.id, ...(note ? { note } : {}) },
    },
  });
}
