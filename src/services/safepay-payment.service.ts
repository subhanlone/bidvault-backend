import { Prisma, type SafepayPayment } from '@prisma/client';
import { prisma } from '../db/prisma.js';
import { notAnonymized } from './account.service.js';
import {
  createTracker, fetchTracker, SafepayRefusedError, SafepayTrackerMissingError, SafepayUnavailableError, toPaisa, toRupees, type TrackerView,
} from './safepay.service.js';

/**
 * What Safepay payments have in common, whatever they are for: a bidder's deposit or what a winner still
 * owes on their sale. What a payment means is decided by the service of its kind (deposit.service.ts,
 * sale-payment.service.ts), and safepay-return.service.ts sends money back.
 *
 * Safepay is never called while a row lock is held.
 */
export type PaymentKind = 'DEPOSIT' | 'SALE';

/** A checkout link lives an hour, so two hours after the last one nobody can still be paying. */
export const PAYMENT_CLOSE_AFTER_MS = 2 * 60 * 60 * 1000;

export const isSafepayError = (err: unknown): err is Error => err instanceof SafepayUnavailableError || err instanceof SafepayRefusedError;

export type PaymentOwner = { depositId: string } | { transactionId: string; payerId: string };
export type OpenPayment = { id: string; tracker: string };

/** Opens a new payment at Safepay. The caller has made sure the last one was not paid. */
export async function openPayment(owner: PaymentOwner, amountPkr: number): Promise<OpenPayment> {
  const tracker = await createTracker({ amountPkr, orderId: 'depositId' in owner ? owner.depositId : owner.transactionId });
  const select = { id: true, tracker: true } as const;
  try {
    return await prisma.safepayPayment.create({ data: { ...owner, tracker, amountPaisa: toPaisa(amountPkr) }, select });
  } catch (err) {
    // SafepayPayment_one_open_per_deposit, or _per_sale_payer: another click got there first. Its tracker
    // is the one to pay; ours was never shown to anyone.
    const taken = err instanceof Prisma.PrismaClientKnownRequestError && err.code === 'P2002';
    const other = taken ? await prisma.safepayPayment.findFirst({ where: { ...owner, status: 'OPEN' }, select }) : null;
    if (!other) throw err;
    return other;
  }
}

/**
 * held: the deposit counts, the bidder may bid. paid: the sale is paid. returning: paid, but too late or
 * twice. closed: it can no longer be paid. open: not paid yet. mismatch: not the money we asked for, an
 * admin has to look. unchanged: already known to be paid. unknown: not one of our trackers.
 */
export type SettleResult = 'held' | 'paid' | 'returning' | 'closed' | 'open' | 'mismatch' | 'unchanged' | 'unknown';

/**
 * Asks Safepay about one payment. If that says something new, `decide`, the settle function of the
 * payment's kind, writes down what follows, under its own locks. Safe to repeat.
 */
export async function settleWith(tracker: string, decide: (paymentId: string, view: TrackerView) => Promise<SettleResult>): Promise<SettleResult> {
  const known = await prisma.safepayPayment.findUnique({ where: { tracker }, select: { id: true, status: true, createdAt: true } });
  if (!known) return 'unknown';
  if (known.status === 'PAID') return 'unchanged';

  let view: TrackerView;
  try {
    view = await fetchTracker(tracker);
  } catch (err) {
    // An old payment Safepay does not have can never be paid: closed, or it would block its payer for
    // good. A new one may only be too new to be found.
    const tooNew = known.createdAt.getTime() > Date.now() - PAYMENT_CLOSE_AFTER_MS;
    if (!(err instanceof SafepayTrackerMissingError) || tooNew) throw err;
    await prisma.safepayPayment.updateMany({ where: { id: known.id, status: 'OPEN' }, data: { status: 'CLOSED' } });
    return 'closed';
  }
  return view.state === 'OPEN' ? 'open' : decide(known.id, view);
}

/**
 * The part of settling both kinds share, under the caller's lock on what the payment is for: 'PAID' when
 * it is now written down as paid, and otherwise the result, with nothing left to decide.
 */
export async function recordOutcome(
  tx: Prisma.TransactionClient, kind: PaymentKind, paymentId: string, payerId: string, view: TrackerView, now: Date,
): Promise<'PAID' | SettleResult> {
  await tx.$queryRaw`SELECT id FROM "SafepayPayment" WHERE id = ${paymentId} FOR UPDATE`;
  const payment = await tx.safepayPayment.findUniqueOrThrow({ where: { id: paymentId } });
  if (payment.status === 'PAID') return 'unchanged';
  // Already handed to an admin.
  if (payment.refundStatus !== null) return 'mismatch';

  if (view.state !== 'PAID') {
    await tx.safepayPayment.update({ where: { id: paymentId }, data: { status: 'CLOSED' } });
    return 'closed';
  }
  if (view.amountPaisa !== Number(payment.amountPaisa) || view.currency !== 'PKR') {
    await reportMismatch(tx, kind, payment, payerId, view);
    return 'mismatch';
  }
  await tx.safepayPayment.update({
    where: { id: paymentId },
    data: { status: 'PAID', paidAt: now, feePaisa: view.feePaisa, cardHint: view.cardHint },
  });
  return 'PAID';
}

const needsAdmin = (kind: PaymentKind) => (kind === 'SALE' ? 'PAYMENT_NEEDS_ADMIN' : 'DEPOSIT_NEEDS_ADMIN');

/** Safepay took a sum we never asked for. Nothing is credited, and a person decides what to do. */
async function reportMismatch(
  tx: Prisma.TransactionClient, kind: PaymentKind, payment: Pick<SafepayPayment, 'id' | 'tracker' | 'amountPaisa'>, payerId: string, view: TrackerView,
): Promise<void> {
  const what = `Safepay payment ${payment.tracker} is for ${view.currency} ${toRupees(view.amountPaisa)}, not PKR ${toRupees(payment.amountPaisa)}.`;
  console.error(`[safepay] ${what} Nothing was credited.`);
  await tx.safepayPayment.update({
    where: { id: payment.id },
    data: { status: 'CLOSED', refundStatus: 'NEEDS_ADMIN', refundLastError: what },
  });
  const [name, asked] = kind === 'SALE' ? ['payment', 'the one'] : ['deposit payment', 'the deposit'];
  await tx.notification.create({
    data: {
      userId: payerId,
      type: needsAdmin(kind),
      title: `We are checking your ${name}`,
      message: `Safepay reported a different amount from ${asked} we asked for. BidVault is checking it. Please do not pay again.`,
    },
  });
  await notifyAdmins(tx, kind, `A ${name} needs you`, `${what} Nothing was credited; check it in the Safepay dashboard.`);
}

/** Puts paid payments in line to be sent back. */
export async function queueReturns(tx: Prisma.TransactionClient, paymentIds: string[], now: Date): Promise<void> {
  await tx.safepayPayment.updateMany({ where: { id: { in: paymentIds } }, data: { refundStatus: 'PENDING', refundNextTryAt: now } });
}

/** A person has to look at a payment. */
export async function notifyAdmins(tx: Prisma.TransactionClient, kind: PaymentKind, title: string, message: string): Promise<void> {
  const admins = await tx.user.findMany({ where: { role: 'ADMIN', status: 'ACTIVE', ...notAnonymized }, select: { id: true } });
  await tx.notification.createMany({ data: admins.map((a) => ({ userId: a.id, type: needsAdmin(kind), title, message })) });
}
