import { Prisma, type DepositStatus } from '@prisma/client';
import { clientOrigins } from '../config/env.js';
import { safepayConfig } from '../config/safepay.js';
import { prisma } from '../db/prisma.js';
import { notAnonymized } from './account.service.js';
import {
  createCheckoutUrl, createTracker, fetchTracker, SafepayRefusedError, SafepayTrackerMissingError, SafepayUnavailableError, toPaisa,
  type TrackerView,
} from './safepay.service.js';

/**
 * The bidder's security deposit: paying it and learning that it was paid (design doc 2026-12-23,
 * sections 6.2 and 6.3).
 *
 * Money is only ever believed from `settleDepositPayment`, which asks Safepay. The return page, the
 * webhook and the worker's sweep all just call it, in any order and any number of times.
 *
 * Safepay is never called while a row lock is held.
 */

/** A checkout link lives an hour, so two hours after the last one nobody can still be paying. */
export const DEPOSIT_PAYMENT_CLOSE_AFTER_MS = 2 * 60 * 60 * 1000;

/**
 * Closing a payment is our guess that nobody will pay it. For a day after its last link the sweep
 * keeps asking, once an hour, so a payment that did go through is never lost to one missed webhook.
 */
const RECHECK_CLOSED_FOR_MS = 24 * 60 * 60 * 1000;
const RECHECK_CLOSED_EVERY_MS = 60 * 60 * 1000;

const SWEEP_BATCH = 50;

export const pkr = (n: number) => `PKR ${n.toLocaleString('en-US')}`;

/** Where a returned deposit goes. Only a card payment has a card to name. */
export const wayBack = (cardHint: string | null) => (cardHint ? 'to your card' : 'to the way you paid');

export const depositReturningMessage = (title: string, amount: number, cardHint: string | null) =>
  `Your deposit of ${pkr(amount)} for "${title}" is on its way back ${wayBack(cardHint)}.`;

const isSafepayError = (err: unknown): err is Error => err instanceof SafepayUnavailableError || err instanceof SafepayRefusedError;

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
  // settleDepositPayment decides again, under the lock, when the money arrives.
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
      const result = await settleDepositPayment(last.tracker);
      if (result === 'open' && last.status === 'OPEN') return await linkTo(auctionId, last);
      if (result === 'mismatch') return { kind: 'needs-admin' };
      if (result === 'returning') return { kind: 'not-live' };
      const now = await prisma.auctionDeposit.findUniqueOrThrow({ where: { id: deposit.id }, select: { status: true } });
      if (now.status !== 'PENDING') return { kind: 'already-paid' };
    }
    return await linkTo(auctionId, await openPayment(deposit));
  } catch (err) {
    if (!isSafepayError(err)) throw err;
    console.error(`[deposit] checkout for deposit ${deposit.id} failed: ${err.message}`);
    return { kind: 'gateway-error' };
  }
}

type OpenPayment = { id: string; tracker: string };

const findOpenPayment = (depositId: string): Promise<OpenPayment | null> =>
  prisma.safepayPayment.findFirst({ where: { depositId, status: 'OPEN' }, select: { id: true, tracker: true } });

async function openPayment(deposit: { id: string; amount: number }): Promise<OpenPayment> {
  const tracker = await createTracker({ amountPkr: deposit.amount, depositId: deposit.id });
  try {
    return await prisma.safepayPayment.create({
      data: { depositId: deposit.id, tracker, amountPaisa: toPaisa(deposit.amount) },
      select: { id: true, tracker: true },
    });
  } catch (err) {
    // SafepayPayment_one_open_per_deposit: another click got there first. Its tracker is the one to
    // pay; ours was never shown to anyone.
    const other = err instanceof Prisma.PrismaClientKnownRequestError && err.code === 'P2002' ? await findOpenPayment(deposit.id) : null;
    if (!other) throw err;
    return other;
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
 * held: it counts, the bidder may bid. returning: paid, but too late or twice. closed: it can no longer
 * be paid. open: not paid yet. mismatch: not the money we asked for, an admin has to look. unchanged:
 * already known to be paid. unknown: not one of our trackers.
 */
export type SettleResult = 'held' | 'returning' | 'closed' | 'open' | 'mismatch' | 'unchanged' | 'unknown';

/** Asks Safepay about one payment and writes down what follows from it. Safe to repeat. */
export async function settleDepositPayment(tracker: string): Promise<SettleResult> {
  const known = await prisma.safepayPayment.findUnique({
    where: { tracker },
    select: { id: true, status: true, createdAt: true, depositId: true, deposit: { select: { auctionId: true } } },
  });
  if (!known) return 'unknown';
  if (known.status === 'PAID') return 'unchanged';

  let view: TrackerView;
  try {
    view = await fetchTracker(tracker);
  } catch (err) {
    // An old payment Safepay does not have can never be paid: closed, or it would block its bidder for
    // good. A new one may only be too new to be found.
    const tooNew = known.createdAt.getTime() > Date.now() - DEPOSIT_PAYMENT_CLOSE_AFTER_MS;
    if (!(err instanceof SafepayTrackerMissingError) || tooNew) throw err;
    await prisma.safepayPayment.updateMany({ where: { id: known.id, status: 'OPEN' }, data: { status: 'CLOSED' } });
    return 'closed';
  }
  if (view.state === 'OPEN') return 'open';

  return prisma.$transaction(async (tx) => {
    // Auction, then deposit, then payment: bidding and closing also start at the auction.
    const [auction] = await tx.$queryRaw<Array<{ status: string; endTime: Date; title: string }>>`
      SELECT status, "endTime", title FROM "Auction" WHERE id = ${known.deposit.auctionId} FOR UPDATE
    `;
    await tx.$queryRaw`SELECT id FROM "AuctionDeposit" WHERE id = ${known.depositId} FOR UPDATE`;
    await tx.$queryRaw`SELECT id FROM "SafepayPayment" WHERE id = ${known.id} FOR UPDATE`;
    const payment = await tx.safepayPayment.findUniqueOrThrow({ where: { id: known.id }, include: { deposit: true } });
    if (payment.status === 'PAID') return 'unchanged';
    // Already handed to an admin.
    if (payment.refundStatus !== null) return 'mismatch';

    if (view.state !== 'PAID') {
      await tx.safepayPayment.update({ where: { id: payment.id }, data: { status: 'CLOSED' } });
      return 'closed';
    }
    if (view.amountPaisa !== payment.amountPaisa || view.currency !== 'PKR') {
      await reportMismatch(tx, payment, view);
      return 'mismatch';
    }

    const now = new Date();
    await tx.safepayPayment.update({
      where: { id: payment.id },
      data: { status: 'PAID', paidAt: now, feePaisa: view.feePaisa, cardHint: view.cardHint },
    });
    const { deposit } = payment;
    const live = auction.status === 'ACTIVE' && auction.endTime > now;
    if (live && deposit.status === 'PENDING') {
      await tx.auctionDeposit.update({ where: { id: deposit.id }, data: { status: 'HELD' } });
      return 'held';
    }

    await queueReturns(tx, [payment.id], now);
    const late = deposit.status === 'PENDING';
    if (late) await tx.auctionDeposit.update({ where: { id: deposit.id }, data: { status: 'RETURNING' } });
    const back = wayBack(view.cardHint);
    await tx.notification.create({
      data: {
        userId: deposit.bidderId,
        type: 'DEPOSIT_RETURNING',
        title: late ? 'Your deposit is on its way back' : 'Your second deposit payment is on its way back',
        message: late
          ? `"${auction.title}" ended before your payment arrived. Your deposit of ${pkr(deposit.amount)} is on its way back ${back}.`
          : `You paid the deposit for "${auction.title}" twice. The second ${pkr(deposit.amount)} is on its way back ${back}.`,
      },
    });
    return 'returning';
  });
}

/** Puts paid payments in line to be sent back. */
export async function queueReturns(tx: Prisma.TransactionClient, paymentIds: string[], now: Date): Promise<void> {
  await tx.safepayPayment.updateMany({ where: { id: { in: paymentIds } }, data: { refundStatus: 'PENDING', refundNextTryAt: now } });
}

/** Safepay took a sum we never asked for. Nothing is credited, and a person decides what to do. */
async function reportMismatch(tx: Prisma.TransactionClient, payment: { id: string; tracker: string; amountPaisa: number; deposit: { bidderId: string } }, view: TrackerView): Promise<void> {
  const what = `Safepay payment ${payment.tracker} is for ${view.currency} ${view.amountPaisa / 100}, not PKR ${payment.amountPaisa / 100}.`;
  console.error(`[deposit] ${what} Nothing was credited.`);
  await tx.safepayPayment.update({
    where: { id: payment.id },
    data: { status: 'CLOSED', refundStatus: 'NEEDS_ADMIN', refundLastError: what },
  });
  await tx.notification.create({
    data: {
      userId: payment.deposit.bidderId,
      type: 'DEPOSIT_NEEDS_ADMIN',
      title: 'We are checking your deposit payment',
      message: 'Safepay reported a different amount from the deposit we asked for. BidVault is checking it. Please do not pay again.',
    },
  });
  await notifyAdmins(tx, 'A deposit payment needs you', `${what} Nothing was credited; check it in the Safepay dashboard.`);
}

export async function notifyAdmins(tx: Prisma.TransactionClient, title: string, message: string): Promise<void> {
  const admins = await tx.user.findMany({ where: { role: 'ADMIN', status: 'ACTIVE', ...notAnonymized }, select: { id: true } });
  await tx.notification.createMany({ data: admins.map((a) => ({ userId: a.id, type: 'DEPOSIT_NEEDS_ADMIN' as const, title, message })) });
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
      await settleDepositPayment(deposit.payments[0].tracker);
    } catch (err) {
      if (!isSafepayError(err)) throw err;
      console.error(`[deposit] confirming deposit ${deposit.id} failed: ${err.message}`);
    }
  }
  return viewerDeposit(auctionId, bidderId);
}

/** The worker's safety net: settles what nobody came back for, and gives up on what was never paid. */
export async function sweepOpenDepositPayments(now = new Date()): Promise<{ checked: number; closed: number }> {
  const due = await prisma.safepayPayment.findMany({
    where: {
      OR: [
        { status: 'OPEN' },
        {
          status: 'CLOSED',
          refundStatus: null,
          linkIssuedAt: { gt: new Date(now.getTime() - RECHECK_CLOSED_FOR_MS) },
          lastCheckedAt: { lt: new Date(now.getTime() - RECHECK_CLOSED_EVERY_MS) },
        },
      ],
    },
    // Whoever has waited longest, so none is ever out of reach behind others that stay open.
    orderBy: { lastCheckedAt: 'asc' },
    take: SWEEP_BATCH,
    select: { id: true, tracker: true, status: true, linkIssuedAt: true },
  });
  const abandonedBefore = new Date(now.getTime() - DEPOSIT_PAYMENT_CLOSE_AFTER_MS);

  let checked = 0;
  let closed = 0;
  for (const payment of due) {
    try {
      await prisma.safepayPayment.update({ where: { id: payment.id }, data: { lastCheckedAt: new Date() }, select: { id: true } });
      const result = await settleDepositPayment(payment.tracker);
      checked++;
      if (payment.status !== 'OPEN') continue;
      if (result === 'closed') closed++;
      if (result === 'open' && payment.linkIssuedAt < abandonedBefore) {
        // Only if no new link was made meanwhile.
        const gaveUp = await prisma.safepayPayment.updateMany({
          where: { id: payment.id, status: 'OPEN', linkIssuedAt: { lt: abandonedBefore } },
          data: { status: 'CLOSED' },
        });
        closed += gaveUp.count;
      }
    } catch (err) {
      console.error(`[deposit] sweep: payment ${payment.id} failed: ${err instanceof Error ? err.message : String(err)}`);
    }
  }
  return { checked, closed };
}
