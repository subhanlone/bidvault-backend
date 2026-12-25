import { prisma } from '../db/prisma.js';
import { settleDeposit } from './deposit.service.js';
import { PAYMENT_CLOSE_AFTER_MS, settleWith, type SettleResult } from './safepay-payment.service.js';
import { settleSale } from './sale-payment.service.js';

/**
 * Learning whether a payment went through, of either kind. Money is only ever believed from here, which
 * asks Safepay. The return page, the webhook and the worker's sweep all end up here, in any order and any
 * number of times.
 */

/**
 * Closing a payment is our guess that nobody will pay it. For a day after its last link the sweep
 * keeps asking, once an hour, so a payment that did go through is never lost to one missed webhook.
 */
const RECHECK_CLOSED_FOR_MS = 24 * 60 * 60 * 1000;
const RECHECK_CLOSED_EVERY_MS = 60 * 60 * 1000;

const SWEEP_BATCH = 50;

/** Asks Safepay about one payment and writes down what follows from it. Safe to repeat. */
export async function settlePayment(tracker: string): Promise<SettleResult> {
  const known = await prisma.safepayPayment.findUnique({ where: { tracker }, select: { depositId: true } });
  if (!known) return 'unknown';
  return settleWith(tracker, known.depositId === null ? settleSale : settleDeposit);
}

/** The worker's safety net: settles what nobody came back for, and gives up on what was never paid. */
export async function sweepOpenPayments(now = new Date()): Promise<{ checked: number; closed: number }> {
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
  const abandonedBefore = new Date(now.getTime() - PAYMENT_CLOSE_AFTER_MS);

  let checked = 0;
  let closed = 0;
  for (const payment of due) {
    try {
      await prisma.safepayPayment.update({ where: { id: payment.id }, data: { lastCheckedAt: new Date() }, select: { id: true } });
      const result = await settlePayment(payment.tracker);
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
      console.error(`[safepay] sweep: payment ${payment.id} failed: ${err instanceof Error ? err.message : String(err)}`);
    }
  }
  return { checked, closed };
}
