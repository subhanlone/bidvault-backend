import type { DepositRefundStatus, DepositStatus, Prisma, TransactionStatus } from '@prisma/client';
import { clientOrigins } from '../config/env.js';
import { safepayConfig } from '../config/safepay.js';
import { prisma } from '../db/prisma.js';
import { pkr, wayBack } from './deposit-texts.js';
import { dispatchEmail, sendPaymentCompletedEmail } from './email.service.js';
import type { RefundState, RefundStates } from './refund-summary.js';
import {
  isSafepayError, notifyAdmins, openPayment, queueReturns, recordOutcome, settleWith, type OpenPayment, type SettleResult,
} from './safepay-payment.service.js';
import { createCheckoutUrl, SafepayRefusedError, SafepayUnavailableError, toRupees, type TrackerView } from './safepay.service.js';
import { getPlatformSettings, salePaymentDueAt, shipByAtFrom } from './settings.service.js';

/**
 * What a winner pays on Safepay for their sale, besides the deposit (design doc 2026-12-25). One sale row
 * can meet several buyers, because a second-chance offer gives it to the next bidder, so a payment is
 * always looked up by the sale and its payer together.
 */

/** The only states a sale can be paid in. A voided one may since have been offered to someone else or relisted. */
export const PAYABLE_STATUSES: TransactionStatus[] = ['PENDING', 'FAILED'];
/** Paid for once, whatever happened since. A refund is not a reason to take a second payment. */
export const PAID_STATUSES: TransactionStatus[] = ['COMPLETED', 'SHIPPED', 'DELIVERED', 'DISPUTED', 'REFUNDED'];

/** Where the seller sends the item. Saved when the buyer starts to pay, and theirs to see once it is paid. */
export const sellersDelivery = (sale: { status: TransactionStatus; deliveryAddress: string | null; deliveryPhone: string | null }) =>
  PAID_STATUSES.includes(sale.status)
    ? { deliveryAddress: sale.deliveryAddress ?? undefined, deliveryPhone: sale.deliveryPhone ?? undefined }
    : {};

type LockedSale = {
  id: string; auctionId: string; winnerId: string; finalAmount: number; depositApplied: number; status: TransactionStatus;
  paymentDueAt: Date | null; createdAt: Date; removed: boolean;
};

/**
 * Locks a sale and says whether BidVault removed its item. The listing is read under a share lock taken
 * after the sale's, the order every other path takes (takedown, offer, relist): a takedown committing
 * while this waits is seen here.
 */
async function lockSale(tx: Prisma.TransactionClient, saleId: string): Promise<LockedSale | null> {
  const [sale] = await tx.$queryRaw<Array<Omit<LockedSale, 'removed'>>>`
    SELECT id, "auctionId", "winnerId", "finalAmount", "depositApplied", status, "paymentDueAt", "createdAt"
    FROM "AuctionTransaction" WHERE id = ${saleId} FOR UPDATE
  `;
  if (!sale) return null;
  const [listing] = await tx.$queryRaw<Array<{ status: string }>>`
    SELECT l.status FROM "Listing" l JOIN "Auction" a ON a."listingId" = l.id WHERE a.id = ${sale.auctionId} FOR SHARE OF l
  `;
  return { ...sale, removed: listing?.status === 'REMOVED' };
}

/** What became of the winner's deposit on an item BidVault removed, for the text that says so. */
export type RemovedDeposit = { status: DepositStatus; payments: Array<{ cardHint: string | null }> } | null;
export type NotPayable =
  | { kind: 'not-found' } | { kind: 'forbidden' } | { kind: 'already-paid' } | { kind: 'not-payable' }
  | { kind: 'removed'; deposit: RemovedDeposit };

/** Locks a sale and says whether this buyer may pay for it. The deadline is not looked at. */
export async function lockPayableSale(
  tx: Prisma.TransactionClient, saleId: string, buyerId: string,
): Promise<{ kind: 'ok'; sale: LockedSale } | NotPayable> {
  const sale = await lockSale(tx, saleId);
  if (!sale) return { kind: 'not-found' };
  if (sale.winnerId !== buyerId) return { kind: 'forbidden' };
  if (PAID_STATUSES.includes(sale.status)) return { kind: 'already-paid' };
  // An item BidVault removed (counterfeit, stolen, prohibited) is not sold, whatever state its sale is
  // in. Before the next check, which says less: a takedown voids the sale it finds waiting.
  if (sale.removed) {
    const deposit = await tx.auctionDeposit.findUnique({
      where: { auctionId_bidderId: { auctionId: sale.auctionId, bidderId: buyerId } },
      select: { status: true, payments: { where: { status: 'PAID' }, orderBy: { paidAt: 'asc' }, take: 1, select: { cardHint: true } } },
    });
    return { kind: 'removed', deposit };
  }
  if (!PAYABLE_STATUSES.includes(sale.status)) return { kind: 'not-payable' };
  return { kind: 'ok', sale };
}

// ── Paying ──────────────────────────────────────────────────────────────────────────────────────

export type StartSaleResult =
  | { kind: 'ok'; checkoutUrl: string }
  | { kind: 'too-late' | 'needs-admin' | 'not-configured' | 'refused' | 'gateway-error' }
  | NotPayable;

type Delivery = { deliveryAddress: string; deliveryPhone: string };

/** A link to Safepay's page for what the winner still owes. Asking again gives a new link to the same payment. */
export async function startSaleCheckout(saleId: string, buyerId: string, delivery: Delivery): Promise<StartSaleResult> {
  const { paymentDeadlineHours } = await getPlatformSettings();
  const mayPay = async (tx: Prisma.TransactionClient) => {
    const payable = await lockPayableSale(tx, saleId, buyerId);
    if (payable.kind !== 'ok') return payable;
    return salePaymentDueAt(payable.sale, paymentDeadlineHours) <= new Date() ? { kind: 'too-late' as const } : payable;
  };

  const first = await prisma.$transaction(async (tx) => {
    const may = await mayPay(tx);
    if (may.kind !== 'ok') return may;
    if (!safepayConfig()) return { kind: 'not-configured' as const };
    // Before the payment, because Safepay's page does not ask for it. The seller sees it once it is paid.
    await tx.auctionTransaction.update({ where: { id: saleId }, data: { ...delivery } });
    return may;
  });
  if (first.kind !== 'ok') return first;
  const amountDue = first.sale.finalAmount - first.sale.depositApplied;
  const owner = { transactionId: saleId, payerId: buyerId };

  // Safepay took a sum we did not ask for. Until it has gone back, taking more is wrong.
  const stuck = await prisma.safepayPayment.count({ where: { ...owner, refundStatus: { in: ['NEEDS_ADMIN', 'PENDING'] } } });
  if (stuck > 0) return { kind: 'needs-admin' };

  /** Under the sale's lock again: it may have been voided, or run out of time, while Safepay was asked. */
  const linkTo = async (payment: OpenPayment): Promise<StartSaleResult> => {
    const may = await prisma.$transaction(async (tx) => {
      const again = await mayPay(tx);
      if (again.kind !== 'ok') return again;
      // Before the link is made: the sweep never closes a payment that has a working link, and the
      // deadline waits for one.
      const renewed = await tx.safepayPayment.updateMany({ where: { id: payment.id, status: 'OPEN' }, data: { linkIssuedAt: new Date() } });
      if (renewed.count === 0) throw new SafepayUnavailableError('the payment was settled or closed while its link was being made');
      return again;
    });
    if (may.kind !== 'ok') return may;
    const page = `${clientOrigins[0]}/buyer/my-wins?sale=${saleId}`;
    const checkoutUrl = await createCheckoutUrl({
      tracker: payment.tracker, returnUrl: `${page}&payment=return`, cancelUrl: `${page}&payment=cancelled`,
    });
    await prisma.auctionTransaction.updateMany({
      where: { id: saleId, winnerId: buyerId, safepayRefusedAt: { not: null } }, data: { safepayRefusedAt: null },
    });
    return { kind: 'ok', checkoutUrl };
  };

  try {
    // The latest one, closed or not. Has it been paid since? Then no second payment is opened. One
    // that has been sent back is over.
    const last = await prisma.safepayPayment.findFirst({
      where: { ...owner, refundStatus: null }, orderBy: { createdAt: 'desc' }, select: { id: true, tracker: true, status: true },
    });
    if (last) {
      const result = await settleWith(last.tracker, settleSale);
      if (result === 'open' && last.status === 'OPEN') return await linkTo(last);
      if (result === 'mismatch') return { kind: 'needs-admin' };
      if (result === 'returning') return { kind: 'not-payable' };
      if (result === 'paid' || result === 'unchanged') return { kind: 'already-paid' };
    }
    return await linkTo(await openPayment(owner, amountDue));
  } catch (err) {
    if (!isSafepayError(err)) throw err;
    console.error(`[sale-payment] checkout for sale ${saleId} failed: ${err.message}`);
    const refused = err instanceof SafepayRefusedError;
    await rememberRefusal(saleId, buyerId, refused ? amountDue : null);
    return { kind: refused ? 'refused' : 'gateway-error' };
  }
}

/**
 * Safepay did not let this buyer start paying, so not paying in time would not be their fault. When it
 * said no to a sum (`refusedPkr`), the admins hear of it, once for each buyer of a sale.
 */
async function rememberRefusal(saleId: string, buyerId: string, refusedPkr: number | null): Promise<void> {
  await prisma.$transaction(async (tx) => {
    const sale = await lockSale(tx, saleId);
    if (sale?.winnerId !== buyerId || !PAYABLE_STATUSES.includes(sale.status)) return;
    const { auction, winner } = await tx.auctionTransaction.update({
      where: { id: saleId }, data: { safepayRefusedAt: new Date() },
      select: { auction: { select: { title: true } }, winner: { select: { name: true } } },
    });
    if (refusedPkr === null) return;
    const message =
      `Safepay would not start a payment of ${pkr(refusedPkr)} by ${winner.name} for "${auction.title}" (sale ${saleId}). ` +
      'They cannot pay until this is solved.';
    if (await tx.notification.findFirst({ where: { type: 'PAYMENT_NEEDS_ADMIN', message }, select: { id: true } })) return;
    await notifyAdmins(tx, 'SALE', 'Safepay refused a payment', message);
  });
}

export type SalePaymentStatus = 'NONE' | 'OPEN' | 'PAID' | 'RETURNING' | 'RETURNED' | 'NEEDS_ADMIN';

const RETURN_STATUS: Record<DepositRefundStatus, SalePaymentStatus> = { PENDING: 'RETURNING', DONE: 'RETURNED', NEEDS_ADMIN: 'NEEDS_ADMIN' };

/**
 * What My Wins asks after Safepay sends the buyer back: settle now, then where their payment stands. An
 * earlier winner gets an answer about their own payment too. Null when the sale is not theirs and they
 * never paid for it.
 */
export async function confirmSalePayment(saleId: string, userId: string): Promise<SalePaymentStatus | null> {
  // A closed one too: it may have been paid just before we gave up on it.
  const unsettled = await prisma.safepayPayment.findFirst({
    where: { transactionId: saleId, payerId: userId, refundStatus: null, status: { not: 'PAID' } },
    orderBy: { linkIssuedAt: 'desc' }, select: { tracker: true },
  });
  if (unsettled) {
    try {
      await settleWith(unsettled.tracker, settleSale);
    } catch (err) {
      if (!isSafepayError(err)) throw err;
      console.error(`[sale-payment] confirming sale ${saleId} failed: ${err.message}`);
    }
  }

  const [sale, last] = await Promise.all([
    prisma.auctionTransaction.findUnique({ where: { id: saleId }, select: { winnerId: true, status: true } }),
    prisma.safepayPayment.findFirst({
      where: { transactionId: saleId, payerId: userId }, orderBy: { linkIssuedAt: 'desc' }, select: { status: true, refundStatus: true },
    }),
  ]);
  const theirs = sale?.winnerId === userId;
  if (!theirs && !last) return null;
  // Before their last payment, which may be a second one on its way back.
  if (theirs && PAID_STATUSES.includes(sale.status) && sale.status !== 'REFUNDED') return 'PAID';
  if (last?.refundStatus) return RETURN_STATUS[last.refundStatus];
  return last?.status === 'OPEN' ? 'OPEN' : 'NONE';
}

// ── Learning the outcome ────────────────────────────────────────────────────────────────────────

/** Why money that did arrive cannot pay for the sale, or null when it does. */
function whyNot(sale: LockedSale, payerId: string): string | null {
  if (sale.winnerId !== payerId) return 'the item was offered to another bidder';
  if (PAID_STATUSES.includes(sale.status)) return 'you had already paid';
  if (sale.removed) return 'BidVault removed the item';
  if (!PAYABLE_STATUSES.includes(sale.status)) return 'the sale was cancelled';
  return null;
}

/**
 * Safepay has answered about a sale's payment: what that means, decided from how the sale stands now. A
 * payment that arrives after the deadline still counts while the sale is waiting. Only `settleWith` calls
 * this.
 */
export async function settleSale(paymentId: string, view: TrackerView): Promise<SettleResult> {
  const { transactionId, payerId } = await prisma.safepayPayment.findUniqueOrThrow({
    where: { id: paymentId }, select: { transactionId: true, payerId: true },
  });
  if (transactionId === null || payerId === null) return 'unknown';
  const { shipByHours } = await getPlatformSettings();

  const { result, completed } = await prisma.$transaction(async (tx) => {
    const sale = await lockSale(tx, transactionId);
    if (!sale) throw new Error(`Safepay payment ${paymentId} is for a sale that does not exist.`);
    const now = new Date();
    const outcome = await recordOutcome(tx, 'SALE', paymentId, payerId, view, now);
    if (outcome !== 'PAID') return { result: outcome, completed: null };

    const { tracker, amountPaisa, cardHint } = await tx.safepayPayment.findUniqueOrThrow({ where: { id: paymentId } });
    const why = whyNot(sale, payerId);
    if (why) {
      const { title } = await tx.auction.findUniqueOrThrow({ where: { id: sale.auctionId }, select: { title: true } });
      await queueReturns(tx, [paymentId], now);
      await tx.notification.create({
        data: {
          userId: payerId,
          type: 'PAYMENT_RETURNING',
          title: 'Your payment is on its way back',
          message: `Your payment of ${pkr(toRupees(amountPaisa))} for "${title}" arrived, but ${why}. It is on its way back ${wayBack(cardHint)}.`,
        },
      });
      return { result: 'returning' as const, completed: null };
    }

    const paid = await tx.auctionTransaction.update({
      where: { id: sale.id },
      data: {
        status: 'COMPLETED',
        // refundStatesOf finds the payment a sale rests on by this.
        paymentReference: tracker,
        paymentMethod: 'SAFEPAY',
        paymentAccountHint: cardHint,
        paidAt: now,
        shipByAt: shipByAtFrom(now, shipByHours),
        lastPaymentError: null,
      },
      include: {
        winner: { select: { email: true, name: true } },
        seller: { select: { email: true, name: true } },
        auction: { select: { title: true } },
      },
    });
    return { result: 'paid' as const, completed: paid };
  });

  if (completed) {
    const { winner, seller, auction, finalAmount, depositApplied, deliveryAddress, deliveryPhone } = completed;
    dispatchEmail(
      sendPaymentCompletedEmail(winner, seller, {
        // Saved by the checkout this payment started from.
        auctionTitle: auction.title, finalAmount, depositApplied, deliveryAddress: deliveryAddress ?? '', deliveryPhone: deliveryPhone ?? '',
      }),
      `payment completed (${completed.id})`,
    );
  }
  return result;
}

// ── The deadline ────────────────────────────────────────────────────────────────────────────────

/** How long after a link was made its buyer may still be paying: the link's hour, and five minutes for Safepay's answer. */
export const SALE_PAYMENT_GRACE_MS = 65 * 60 * 1000;

/**
 * Before an overdue sale is given up on: asks Safepay about everything its winner started to pay. Called
 * without a lock; `overdueOutcome` decides again under the sale's.
 */
export async function askBeforeVoiding(sale: { id: string; winnerId: string }): Promise<'paid' | 'unpaid' | 'unanswered'> {
  const started = await prisma.safepayPayment.findMany({
    where: { transactionId: sale.id, payerId: sale.winnerId, status: { not: 'PAID' }, refundStatus: null },
    select: { tracker: true },
  });
  try {
    for (const { tracker } of started) {
      if (await settleWith(tracker, settleSale) === 'paid') return 'paid';
    }
  } catch (err) {
    if (!isSafepayError(err)) throw err;
    console.error(`[sale-payment] sale ${sale.id} is overdue, but Safepay gave no answer: ${err.message}`);
    return 'unanswered';
  }
  return 'unpaid';
}

/**
 * What the deadline does to an unpaid sale, under its lock. `wait`: its winner may still be paying, or
 * has a payment of the wrong amount that is not back yet. `return`: they could not pay, through no fault
 * of theirs, so the sale is voided and their deposit goes back. `forfeit`: they did not pay.
 */
export async function overdueOutcome(
  tx: Prisma.TransactionClient, sale: { id: string; winnerId: string; safepayRefusedAt: Date | null }, dueAt: Date, now: Date,
): Promise<'wait' | 'return' | 'forfeit'> {
  const payments = await tx.safepayPayment.findMany({
    where: { transactionId: sale.id, payerId: sale.winnerId, status: { not: 'PAID' } },
    select: { status: true, linkIssuedAt: true, refundStatus: true, refundedAt: true },
  });
  const mayBePaying = (p: typeof payments[number]) => p.status === 'OPEN' && p.linkIssuedAt.getTime() > now.getTime() - SALE_PAYMENT_GRACE_MS;
  const notBackYet = (p: typeof payments[number]) => p.refundStatus === 'NEEDS_ADMIN' || p.refundStatus === 'PENDING';
  if (payments.some((p) => mayBePaying(p) || notBackYet(p))) return 'wait';
  // A wrong amount that came back only after the deadline left them no time to pay the right one.
  const backTooLate = payments.some((p) => p.refundedAt !== null && p.refundedAt >= dueAt);
  return sale.safepayRefusedAt !== null || backTooLate ? 'return' : 'forfeit';
}

// ── Refunding ───────────────────────────────────────────────────────────────────────────────────

/**
 * The sale was refunded: what its winner paid on Safepay is queued to go back. False for a sale paid by
 * the old gateway, which moved no money. The caller holds the sale's lock.
 */
export async function returnSalePayment(tx: Prisma.TransactionClient, sale: { id: string; winnerId: string }, now: Date): Promise<boolean> {
  const paid = await tx.safepayPayment.findMany({
    where: { transactionId: sale.id, payerId: sale.winnerId, status: 'PAID', refundStatus: null },
    select: { id: true },
  });
  if (paid.length === 0) return false;
  await queueReturns(tx, paid.map((p) => p.id), now);
  return true;
}

const REFUND_STATE: Record<DepositRefundStatus, RefundState> = { PENDING: 'ON_ITS_WAY', DONE: 'SENT', NEEDS_ADMIN: 'DELAYED' };

/**
 * How far the money of each refunded sale is on its way back, by sale id. A sale that was not refunded
 * is not looked up, and one paid by the old gateway has no `state`: nothing was sent.
 */
export async function refundStatesOf(
  db: Prisma.TransactionClient,
  sales: Array<{ id: string; auctionId: string; winnerId: string; status: TransactionStatus; paymentReference: string | null }>,
): Promise<Map<string, RefundStates>> {
  const refunded = sales.filter((s) => s.status === 'REFUNDED');
  if (refunded.length === 0) return new Map();

  const [payments, deposits] = await Promise.all([
    // The payment the sale was completed by, so not one that came in twice and went back on its own.
    db.safepayPayment.findMany({
      where: { transactionId: { in: refunded.map((s) => s.id) }, tracker: { in: refunded.flatMap((s) => s.paymentReference ?? []) } },
      select: { transactionId: true, refundStatus: true },
    }),
    db.auctionDeposit.findMany({
      where: { OR: refunded.map((s) => ({ auctionId: s.auctionId, bidderId: s.winnerId })) },
      // The first to arrive is the one the deposit rests on, as in viewerDeposit.
      select: { auctionId: true, payments: { where: { status: 'PAID' }, orderBy: { paidAt: 'asc' }, take: 1, select: { refundStatus: true } } },
    }),
  ]);
  const stateOf = (status: DepositRefundStatus | null | undefined) => (status ? REFUND_STATE[status] : undefined);
  return new Map(refunded.map((s) => [s.id, {
    state: stateOf(payments.find((p) => p.transactionId === s.id)?.refundStatus),
    depositState: stateOf(deposits.find((d) => d.auctionId === s.auctionId)?.payments[0]?.refundStatus),
  }]));
}
