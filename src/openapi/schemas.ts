import { z } from 'zod';
// Side-effect-free (type-only imports from Prisma), so safe for api:contract codegen.
import {
  SELLER_ITEM_ACTIONS,
  SELLER_ITEM_STAGES,
  SELLER_ITEM_TABS,
} from '../modules/seller-items/seller-item-stage.js';

/**
 * BV-029: the envelope every cursor-paginated list endpoint answers with. `nextCursor` is
 * `null`, not omitted, when the caller has reached the end -- the field always exists, so
 * callers can check it directly rather than distinguishing "absent" from "null".
 */
function paginated<T extends z.ZodTypeAny>(id: string, item: T) {
  return z
    .object({ items: z.array(item), nextCursor: z.string().nullable() })
    .meta({ id });
}

/**
 * The response contract. This is the source of truth for what the API sends, and the
 * frontend's `src/types/api.d.ts` is generated from it — so a change here shows up as a
 * type error in the client rather than as a runtime surprise.
 *
 * These are not documentation. Each DTO mapper declares its return type as
 * `z.infer<typeof SomeDto>`, so if a mapper stops matching its published shape the backend
 * build fails. That is the whole point: this codebase's recurring defect has been the UI
 * asserting things the data does not support, and a contract nothing checks would be one
 * more place for that to happen.
 *
 * Enum values mirror prisma/schema.prisma.
 */

export const UserRole = z.enum(['BUYER', 'SELLER', 'ADMIN']).meta({ id: 'UserRole' });
// C2, Phase 7.
export const UserStatus = z.enum(['ACTIVE', 'SUSPENDED']).meta({ id: 'UserStatus' });
export const ItemCondition = z.enum(['NEW', 'LIKE_NEW', 'USED']).meta({ id: 'ItemCondition' });
// REMOVED added C3, Phase 7 -- an approved listing pulled for cause. Distinct from REJECTED
// (never approved) and only reachable from APPROVED.
export const ListingStatus = z
  .enum(['DRAFT', 'PENDING', 'APPROVED', 'REJECTED', 'REMOVED'])
  .meta({ id: 'ListingStatus' });
// D3, Phase 6: SCHEDULED removed -- it was retained in the enum but never reachable (auctions
// go straight to ACTIVE on approval) and was itself a lifecycle-gap finding: a client could
// filter ?status=SCHEDULED and silently get an empty list forever. CANCELLED added -- see
// AuctionStatus in schema.prisma for what B4/C4 use it for. Breaking change (enum narrowed and
// widened in the same release) -- info.version bump required.
export const AuctionStatus = z
  .enum(['ACTIVE', 'CLOSED', 'CANCELLED'])
  .meta({ id: 'AuctionStatus' });
export const TransactionStatus = z
  .enum(['PENDING', 'COMPLETED', 'FAILED', 'VOIDED', 'SHIPPED', 'DELIVERED', 'DISPUTED', 'REFUNDED'])
  .meta({ id: 'TransactionStatus' });
// Found out of sync with reality while working on Phase 6 (LIFECYCLE-IMPLEMENTATION-PLAN.md):
// fulfillment.service.ts (BV-047) has written ITEM_SHIPPED/PAYOUT_RECEIVED/DISPUTE_RAISED/
// DISPUTE_RESOLVED since before this session, none of which were ever added here -- a
// GET /notifications response containing any of them has been silently violating this DTO's
// contract (see BV-016's contractViolations counter) the entire time. Fixed alongside the two
// new types this phase adds (AUCTION_CANCELLED, SECOND_CHANCE_OFFER, LISTING_RELISTED) rather
// than compounding the drift with a third untracked value.
export const NotificationType = z
  .enum([
    'BID_OUTBID',
    'AUCTION_WON',
    'RESERVE_NOT_MET',
    'LISTING_APPROVED',
    'LISTING_REJECTED',
    'NEW_REVIEW',
    'ITEM_SHIPPED',
    'PAYOUT_RECEIVED',
    'DISPUTE_RAISED',
    'DISPUTE_RESOLVED',
    'AUCTION_CANCELLED',
    'SECOND_CHANCE_OFFER',
    'LISTING_RELISTED',
    // C6/C3, Phase 7.
    'REVIEW_REPLY',
    'LISTING_REMOVED',
    // Phase 8, B3: the seller is told of a bid. One unread row per auction, kept up to date.
    'BID_RECEIVED',
    // FR-02: the buyer reported a paid sale not shipped; a paid, unshipped sale was refunded.
    'NOT_SHIPPED_REPORTED',
    'SALE_REFUNDED',
    // B5 PR 3a.
    'SELLER_WELCOME',
    'SELLER_LIMIT_NEAR',
    'SELLER_GRADUATED',
    'SELLER_LIMIT_RETURNED',
    // B5 PR 3b.
    'SELLER_REVOKED',
    'SELLER_RESTORED',
    'SELLER_LIMIT_CHANGED',
    'SELLER_LIMIT_REQUESTED',
    // Seller KYC.
    'SELLER_KYC_SUBMITTED',
    'SELLER_KYC_APPROVED',
    'SELLER_KYC_REJECTED',
    'SELLER_KYC_REVERIFY_REQUESTED',
    'SELLER_APPEAL_RECEIVED',
    'SELLER_APPEAL_APPROVED',
    'SELLER_APPEAL_REJECTED',
    'SELLER_BANK_CHANGE_REQUESTED',
    'SELLER_BANK_CHANGE_APPROVED',
    'SELLER_BANK_CHANGE_REJECTED',
    // Bidder deposit.
    'DEPOSIT_RETURNING',
    'DEPOSIT_RETURNED',
    'DEPOSIT_FORFEITED',
    'DEPOSIT_NEEDS_ADMIN',
    // A sale's Safepay payment.
    'PAYMENT_RETURNING',
    'PAYMENT_RETURNED',
    'PAYMENT_NEEDS_ADMIN',
  ])
  .meta({
    id: 'NotificationType',
    // The server checks every notification against this closed list before sending it, but the
    // contract it publishes is an open set: values are added in nearly every phase, and a closed
    // `enum` makes each addition a "response enum value added" warning from oasdiff, which advises
    // x-extensible-enum for exactly this. Clients are told to expect values they do not know.
    override: ({ jsonSchema }) => {
      jsonSchema['x-extensible-enum'] = jsonSchema.enum;
      delete jsonSchema.enum;
    },
  });

/**
 * Category-specific listing attributes.
 *
 * Values are narrowed to string | number rather than unknown. Every schema in
 * category-attributes.ts produces only those two, and `validateCategoryAttributes` gates
 * every write, so a wider type would make consumers handle cases the write path cannot
 * create. Confirmed against production: 11 auctions carry attributes, all values string or
 * number, no nested objects or arrays.
 *
 * If a future category introduces a boolean or nested value, widen this — the DTO mappers'
 * casts are bound to it and will fail the build.
 */
export const CategoryAttributes = z
  .record(z.string(), z.union([z.string(), z.number()]))
  .meta({ id: 'CategoryAttributes', description: 'Category-specific fields; keys vary by category.' });

const isoDateTime = z.iso.datetime();

export const UserDto = z
  .object({
    userId: z.string(),
    name: z.string(),
    email: z.email(),
    role: UserRole,
    isEmailVerified: z.boolean(),
    /** Whether this account may list items. Read from the database, not from the token. */
    isSeller: z.boolean(),
    /** When the account became a seller, or null if it is not one. */
    sellerSince: isoDateTime.nullable(),
    /** B5 PR 3b: when an admin paused this account's selling, or null. Only an admin can restore it. */
    sellerRevokedAt: isoDateTime.nullable(),
    createdAt: isoDateTime,
  })
  .meta({ id: 'User' });

/**
 * A bidder's own security deposit on one auction. PENDING: started, not known to be paid. HELD: paid, the
 * bidder may bid. APPLIED: counted toward the winner's price. RETURNING, then RETURNED: on its way
 * back, then back. FORFEITED: the winner did not pay in time.
 */
export const DepositDto = z
  .object({
    amount: z.number().int(),
    status: z.enum(['PENDING', 'HELD', 'APPLIED', 'RETURNING', 'RETURNED', 'FORFEITED']),
    /** Such as "Visa •••1005". Absent until it is paid, and when it was not paid by card. */
    cardHint: z.string().optional(),
  })
  .meta({ id: 'Deposit' });

export const AuctionDto = z
  .object({
    auctionId: z.string(),
    listingId: z.string(),
    /** The public item number, BV-year-hex. The same value the seller's listing carries. */
    listingCode: z.string(),
    title: z.string(),
    category: z.string(),
    condition: ItemCondition,
    description: z.string(),
    emoji: z.string(),
    sellerId: z.string(),
    sellerName: z.string(),
    /** null until the seller has a rating. */
    sellerRating: z.number().nullable(),
    sellerSales: z.number().int().nullable(),
    /** When the seller's account was created ("Member since"), an ISO date-time. */
    sellerMemberSince: isoDateTime,
    /** Where the seller is, from their seller details. Null for an account that has not given them. */
    sellerCity: z.string().nullable(),
    sellerProvince: z.string().nullable(),
    startPrice: z.number().int(),
    currentBid: z.number().int(),
    minIncrement: z.number().int(),
    /** What a bidder pays, once, before the first bid on this auction. Null: no deposit is needed. */
    depositAmount: z.number().int().nullable(),
    /**
     * The signed-in viewer's own deposit, sent only by GET /auctions/{auctionId} and only to them.
     * Absent when they never started one.
     */
    myDeposit: DepositDto.optional(),
    /**
     * The reserve *amount* is never published — see toAuctionDto for why. Only the verdict:
     * null = no reserve set, false = not reached, true = reached.
     */
    reserveMet: z.boolean().nullable(),
    /**
     * The reserve amount, sent ONLY to the auction's own seller and only by GET
     * /auctions/{auctionId} (their Live Monitor needs it to lower it). Absent for everyone else,
     * on every other route, and when no reserve is set.
     */
    reservePrice: z.number().int().optional(),
    bidCount: z.number().int(),
    /** How many people have this auction on their watchlist (0 when nobody does). */
    watcherCount: z.number().int(),
    startTime: isoDateTime,
    endTime: isoDateTime,
    status: AuctionStatus,
    /** Empty string rather than null when the listing has no image. */
    imageUrl: z.string(),
    images: z.array(z.string()),
    attributes: CategoryAttributes.optional(),
  })
  .meta({ id: 'Auction' });

export const ListingDto = z
  .object({
    listingId: z.string(),
    listingCode: z.string(),
    sellerId: z.string(),
    sellerName: z.string(),
    title: z.string(),
    category: z.string(),
    condition: ItemCondition,
    description: z.string(),
    startPrice: z.number().int(),
    /** Role-gated: this DTO is only served to the owning seller and to admins. */
    reservePrice: z.number().int().optional(),
    minIncrement: z.number().int(),
    durationDays: z.number().int(),
    status: ListingStatus,
    rejectionReason: z.string().optional(),
    submittedAt: isoDateTime,
    emoji: z.string(),
    imageUrl: z.string().optional(),
    sellerEmail: z.email(),
    attributes: CategoryAttributes.optional(),
    // A1, Phase 6: whether this listing's inventory is actually still for sale right now.
    // Deliberately NOT a new ListingStatus value -- see LIFECYCLE-IMPLEMENTATION-PLAN.md
    // Decision 1. Always false for a listing with no auction yet or whose auction is
    // CLOSED/CANCELLED; true only while status is APPROVED and the auction is ACTIVE.
    isLive: z.boolean(),
    // B4, Phase 6: lets the seller's own listing screen target POST /auctions/{id}/cancel
    // without a separate lookup. Undefined until an auction exists (Listing.auction is
    // optional 1:1) -- present whenever isLive could ever be true, and harmless otherwise.
    auctionId: z.string().optional(),
  })
  .meta({ id: 'Listing' });

export const BidDto = z
  .object({
    bidId: z.string(),
    auctionId: z.string(),
    buyerId: z.string(),
    buyerName: z.string(),
    amount: z.number().int(),
    timestamp: isoDateTime,
  })
  .meta({ id: 'Bid' });

// BV-039: GET /:auctionId/bids used to reach anonymous visitors, who could otherwise enumerate
// exactly who bid, how much and when, and correlate one person's bidding across the whole
// platform via buyerId. It is now for signed-in members only (D10). Since 2026-11-18, by the
// product owner's decision, buyerName is the bidder's real name (it was a "Bidder N" pseudonym).
// Unlike BidDto (used by the bidder's own POST response and by GET /auctions/mine/bids, both
// already scoped to the caller's own identity), this feed still carries no buyerId -- `isMine`
// is computed server-side from the caller's own token, so the live-bidding screen can tell the
// viewer's own bids apart without needing anyone's id.
export const PublicBidDto = z
  .object({
    bidId: z.string(),
    auctionId: z.string(),
    isMine: z.boolean(),
    buyerName: z.string(),
    amount: z.number().int(),
    timestamp: isoDateTime,
  })
  .meta({ id: 'PublicBid' });

export const PlatformStatsDto = z
  .object({
    userCount: z.number().int(),
    activeAuctionCount: z.number().int(),
    /** COMPLETED transactions only — a row exists from auction close, whether or not paid. */
    transactionTotal: z.number().int(),
    listingCount: z.number().int(),
    completedSalesCount: z.number().int(),
  })
  .meta({ id: 'PlatformStats' });

/** The price ranges the browse filter offers, each a fixed whole-rupee range on the current bid. */
export const PRICE_BAND_IDS = ['under-5000', '5000-25000', 'over-25000'] as const;

/**
 * How many auctions each choice of the browse filter would give, so the rail can show the count
 * beside it. A group's counts honour every other active filter but not its own, which is what
 * lets a person see what choosing another option would do. Every group lists all of its options,
 * a zero included; `categories` lists only the categories that have a match.
 */
export const AuctionFacetsDto = z
  .object({
    categories: z.array(z.object({ name: z.string(), count: z.number().int().min(0) })),
    conditions: z.array(z.object({ value: ItemCondition, count: z.number().int().min(0) })),
    priceBands: z.array(z.object({ id: z.enum(PRICE_BAND_IDS), count: z.number().int().min(0) })),
    /** Auctions that have at least one bid. */
    withBids: z.number().int().min(0),
  })
  .meta({ id: 'AuctionFacets' });

export const PublicSettingsDto = z
  .object({
    maintenanceMode: z.boolean(),
    supportEmail: z.email(),
    /** The seller terms version the "Become a seller" form must send back. */
    sellerTermsVersion: z.string(),
    /** Hours a winner has to pay: quoted on the auction page's buying rules. */
    paymentDeadlineHours: z.number().int(),
    /** Hours a buyer has to confirm receipt or dispute after shipping: quoted on the buying rules. */
    reviewTimeoutHours: z.number().int(),
    /** FR-02: hours a seller has, from payment, to mark the item shipped: quoted on the buying rules. */
    shipByHours: z.number().int(),
  })
  .meta({ id: 'PublicSettings' });

/** The two admin-set rules a submitted listing has to satisfy. Seller-only: nobody else needs them. */
export const ListingLimitsDto = z
  .object({
    minListingPrice: z.number().int(),
    maxBidIncrement: z.number().int(),
  })
  .meta({ id: 'ListingLimits' });

const ProbeDto = z.object({
  state: z.enum(['up', 'down']),
  latencyMs: z.number().int().nonnegative(),
});

export const HealthDto = z
  .object({
    // Always 'ok' when the process is answering at all. Dependency trouble is reported in
    // `dependencies`, not by this field or the status code — see the handler for why.
    status: z.literal('ok'),
    service: z.string(),
    /** The contract version from openapi.json — what this build believes it serves. */
    version: z.string(),
    /** Short commit SHA on Railway, 'local' elsewhere. */
    commit: z.string(),
    dependencies: z.object({ database: ProbeDto, redis: ProbeDto }),
    /**
     * Distinct (operation, status) pairs currently serving a response that does not match
     * their published schema — see middleware/response-contract.ts. Zero in a healthy
     * deployment; anything else is drift nothing else surfaces outside this process's own
     * logs. See BV-016.
     */
    contractViolations: z.number().int().nonnegative(),
    /**
     * Seconds since the lifecycle worker last wrote its heartbeat, or null when that cannot
     * be determined — the worker has never run against this Redis, or the read itself timed
     * out. A crashed worker leaves every ACTIVE auction open past its end time with nothing
     * else in the system saying why; this is what makes that externally observable. See
     * BV-012.
     */
    workerHeartbeatAgeSeconds: z.number().int().nonnegative().nullable(),
  })
  .meta({ id: 'Health' });

/** GET /auctions/mine/bids — a bid with the auction it was placed on. */
export const BidWithAuctionDto = BidDto.extend({ auction: AuctionDto }).meta({
  id: 'BidWithAuction',
});

// GET /watchlist returns full AuctionDto objects (see watchlist.routes.ts). It previously
// had its own five-field shape, which is why WatchlistEntry no longer exists as a schema.

export const NotificationDto = z
  .object({
    id: z.string(),
    type: NotificationType,
    title: z.string(),
    message: z.string(),
    isRead: z.boolean(),
    createdAt: isoDateTime,
  })
  .meta({ id: 'Notification' });

export const NotificationPrefsDto = z
  .object({
    notifyOutbid: z.boolean(),
    notifyWins: z.boolean(),
    notifyNews: z.boolean(),
  })
  .meta({ id: 'NotificationPrefs' });

export const ReviewDto = z
  .object({
    reviewId: z.string(),
    stars: z.number().int(),
    comment: z.string().nullable(),
    createdAt: isoDateTime,
    // C6, Phase 7: optional -- POST /reviews and PATCH /reviews/{id}'s own responses omit these
    // (a fresh or just-edited review has no reply yet); GET /reviews/seller/{id} always fills
    // updatedAt in (null until edited) and the reply fields when one exists.
    updatedAt: isoDateTime.optional(),
    sellerReply: z.string().optional(),
    sellerReplyAt: isoDateTime.optional(),
  })
  .meta({ id: 'Review' });

/**
 * What anyone may read about a seller: the same facts the seller card on an auction carries, plus
 * the bio. Never a phone number or an e-mail address (the seller's phone is shown to a buyer only
 * once a sale is paid, on that sale). `memberSince` is when they became a seller, or when they
 * joined for a seller from before that was recorded.
 */
export const SellerProfileDto = z
  .object({
    id: z.string(),
    displayName: z.string(),
    memberSince: isoDateTime,
    city: z.string().nullable(),
    province: z.string().nullable(),
    bio: z.string().nullable(),
    /** Sales that were paid for, whatever their stage since. */
    itemsSold: z.number().int().min(0),
    /** Mean stars to one decimal, or null when no one has reviewed them. */
    rating: z.number().nullable(),
    ratingCount: z.number().int().min(0),
  })
  .meta({ id: 'SellerProfile' });

export const SellerReviewsDto = z
  .object({
    sellerId: z.string(),
    /** Mean stars to one decimal, or null when the seller has no reviews. */
    average: z.number().nullable(),
    count: z.number().int(),
    // This route is unauthenticated. buyerName is the reviewer's real name since 2026-11-18 (the
    // product owner's decision); BV-039 had masked it as "Reviewer N".
    reviews: z.array(
      ReviewDto.extend({
        buyerName: z.string(),
        /** What the review was about. */
        itemTitle: z.string(),
        /** The writer is the buyer of the sale the review is tied to. */
        verifiedPurchase: z.boolean(),
      }),
    ),
  })
  .meta({ id: 'SellerReviews' });

// How a sale was paid (SAFEPAY on Safepay's page, the others simulated) and why it was refunded. Built
// per viewer by services/refund-summary.ts: the seller never receives accountHint,
// bankTransferReference, paidTo, expectedArrival, state or depositState.
export const PaymentMethod = z
  .enum(['CARD', 'JAZZCASH', 'EASYPAISA', 'BANK_TRANSFER', 'SAFEPAY'])
  .meta({ id: 'PaymentMethod' });
export const RefundReason = z
  .enum(['NOT_SHIPPED_SELLER', 'NOT_SHIPPED_ADMIN', 'NOT_SHIPPED_AUTO', 'DISPUTE_UPHELD', 'LISTING_TAKEN_DOWN'])
  .meta({ id: 'RefundReason' });
export const RefundedBy = z.enum(['SELLER', 'ADMIN', 'SYSTEM']).meta({ id: 'RefundedBy' });

/** Of money going back through Safepay: queued, sent by Safepay, or stuck until an admin sees to it. */
export const RefundState = z.enum(['ON_ITS_WAY', 'SENT', 'DELAYED']).meta({ id: 'RefundState' });

/** How a paid sale was paid. A sale paid before methods existed shows as CARD with no hint. */
export const PaymentInfoDto = z
  .object({
    method: PaymentMethod,
    methodLabel: z.string(),
    /** "Visa •••4242" or "0300•••567"; never sent to the seller. */
    accountHint: z.string().optional(),
    /** The bank transfer's reference; never sent to the seller. */
    bankTransferReference: z.string().optional(),
  })
  .meta({ id: 'PaymentInfo' });

/**
 * A refunded sale explained. A refund made before the refund record existed carries only amount
 * and paymentReference. paidTo, expectedArrival and the two states are for the buyer and admins only, and
 * so is the paymentReference of a sale paid on Safepay.
 */
export const RefundSummaryDto = z
  .object({
    /** Everything that goes back, the deposit included. */
    amount: z.number().int(),
    /** The part of `amount` that is the buyer's deposit, when there was one: it goes back through Safepay, and `paidTo` is about the rest. */
    depositAmount: z.number().int().optional(),
    /** How far the part that is not the deposit is. Absent when it was not paid on Safepay: nothing is sent then. */
    state: RefundState.optional(),
    /** How far the deposit is. */
    depositState: RefundState.optional(),
    reason: RefundReason.optional(),
    /** The reason in plain words, worded for the viewer. */
    reasonText: z.string().optional(),
    refundedBy: RefundedBy.optional(),
    /** What the seller or admin wrote; absent for automatic refunds. */
    note: z.string().optional(),
    refundedAt: isoDateTime.optional(),
    /** RFD-<random>. */
    refundReference: z.string().optional(),
    paymentReference: z.string().optional(),
    /** Where the money went back to: "JazzCash 0300•••567", "Visa •••4242", "Bank transfer (ref …)". */
    paidTo: z.string().optional(),
    /** Typical timing for the method; marked as simulated where it is. */
    expectedArrival: z.string().optional(),
  })
  .meta({ id: 'RefundSummary' });

/**
 * Where the caller's own Safepay payment for a sale stands. NONE: nothing they can still pay on or that
 * was paid, so they may start (again). OPEN: not paid yet. RETURNING and RETURNED: it was paid but could
 * not count, and goes or went back. NEEDS_ADMIN: BidVault has to look at it first.
 */
export const SalePaymentStatus = z.enum(['NONE', 'OPEN', 'PAID', 'RETURNING', 'RETURNED', 'NEEDS_ADMIN']).meta({ id: 'SalePaymentStatus' });

export const WonTransactionDto = z
  .object({
    transactionId: z.string(),
    auctionId: z.string(),
    auctionTitle: z.string(),
    auctionEmoji: z.string(),
    auctionImageUrl: z.string(),
    sellerName: z.string(),
    /** The seller's phone, only once the sale is paid and only if they gave one. */
    sellerPhone: z.string().optional(),
    finalAmount: z.number().int(),
    /** The part of `finalAmount` this buyer's deposit covers; 0 without one. */
    depositApplied: z.number().int(),
    /** What they pay besides it: `finalAmount` less `depositApplied`. */
    amountDue: z.number().int(),
    /** When an unpaid sale is cancelled, and its deposit kept. Absent once it is paid or over. */
    paymentDueAt: isoDateTime.optional(),
    status: TransactionStatus,
    /** The buyer's own, as last given: to fill the payment form again. The seller sees them once it is paid. */
    deliveryAddress: z.string().optional(),
    deliveryPhone: z.string().optional(),
    /**
     * Why the most recent payment attempt failed, absent when none has.
     *
     * A declined card no longer moves `status` to FAILED — that made one decline permanent,
     * since create-intent refused anything that was not PENDING. The transaction stays
     * PENDING and retryable, and this carries the explanation the buyer needs to act on.
     * Cleared when a fresh attempt starts.
     */
    lastPaymentError: z.string().optional(),
    // BV-047: present once the seller has marked the item shipped. reviewDeadlineAt is
    // computed server-side (shippedAt + reviewTimeoutHours) so the frontend never needs the
    // platform setting itself just to render a countdown.
    shippedAt: isoDateTime.optional(),
    reviewDeadlineAt: isoDateTime.optional(),
    /** FR-02: when the seller must have marked the paid item shipped. Present once paid. */
    shipByAt: isoDateTime.optional(),
    /** FR-02: when the buyer reported it not shipped (only possible once shipByAt has passed). */
    notShippedReportedAt: isoDateTime.optional(),
    /** FR-02: when an unanswered not-shipped report is refunded automatically, while the sale is still unshipped. */
    autoRefundAt: isoDateTime.optional(),
    disputeReason: z.string().optional(),
    createdAt: isoDateTime,
    reviewed: z.boolean(),
    // C6, Phase 7.
    reviewId: z.string().optional(),
    reviewStars: z.number().int().optional(),
    reviewComment: z.string().optional(),
    /** How it was paid, once paid. */
    payment: PaymentInfoDto.optional(),
    /** Present when the sale was refunded. */
    refund: RefundSummaryDto.optional(),
  })
  .meta({ id: 'WonTransaction' });

export const SellerStatsDto = z
  .object({ totalRevenue: z.number().int(), itemsSold: z.number().int() })
  .meta({ id: 'SellerStats' });

/** A seller's own sale — GET /payments/my-sales. Carries what BV-047 added: the buyer's
 * delivery details and the fulfilment state, neither of which existed before. */
export const SellerSaleDto = z
  .object({
    transactionId: z.string(),
    auctionId: z.string(),
    auctionTitle: z.string(),
    auctionEmoji: z.string(),
    auctionImageUrl: z.string(),
    buyerName: z.string(),
    finalAmount: z.number().int(),
    status: TransactionStatus,
    deliveryAddress: z.string().optional(),
    deliveryPhone: z.string().optional(),
    shippedAt: isoDateTime.optional(),
    reviewDeadlineAt: isoDateTime.optional(),
    /** FR-02: when the seller must have marked the paid item shipped. Present once paid. */
    shipByAt: isoDateTime.optional(),
    /** FR-02: when the buyer reported it not shipped (only possible once shipByAt has passed). */
    notShippedReportedAt: isoDateTime.optional(),
    /** FR-02: when an unanswered not-shipped report is refunded automatically, while the sale is still unshipped. */
    autoRefundAt: isoDateTime.optional(),
    disputeReason: z.string().optional(),
    createdAt: isoDateTime,
  })
  .meta({ id: 'SellerSale' });

export const PaginatedSellerSales = z
  .object({ items: z.array(SellerSaleDto), nextCursor: z.string().nullable() })
  .meta({ id: 'PaginatedSellerSales' });

export const LedgerEntryKind = z.enum(['SALE', 'FORFEITED_DEPOSIT']).meta({ id: 'LedgerEntryKind' });

/** GET /payments/earnings — a seller's dummy-ledger balance and the credits that built it. */
export const EarningsDto = z
  .object({
    ledgerBalance: z.number().int(),
    entries: z.array(
      z.object({
        transactionId: z.string(),
        auctionTitle: z.string(),
        /** SALE: a delivered sale. FORFEITED_DEPOSIT: the seller's part of the deposit of a winner who did not pay. */
        kind: LedgerEntryKind,
        amount: z.number().int(),
        /** What BidVault kept, on top of `amount`; 0 on a sale. */
        platformShare: z.number().int(),
        createdAt: isoDateTime,
      }),
    ),
  })
  .meta({ id: 'Earnings' });

/** LIFECYCLE-GAPS.md E3 — GET /payments/{transactionId}/invoice, derived from the transaction
 * row rather than a separately stored document. */
export const InvoiceDto = z
  .object({
    transactionId: z.string(),
    invoiceNumber: z.string(),
    auctionTitle: z.string(),
    category: z.string(),
    buyerName: z.string(),
    buyerEmail: z.string(),
    sellerName: z.string(),
    sellerEmail: z.string(),
    /** Only once the sale is paid and only if the seller gave one. */
    sellerPhone: z.string().optional(),
    amount: z.number().int(),
    /** The part of `amount` the buyer's deposit covers; 0 without one. */
    depositApplied: z.number().int(),
    /** What the buyer pays besides it: `amount` less `depositApplied`. */
    amountDue: z.number().int(),
    /** When an unpaid sale is cancelled, and its deposit kept. Absent once it is paid or over. */
    paymentDueAt: isoDateTime.optional(),
    status: TransactionStatus,
    paymentReference: z.string().optional(),
    deliveryAddress: z.string().optional(),
    deliveryPhone: z.string().optional(),
    createdAt: isoDateTime,
    /** FR-02: when the seller must have marked the paid item shipped. */
    shipByAt: isoDateTime.optional(),
    shippedAt: isoDateTime.optional(),
    disputeStatus: z.enum(['OPEN', 'RESOLVED_REFUNDED', 'RESOLVED_RELEASED']).optional(),
    disputeReason: z.string().optional(),
    disputeResolutionNote: z.string().optional(),
    /** How it was paid, once paid; the seller gets the method name only. */
    payment: PaymentInfoDto.optional(),
    /** Present when the sale was refunded; the seller is not told where the money went. */
    refund: RefundSummaryDto.optional(),
  })
  .meta({ id: 'Invoice' });

/** GET /admin/disputes — one open dispute a buyer has raised, awaiting resolution. */
export const AdminDisputeDto = z
  .object({
    disputeId: z.string(),
    transactionId: z.string(),
    auctionTitle: z.string(),
    buyerId: z.string(),
    buyerName: z.string(),
    sellerId: z.string(),
    sellerName: z.string(),
    finalAmount: z.number().int(),
    reason: z.string(),
    createdAt: isoDateTime,
    // The seller's one response, absent until they send it. It never blocks resolving.
    sellerResponse: z.string().optional(),
    sellerRespondedAt: isoDateTime.optional(),
    // createdAt + the soft response window. After it the admin may decide without a response, but
    // nothing stops them deciding earlier either.
    responseDueAt: isoDateTime,
  })
  .meta({ id: 'AdminDispute' });

/**
 * A PENDING transaction an admin can void (GET /admin/transactions, POST .../void), or a paid one
 * past its ship-by time an admin can refund (GET /admin/transactions/unshipped, POST .../refund).
 */
export const AdminTransactionDto = z
  .object({
    transactionId: z.string(),
    auctionId: z.string(),
    auctionTitle: z.string(),
    buyerId: z.string(),
    buyerName: z.string(),
    sellerId: z.string(),
    sellerName: z.string(),
    finalAmount: z.number().int(),
    status: TransactionStatus,
    lastPaymentError: z.string().optional(),
    createdAt: isoDateTime,
    // FR-02: present on the paid, unshipped sales of GET /admin/transactions/unshipped.
    paidAt: isoDateTime.optional(),
    shipByAt: isoDateTime.optional(),
    notShippedReportedAt: isoDateTime.optional(),
    /** How it was paid, on a paid sale. */
    payment: PaymentInfoDto.optional(),
  })
  .meta({ id: 'AdminTransaction' });

/** A Safepay payment the worker could not send back: a bidder's deposit, or what a winner paid for a sale (GET /admin/deposit-returns). */
export const StuckDepositReturnDto = z
  .object({
    /** What it was paid for. */
    kind: z.enum(['DEPOSIT', 'SALE']),
    paymentId: z.string(),
    auctionId: z.string(),
    auctionTitle: z.string(),
    /** Who paid it: the bidder, or the sale's winner at the time. */
    bidderName: z.string(),
    /** The sum that was asked for. When Safepay took another sum, `lastError` says which. */
    amount: z.number().int(),
    /** Safepay's own name for the payment, to find it in their dashboard. */
    tracker: z.string(),
    tries: z.number().int(),
    lastError: z.string().nullable(),
    createdAt: isoDateTime,
  })
  .meta({ id: 'StuckDepositReturn' });

/** A row in GET /admin/users — the directory the C2 suspend/reinstate and BV-018 anonymize
 * routes act on. Cursor-paginated (see PaginatedAdminUsersDto) since the user population,
 * unlike the pending-listing/pending-transaction queues elsewhere in this file, is unbounded
 * and always fully relevant -- there's no natural "active subset" to default-scope it to. */
export const AdminUserDto = z
  .object({
    userId: z.string(),
    name: z.string(),
    email: z.string(),
    role: UserRole,
    status: UserStatus,
    /** FR-15: the account was anonymized (deleted); no action applies to it any more. */
    deleted: z.boolean(),
    /** B5 PR 3b: ACTIVE sells; REVOKED had selling paused by an admin (restorable); NONE never enrolled. */
    sellerStatus: z.enum(['NONE', 'ACTIVE', 'REVOKED']),
    /** B5 PR 3b: an admin's personal monthly limit; null means the platform number applies. */
    sellerLimitOverrideItems: z.number().int().nullable(),
    sellerLimitOverrideValue: z.number().int().nullable(),
    createdAt: isoDateTime,
  })
  .meta({ id: 'AdminUser' });

export const AnalyticsDto = z
  .object({
    totalRevenue: z.number().int(),
    totalBids: z.number().int(),
    avgBidValue: z.number().int(),
    sellerConversionRate: z.number().int(),
    monthlyRevenue: z.array(
      z.object({ month: z.string(), value: z.number(), bids: z.number().int() }),
    ),
    /** Percentages are apportioned by largest remainder, so they total exactly 100. */
    categoryBreakdown: z.array(
      z.object({ name: z.string(), count: z.number().int(), pct: z.number().int() }),
    ),
    topSellers: z.array(
      z.object({
        sellerId: z.string(),
        sellerName: z.string(),
        sales: z.number().int(),
        revenue: z.number().int(),
      }),
    ),
  })
  .meta({ id: 'Analytics' });

/** Admin view — the public one omits the settings only admins need. */
export const PlatformSettingsDto = z
  .object({
    emailNotifsEnabled: z.boolean(),
    maintenanceMode: z.boolean(),
    maxBidIncrement: z.number().int(),
    minListingPrice: z.number().int(),
    reviewTimeoutHours: z.number().int(),
    // A3, Phase 6.
    paymentDeadlineHours: z.number().int(),
    // C6, Phase 7.
    reviewEditWindowHours: z.number().int(),
    // FR-02.
    shipByHours: z.number().int(),
    // B5 PR 3a: a new seller's monthly limit, and the completed sales that lift it.
    newSellerMonthlyItems: z.number().int(),
    newSellerMonthlyValue: z.number().int(),
    sellerGraduationSales: z.number().int(),
    // Agentic AI: converts eBay's USD bids into PKR.
    usdToPkrRate: z.number(),
    supportEmail: z.string(),
  })
  .meta({ id: 'PlatformSettings' });

/**
 * None of the three session responses below carries the refresh token. It travels only in the
 * HttpOnly `bv_refresh` cookie, set by the same response: ASVS 3.3.4 asks that a token not meant
 * for page script reach the client only through Set-Cookie, and the browser-apps draft's reason
 * is that a refresh token the page never sees cannot be copied out of it. Until 11.0.0 these
 * bodies repeated it "for a transition"; see the version history in document.ts.
 */
export const SessionDto = z
  .object({ accessToken: z.string(), user: UserDto })
  .meta({ id: 'Session' });

export const RefreshedTokensDto = z
  .object({ accessToken: z.string() })
  .meta({ id: 'RefreshedTokens' });

/**
 * Changing a password revokes every session the account has, including the one that asked, so a
 * replacement session is handed back with the confirmation: a new access token in the body and a
 * new refresh cookie on the response. Without it the caller keeps working until its access token
 * expires and is then signed out mid-task by its own successful request.
 */
export const PasswordChangedDto = z
  .object({ message: z.string(), accessToken: z.string() })
  .meta({ id: 'PasswordChanged' });

/**
 * OTPs come back in the response outside production, for local testing — hence optional.
 * In production these fields are absent.
 */
// The same shape for a new address and one that already has an account (2026-11-18): the reply
// must not tell anyone which addresses are registered, so it carries no user and no 409.
export const RegistrationDto = z
  .object({
    message: z.string(),
    verificationCode: z.string().optional(),
    codeExpiresAt: isoDateTime,
  })
  .meta({ id: 'Registration' });

export const OtpIssuedDto = z
  .object({
    message: z.string(),
    resetCode: z.string().optional(),
    verificationCode: z.string().optional(),
    // Optional. forgot-password never sends it: its reply is identical for a registered and an
    // unknown address (message only; resetCode outside production), because a timestamp on one
    // path and not the other told them apart (report TC8). resend-verification always sends it,
    // for every address, for the same reason (2026-11-18), and the verification screen counts down to it.
    codeExpiresAt: isoDateTime.optional(),
  })
  .meta({ id: 'OtpIssued' });

export const MessageDto = z.object({ message: z.string() }).meta({ id: 'Message' });

export const UploadSignatureDto = z
  .object({
    signature: z.string(),
    timestamp: z.number().int(),
    apiKey: z.string(),
    cloudName: z.string(),
    folder: z.string(),
    format: z.string(),
    publicId: z.string(),
    allowedFormats: z.string(),
  })
  .meta({ id: 'UploadSignature' });

// ---- seller KYC (spec 6.4, 6.5) ------------------------------------------------------------

export const KycSubmissionKind = z.enum(['FIRST', 'REVERIFY', 'APPEAL']).meta({ id: 'KycSubmissionKind' });
export const KycRejectReason = z
  .enum(['IMAGE_UNCLEAR', 'CNIC_NUMBER_MISMATCH', 'CNIC_EXPIRED', 'NAME_MISMATCH', 'IBAN_INVALID', 'OTHER'])
  .meta({ id: 'KycRejectReason' });
export const BankAccountStatus = z
  .enum(['PENDING', 'APPROVED', 'REJECTED', 'REPLACED', 'ENDED'])
  .meta({ id: 'BankAccountStatus' });

/**
 * Signed parameters for ONE KYC photo, uploaded straight to Cloudinary as an `authenticated` asset.
 * Every field except `cloudName` and `apiKey`'s use is signed; ask for a new signature per photo.
 */
export const KycUploadSignatureDto = z
  .object({
    signature: z.string(),
    timestamp: z.number().int(),
    apiKey: z.string(),
    cloudName: z.string(),
    folder: z.string(),
    publicId: z.string(),
    format: z.literal('jpg'),
    type: z.literal('authenticated'),
    allowedFormats: z.string(),
    headers: z.string(),
  })
  .meta({ id: 'KycUploadSignature' });

/** A payout account as the seller sees it: never the full IBAN. */
export const SellerBankAccountSummaryDto = z
  .object({
    bankName: z.string(),
    // Null only once the row is purged, five years after the account ended (spec 6.8).
    accountTitle: z.string().nullable(),
    ibanLast4: z.string().nullable(),
    status: BankAccountStatus,
  })
  .meta({ id: 'SellerBankAccountSummary' });

/**
 * The signed-in seller's own KYC state. Never the full CNIC, IBAN or any image.
 *
 * `state` is REVERIFY_REQUIRED whenever an admin asked for new documents, with `underReview` true
 * while the new ones wait; otherwise it is the latest submission's state. Being paused is
 * separate (`paused`, `pauseReason`, `appealPending`). `bank` is the payout account (the approved
 * one, else the one sent with the latest submission); `pendingBank` is a change waiting for an
 * admin. `banks` is the list the form offers.
 */
export const KycStatusDto = z
  .object({
    state: z.enum(['NOT_SUBMITTED', 'PENDING', 'REJECTED', 'APPROVED', 'REVERIFY_REQUIRED']),
    underReview: z.boolean(),
    kind: KycSubmissionKind.nullable(),
    submittedAt: z.string().nullable(),
    rejectReason: KycRejectReason.nullable(),
    rejectNote: z.string().nullable(),
    reverifyReason: KycRejectReason.nullable(),
    reverifyNote: z.string().nullable(),
    cnicLast4: z.string().nullable(),
    paused: z.boolean(),
    pauseReason: z.string().nullable(),
    appealPending: z.boolean(),
    bank: SellerBankAccountSummaryDto.nullable(),
    pendingBank: SellerBankAccountSummaryDto.nullable(),
    banks: z.array(z.string()),
  })
  .meta({ id: 'KycStatus' });

export const KycVerificationStatus = z
  .enum(['PENDING', 'APPROVED', 'REJECTED', 'REVERIFY_REQUIRED', 'SUPERSEDED', 'ENDED'])
  .meta({ id: 'KycVerificationStatus' });

/** One submission in the admin's queue. No document number: those are only in the detail. */
export const KycQueueItemDto = z
  .object({
    id: z.string(),
    userId: z.string(),
    name: z.string(),
    email: z.string(),
    kind: KycSubmissionKind,
    submittedAt: z.string(),
    /** Which submission of this account it is: 1 for the first. */
    attempt: z.number().int(),
    paused: z.boolean(),
    pauseReason: z.string().nullable(),
  })
  .meta({ id: 'KycQueueItem' });

export const PaginatedKycQueueDto = paginated('PaginatedKycQueue', KycQueueItemDto);

/**
 * One submission in full, for the admin deciding it. The only place a CNIC number or IBAN is
 * decrypted; the photo links expire after five minutes. Opening it is audit-logged.
 */
export const KycDetailDto = z
  .object({
    id: z.string(),
    kind: KycSubmissionKind,
    status: KycVerificationStatus,
    cnicNumber: z.string().nullable(),
    cnicFrontUrl: z.string().nullable(),
    cnicBackUrl: z.string().nullable(),
    bank: z.object({ bankName: z.string(), isOtherBank: z.boolean(), accountTitle: z.string().nullable(), iban: z.string().nullable() }),
    accountName: z.string(),
    paused: z.boolean(),
    pauseReason: z.string().nullable(),
    rejectReason: KycRejectReason.nullable(),
    rejectNote: z.string().nullable(),
    reverifyReason: KycRejectReason.nullable(),
    reverifyNote: z.string().nullable(),
    // The attempts before this one, newest first.
    earlier: z.array(
      z.object({
        id: z.string(),
        kind: KycSubmissionKind,
        status: KycVerificationStatus,
        rejectReason: KycRejectReason.nullable(),
        rejectNote: z.string().nullable(),
        submittedAt: z.string(),
      }),
    ),
    warnings: z.array(z.object({ kind: z.enum(['cnic-seen-on-ended', 'cnic-seen-on-rejected']), at: z.string() })),
  })
  .meta({ id: 'KycDetail' });

export const KycDecisionDto = z.object({ status: KycVerificationStatus }).meta({ id: 'KycDecision' });

/** One bank account change in the admin's queue. Only the IBAN's last four digits. */
export const BankChangeQueueItemDto = z
  .object({
    id: z.string(),
    userId: z.string(),
    name: z.string(),
    email: z.string(),
    submittedAt: z.string(),
    bankName: z.string(),
    accountTitle: z.string().nullable(),
    ibanLast4: z.string().nullable(),
  })
  .meta({ id: 'BankChangeQueueItem' });

export const PaginatedBankChangesDto = paginated('PaginatedBankChanges', BankChangeQueueItemDto);

const BankAccountViewDto = z
  .object({ bankName: z.string(), isOtherBank: z.boolean(), accountTitle: z.string().nullable(), iban: z.string().nullable() })
  .meta({ id: 'BankAccountView' });

/**
 * One bank account change in full, for the admin deciding it: the requested account and the one
 * payouts go to now, both decrypted. Opening it is audit-logged.
 */
export const BankChangeDetailDto = z
  .object({
    id: z.string(),
    status: BankAccountStatus,
    submittedAt: z.string(),
    rejectReason: KycRejectReason.nullable(),
    rejectNote: z.string().nullable(),
    accountName: z.string(),
    requested: BankAccountViewDto,
    current: BankAccountViewDto.nullable(),
  })
  .meta({ id: 'BankChangeDetail' });

export const BankDecisionDto = z.object({ status: BankAccountStatus }).meta({ id: 'BankDecision' });

export const ApprovalDto = z
  .object({
    listingId: z.string(),
    status: z.literal('APPROVED'),
    auctionId: z.string().optional(),
    /** Present when the auction was created but its close job could not be scheduled. */
    warning: z.string().optional(),
  })
  .meta({ id: 'Approval' });

export const BulkApprovalDto = z
  .object({
    approved: z.number().int(),
    failed: z.number().int(),
    failures: z.array(z.object({ listingId: z.string(), error: z.string() })),
    // BV-049: one call processes at most 50 -- still-PENDING count after this batch, so the
    // caller knows whether to loop again rather than guessing from a cut-off connection.
    remaining: z.number().int(),
  })
  .meta({ id: 'BulkApproval' });

export const RejectionDto = z
  .object({
    listingId: z.string(),
    status: ListingStatus,
    rejectionReason: z.string().nullable(),
  })
  .meta({ id: 'Rejection' });

export const WatchToggleDto = z
  .object({ auctionId: z.string(), watched: z.boolean() })
  .meta({ id: 'WatchToggle' });

export const NotificationReadDto = z
  .object({ id: z.string(), isRead: z.literal(true) })
  .meta({ id: 'NotificationRead' });

/** POST /payments/{transactionId}/pay — resolves synchronously; a decline is an ordinary
 * outcome (BV-006), not a request error, so it is a 200 with status PENDING, not a 4xx. */
export const PayResultDto = z
  .object({
    transactionId: z.string(),
    status: z.enum(['COMPLETED', 'PENDING']),
    lastPaymentError: z.string().optional(),
  })
  .meta({ id: 'PayResult' });

// BV-029: cursor-paginated list responses. One per endpoint's item shape, not one shared
// generic $ref -- zod-openapi needs a distinct schema id per named type, and each of these
// really is a different item shape.
// ---- listing reports (G5) -----------------------------------------------------------------

export const ReportReason = z.enum(['PROHIBITED_ITEM', 'MISLEADING', 'COUNTERFEIT', 'OTHER']).meta({ id: 'ReportReason' });
export const ReportStatus = z.enum(['OPEN', 'ACTIONED', 'DISMISSED']).meta({ id: 'ReportStatus' });

/** What the reporter gets back. Never shown to the listed seller. */
export const ListingReportDto = z
  .object({
    reportId: z.string(),
    auctionId: z.string(),
    reason: ReportReason,
    note: z.string().optional(),
    status: ReportStatus,
    createdAt: isoDateTime,
  })
  .meta({ id: 'ListingReport' });

/** A row of the admin Reports queue: the report, the auction it is about, and who made it. */
export const AdminListingReportDto = z
  .object({
    reportId: z.string(),
    auction: z.object({
      auctionId: z.string(),
      title: z.string(),
      listingCode: z.string(),
      status: AuctionStatus,
      sellerName: z.string(),
    }),
    reason: ReportReason,
    note: z.string().optional(),
    reporterName: z.string(),
    status: ReportStatus,
    createdAt: isoDateTime,
    resolvedAt: isoDateTime.optional(),
  })
  .meta({ id: 'AdminListingReport' });

// ---- agentic AI valuation ------------------------------------------------------------------

export const AiValuationStatus = z
  .enum(['QUEUED', 'RUNNING', 'READY', 'INSUFFICIENT_DATA', 'FAILED', 'PAUSED'])
  .meta({ id: 'AiValuationStatus' });

/**
 * A comparable-price estimate for one auction, from eBay auctions with bids, chosen by an AI agent and
 * averaged by plain code. `configured` false: the feature is off (no keys) and the panel is hidden.
 * `status` null: no estimate exists and none is being made (an ended or removed auction).
 */
export const AiValuationDto = z
  .object({
    configured: z.boolean(),
    status: AiValuationStatus.nullable(),
    /** Whole rupees; only with READY. */
    averagePricePkr: z.number().int().nullable(),
    listingsUsed: z.number().int().nullable(),
    listingsConsidered: z.number().int().nullable(),
    /** EBAY (the Browse API) or WEB (a web search, when eBay was unavailable). */
    source: z.string().nullable(),
    /** When the shown outcome was computed: the page states the data's age (eBay's freshness rule). */
    computedAt: isoDateTime.nullable(),
    /** A newer run has been asked for and is not finished; the outcome shown is the previous one. */
    refreshing: z.boolean(),
  })
  .meta({ id: 'AiValuation' });

export const PaginatedAuctionsDto = paginated('PaginatedAuctions', AuctionDto);
export const PaginatedAdminReportsDto = paginated('PaginatedAdminReports', AdminListingReportDto);
export const PaginatedBidsWithAuctionDto = paginated('PaginatedBidsWithAuction', BidWithAuctionDto);
export const PaginatedBidsDto = paginated('PaginatedBids', PublicBidDto);
export const PaginatedListingsDto = paginated('PaginatedListings', ListingDto);
export const PaginatedAdminUsersDto = paginated('PaginatedAdminUsers', AdminUserDto);

// ---- seller "My Items" (read model) ------------------------------------------------------
// One Listing -> at most one Auction -> at most one sale (all three links are unique), so one
// listing is exactly one row. `stage`, `tab` and `actions` are decided once on the server
// (modules/seller-items/seller-item-stage.ts); the screen renders them and never re-derives a
// rule. Only ever served to the owning seller, which is why the reserve price is in it.

export const SellerItemTab = z.enum(SELLER_ITEM_TABS).meta({ id: 'SellerItemTab' });
export const SellerItemStage = z.enum(SELLER_ITEM_STAGES).meta({ id: 'SellerItemStage' });
export const SellerItemAction = z.enum(SELLER_ITEM_ACTIONS).meta({ id: 'SellerItemAction' });

export const SellerItemDto = z
  .object({
    /** The listing's id. */
    itemId: z.string(),
    listingCode: z.string(),
    title: z.string(),
    category: z.string(),
    condition: ItemCondition,
    emoji: z.string(),
    imageUrl: z.string().optional(),
    tab: SellerItemTab,
    stage: SellerItemStage,
    /** What the seller may do right now; first is the primary action. */
    actions: z.array(SellerItemAction),
    /** The submitted form, complete enough to pre-fill a new listing from it ("List again"). */
    listing: z.object({
      description: z.string(),
      startPrice: z.number().int(),
      reservePrice: z.number().int().optional(),
      minIncrement: z.number().int(),
      durationDays: z.number().int(),
      submittedAt: isoDateTime,
      /** The admin's reason, for a REJECTED or REMOVED listing. */
      rejectionReason: z.string().optional(),
      attributes: CategoryAttributes.optional(),
    }),
    auction: z
      .object({
        auctionId: z.string(),
        status: AuctionStatus,
        currentBid: z.number().int(),
        bidCount: z.number().int(),
        watcherCount: z.number().int(),
        /** null: no reserve was set, or the auction has not closed yet. */
        reserveMet: z.boolean().nullable(),
        /**
         * The auction's own increment and reserve, which the seller can change while it is live
         * (PATCH .../min-increment, .../reserve). `listing` keeps the approved values.
         */
        minIncrement: z.number().int(),
        reservePrice: z.number().int().optional(),
        startTime: isoDateTime,
        endTime: isoDateTime,
      })
      .optional(),
    sale: z
      .object({
        transactionId: z.string(),
        status: TransactionStatus,
        finalAmount: z.number().int(),
        buyerName: z.string(),
        deliveryAddress: z.string().optional(),
        deliveryPhone: z.string().optional(),
        paidAt: isoDateTime.optional(),
        shippedAt: isoDateTime.optional(),
        reviewDeadlineAt: isoDateTime.optional(),
        /** FR-02: when the seller must have marked the paid item shipped. Present once paid. */
        shipByAt: isoDateTime.optional(),
        /** FR-02: when the buyer reported it not shipped (only possible once shipByAt has passed). */
        notShippedReportedAt: isoDateTime.optional(),
        /** FR-02: when an unanswered not-shipped report is refunded automatically, while the sale is still unshipped. */
        autoRefundAt: isoDateTime.optional(),
        disputeReason: z.string().optional(),
        /** createdAt + the soft response window; advice, nothing waits for it. */
        disputeResponseDueAt: isoDateTime.optional(),
        disputeSellerResponse: z.string().optional(),
        disputeSellerRespondedAt: isoDateTime.optional(),
        payoutAt: isoDateTime.optional(),
        reviewStars: z.number().int().optional(),
        /** What the next bidder would pay if offered an unpaid sale; null when there is nobody to offer to, or it is not an unpaid sale. */
        nextBidderOffer: z.number().int().nullable(),
        /** Present when the sale was refunded: why, who, when and the reference, never the buyer's account. */
        refund: RefundSummaryDto.optional(),
      })
      .optional(),
    /** The new listing created from this one's unpaid sale. */
    relistedAs: z.object({ listingId: z.string(), listingCode: z.string() }).optional(),
  })
  .meta({ id: 'SellerItem' });

export const PaginatedSellerItemsDto = paginated('PaginatedSellerItems', SellerItemDto);

/** B5 PR 3a: the seller's monthly limit this month, and where they stand (docs/B5 sections 3.3, 9). */
export const SellerLimitsDto = z
  .object({
    /** `limit` is null when no limit applies (an established seller without an admin override). */
    items: z.object({ used: z.number().int(), limit: z.number().int().nullable() }),
    /** The starting prices of the counted listings, in PKR. */
    value: z.object({ used: z.number().int(), limit: z.number().int().nullable() }),
    /** Midnight on the 1st of next month, Asia/Karachi. */
    resetsAt: isoDateTime,
    completedSales: z.number().int(),
    salesToGraduate: z.number().int(),
    /** NEW: under the limit until enough completed sales. ESTABLISHED: no limit. RESTRICTED: the limit
     * is back because of refunds in the last 12 months. */
    standing: z.enum(['NEW', 'ESTABLISHED', 'RESTRICTED']),
    /** The last 12 months, which decide RESTRICTED. */
    paidSales: z.number().int(),
    refunds: z.number().int(),
    refundBuyers: z.number().int(),
  })
  .meta({ id: 'SellerLimits' });

export const SellerItemsSummaryDto = z
  .object({
    counts: z.object({
      action: z.number().int(),
      review: z.number().int(),
      live: z.number().int(),
      sold: z.number().int(),
      unsold: z.number().int(),
      closed: z.number().int(),
    }),
    limits: SellerLimitsDto,
  })
  .meta({ id: 'SellerItemsSummary' });

export type UserDtoType = z.infer<typeof UserDto>;
export type AuctionDtoType = z.infer<typeof AuctionDto>;
export type AuctionFacetsDtoType = z.infer<typeof AuctionFacetsDto>;
export type SellerProfileDtoType = z.infer<typeof SellerProfileDto>;
export type ListingDtoType = z.infer<typeof ListingDto>;
export type SellerItemDtoType = z.infer<typeof SellerItemDto>;
export type SellerItemsSummaryDtoType = z.infer<typeof SellerItemsSummaryDto>;
export type BidDtoType = z.infer<typeof BidDto>;
export type BidWithAuctionDtoType = z.infer<typeof BidWithAuctionDto>;
