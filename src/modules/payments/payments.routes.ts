import { Router } from 'express';
import type { z } from 'zod';
import type { DepositStatus, Prisma, TransactionStatus } from '@prisma/client';
import { prisma } from '../../db/prisma.js';
import { asyncHandler } from '../../utils/async-handler.js';
import { fail, ok } from '../../utils/response.js';
import { requireAuth } from '../../middleware/auth.js';
import { requireApprovedKyc } from '../../middleware/kyc-gate.js';
import { validateBody } from '../../middleware/validate.js';
import {
  payTransactionSchema,
  raiseDisputeSchema,
  refundSaleSchema,
  reportNotShippedSchema,
  respondToDisputeSchema,
} from '../../openapi/requests.js';
import { dispatchEmail, sendPaymentCompletedEmail } from '../../services/email.service.js';
import { charge, type ChargeInput } from '../../services/payment-gateway.service.js';
import { paymentInfo, paymentReferenceFor, refundSummary, type Viewer } from '../../services/refund-summary.js';
import { refundStatesOf } from '../../services/sale-payment.service.js';
import { getPlatformSettings, shipByAtFrom } from '../../services/settings.service.js';
import { decodeCursor, parseLimit, slicePage } from '../../utils/pagination.js';
import {
  markShipped,
  confirmDelivery,
  raiseDispute,
  respondToDispute,
  reportNotShipped,
  refundUnshippedSale,
  shipByAtOf,
  shipByFields,
  REVENUE_STATUSES,
  type RespondToDisputeResult,
} from '../../services/fulfillment.service.js';
import { offerToNextBidder, relistFromVoidedTransaction } from '../../services/auction-control.service.js';
import { safepayConfig } from '../../config/safepay.js';
import { settleDepositPayment } from '../../services/deposit.service.js';
import { wayBack } from '../../services/deposit-texts.js';
import { readWebhook } from '../../services/safepay.service.js';

const router = Router();

// A sale is "paid for" from pay's point of view in every one of these states — the charge
// succeeded at COMPLETED and nothing after that ever un-succeeds it except a dispute resolving
// to REFUNDED, which is its own terminal state, not a reason to accept a second payment.
const PAID_STATUSES: TransactionStatus[] = ['COMPLETED', 'SHIPPED', 'DELIVERED', 'DISPUTED', 'REFUNDED'];
// The only states a charge may be taken in: waiting for payment, or waiting for a retry after a
// decline. VOIDED is deliberately not here -- the sale was given up on (by the sweep or an admin),
// and from then on it may have been offered to someone else or relisted, so a late payment would
// leave the same item sold twice.
const PAYABLE_STATUSES: TransactionStatus[] = ['PENDING', 'FAILED'];

// Safepay's own calls: no session, only a signature over the exact bytes, which app.ts keeps as a Buffer
// for this path. The event says which payment to look at and nothing more.
router.post('/webhooks/safepay', (req, res) => {
  if (!safepayConfig()) {
    fail(res, 'Route not found', 404);
    return;
  }
  const event = Buffer.isBuffer(req.body) ? readWebhook(req.body, req.get('x-sfpy-signature')) : null;
  if (!event) {
    fail(res, 'Invalid signature.', 400);
    return;
  }
  // Answered first: Safepay waits 10 seconds and then sends it again. If settling fails, the worker's
  // sweep asks again: within minutes, or within the hour for a payment we had given up on.
  ok(res, { received: true });
  if (event.tracker) {
    settleDepositPayment(event.tracker).catch((err: unknown) => {
      console.error(`[safepay-webhook] settling failed (${err instanceof Error ? err.name : 'unknown'})`);
    });
  }
});

router.get(
  '/my-wins',
  requireAuth(['BUYER']),
  asyncHandler(async (req, res) => {
    const winnerId = req.auth!.userId;

    const transactions = await prisma.auctionTransaction.findMany({
      where: { winnerId },
      include: {
        auction: true,
        seller: { select: { name: true, email: true, sellerPhone: true } },
        review: { select: { id: true, stars: true, comment: true } },
        dispute: { select: { reason: true } },
      },
      orderBy: { createdAt: 'desc' },
    });

    const { reviewTimeoutHours, shipByHours } = await getPlatformSettings();
    const refundStates = await refundStatesOf(prisma, transactions);

    ok(res, transactions.map((tx) => ({
      transactionId: tx.id,
      auctionId: tx.auctionId,
      auctionTitle: tx.auction.title,
      auctionEmoji: tx.auction.emoji ?? '📦',
      auctionImageUrl: tx.auction.imageUrl ?? '',
      sellerName: tx.seller.name,
      // The phone the seller gave is private until the buyer has paid for this item.
      sellerPhone: REVENUE_STATUSES.includes(tx.status) ? (tx.seller.sellerPhone ?? undefined) : undefined,
      finalAmount: tx.finalAmount,
      depositApplied: tx.depositApplied,
      amountDue: tx.finalAmount - tx.depositApplied,
      paymentDueAt: paymentDueAtOf(tx),
      status: tx.status,
      // Why the last attempt failed, if one did. Published rather than left in the database:
      // a buyer whose card was declined needs to know it was declined and can be retried,
      // which is the whole point of not writing FAILED into `status` any more.
      lastPaymentError: tx.lastPaymentError ?? undefined,
      // BV-047: when the item shipped, and the deadline (computed server-side so the frontend
      // never needs reviewTimeoutHours separately) to either confirm receipt or dispute before
      // it is assumed received automatically.
      shippedAt: tx.shippedAt?.toISOString(),
      reviewDeadlineAt: tx.shippedAt
        ? new Date(tx.shippedAt.getTime() + reviewTimeoutHours * 60 * 60 * 1000).toISOString()
        : undefined,
      ...shipByFields(tx, shipByHours),
      disputeReason: tx.dispute?.reason,
      createdAt: tx.createdAt.toISOString(),
      reviewed: tx.review !== null,
      // C6, Phase 7: lets the frontend target PATCH/DELETE /reviews/{id} and pre-fill the edit
      // form directly, without a separate lookup.
      reviewId: tx.review?.id,
      reviewStars: tx.review?.stars,
      reviewComment: tx.review?.comment ?? undefined,
      payment: paymentInfo(tx, 'buyer'),
      refund: refundSummary(tx, 'buyer', refundStates.get(tx.id)),
    })));
  }),
);

router.get(
  '/seller-stats',
  requireAuth(['BUYER', 'SELLER']),
  asyncHandler(async (req, res) => {
    // BV-029's evidence table listed this alongside the six list endpoints, but it doesn't
    // return a list -- {totalRevenue, itemsSold} is an aggregate, so cursor pagination
    // doesn't apply to it. Its actual defect (BV-008's shape: every completed row fetched
    // to sum in JS) gets BV-008's fix instead -- the aggregate in Postgres.
    const { _sum, _count } = await prisma.auctionTransaction.aggregate({
      where: { sellerId: req.auth!.userId, status: { in: REVENUE_STATUSES } },
      _sum: { finalAmount: true },
      _count: { id: true },
    });
    ok(res, {
      totalRevenue: _sum.finalAmount ?? 0,
      itemsSold: _count.id,
    });
  }),
);

// The dummy gateway's payout side (C5) — no external account, so this is the whole "where did
// my money go" answer: the running balance plus the individual sale that built each entry.
router.get(
  '/earnings',
  requireAuth(['BUYER', 'SELLER']),
  asyncHandler(async (req, res) => {
    const sellerId = req.auth!.userId;

    const [seller, entries] = await Promise.all([
      prisma.user.findUniqueOrThrow({ where: { id: sellerId }, select: { ledgerBalance: true } }),
      prisma.ledgerEntry.findMany({
        // A credit taken back is no longer part of the balance these add up to.
        where: { sellerId, reversedAt: null },
        include: { transaction: { select: { auction: { select: { title: true } } } } },
        orderBy: { createdAt: 'desc' },
        take: 50,
      }),
    ]);

    ok(res, {
      ledgerBalance: seller.ledgerBalance,
      entries: entries.map((e) => ({
        transactionId: e.transactionId,
        auctionTitle: e.transaction.auction.title,
        kind: e.kind,
        amount: e.amount,
        platformShare: e.platformShare,
        createdAt: e.createdAt.toISOString(),
      })),
    });
  }),
);

// BV-047 / B2: sellers previously had no way to see their own sales at all -- not even that
// one existed, let alone which need shipping or carry the buyer's delivery address. Cursor
// paginated the same way BV-029 did the other six list endpoints, for the same reason: a
// prolific seller's history is unbounded.
router.get(
  '/my-sales',
  requireAuth(['BUYER', 'SELLER']),
  asyncHandler(async (req, res) => {
    const sellerId = req.auth!.userId;
    const limit = parseLimit(req.query.limit);
    const cursor = decodeCursor(req.query.cursor);

    const where: Prisma.AuctionTransactionWhereInput = cursor
      ? {
          sellerId,
          OR: [
            { createdAt: { lt: new Date(cursor.sortValue) } },
            { createdAt: new Date(cursor.sortValue), id: { lt: cursor.id } },
          ],
        }
      : { sellerId };

    const rows = await prisma.auctionTransaction.findMany({
      where,
      include: {
        auction: { select: { title: true, emoji: true, imageUrl: true } },
        winner: { select: { name: true } },
        dispute: { select: { reason: true } },
      },
      orderBy: [{ createdAt: 'desc' }, { id: 'desc' }],
      take: limit + 1,
    });

    const { reviewTimeoutHours, shipByHours } = await getPlatformSettings();
    const { pageRows, nextCursor } = slicePage(rows, limit, (t) => t.createdAt, (t) => t.id);

    ok(res, {
      items: pageRows.map((t) => ({
        transactionId: t.id,
        auctionId: t.auctionId,
        auctionTitle: t.auction.title,
        auctionEmoji: t.auction.emoji ?? '📦',
        auctionImageUrl: t.auction.imageUrl ?? '',
        buyerName: t.winner.name,
        finalAmount: t.finalAmount,
        status: t.status,
        deliveryAddress: t.deliveryAddress ?? undefined,
        deliveryPhone: t.deliveryPhone ?? undefined,
        shippedAt: t.shippedAt?.toISOString(),
        reviewDeadlineAt: t.shippedAt
          ? new Date(t.shippedAt.getTime() + reviewTimeoutHours * 60 * 60 * 1000).toISOString()
          : undefined,
        ...shipByFields(t, shipByHours),
        disputeReason: t.dispute?.reason,
        createdAt: t.createdAt.toISOString(),
      })),
      nextCursor,
    });
  }),
);

/** When an unpaid sale runs out of time. Nothing once it is paid or over. */
const paymentDueAtOf = (sale: { status: TransactionStatus; paymentDueAt: Date | null }) =>
  PAYABLE_STATUSES.includes(sale.status) ? sale.paymentDueAt?.toISOString() : undefined;

/** What a removed item cost its winner: nothing, unless a deposit was kept before the removal. */
function removedItemEnding(deposit: { status: DepositStatus; payments: Array<{ cardHint: string | null }> } | null): string {
  if (!deposit || deposit.status === 'PENDING') return ' Nothing has been charged.';
  const back = wayBack(deposit.payments[0]?.cardHint ?? null);
  if (deposit.status === 'RETURNING') return ` Your deposit is on its way back ${back}.`;
  if (deposit.status === 'RETURNED') return ` Your deposit has gone back ${back}.`;
  return '';
}

// The dummy gateway resolves synchronously in the same request — no client secret, no
// webhook, no separate confirm step. Those existed only because a real processor's own UI had
// to run in the buyer's browser first; this app decides the outcome itself.
router.post(
  '/:transactionId/pay',
  requireAuth(['BUYER']),
  validateBody(payTransactionSchema),
  asyncHandler<z.infer<typeof payTransactionSchema>>(async (req, res) => {
    const winnerId = req.auth!.userId;
    const { transactionId } = req.params;
    const body = req.body;
    const { deliveryAddress, deliveryPhone } = body;
    // Only the chosen method's field reaches the gateway; the schema has already refused any
    // other method's field and normalised a wallet number.
    const chargeInput: ChargeInput =
      body.method === 'CARD' ? { method: 'CARD', cardNumber: body.cardNumber }
        : body.method === 'BANK_TRANSFER' ? { method: 'BANK_TRANSFER', bankReference: body.bankReference }
          : { method: body.method, walletNumber: body.walletNumber };
    const { shipByHours } = await getPlatformSettings();

    // The whole read-decide-write runs under a row lock — a double-clicked Pay button is
    // otherwise two concurrent callers both seeing PENDING and both charging. Same FOR UPDATE
    // pattern the bid path has used since NEW-09.
    const outcome = await prisma.$transaction(async (dbTx) => {
      const [row] = await dbTx.$queryRaw<Array<{
        id: string;
        winnerId: string;
        auctionId: string;
        finalAmount: number;
        status: TransactionStatus;
      }>>`
        SELECT id, "winnerId", "auctionId", "finalAmount", status
        FROM "AuctionTransaction"
        WHERE id = ${transactionId}
        FOR UPDATE
      `;

      if (!row) return { kind: 'not-found' as const };
      if (row.winnerId !== winnerId) return { kind: 'forbidden' as const };

      // FAILED is retryable. A declined card is an ordinary event, and refusing it here was
      // what made one decline permanent — see BV-006 and the lastPaymentError column.
      // Everything from COMPLETED onward (BV-047) means the charge already succeeded once.
      if (PAID_STATUSES.includes(row.status)) {
        return { kind: 'already-paid' as const };
      }
      // An item an admin removed (counterfeit, stolen, prohibited) is not sold, whatever state its
      // sale is in. Read under a share lock, taken after the sale's row lock as every other path
      // does (takedown, offer, relist: sale first, then listing): a takedown committing while this
      // waits is seen here, and the charge is refused.
      const [listing] = await dbTx.$queryRaw<Array<{ status: string }>>`
        SELECT l.status FROM "Listing" l JOIN "Auction" a ON a."listingId" = l.id
        WHERE a.id = ${row.auctionId}
        FOR SHARE OF l
      `;
      if (listing?.status === 'REMOVED') {
        const deposit = await dbTx.auctionDeposit.findUnique({
          where: { auctionId_bidderId: { auctionId: row.auctionId, bidderId: winnerId } },
          select: { status: true, payments: { where: { status: 'PAID' }, orderBy: { paidAt: 'asc' }, take: 1, select: { cardHint: true } } },
        });
        return { kind: 'removed' as const, deposit };
      }
      // After the removal, which says more: a takedown voids the sale it finds waiting.
      if (!PAYABLE_STATUSES.includes(row.status)) {
        return { kind: 'not-payable' as const };
      }

      const result = charge(chargeInput);

      if (!result.ok) {
        await dbTx.auctionTransaction.update({
          where: { id: row.id },
          data: { deliveryAddress, deliveryPhone, lastPaymentError: result.reason },
        });
        return { kind: 'declined' as const, reason: result.reason };
      }

      // FR-02: the seller's ship-by time runs from the payment, the way eBay's handling time does.
      const paidAt = new Date();
      await dbTx.auctionTransaction.update({
        where: { id: row.id },
        data: {
          deliveryAddress,
          deliveryPhone,
          paymentReference: result.reference,
          // How it was paid, as a masked hint only. A retry after a declined card overwrites
          // nothing stale: these are written only here, on success.
          paymentMethod: result.method,
          paymentAccountHint: result.accountHint,
          bankTransferReference: result.bankTransferReference,
          status: 'COMPLETED',
          paidAt,
          shipByAt: shipByAtFrom(paidAt, shipByHours),
          lastPaymentError: null,
        },
      });

      const full = await dbTx.auctionTransaction.findUniqueOrThrow({
        where: { id: row.id },
        include: {
          winner: { select: { email: true, name: true } },
          seller: { select: { email: true, name: true } },
          auction: { select: { title: true } },
        },
      });

      return { kind: 'ok' as const, full };
    });

    if (outcome.kind === 'not-found') { fail(res, 'Transaction not found.', 404); return; }
    if (outcome.kind === 'forbidden') { fail(res, 'Forbidden.', 403); return; }
    if (outcome.kind === 'already-paid') { fail(res, 'This purchase has already been paid for.', 409); return; }
    if (outcome.kind === 'not-payable') { fail(res, 'This purchase can no longer be paid.', 409); return; }
    if (outcome.kind === 'removed') {
      fail(res, `BidVault removed this item, so it can no longer be paid for.${removedItemEnding(outcome.deposit)}`, 409);
      return;
    }

    if (outcome.kind === 'declined') {
      // A decline is an ordinary business outcome, not a request error — same reasoning as
      // the fulfilment routes' error-kind mapping, just inline since there is only one case.
      ok(res, { transactionId, status: 'PENDING', lastPaymentError: outcome.reason });
      return;
    }

    dispatchEmail(sendPaymentCompletedEmail(
      { email: outcome.full.winner.email, name: outcome.full.winner.name },
      { email: outcome.full.seller.email, name: outcome.full.seller.name },
      {
        auctionTitle: outcome.full.auction.title,
        finalAmount: outcome.full.finalAmount,
        depositApplied: outcome.full.depositApplied,
        deliveryAddress: outcome.full.deliveryAddress!,
        deliveryPhone: outcome.full.deliveryPhone!,
      },
    ), `payment completed (${transactionId})`);

    ok(res, { transactionId, status: 'COMPLETED' });
  }),
);

// ---------------------------------------------------------------------------
// Fulfilment (BV-047) — see services/fulfillment.service.ts for the state machine and every
// ledger write. Routes here only authenticate, translate the result kind to a status code, and
// respond.
// ---------------------------------------------------------------------------

const FULFILLMENT_ERROR_STATUS: Record<string, [string, number]> = {
  'not-found': ['Transaction not found.', 404],
  forbidden: ['Forbidden.', 403],
  'wrong-state': ['This action is not available for the transaction in its current state.', 409],
  'no-address': ['A delivery address is required before an item can be marked shipped.', 409],
  'payout-not-ready': ['Complete your payout setup before marking an item as shipped.', 409],
};

router.patch(
  '/:transactionId/ship',
  requireAuth(['BUYER', 'SELLER']),
  asyncHandler(async (req, res) => {
    const result = await markShipped(req.params.transactionId, req.auth!.userId);
    if (result.kind !== 'ok') {
      const [message, status] = FULFILLMENT_ERROR_STATUS[result.kind];
      fail(res, message, status);
      return;
    }
    ok(res, { transactionId: req.params.transactionId, status: 'SHIPPED' });
  }),
);

router.post(
  '/:transactionId/confirm-receipt',
  requireAuth(['BUYER']),
  asyncHandler(async (req, res) => {
    const result = await confirmDelivery(req.params.transactionId, { requireWinnerId: req.auth!.userId });
    if (result.kind !== 'ok') {
      const [message, status] = FULFILLMENT_ERROR_STATUS[result.kind];
      fail(res, message, status);
      return;
    }
    ok(res, { transactionId: req.params.transactionId, status: 'DELIVERED' });
  }),
);

router.post(
  '/:transactionId/dispute',
  requireAuth(['BUYER']),
  validateBody(raiseDisputeSchema),
  asyncHandler<z.infer<typeof raiseDisputeSchema>>(async (req, res) => {
    const result = await raiseDispute(req.params.transactionId, req.auth!.userId, req.body.reason);
    if (result.kind !== 'ok') {
      const [message, status] = FULFILLMENT_ERROR_STATUS[result.kind];
      fail(res, message, status);
      return;
    }
    ok(res, { transactionId: req.params.transactionId, status: 'DISPUTED' });
  }),
);

// FR-02: the buyer's report that a paid sale was not sent by its ship-by time. The sale stays paid
// and the seller can still ship it; see fulfillment.service.ts for the refund that follows if not.
router.post(
  '/:transactionId/report-not-shipped',
  requireAuth(['BUYER']),
  validateBody(reportNotShippedSchema),
  asyncHandler<z.infer<typeof reportNotShippedSchema>>(async (req, res) => {
    const result = await reportNotShipped(req.params.transactionId, req.auth!.userId, req.body.note);
    switch (result.kind) {
      case 'ok':
        ok(res, {
          transactionId: req.params.transactionId,
          notShippedReportedAt: result.reportedAt.toISOString(),
          autoRefundAt: result.autoRefundAt.toISOString(),
        });
        return;
      case 'too-early':
        // The ship-by time itself is on every view of the sale (shipByAt); the message only says why.
        fail(res, 'The seller still has time to ship this item. You can report it once its ship-by time has passed.', 409);
        return;
      case 'already-reported':
        fail(res, 'You have already reported this item as not shipped.', 409);
        return;
      default: {
        const [message, status] = FULFILLMENT_ERROR_STATUS[result.kind];
        fail(res, message, status);
      }
    }
  }),
);

// FR-02: the seller refunds a paid sale they cannot send. Only before it has shipped: after that,
// a problem is the buyer's dispute to raise.
router.post(
  '/:transactionId/refund',
  requireAuth(['BUYER', 'SELLER']),
  validateBody(refundSaleSchema),
  asyncHandler<z.infer<typeof refundSaleSchema>>(async (req, res) => {
    const result = await refundUnshippedSale(req.params.transactionId, {
      by: 'seller',
      userId: req.auth!.userId,
      reason: req.body.reason,
    });
    if (result.kind !== 'ok') {
      const [message, status] = FULFILLMENT_ERROR_STATUS[result.kind];
      fail(res, message, status);
      return;
    }
    ok(res, { transactionId: req.params.transactionId, status: 'REFUNDED' });
  }),
);

const DISPUTE_RESPONSE_ERROR_STATUS: Record<Exclude<RespondToDisputeResult['kind'], 'ok'>, [string, number]> = {
  'not-found': ['Transaction not found.', 404],
  forbidden: ['Forbidden.', 403],
  'no-open-dispute': ['There is no open dispute on this sale to respond to.', 409],
  'already-responded': ['You have already responded to this dispute.', 409],
};

router.post(
  '/:transactionId/dispute/response',
  requireAuth(['BUYER', 'SELLER']),
  validateBody(respondToDisputeSchema),
  asyncHandler<z.infer<typeof respondToDisputeSchema>>(async (req, res) => {
    const result = await respondToDispute(req.params.transactionId, req.auth!.userId, req.body.response);
    if (result.kind !== 'ok') {
      const [message, status] = DISPUTE_RESPONSE_ERROR_STATUS[result.kind];
      fail(res, message, status);
      return;
    }
    ok(res, { transactionId: req.params.transactionId, sellerRespondedAt: result.respondedAt.toISOString() });
  }),
);

// A3/A5, Phase 6: the seller's two options once the worker's payment-deadline sweep has voided
// a non-paying winner's transaction. See auction-control.service.ts for why both re-target the
// same row rather than creating a new one (AuctionTransaction.auctionId is @@unique).
const AUCTION_CONTROL_ERROR_STATUS: Record<string, [string, number]> = {
  'not-found': ['Transaction not found.', 404],
  forbidden: ['Forbidden.', 403],
  'wrong-state': ['Only a voided transaction can be recovered this way.', 409],
  'no-other-bidder': ['There is no other bidder to offer this item to.', 409],
};

router.post(
  '/:transactionId/offer-next-bidder',
  requireAuth(['BUYER', 'SELLER']),
  asyncHandler(async (req, res) => {
    const result = await offerToNextBidder(req.params.transactionId, req.auth!.userId);
    if (result.kind !== 'ok') {
      const [message, status] = AUCTION_CONTROL_ERROR_STATUS[result.kind];
      fail(res, message, status);
      return;
    }
    ok(res, { transactionId: req.params.transactionId, status: 'PENDING' });
  }),
);

router.post(
  '/:transactionId/relist',
  requireAuth(['BUYER', 'SELLER']),
  // Seller KYC, decision D2: a relist is a new live auction, so it needs an approved verification
  // like POST /listings does.
  requireApprovedKyc,
  asyncHandler(async (req, res) => {
    const result = await relistFromVoidedTransaction(req.params.transactionId, req.auth!.userId);
    if (result.kind !== 'ok') {
      const [message, status] = AUCTION_CONTROL_ERROR_STATUS[result.kind];
      fail(res, message, status);
      return;
    }
    ok(res, { listingId: result.listingId, auctionId: result.auctionId });
  }),
);

// LIFECYCLE-GAPS.md E3: the platform previously had no invoice, receipt, or proof of purchase
// anywhere. Derived entirely from the transaction row rather than a separate stored document —
// there is nothing here that isn't already in AuctionTransaction/Auction/Dispute.
router.get(
  '/:transactionId/invoice',
  requireAuth(['BUYER', 'SELLER', 'ADMIN']),
  asyncHandler(async (req, res) => {
    const { transactionId } = req.params;

    const tx = await prisma.auctionTransaction.findUnique({
      where: { id: transactionId },
      include: {
        auction: { select: { title: true, category: true } },
        winner: { select: { name: true, email: true } },
        seller: { select: { name: true, email: true, sellerPhone: true } },
        dispute: { select: { status: true, reason: true, resolutionNote: true } },
      },
    });

    if (!tx) { fail(res, 'Transaction not found.', 404); return; }
    const { shipByHours } = await getPlatformSettings();

    const { userId, role } = req.auth!;
    if (role !== 'ADMIN' && tx.winnerId !== userId && tx.sellerId !== userId) {
      fail(res, 'Forbidden.', 403);
      return;
    }
    // The invoice is shared, so how it was paid and refunded is worded for whoever asks: the
    // seller learns the method's name, never the buyer's account or bank reference.
    const viewer: Viewer = role === 'ADMIN' ? 'admin' : tx.winnerId === userId ? 'buyer' : 'seller';

    ok(res, {
      transactionId: tx.id,
      invoiceNumber: `INV-${tx.id.slice(-8).toUpperCase()}`,
      auctionTitle: tx.auction.title,
      category: tx.auction.category,
      buyerName: tx.winner.name,
      buyerEmail: tx.winner.email,
      sellerName: tx.seller.name,
      sellerEmail: tx.seller.email,
      sellerPhone: REVENUE_STATUSES.includes(tx.status) ? (tx.seller.sellerPhone ?? undefined) : undefined,
      amount: tx.finalAmount,
      depositApplied: tx.depositApplied,
      amountDue: tx.finalAmount - tx.depositApplied,
      paymentDueAt: paymentDueAtOf(tx),
      status: tx.status,
      paymentReference: paymentReferenceFor(tx, viewer),
      deliveryAddress: tx.deliveryAddress ?? undefined,
      deliveryPhone: tx.deliveryPhone ?? undefined,
      createdAt: tx.createdAt.toISOString(),
      shipByAt: shipByAtOf(tx, shipByHours)?.toISOString(),
      shippedAt: tx.shippedAt?.toISOString(),
      disputeStatus: tx.dispute?.status,
      disputeReason: tx.dispute?.reason,
      disputeResolutionNote: tx.dispute?.resolutionNote ?? undefined,
      payment: paymentInfo(tx, viewer),
      refund: refundSummary(tx, viewer, (await refundStatesOf(prisma, [tx])).get(tx.id)),
    });
  }),
);

export default router;
