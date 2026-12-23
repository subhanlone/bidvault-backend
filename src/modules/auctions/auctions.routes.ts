import { Router } from 'express';
import type { z } from 'zod';
import { AuctionStatus, Prisma } from '@prisma/client';
import type { Server } from 'socket.io';
import { prisma } from '../../db/prisma.js';
import { asyncHandler } from '../../utils/async-handler.js';
import { fail, failField, ok } from '../../utils/response.js';
import { optionalAuth, requireAuth } from '../../middleware/auth.js';
import { sendValidationError, validateBody } from '../../middleware/validate.js';
import { dispatchEmail, sendBidPlacedEmail } from '../../services/email.service.js';
import {
  placeBidSchema,
  cancelAuctionSchema,
  endAuctionNowSchema,
  changeMinIncrementSchema,
  lowerReserveSchema,
} from '../../openapi/requests.js';
import type { BidDtoType, BidWithAuctionDtoType } from '../../openapi/schemas.js';
import { auctionInclude, buildSellerStatsMap, buildWatcherCountMap, toAuctionDto } from './auction-dto.js';
import { decodeCursor, parseLimit, slicePage } from '../../utils/pagination.js';
import { buildBrowseQuery, parseBrowseQuery, readCursor } from './browse-query.js';
import { loadFacets } from './browse-facets.js';
import { sellerRoom } from '../../socket/seller-room.js';
import { auctionGuestsRoom, auctionMembersRoom } from '../../socket/auction-subscriptions.js';
import {
  cancelAuction,
  changeMinIncrement,
  endAuctionNow,
  lowerReserve,
  type CancelAuctionResult,
  type ChangeIncrementResult,
  type EndAuctionNowResult,
  type LowerReserveResult,
} from '../../services/auction-control.service.js';
import { confirmDeposit, startDepositCheckout, viewerDeposit, type StartDepositResult } from '../../services/deposit.service.js';
import { anonymousSearchRateLimit } from '../../middleware/rate-limit.js';

const DEPOSIT_ERROR_STATUS: Record<Exclude<StartDepositResult['kind'], 'ok'>, [string, number]> = {
  'not-found': ['Auction not found.', 404],
  'own-auction': ['You cannot bid on your own auction.', 403],
  'not-live': ['This auction is not taking bids any more.', 422],
  'no-deposit': ['This auction does not need a deposit.', 409],
  'already-paid': ['You have already paid the deposit for this auction.', 409],
  'needs-admin': ['BidVault is checking your earlier payment. Please do not pay again.', 409],
  'not-configured': ['Deposits cannot be paid right now. Please try again later.', 503],
  'gateway-error': ['Safepay could not start the payment. Try again.', 502],
};

const CANCEL_ERROR_STATUS: Record<Exclude<CancelAuctionResult['kind'], 'ok'>, [string, number]> = {
  'not-found': ['Auction not found.', 404],
  forbidden: ['You can only cancel your own auctions.', 403],
  'wrong-state': ['Only an active auction can be cancelled.', 409],
  'has-bids': ['An auction with bids can only be cancelled by an admin.', 409],
};

const END_NOW_ERROR_STATUS: Record<Exclude<EndAuctionNowResult['kind'], 'ok' | 'bid-changed'>, [string, number]> = {
  'not-found': ['Auction not found.', 404],
  forbidden: ['You can only end your own auctions.', 403],
  'wrong-state': ['Only a live auction can be ended.', 409],
  'no-bids': ['An auction with no bids cannot be sold. Cancel it instead.', 409],
  'reserve-not-met': ['The reserve price has not been met yet.', 409],
};

// too-high is a field error, answered with failField like the same rule on a listing.
const INCREMENT_ERROR_STATUS: Record<Exclude<ChangeIncrementResult['kind'], 'ok' | 'too-high'>, [string, number]> = {
  'not-found': ['Auction not found.', 404],
  forbidden: ['You can only change your own auctions.', 403],
  'wrong-state': ['Only a live auction can be changed.', 409],
  'final-hour': ['The minimum increment cannot be changed in the final hour of the auction.', 409],
};

// not-lower and below-start are field errors, answered with failField.
const RESERVE_ERROR_STATUS: Record<
  Exclude<LowerReserveResult['kind'], 'ok' | 'not-lower' | 'below-start'>,
  [string, number]
> = {
  'not-found': ['Auction not found.', 404],
  forbidden: ['You can only change your own auctions.', 403],
  'wrong-state': ['Only a live auction can be changed.', 409],
  'no-reserve': ['This auction has no reserve price.', 409],
  'no-bids': ['The reserve can be lowered once the auction has a bid. With no bids, cancel it instead.', 409],
  'reserve-met': ['The reserve price is already met.', 409],
};

const router = Router();
const MAX_STORED_MONEY = 2_000_000_000;

router.get(
  '/',
  anonymousSearchRateLimit,
  asyncHandler(async (req, res) => {
    const parsed = parseBrowseQuery(req.query);
    if (!parsed.ok) {
      sendValidationError(res, parsed.details);
      return;
    }
    const { params } = parsed;
    const limit = parseLimit(req.query.limit);
    const at = readCursor(req.query.cursor, params.sort);
    if (at.kind === 'wrong-sort') {
      sendValidationError(res, { cursor: ['This cursor was made for another sort. Start again from the first page.'] });
      return;
    }

    const query = buildBrowseQuery(params, at.kind === 'at' ? at.cursor : undefined);
    const rows = await prisma.auction.findMany({
      where: query.where,
      include: auctionInclude,
      orderBy: query.orderBy,
      take: limit + 1,
    });

    const pageRows = rows.slice(0, limit);
    const last = pageRows[pageRows.length - 1];
    const nextCursor = rows.length > limit && last ? query.cursorFor(last) : null;
    const statsMap = await buildSellerStatsMap(pageRows.map(a => a.sellerId));
    const watchers = await buildWatcherCountMap(pageRows.map(a => a.id));
    ok(res, { items: pageRows.map(a => toAuctionDto(a, statsMap, watchers)), nextCursor });
  }),
);

// Counts for the browse filters. Registered before /:auctionId, which would otherwise take
// "facets" for an auction id.
router.get(
  '/facets',
  anonymousSearchRateLimit,
  asyncHandler(async (req, res) => {
    const parsed = parseBrowseQuery(req.query);
    if (!parsed.ok) {
      sendValidationError(res, parsed.details);
      return;
    }
    ok(res, await loadFacets(parsed.params));
  }),
);

// B2, Phase 8: the seller counterpart of /mine/bids -- "which of my auctions are live right now".
// Registered before /:auctionId, which would otherwise take "mine" for an auction id.
router.get(
  '/mine',
  requireAuth(['BUYER', 'SELLER']),
  asyncHandler(async (req, res) => {
    const sellerId = req.auth!.userId;
    const limit = parseLimit(req.query.limit);
    const cursor = decodeCursor(req.query.cursor);
    const requested = req.query.status as string | undefined;
    // Same rule as the public list: an unknown value falls back to ACTIVE instead of failing.
    const status: AuctionStatus =
      requested === 'CLOSED' || requested === 'CANCELLED' ? requested : 'ACTIVE';

    // A live auction is watched in the order it will end (soonest first); a finished one is a
    // history, newest first. The cursor compares in the direction of the sort.
    const ascending = status === 'ACTIVE';
    const order = ascending ? 'asc' : 'desc';
    const beyond = ascending ? 'gt' : 'lt';

    const where: Prisma.AuctionWhereInput = cursor
      ? {
          sellerId,
          status,
          OR: [
            { endTime: { [beyond]: new Date(cursor.sortValue) } },
            { endTime: new Date(cursor.sortValue), id: { [beyond]: cursor.id } },
          ],
        }
      : { sellerId, status };

    const rows = await prisma.auction.findMany({
      where,
      include: auctionInclude,
      orderBy: [{ endTime: order }, { id: order }],
      take: limit + 1,
    });

    const { pageRows, nextCursor } = slicePage(rows, limit, (a) => a.endTime, (a) => a.id);
    const statsMap = await buildSellerStatsMap([sellerId]);
    const watchers = await buildWatcherCountMap(pageRows.map((a) => a.id));
    ok(res, { items: pageRows.map((a) => toAuctionDto(a, statsMap, watchers)), nextCursor });
  }),
);

router.get(
  '/mine/bids',
  requireAuth(['BUYER']),
  asyncHandler(async (req, res) => {
    const buyerId = req.auth!.userId;
    const limit = parseLimit(req.query.limit);
    const cursor = decodeCursor(req.query.cursor);

    const where: Prisma.BidWhereInput = cursor
      ? {
          buyerId,
          OR: [
            { createdAt: { lt: new Date(cursor.sortValue) } },
            { createdAt: new Date(cursor.sortValue), id: { lt: cursor.id } },
          ],
        }
      : { buyerId };

    const rows = await prisma.bid.findMany({
      where,
      include: { buyer: true, auction: { include: auctionInclude } },
      orderBy: [{ createdAt: 'desc' }, { id: 'desc' }],
      take: limit + 1,
    });

    const { pageRows, nextCursor } = slicePage(rows, limit, (b) => b.createdAt, (b) => b.id);
    const statsMap = await buildSellerStatsMap(pageRows.map(b => b.auction.sellerId));
    const watchers = await buildWatcherCountMap(pageRows.map(b => b.auctionId));

    ok(res, {
      items: pageRows.map((bid): BidWithAuctionDtoType => ({
        bidId: bid.id,
        auctionId: bid.auctionId,
        // Filtered to `where: { buyerId }` above (the caller's own id, a live authenticated
        // user), so this bid's buyer can never be the null/anonymised case -- unlike the public
        // bid list on GET /:auctionId/bids. Prisma still types bid.buyerId as string | null,
        // so the caller's own id is used instead of narrowing it.
        buyerId,
        buyerName: bid.buyer!.name,
        amount: bid.amount,
        timestamp: bid.createdAt.toISOString(),
        auction: toAuctionDto(bid.auction, statsMap, watchers),
      })),
      nextCursor,
    });
  }),
);

router.get(
  '/:auctionId',
  // Public, but it notices who is asking: the auction's own seller also gets the reserve.
  optionalAuth(),
  asyncHandler(async (req, res) => {
    const auction = await prisma.auction.findUnique({
      where: { id: req.params.auctionId },
      include: auctionInclude,
    });

    if (!auction) {
      fail(res, 'Auction not found.', 404);
      return;
    }

    const statsMap = await buildSellerStatsMap([auction.sellerId]);
    const watchers = await buildWatcherCountMap([auction.id]);
    const dto = toAuctionDto(auction, statsMap, watchers);
    // 2026-11-28: the seller's Live Monitor needs the live reserve to lower it (PATCH .../reserve),
    // and it is theirs to know. Nobody else ever gets the amount (see toAuctionDto); the response
    // is no-store, so no cache can hand it on.
    const ownSeller = req.auth?.userId === auction.sellerId;
    // The viewer's own deposit, and only theirs.
    const myDeposit = req.auth && auction.depositAmount !== null ? await viewerDeposit(auction.id, req.auth.userId) : null;
    ok(res, {
      ...dto,
      ...(ownSeller && auction.reservePrice !== null ? { reservePrice: auction.reservePrice } : {}),
      ...(myDeposit ? { myDeposit } : {}),
    });
  }),
);

router.get(
  '/:auctionId/bids',
  // D10: the list of bids is for signed-in members. A guest sees the auction, its price and its
  // bid count (on GET /:auctionId), not who bid or when. Admin is allowed because
  // AdminAuctionMonitor.tsx reads this feed for its live view.
  //
  // BV-039: before D10 this route was public and published full bidder identity to anonymous
  // visitors. D10 closed that; the "Bidder N" pseudonyms BV-039 also added were removed on
  // 2026-11-18 by the product owner's decision, so a signed-in member, the seller and the admin
  // all see each bidder's real name. Only the name: buyerId, email and phone are still never sent.
  // `isMine` is computed server-side so the caller's own bids read "You".
  requireAuth(['BUYER', 'SELLER', 'ADMIN']),
  asyncHandler(async (req, res) => {
    const auctionId = req.params.auctionId;
    const limit = parseLimit(req.query.limit);
    const cursor = decodeCursor(req.query.cursor);
    const requesterId = req.auth!.userId;

    const where: Prisma.BidWhereInput = cursor
      ? {
          auctionId,
          OR: [
            { createdAt: { lt: new Date(cursor.sortValue) } },
            { createdAt: new Date(cursor.sortValue), id: { lt: cursor.id } },
          ],
        }
      : { auctionId };

    const rows = await prisma.bid.findMany({
      where,
      orderBy: [{ createdAt: 'desc' }, { id: 'desc' }],
      take: limit + 1,
      include: { buyer: { select: { name: true } } },
    });

    const { pageRows, nextCursor } = slicePage(rows, limit, (b) => b.createdAt, (b) => b.id);

    ok(res, {
      items: pageRows.map((bid) => ({
        bidId: bid.id,
        auctionId: bid.auctionId,
        isMine: bid.buyerId === requesterId,
        // BV-018: buyerId can be null (a deleted account whose bids were kept) -- still genuinely
        // reachable, not hypothetical, so it gets its own label.
        buyerName: bid.buyer?.name ?? 'Deleted user',
        amount: bid.amount,
        timestamp: bid.createdAt.toISOString(),
      })),
      nextCursor,
    });
  }),
);

router.post(
  '/:auctionId/deposit/checkout',
  requireAuth(['BUYER']),
  asyncHandler(async (req, res) => {
    const result = await startDepositCheckout(req.params.auctionId, req.auth!.userId);
    if (result.kind !== 'ok') {
      fail(res, ...DEPOSIT_ERROR_STATUS[result.kind]);
      return;
    }
    ok(res, { checkoutUrl: result.checkoutUrl });
  }),
);

// The page asks this when Safepay sends the bidder back. It takes nothing from the address they came
// back on: the server looks up their own payment and asks Safepay about it.
router.post(
  '/:auctionId/deposit/confirm',
  requireAuth(['BUYER']),
  asyncHandler(async (req, res) => {
    const deposit = await confirmDeposit(req.params.auctionId, req.auth!.userId);
    if (!deposit) {
      fail(res, 'You have not started a deposit for this auction.', 404);
      return;
    }
    ok(res, deposit);
  }),
);

class BidError extends Error {
  constructor(public readonly httpStatus: number, message: string, public readonly code?: string) {
    super(message);
    this.name = 'BidError';
  }
}

router.post(
  '/:auctionId/bids',
  requireAuth(['BUYER']),
  validateBody(placeBidSchema),
  asyncHandler<z.infer<typeof placeBidSchema>>(async (req, res) => {
    const amount: number = req.body.amount;
    const auctionId = req.params.auctionId;
    const buyerId = req.auth!.userId;

    let result: {
      bid: Prisma.BidGetPayload<{ include: { buyer: true } }>;
      auctionTitle: string;
      sellerId: string;
      bidCount: number;
    };

    try {
      result = await prisma.$transaction(async (tx) => {
        const [row] = await tx.$queryRaw<Array<{
          id: string;
          sellerId: string;
          title: string;
          startPrice: number;
          currentBid: number;
          bidCount: number;
          minIncrement: number;
          status: AuctionStatus;
          endTime: Date;
          depositAmount: number | null;
        }>>`
          SELECT id, "sellerId", title, "startPrice", "currentBid", "bidCount", "minIncrement", status, "endTime", "depositAmount"
          FROM "Auction"
          WHERE id = ${auctionId}
          FOR UPDATE
        `;

        if (!row) throw new BidError(404, 'Auction not found.');
        if (row.sellerId === buyerId) throw new BidError(403, 'You cannot bid on your own auction.');
        if (row.status !== 'ACTIVE') throw new BidError(422, 'Bidding is closed for this auction.');
        if (new Date(row.endTime).getTime() <= Date.now()) throw new BidError(422, 'Auction has already ended.');

        // Under the same lock settleDepositPayment and the close take, so a deposit cannot be handed
        // back between this check and the bid.
        if (row.depositAmount !== null) {
          const deposit = await tx.auctionDeposit.findUnique({
            where: { auctionId_bidderId: { auctionId: row.id, bidderId: buyerId } },
            select: { status: true },
          });
          if (deposit?.status !== 'HELD') {
            throw new BidError(403, `Pay the PKR ${row.depositAmount.toLocaleString('en-US')} deposit to bid on this auction.`, 'deposit-required');
          }
        }

        // BV-013: currentBid is seeded to startPrice at creation, so "+ minIncrement" made the
        // advertised starting price itself unbiddable -- the real floor was one increment above
        // what both the seller set and the buyer was shown. The first bid is now allowed at the
        // start price, exactly like eBay; every bid after that must clear the previous one by a
        // full increment as before.
        const minAllowed = row.bidCount === 0 ? row.currentBid : row.currentBid + row.minIncrement;
        if (amount < minAllowed) {
          throw new BidError(422, `Bid must be at least PKR ${minAllowed.toLocaleString()}.`);
        }

        // The int32 schema ceiling prevents a database overflow, but by itself still lets a
        // buyer lock a low-value auction with a deliberately absurd yet storable bid. Bound
        // the jump relative to the auction under the same row lock used for the minimum.
        const maxAllowed = Math.min(
          MAX_STORED_MONEY,
          Math.max(minAllowed, row.currentBid * 10, row.startPrice * 100),
        );
        if (amount > maxAllowed) {
          throw new BidError(422, `Bid cannot exceed PKR ${maxAllowed.toLocaleString()} for this auction.`);
        }

        // NEW-05: outbid notification — find previous highest bidder before updating
        const prevHighest = row.bidCount > 0
          ? await tx.bid.findFirst({
              where: { auctionId: row.id, amount: row.currentBid },
              orderBy: { createdAt: 'desc' },
              select: { buyerId: true },
            })
          : null;

        const createdBid = await tx.bid.create({
          data: { auctionId: row.id, buyerId, amount },
          include: { buyer: true },
        });

        await tx.auction.update({
          where: { id: row.id },
          data: { currentBid: amount, bidCount: { increment: 1 } },
          select: { id: true },
        });

        // BV-018: a null buyerId means that bidder's account was anonymised -- nobody to notify.
        if (prevHighest && prevHighest.buyerId !== null && prevHighest.buyerId !== buyerId) {
          const recipient = await tx.user.findUnique({
            where: { id: prevHighest.buyerId },
            select: { notifyOutbid: true },
          });
          if (recipient?.notifyOutbid) {
            await tx.notification.create({
              data: {
                userId: prevHighest.buyerId,
                type: 'BID_OUTBID',
                title: "You've been outbid",
                message: `Your bid on "${row.title}" was outbid. New leading bid: PKR ${amount.toLocaleString()}.`,
              },
            });
          }
        }

        // Phase 8, B3: tell the seller, in the app. One unread notification per auction is kept
        // up to date rather than one per bid: GET /notifications returns the newest 50, and a busy
        // auction would otherwise fill all of them and bury a payment or an approval. Once the
        // seller reads it the next bid starts a fresh one. Done under the auction row lock above,
        // so two simultaneous bids cannot both see "no unread one yet" and create two.
        const bidCount = row.bidCount + 1;
        const bidsText = bidCount === 1 ? '1 bid' : `${bidCount} bids`;
        // createdBid.buyer is the caller, who has just bid, so it is never the deleted-account case.
        const sellerText = {
          title: 'New bid on your auction',
          message: `"${row.title}" now has ${bidsText}. Latest: PKR ${amount.toLocaleString()} by ${createdBid.buyer!.name}.`,
        };
        const refreshed = await tx.notification.updateMany({
          where: { userId: row.sellerId, type: 'BID_RECEIVED', auctionId: row.id, isRead: false },
          data: { ...sellerText, createdAt: new Date() },
        });
        if (refreshed.count === 0) {
          await tx.notification.create({
            data: { userId: row.sellerId, type: 'BID_RECEIVED', auctionId: row.id, ...sellerText },
          });
        }

        return { bid: createdBid, auctionTitle: row.title, sellerId: row.sellerId, bidCount };
      });
    } catch (err) {
      if (err instanceof BidError) {
        fail(res, err.message, err.httpStatus, err.code);
        return;
      }
      throw err;
    }

    const { bid, auctionTitle } = result;
    // bid.buyer is the caller who just placed this bid a moment ago -- it cannot be the
    // null/anonymised case (BV-018) that only applies to a bid's buyer sometime after the fact.
    const buyer = bid.buyer!;

    // The database is the only source of truth for currentBid/bidCount (BV-010 removed the
    // Redis overlay that used to shadow it here) -- live viewers get the update below via the
    // socket broadcast, not by re-reading the row.
    //
    // The bid broadcast carries what GET /:auctionId/bids carries: the bidder's real name and no
    // buyerId (the pseudonyms were removed on 2026-11-18). The bidder's own client already knows
    // the bid is theirs from this handler's own response below. D10: it only goes to signed-in
    // sockets; a guest's socket is told the price and the count instead (see the emits below).
    const io = req.app.get('io') as Server | undefined;
    if (io) {
      // To the seller's own room, so their Live Auctions screen and notification bell update at once.
      // The numbers only: the bidder's name reaches the seller in the notification text, which the
      // bell refetches on this event.
      io.to(sellerRoom(result.sellerId)).emit('bid:received', {
        auctionId,
        bidCount: result.bidCount,
        currentBid: bid.amount,
      });
      // D10: the named entry goes to signed-in sockets only. A guest's socket is in the guests
      // room and is told the numbers, which is all a price display needs.
      io.to(auctionMembersRoom(auctionId)).emit('bid:placed', {
        auctionId,
        bid: {
          bidId: bid.id,
          amount: bid.amount,
          buyerName: buyer.name,
          timestamp: bid.createdAt.toISOString(),
        },
      });
      io.to(auctionGuestsRoom(auctionId)).emit('auction:price', {
        auctionId,
        currentBid: bid.amount,
        bidCount: result.bidCount,
      });
    }

    // Not awaited: bidding is the most latency-sensitive action in the product and this
    // send was adding ~3.3s to every bid.
    dispatchEmail(sendBidPlacedEmail(
      { email: buyer.email, name: buyer.name },
      { title: auctionTitle, amount: bid.amount, auctionId },
    ), 'bid placed');

    // bid.buyerId is typed string | null (BV-018); the bidder is the authenticated caller, so
    // the local buyerId is the non-null value this contract requires.
    const dto: BidDtoType = {
      bidId: bid.id,
      auctionId: bid.auctionId,
      buyerId,
      buyerName: buyer.name,
      amount: bid.amount,
      timestamp: bid.createdAt.toISOString(),
    };
    ok(res, dto, 201);
  }),
);

// B4, Phase 6: withdrawing a live auction the seller no longer wants to run. Scoped to no bids
// yet -- pulling an auction out from under an active bidder is a buyer-protection problem this
// route deliberately doesn't try to solve; see LIFECYCLE-IMPLEMENTATION-PLAN.md. An admin can
// cancel regardless of bid count via POST /admin/auctions/{id}/cancel instead.
router.post(
  '/:auctionId/cancel',
  requireAuth(['BUYER', 'SELLER']),
  validateBody(cancelAuctionSchema),
  asyncHandler<z.infer<typeof cancelAuctionSchema>>(async (req, res) => {
    const io = req.app.get('io') as Server | undefined;
    const result = await cancelAuction(req.params.auctionId, {
      userId: req.auth!.userId,
      isAdmin: false,
      reason: req.body.reason,
    }, io);
    if (result.kind !== 'ok') {
      const [message, status] = CANCEL_ERROR_STATUS[result.kind];
      fail(res, message, status);
      return;
    }
    ok(res, { auctionId: req.params.auctionId, status: 'CANCELLED' });
  }),
);

// 2026-11-18: the seller ends their live auction now and the highest bidder wins, as if its time
// had run out. Only with bids and the reserve met (or none set); see endAuctionNow.
router.post(
  '/:auctionId/end-now',
  requireAuth(['BUYER', 'SELLER']),
  validateBody(endAuctionNowSchema),
  asyncHandler<z.infer<typeof endAuctionNowSchema>>(async (req, res) => {
    const io = req.app.get('io') as Server | undefined;
    const result = await endAuctionNow(req.params.auctionId, req.auth!.userId, req.body.expectedBid, io);
    if (result.kind === 'bid-changed') {
      fail(res, `A new bid arrived: the highest bid is now PKR ${result.currentBid.toLocaleString()}. Check it and try again.`, 409);
      return;
    }
    if (result.kind !== 'ok') {
      const [message, status] = END_NOW_ERROR_STATUS[result.kind];
      fail(res, message, status);
      return;
    }
    ok(res, {
      auctionId: req.params.auctionId,
      status: 'CLOSED',
      sold: result.sold,
      finalAmount: result.finalAmount,
    });
  }),
);

// 2026-11-28 (FYP mid panel): the seller raises or lowers the minimum increment of their live
// auction, within the listing bounds and never in its final hour; see changeMinIncrement.
router.patch(
  '/:auctionId/min-increment',
  requireAuth(['BUYER', 'SELLER']),
  validateBody(changeMinIncrementSchema),
  asyncHandler<z.infer<typeof changeMinIncrementSchema>>(async (req, res) => {
    const io = req.app.get('io') as Server | undefined;
    const result = await changeMinIncrement(req.params.auctionId, req.auth!.userId, req.body.minIncrement, io);
    if (result.kind === 'too-high') {
      failField(res, 'minIncrement', `Minimum bid increment cannot exceed PKR ${result.max.toLocaleString()}.`);
      return;
    }
    if (result.kind !== 'ok') {
      const [message, status] = INCREMENT_ERROR_STATUS[result.kind];
      fail(res, message, status);
      return;
    }
    ok(res, { auctionId: req.params.auctionId, minIncrement: result.minIncrement });
  }),
);

// 2026-11-28 (FYP mid panel): the seller lowers a reserve their auction's bids have not reached,
// at any time before it ends; at or below the current bid it is met. See lowerReserve.
router.patch(
  '/:auctionId/reserve',
  requireAuth(['BUYER', 'SELLER']),
  validateBody(lowerReserveSchema),
  asyncHandler<z.infer<typeof lowerReserveSchema>>(async (req, res) => {
    const io = req.app.get('io') as Server | undefined;
    const result = await lowerReserve(req.params.auctionId, req.auth!.userId, req.body.reservePrice, io);
    if (result.kind === 'not-lower') {
      failField(res, 'reservePrice', 'The new reserve must be lower than the current one.');
      return;
    }
    if (result.kind === 'below-start') {
      failField(res, 'reservePrice', `The reserve cannot be below the starting price of PKR ${result.startPrice.toLocaleString()}.`);
      return;
    }
    if (result.kind !== 'ok') {
      const [message, status] = RESERVE_ERROR_STATUS[result.kind];
      fail(res, message, status);
      return;
    }
    ok(res, { auctionId: req.params.auctionId, reservePrice: result.reservePrice, reserveMet: result.reserveMet });
  }),
);

export default router;
