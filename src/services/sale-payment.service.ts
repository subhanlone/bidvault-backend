import type { DepositRefundStatus, Prisma, TransactionStatus } from '@prisma/client';
import type { RefundState, RefundStates } from './refund-summary.js';
import { queueReturns } from './safepay-payment.service.js';

/**
 * What a winner pays on Safepay for their sale, besides the deposit (design doc 2026-12-25). One sale row
 * can meet several buyers, because a second-chance offer gives it to the next bidder, so a payment is
 * always looked up by the sale and its payer together.
 */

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
