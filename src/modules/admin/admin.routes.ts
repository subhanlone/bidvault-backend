import { Router } from 'express';
import type { z } from 'zod';
import type { Server } from 'socket.io';
import { Prisma, type TransactionStatus } from '@prisma/client';
import { prisma } from '../../db/prisma.js';
import { asyncHandler } from '../../utils/async-handler.js';
import { fail, ok } from '../../utils/response.js';
import { requireAuth } from '../../middleware/auth.js';
import { validateBody } from '../../middleware/validate.js';
import { decodeCursor, parseLimit, slicePage } from '../../utils/pagination.js';
import { escapeLike } from '../../utils/escape-like.js';
import {
  refundSaleSchema,
  voidTransactionSchema,
  anonymizeUserSchema,
  resolveDisputeSchema,
  cancelAuctionSchema,
  suspendUserSchema,
  revokeSellerSchema,
  setSellerLimitSchema,
  takedownListingSchema,
  markDepositReturnDoneSchema,
} from '../../openapi/requests.js';
import { checkAccountDeletable, anonymizeUser, isAnonymized } from '../../services/account.service.js';
import { restoreSeller, revokeSeller, sellerStatusOf, setSellerLimit } from '../../services/seller-admin.service.js';
import { dispatchEmail, sendAccountDeletedEmail } from '../../services/email.service.js';
import {
  disputeResponseDueAt,
  refundUnshippedSale,
  resolveDispute,
  shipByAtOf,
  REVENUE_STATUSES,
} from '../../services/fulfillment.service.js';
import { returnAppliedDeposit } from '../../services/deposit-outcome.service.js';
import { listStuckReturns, markReturnDone, retryReturn, type AdminReturnResult } from '../../services/safepay-return.service.js';
import { getPlatformSettings } from '../../services/settings.service.js';
import {
  cancelAuction,
  takedownListing,
  type CancelAuctionResult,
  type TakedownListingResult,
} from '../../services/auction-control.service.js';
import { suspendUser, reinstateUser } from '../../services/user-status.service.js';
import { paymentInfo } from '../../services/refund-summary.js';

const router = Router();

const ADMIN_CANCEL_ERROR_STATUS: Record<Exclude<CancelAuctionResult['kind'], 'ok'>, [string, number]> = {
  'not-found': ['Auction not found.', 404],
  forbidden: ['Forbidden.', 403],
  'wrong-state': ['Only an active auction can be cancelled.', 409],
  'has-bids': ['Forbidden.', 403],
};

const MONTH_NAMES = ['Jan', 'Feb', 'Mar', 'Apr', 'May', 'Jun', 'Jul', 'Aug', 'Sep', 'Oct', 'Nov', 'Dec'];

router.get(
  '/analytics',
  requireAuth(['ADMIN']),
  asyncHandler(async (_req, res) => {
    // UTC throughout (BV-008): a server running in any timezone other than UTC bucketed
    // records near a month boundary into the wrong month, silently -- Jan 31 23:30 UTC is
    // still January there, but `new Date(...).getMonth()` reads it back in *local* time,
    // which pushes it into February the moment the container's zone is even one hour ahead.
    const now = new Date();
    const twelveMonthsAgo = new Date(Date.UTC(now.getUTCFullYear() - 1, now.getUTCMonth(), 1));

    const [
      listingsTotal,
      listingsApproved,
      completedTxStats,
      bidStats,
      revenueByMonth,
      bidsByMonth,
      categoryGroups,
      sellerTxGroups,
    ] = await Promise.all([
      prisma.listing.count(),
      prisma.listing.count({ where: { status: 'APPROVED' } }),
      prisma.auctionTransaction.aggregate({
        where: { status: { in: REVENUE_STATUSES } },
        _sum: { finalAmount: true },
        _count: { id: true },
      }),
      prisma.bid.aggregate({
        _count: { id: true },
        _avg: { amount: true },
      }),
      // Grouped and summed in Postgres rather than pulled row-by-row and reduced in JS
      // (BV-008): the old findMany fetched every matching row just to compute 12 monthly
      // sums, a cost that grows with total row count instead of staying at "12 numbers".
      //
      // date_trunc('month', x AT TIME ZONE 'UTC') returns a *naive* timestamp -- one with no
      // zone attached, holding UTC wall-clock digits ("2026-06-01 00:00:00" for midnight UTC
      // on June 1st, regardless of what "createdAt" itself carried). node-postgres decodes a
      // naive timestamp into a JS Date by reading those same digits as *local* time, so the
      // Date this produces has its correct UTC-wall-clock reading sitting behind whatever the
      // process's own zone is -- read it back with the matching local getters below
      // (row.month.getFullYear()/getMonth()), not the UTC ones, or the two conversions no
      // longer cancel out and the month silently shifts by the server's own offset. Confirmed
      // by running both readings side by side against a known date: UTC getters landed a
      // 2026-06-01 UTC row in May.
      // Kept in sync by hand with REVENUE_STATUSES (fulfillment.service.ts) — raw SQL can't
      // share that array directly.
      prisma.$queryRaw<{ month: Date; revenue: bigint | null }[]>`
        SELECT date_trunc('month', "createdAt" AT TIME ZONE 'UTC') AS month,
               SUM("finalAmount") AS revenue
        FROM "AuctionTransaction"
        WHERE status IN ('COMPLETED', 'SHIPPED', 'DELIVERED', 'DISPUTED') AND "createdAt" >= ${twelveMonthsAgo}
        GROUP BY month
      `,
      prisma.$queryRaw<{ month: Date; count: bigint }[]>`
        SELECT date_trunc('month', "createdAt" AT TIME ZONE 'UTC') AS month,
               COUNT(*) AS count
        FROM "Bid"
        WHERE "createdAt" >= ${twelveMonthsAgo}
        GROUP BY month
      `,
      // No `take` — a truncated groupBy makes the percentages below add up to 100% while
      // silently omitting whole categories, presenting partial data as the full picture.
      // Callers that need a short list should aggregate the tail into an "Other" row.
      prisma.listing.groupBy({
        by: ['category'],
        _count: { id: true },
        orderBy: { _count: { id: 'desc' } },
      }),
      prisma.auctionTransaction.groupBy({
        by: ['sellerId'],
        where: { status: { in: REVENUE_STATUSES } },
        _sum: { finalAmount: true },
        _count: { id: true },
        orderBy: { _sum: { finalAmount: 'desc' } },
        take: 5,
      }),
    ]);

    // Build ordered month key list for last 12 months, in UTC to match the queries above.
    const orderedKeys: string[] = [];
    for (let i = 11; i >= 0; i--) {
      const key = new Date(Date.UTC(now.getUTCFullYear(), now.getUTCMonth() - i, 1));
      orderedKeys.push(`${key.getUTCFullYear()}-${key.getUTCMonth()}`);
    }

    const revenueMap = new Map<string, number>(orderedKeys.map(k => [k, 0]));
    const bidsMap    = new Map<string, number>(orderedKeys.map(k => [k, 0]));

    for (const row of revenueByMonth) {
      // Local getters, deliberately -- see the query comment above.
      const key = `${row.month.getFullYear()}-${row.month.getMonth()}`;
      if (revenueMap.has(key)) revenueMap.set(key, Number(row.revenue ?? 0));
    }
    for (const row of bidsByMonth) {
      const key = `${row.month.getFullYear()}-${row.month.getMonth()}`;
      if (bidsMap.has(key)) bidsMap.set(key, Number(row.count));
    }

    const monthlyRevenue = orderedKeys.map(key => ({
      month: MONTH_NAMES[parseInt(key.split('-')[1])],
      value: revenueMap.get(key) ?? 0,
      bids:  bidsMap.get(key)    ?? 0,
    }));

    // Category breakdown.
    //
    // Percentages are apportioned by largest remainder rather than rounded independently.
    // Rounding each share on its own lets the error accumulate — with 8 categories the panel
    // displayed shares totalling 102%. Floor every share, then hand the leftover points to
    // the largest fractional remainders, so the column always sums to exactly 100.
    const totalCatCount = categoryGroups.reduce((s, g) => s + g._count.id, 0);
    const exactShares = categoryGroups.map(g => ({
      name: g.category,
      count: g._count.id,
      exact: totalCatCount > 0 ? (g._count.id / totalCatCount) * 100 : 0,
    }));
    const floored = exactShares.map(s => ({ ...s, pct: Math.floor(s.exact) }));
    let leftover = (totalCatCount > 0 ? 100 : 0) - floored.reduce((s, c) => s + c.pct, 0);
    const byRemainder = [...floored].sort(
      (a, b) => (b.exact - Math.floor(b.exact)) - (a.exact - Math.floor(a.exact)),
    );
    for (const row of byRemainder) {
      if (leftover <= 0) break;
      row.pct += 1;
      leftover -= 1;
    }
    const categoryBreakdown = floored.map(({ name, count, pct }) => ({ name, count, pct }));

    // Top sellers — resolve names
    const sellerIds = sellerTxGroups.map(g => g.sellerId);
    const sellers = sellerIds.length > 0
      ? await prisma.user.findMany({
          where: { id: { in: sellerIds } },
          select: { id: true, name: true },
        })
      : [];
    const nameMap = new Map(sellers.map(u => [u.id, u.name]));
    const topSellers = sellerTxGroups.map(g => ({
      sellerId:   g.sellerId,
      sellerName: nameMap.get(g.sellerId) ?? 'Unknown',
      sales:      g._count.id,
      revenue:    g._sum.finalAmount ?? 0,
    }));

    ok(res, {
      totalRevenue:         completedTxStats._sum.finalAmount ?? 0,
      totalBids:            bidStats._count.id,
      avgBidValue:          Math.round(bidStats._avg.amount ?? 0),
      sellerConversionRate: listingsTotal > 0
        ? Math.round((listingsApproved / listingsTotal) * 100)
        : 0,
      monthlyRevenue,
      categoryBreakdown,
      topSellers,
    });
  }),
);

// BV-004 / BV-006: neither an uncapped-bid winner who vanishes nor a buyer who never returns
// after a decline had any way out before this — the transaction just sat PENDING forever,
// with the listing permanently consumed (Auction.listingId is @unique) and no admin surface
// to do anything about it. This is that surface: list the stuck ones, then void the ones that
// are never going to be paid.
router.get(
  '/transactions',
  requireAuth(['ADMIN']),
  asyncHandler(async (_req, res) => {
    const transactions = await prisma.auctionTransaction.findMany({
      where: { status: 'PENDING' },
      include: {
        auction: { select: { title: true } },
        winner: { select: { id: true, name: true } },
        seller: { select: { id: true, name: true } },
      },
      orderBy: { createdAt: 'asc' },
    });

    ok(res, transactions.map((tx) => ({
      transactionId: tx.id,
      auctionId: tx.auctionId,
      auctionTitle: tx.auction.title,
      buyerId: tx.winner.id,
      buyerName: tx.winner.name,
      sellerId: tx.seller.id,
      sellerName: tx.seller.name,
      finalAmount: tx.finalAmount,
      status: tx.status,
      lastPaymentError: tx.lastPaymentError ?? undefined,
      createdAt: tx.createdAt.toISOString(),
      payment: paymentInfo(tx, 'admin'),
    })));
  }),
);

router.post(
  '/transactions/:transactionId/void',
  requireAuth(['ADMIN']),
  validateBody(voidTransactionSchema),
  asyncHandler<z.infer<typeof voidTransactionSchema>>(async (req, res) => {
    const { transactionId } = req.params;
    const { reason } = req.body;
    const adminUserId = req.auth!.userId;

    // Locked so a webhook delivery completing this exact transaction and an admin voiding it
    // cannot both win -- the same FOR UPDATE pattern payments.routes.ts uses for create-intent.
    const outcome = await prisma.$transaction(async (tx) => {
      const [row] = await tx.$queryRaw<Array<{ id: string; status: TransactionStatus }>>`
        SELECT id, status FROM "AuctionTransaction" WHERE id = ${transactionId} FOR UPDATE
      `;

      if (!row) return { kind: 'not-found' as const };
      if (row.status !== 'PENDING') return { kind: 'not-pending' as const };

      const { auctionId, winnerId, auction } = await tx.auctionTransaction.update({
        where: { id: row.id },
        data: { status: 'VOIDED', lastPaymentError: null },
        select: { auctionId: true, winnerId: true, auction: { select: { title: true } } },
      });
      await returnAppliedDeposit(tx, { auctionId, winnerId, title: auction.title }, new Date());

      await tx.auditLog.create({
        data: {
          actorUserId: adminUserId,
          action: 'TRANSACTION_VOIDED',
          entityType: 'AuctionTransaction',
          entityId: row.id,
          metadata: { reason },
        },
      });

      return { kind: 'ok' as const };
    });

    if (outcome.kind === 'not-found') {
      fail(res, 'Transaction not found.', 404);
      return;
    }
    if (outcome.kind === 'not-pending') {
      fail(res, 'Only a pending transaction can be voided.', 409);
      return;
    }
    ok(res, { transactionId, status: 'VOIDED' });
  }),
);

// FR-02: the other kind of stuck sale. Paid, and not marked shipped by its ship-by time, oldest
// payment first: the ones an admin may need to refund because the seller has gone quiet. A sale paid
// before shipByAt existed is measured from its payment time (shipByAtOf's fallback).
router.get(
  '/transactions/unshipped',
  requireAuth(['ADMIN']),
  asyncHandler(async (_req, res) => {
    const { shipByHours } = await getPlatformSettings();
    const now = new Date();
    const cutoff = new Date(now.getTime() - shipByHours * 60 * 60 * 1000);

    const transactions = await prisma.auctionTransaction.findMany({
      where: {
        status: 'COMPLETED',
        OR: [
          { shipByAt: { lt: now } },
          { shipByAt: null, paidAt: { lt: cutoff } },
          { shipByAt: null, paidAt: null, createdAt: { lt: cutoff } },
        ],
      },
      include: {
        auction: { select: { title: true } },
        winner: { select: { id: true, name: true } },
        seller: { select: { id: true, name: true } },
      },
      orderBy: [{ paidAt: 'asc' }, { createdAt: 'asc' }],
    });

    ok(res, transactions.map((tx) => ({
      transactionId: tx.id,
      auctionId: tx.auctionId,
      auctionTitle: tx.auction.title,
      buyerId: tx.winner.id,
      buyerName: tx.winner.name,
      sellerId: tx.seller.id,
      sellerName: tx.seller.name,
      finalAmount: tx.finalAmount,
      status: tx.status,
      createdAt: tx.createdAt.toISOString(),
      paidAt: tx.paidAt?.toISOString(),
      shipByAt: shipByAtOf(tx, shipByHours)?.toISOString(),
      notShippedReportedAt: tx.notShippedReportedAt?.toISOString(),
      payment: paymentInfo(tx, 'admin'),
    })));
  }),
);

// FR-02: refunds a paid sale that has not shipped, for any reason an admin has (the seller is
// unreachable, suspended, or sold something they did not have). eBay decides such a case itself
// and refunds at once. A shipped sale is not refunded here: that is the dispute's job.
router.post(
  '/transactions/:transactionId/refund',
  requireAuth(['ADMIN']),
  validateBody(refundSaleSchema),
  asyncHandler<z.infer<typeof refundSaleSchema>>(async (req, res) => {
    const { transactionId } = req.params;
    const result = await refundUnshippedSale(transactionId, {
      by: 'admin',
      userId: req.auth!.userId,
      reason: req.body.reason,
    });
    if (result.kind === 'not-found') {
      fail(res, 'Transaction not found.', 404);
      return;
    }
    if (result.kind !== 'ok') {
      fail(res, 'Only a sale that is paid and not yet shipped can be refunded here. A shipped sale goes through a dispute.', 409);
      return;
    }
    ok(res, { transactionId, status: 'REFUNDED' });
  }),
);

// Safepay payments (deposits and sales) the worker could not send back: see them, try again, or
// record that they were returned by hand. The rules live in safepay-return.service.ts.
const RETURN_ERROR_STATUS: Record<Exclude<AdminReturnResult['kind'], 'ok'>, [string, number]> = {
  'not-found': ['Payment not found.', 404],
  'wrong-state': ['This return does not need an admin. Refresh the list.', 409],
};

router.get(
  '/deposit-returns',
  requireAuth(['ADMIN']),
  asyncHandler(async (_req, res) => {
    ok(res, { items: await listStuckReturns() });
  }),
);

router.post(
  '/deposit-returns/:paymentId/retry',
  requireAuth(['ADMIN']),
  asyncHandler(async (req, res) => {
    const { paymentId } = req.params;
    const result = await retryReturn(paymentId, req.auth!.userId);
    if (result.kind !== 'ok') {
      fail(res, ...RETURN_ERROR_STATUS[result.kind]);
      return;
    }
    ok(res, { paymentId, status: 'PENDING' });
  }),
);

router.post(
  '/deposit-returns/:paymentId/mark-done',
  requireAuth(['ADMIN']),
  validateBody(markDepositReturnDoneSchema),
  asyncHandler<z.infer<typeof markDepositReturnDoneSchema>>(async (req, res) => {
    const { paymentId } = req.params;
    const result = await markReturnDone(paymentId, req.auth!.userId, req.body.note);
    if (result.kind !== 'ok') {
      fail(res, ...RETURN_ERROR_STATUS[result.kind]);
      return;
    }
    ok(res, { paymentId, status: 'DONE' });
  }),
);

// C4, Phase 6: unlike the seller's own POST /auctions/{id}/cancel, this works regardless of bid
// count -- a pricing error or shill-bidding suspicion is exactly the case with bids already on
// it. Every bidder gets notified (email + in-app); see auction-control.service.ts.
router.post(
  '/auctions/:auctionId/cancel',
  requireAuth(['ADMIN']),
  validateBody(cancelAuctionSchema),
  asyncHandler<z.infer<typeof cancelAuctionSchema>>(async (req, res) => {
    const io = req.app.get('io') as Server | undefined;
    const result = await cancelAuction(req.params.auctionId, {
      userId: req.auth!.userId,
      isAdmin: true,
      reason: req.body.reason,
    }, io);
    if (result.kind !== 'ok') {
      const [message, status] = ADMIN_CANCEL_ERROR_STATUS[result.kind];
      fail(res, message, status);
      return;
    }
    ok(res, { auctionId: req.params.auctionId, status: 'CANCELLED' });
  }),
);

const TAKEDOWN_ERROR_STATUS: Record<Exclude<TakedownListingResult['kind'], 'ok'>, [string, number]> = {
  'not-found': ['Listing not found.', 404],
  'wrong-state': ['Only an approved listing can be taken down.', 409],
};

// C3, Phase 7: approval was previously one-way -- counterfeit, stolen, prohibited or
// misdescribed items that went live had no way back off the platform. Cancels the live auction
// underneath (if any) via the same cancelAuction() the route above uses.
router.post(
  '/listings/:listingId/takedown',
  requireAuth(['ADMIN']),
  validateBody(takedownListingSchema),
  asyncHandler<z.infer<typeof takedownListingSchema>>(async (req, res) => {
    const io = req.app.get('io') as Server | undefined;
    const result = await takedownListing(req.params.listingId, req.auth!.userId, req.body.reason, io);
    if (result.kind !== 'ok') {
      const [message, status] = TAKEDOWN_ERROR_STATUS[result.kind];
      fail(res, message, status);
      return;
    }
    ok(res, { listingId: req.params.listingId, status: 'REMOVED' });
  }),
);

// BV-047 / E6: the admin side of the dispute the platform previously had no way to express at
// all. Every state transition lives in fulfillment.service.ts -- this route only authenticates
// and translates the result.
router.get(
  '/disputes',
  requireAuth(['ADMIN']),
  asyncHandler(async (_req, res) => {
    const disputes = await prisma.dispute.findMany({
      where: { status: 'OPEN' },
      include: {
        transaction: {
          include: {
            auction: { select: { title: true } },
            winner: { select: { id: true, name: true } },
            seller: { select: { id: true, name: true } },
          },
        },
      },
      orderBy: { createdAt: 'asc' },
    });

    ok(res, disputes.map((d) => ({
      disputeId: d.id,
      transactionId: d.transactionId,
      auctionTitle: d.transaction.auction.title,
      buyerId: d.transaction.winner.id,
      buyerName: d.transaction.winner.name,
      sellerId: d.transaction.seller.id,
      sellerName: d.transaction.seller.name,
      finalAmount: d.transaction.finalAmount,
      reason: d.reason,
      createdAt: d.createdAt.toISOString(),
      sellerResponse: d.sellerResponse ?? undefined,
      sellerRespondedAt: d.sellerRespondedAt?.toISOString(),
      responseDueAt: disputeResponseDueAt(d.createdAt).toISOString(),
    })));
  }),
);

router.post(
  '/disputes/:disputeId/resolve',
  requireAuth(['ADMIN']),
  validateBody(resolveDisputeSchema),
  asyncHandler<z.infer<typeof resolveDisputeSchema>>(async (req, res) => {
    const { disputeId } = req.params;
    const { resolution, note } = req.body;
    const adminUserId = req.auth!.userId;

    const result = await resolveDispute(disputeId, adminUserId, resolution, note);

    if (result.kind === 'not-found') {
      fail(res, 'Dispute not found.', 404);
      return;
    }
    if (result.kind === 'not-open') {
      fail(res, 'This dispute has already been resolved.', 409);
      return;
    }
    ok(res, { disputeId, resolution });
  }),
);

// The admin User Management directory -- backs BV-018's anonymize, C2's suspend/reinstate,
// and this route itself. Cursor-paginated like the other list endpoints (see
// utils/pagination.ts): unlike the pending-listing/pending-transaction queues elsewhere in
// this file, the user population has no natural "active subset" to default-scope it to, so a
// real directory needs real pagination rather than requiring a search term. `search` matches
// name OR email -- an admin acting on a report is far more likely to have a name in hand than
// the person's email address.
router.get(
  '/users',
  requireAuth(['ADMIN']),
  asyncHandler(async (req, res) => {
    const search = (req.query.search as string | undefined)?.trim();
    const limit = parseLimit(req.query.limit);
    const cursor = decodeCursor(req.query.cursor);

    const filters: Prisma.UserWhereInput = {};
    if (search) {
      const term = escapeLike(search);
      filters.OR = [
        { name: { contains: term, mode: 'insensitive' } },
        { email: { contains: term, mode: 'insensitive' } },
      ];
    }

    const where: Prisma.UserWhereInput = cursor
      ? {
          AND: [
            filters,
            {
              OR: [
                { createdAt: { lt: new Date(cursor.sortValue) } },
                { createdAt: new Date(cursor.sortValue), id: { lt: cursor.id } },
              ],
            },
          ],
        }
      : filters;

    const rows = await prisma.user.findMany({
      where,
      select: {
        id: true, name: true, email: true, role: true, status: true, createdAt: true,
        isSeller: true, sellerRevokedAt: true, sellerLimitOverrideItems: true, sellerLimitOverrideValue: true,
      },
      orderBy: [{ createdAt: 'desc' }, { id: 'desc' }],
      take: limit + 1,
    });

    const { pageRows, nextCursor } = slicePage(rows, limit, (u) => u.createdAt, (u) => u.id);
    ok(res, {
      items: pageRows.map((u) => ({
        userId: u.id,
        name: u.name,
        email: u.email,
        role: u.role,
        status: u.status,
        deleted: isAnonymized(u),
        sellerStatus: sellerStatusOf(u),
        sellerLimitOverrideItems: u.sellerLimitOverrideItems,
        sellerLimitOverrideValue: u.sellerLimitOverrideValue,
        createdAt: u.createdAt.toISOString(),
      })),
      nextCursor,
    });
  }),
);

// C2, Phase 7: reversible and does not touch the account's data -- distinct from anonymize
// (BV-018), which is one-way and scrubs PII. See services/user-status.service.ts.
router.post(
  '/users/:userId/suspend',
  requireAuth(['ADMIN']),
  validateBody(suspendUserSchema),
  asyncHandler<z.infer<typeof suspendUserSchema>>(async (req, res) => {
    const result = await suspendUser(req.params.userId, req.auth!.userId, req.body.reason);
    if (result.kind === 'not-found') { fail(res, 'User not found.', 404); return; }
    if (result.kind === 'self') { fail(res, 'You cannot suspend your own account.', 409); return; }
    if (result.kind === 'admin') { fail(res, 'Administrator accounts cannot be suspended.', 409); return; }
    if (result.kind === 'deleted') { fail(res, 'This account is already deleted.', 409); return; }
    if (result.kind === 'already-suspended') { fail(res, 'This account is already suspended.', 409); return; }
    ok(res, { userId: req.params.userId, status: 'SUSPENDED' });
  }),
);

router.post(
  '/users/:userId/reinstate',
  requireAuth(['ADMIN']),
  asyncHandler(async (req, res) => {
    const result = await reinstateUser(req.params.userId, req.auth!.userId);
    if (result.kind === 'not-found') { fail(res, 'User not found.', 404); return; }
    if (result.kind === 'not-suspended') { fail(res, 'This account is not suspended.', 409); return; }
    ok(res, { userId: req.params.userId, status: 'ACTIVE' });
  }),
);

router.post(
  '/users/:userId/anonymize',
  requireAuth(['ADMIN']),
  validateBody(anonymizeUserSchema),
  asyncHandler<z.infer<typeof anonymizeUserSchema>>(async (req, res) => {
    const { userId } = req.params;
    const { reason } = req.body;
    const adminUserId = req.auth!.userId;

    const user = await prisma.user.findUnique({ where: { id: userId } });
    if (!user) {
      fail(res, 'User not found.', 404);
      return;
    }
    // FR-15: a second anonymize would e-mail the .invalid address and audit a deletion that
    // already happened.
    if (isAnonymized(user)) {
      fail(res, 'This account is already deleted.', 409);
      return;
    }
    // FR-15: administrators, the caller included, are not deleted from the Users screen. An
    // admin who is leaving closes their own account (POST /auth/delete-account), which refuses
    // the last active one.
    if (user.role === 'ADMIN') {
      fail(res, 'Administrator accounts cannot be deleted here.', 409);
      return;
    }

    const guard = await checkAccountDeletable(userId);
    if (!guard.allowed) {
      fail(res, guard.reason!, 409);
      return;
    }

    dispatchEmail(sendAccountDeletedEmail({ email: user.email, name: user.name }), 'account deleted (admin)');

    await anonymizeUser(userId);
    await prisma.auditLog.create({
      data: {
        actorUserId: adminUserId,
        action: 'USER_ANONYMIZED',
        entityType: 'User',
        entityId: userId,
        metadata: { reason },
      },
    });

    ok(res, { userId, status: 'ANONYMIZED' });
  }),
);

// B5 PR 3b (section 3.4, D4): pause selling. Live auctions finish unless endLiveAuctions; pending
// listings are withdrawn with the reason; sales already made continue.
router.post(
  '/users/:userId/revoke-seller',
  requireAuth(['ADMIN']),
  validateBody(revokeSellerSchema),
  asyncHandler<z.infer<typeof revokeSellerSchema>>(async (req, res) => {
    const io = req.app.get('io') as Server | undefined;
    const result = await revokeSeller(req.params.userId, req.auth!.userId, req.body.reason, req.body.endLiveAuctions ?? false, io);
    if (result.kind === 'not-found') { fail(res, 'User not found.', 404); return; }
    if (result.kind === 'refused') { fail(res, result.message, 409); return; }
    ok(res, {
      userId: req.params.userId,
      sellerStatus: 'REVOKED' as const,
      withdrawnListings: result.withdrawnListings,
      cancelledAuctions: result.cancelledAuctions,
    });
  }),
);

router.post(
  '/users/:userId/restore-seller',
  requireAuth(['ADMIN']),
  asyncHandler(async (req, res) => {
    const result = await restoreSeller(req.params.userId, req.auth!.userId);
    if (result.kind === 'not-found') { fail(res, 'User not found.', 404); return; }
    if (result.kind === 'refused') { fail(res, result.message, 409); return; }
    ok(res, { userId: req.params.userId, sellerStatus: 'ACTIVE' as const });
  }),
);

// B5 PR 3b (section 3.3): a personal monthly limit, replacing the platform numbers; null for either
// half removes it.
router.put(
  '/users/:userId/seller-limit',
  requireAuth(['ADMIN']),
  validateBody(setSellerLimitSchema),
  asyncHandler<z.infer<typeof setSellerLimitSchema>>(async (req, res) => {
    const result = await setSellerLimit(req.params.userId, req.auth!.userId, req.body.items, req.body.value);
    if (result.kind === 'not-found') { fail(res, 'User not found.', 404); return; }
    if (result.kind === 'refused') { fail(res, result.message, 409); return; }
    ok(res, { userId: req.params.userId, items: result.items, value: result.value });
  }),
);

export default router;
