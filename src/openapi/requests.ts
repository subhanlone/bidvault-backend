import { z } from 'zod';
import { strictEmail, lookupEmail } from '../config/email.js';
import { isAcceptablePassword } from '../security/password-policy.js';
// Side-effect-free (only imports zod), same as this module -- safe for api:contract codegen.
import { CATEGORIES } from '../modules/listings/category-attributes.js';
// Side-effect-free too (type-only imports from Prisma).
import { SELLER_ITEM_TABS } from '../modules/seller-items/seller-item-stage.js';
import { SELLER_BIO_MAX, SELLER_PROVINCES } from '../config/seller.js';
// Side-effect-free too (no imports at all).
import { KYC_BANKS, isValidPkIban, normalizeCnic, normalizeIban } from '../config/kyc.js';
import { ItemCondition } from './schemas.js';
import { normalizePkMobile } from '../services/payment-gateway.service.js';

/**
 * Every request body the API accepts.
 *
 * These live here rather than beside their routes for one concrete reason: the OpenAPI
 * generator has to import them, and importing a route module drags in Prisma, Redis,
 * Cloudinary and `config/env.ts` — which calls `process.exit(1)` when a variable is
 * missing. Codegen would then need a full production environment to run, and would die in
 * CI. This module imports nothing with side effects, so `npm run api:contract` works on a
 * bare checkout.
 *
 * Route files import from here and pass these to `validateBody`, so there is still exactly
 * one definition per request — the published contract and the enforced rule cannot drift.
 */

// Letters (incl. accented), spaces, hyphens, and apostrophes only — no digits or other symbols.
const NAME_REGEX = /^[\p{L}\s'-]+$/u;
const OTP_REGEX = /^\d{6}$/;
const MAX_MONEY = 2_000_000_000;

/**
 * The largest value a 4-byte integer column holds. A settings value above it used to reach
 * PostgreSQL and fail there, a 500 to the admin; stating the column's own limit makes it a 400
 * naming the setting. It refuses nothing the database could ever have stored.
 */
const MAX_INT4 = 2_147_483_647;

// The strength rule cannot be expressed in JSON Schema, so `.describe` carries it into
// openapi.json instead. Without it the published contract says only "8-128 characters" while
// the API rejects far more than that, and a client has no way to tell a user why.
const strongPassword = z
  .string()
  .min(8, 'Password must be at least 8 characters')
  .max(128, 'Password must be at most 128 characters')
  .refine(isAcceptablePassword, 'Choose a less common password')
  .describe(
    '8-128 characters. Additionally scored with zxcvbn and rejected below score 2, which ' +
      'refuses common passwords, keyboard walks and dictionary words regardless of length.',
  );

// Emoji are measured in graphemes, not UTF-16 code units.
//
// `.max(8)` on the raw string looks equivalent and is not: a ZWJ sequence such as the family
// emoji is eleven code units and would be refused, while eight separate emoji would be allowed
// through as a single "emoji". Segmenting counts what a reader would call a character. The
// length ceiling stays as a cheap guard so a pathological string is rejected before it is
// segmented at all.
const graphemes = new Intl.Segmenter('en', { granularity: 'grapheme' });
const emojiField = z
  .string()
  .max(64)
  .refine((value) => [...graphemes.segment(value)].length <= 2, 'Use at most two emoji')
  .describe('At most two emoji, measured as grapheme clusters.');

// ---- auth -------------------------------------------------------------------------

// Register creates the stored address, so it takes the strict rule; every other route here
// only looks an existing address up. See config/email.ts.
export const registerSchema = z
  .object({
    name: z
      .string()
      .trim()
      .min(2)
      .max(100)
      .regex(NAME_REGEX, 'Name can only contain letters, spaces, hyphens, and apostrophes'),
    email: strictEmail,
    password: strongPassword,
    /**
     * Deprecated, optional. Every account can buy, and becomes a seller with POST /seller/enroll.
     * Still accepted so an older client keeps working: SELLER makes the account a seller straight
     * away (without the details enrolment collects), BUYER and an omitted value make a plain one.
     */
    role: z.enum(['BUYER', 'SELLER']).optional(),
  })
  .meta({ id: 'RegisterRequest' });

export const verifyEmailSchema = z
  .object({ email: lookupEmail, otp: z.string().regex(OTP_REGEX) })
  .meta({ id: 'VerifyEmailRequest' });

export const loginSchema = z
  .object({
    email: lookupEmail,
    password: z.string().min(1).max(128),
    remember: z
      .boolean()
      .optional()
      .describe(
        'false for a session that should end with the browser session instead of lasting 14 days. Default true.',
      ),
  })
  .meta({ id: 'LoginRequest' });

export const forgotSchema = z.object({ email: lookupEmail }).meta({ id: 'ForgotPasswordRequest' });

export const verifyResetSchema = z
  .object({ email: lookupEmail, otp: z.string().regex(OTP_REGEX) })
  .meta({ id: 'VerifyResetOtpRequest' });

export const resetSchema = z
  .object({
    email: lookupEmail,
    otp: z.string().regex(OTP_REGEX),
    password: strongPassword,
  })
  .meta({ id: 'ResetPasswordRequest' });

export const refreshSchema = z
  .object({
    refreshToken: z
      .string()
      .min(1)
      .max(4096)
      .optional()
      .describe(
        'Omit it to use the HttpOnly refresh cookie, which the browser sends by itself. Sending it in the body is for clients that still hold the token, and moves their session onto the cookie.',
      ),
  })
  .meta({ id: 'RefreshRequest' });

export const resendVerificationSchema = z
  .object({ email: lookupEmail })
  .meta({ id: 'ResendVerificationRequest' });

export const changePasswordSchema = z
  .object({
    currentPassword: z.string().min(1).max(128),
    newPassword: strongPassword,
  })
  .meta({ id: 'ChangePasswordRequest' });

export const preferencesSchema = z
  .object({
    notifyOutbid: z.boolean().optional(),
    notifyWins: z.boolean().optional(),
    notifyNews: z.boolean().optional(),
  })
  .meta({ id: 'NotificationPreferences' });

export const deleteAccountSchema = z
  .object({ password: z.string().min(1).max(128) })
  .meta({ id: 'DeleteAccountRequest' });

// ---- listings ---------------------------------------------------------------------

export const submitListingSchema = z
  .object({
    title: z.string().trim().min(3).max(150),
    // BV-015: was free text, so an unrecognised category (a typo, a rename, a direct API
    // call) silently discarded every attribute the seller entered. Sourced from the same
    // constant validateCategoryAttributes uses, so the two cannot drift apart.
    category: z.enum(CATEGORIES),
    condition: z.enum(['NEW', 'LIKE_NEW', 'USED']),
    description: z.string().trim().min(10).max(5000),
    startPrice: z.coerce.number().int().positive().max(MAX_MONEY),
    reservePrice: z.coerce.number().int().positive().max(MAX_MONEY).optional(),
    minIncrement: z.coerce.number().int().positive().max(MAX_MONEY),
    durationDays: z.coerce.number().int().positive().max(30),
    imageUrl: z
      .url()
      .refine((value) => new URL(value).protocol === 'https:' && new URL(value).hostname === 'res.cloudinary.com', {
        message: 'Image must use the configured Cloudinary host',
      })
      .optional(),
    emoji: emojiField.optional(),
    // Zod 4 requires the key schema explicitly; single-argument z.record is gone.
    // Per-category shape is enforced separately by validateCategoryAttributes.
    attributes: z.record(z.string(), z.unknown()).optional(),
  })
  // The create form has always refused this, but only in the browser; a direct API call could
  // store a reserve under the starting price, which the database now refuses too (DB concepts
  // review F1). Strictly higher here: a reserve equal to the start price would mean nothing on a
  // new listing. Only a live auction's lowerReserve may bring it down to the start price itself.
  .refine((body) => body.reservePrice === undefined || body.reservePrice > body.startPrice, {
    path: ['reservePrice'],
    message: 'Reserve price must be higher than starting price',
  })
  .meta({ id: 'SubmitListingRequest' });

export const rejectListingSchema = z
  .object({ reason: z.string().trim().min(3).max(500) })
  .meta({ id: 'RejectListingRequest' });

// ---- auctions ---------------------------------------------------------------------

export const placeBidSchema = z
  .object({ amount: z.coerce.number().int().positive().max(MAX_MONEY) })
  .meta({ id: 'PlaceBidRequest' });

// B4/C4, Phase 6: shared by both cancel paths (seller withdrawing their own bid-free auction,
// admin stopping any auction) -- same shape as voidTransactionSchema, one required reason.
export const cancelAuctionSchema = z
  .object({ reason: z.string().trim().min(3).max(500) })
  .meta({ id: 'CancelAuctionRequest' });

export const endAuctionNowSchema = z
  .object({
    /** The highest bid the seller saw when confirming; a different current bid is refused (409). */
    expectedBid: z.number().int().positive().max(2_000_000_000),
  })
  .meta({ id: 'EndAuctionNowRequest' });

export const changeMinIncrementSchema = z
  .object({
    /** The new minimum increment in PKR; the server also caps it at the platform's maxBidIncrement. */
    minIncrement: z.number().int().positive().max(MAX_MONEY),
  })
  .meta({ id: 'ChangeMinIncrementRequest' });

export const lowerReserveSchema = z
  .object({
    /** The new reserve in PKR: below the current one, and not below the starting price. */
    reservePrice: z.number().int().positive().max(MAX_MONEY),
  })
  .meta({ id: 'LowerReserveRequest' });

// ---- payments ---------------------------------------------------------------------

// BV-047 / E4: the platform held no delivery contact data at all before this. Collected
// alongside payment rather than as a separate step, since the buyer is already filling in the
// checkout form at that point.
const payDelivery = {
  deliveryAddress: z.string().trim().min(10).max(300),
  deliveryPhone: z.string().trim().min(7).max(20),
};

// Only where the item goes: how it is paid is chosen on Safepay's page.
export const checkoutSaleSchema = z.object(payDelivery).meta({ id: 'CheckoutSaleRequest' });

// JazzCash and Easypaisa take any Pakistani mobile number (03…, 92 3… or +92 3…, spaces and dashes
// allowed), stored nowhere in full: it is normalised to 03XXXXXXXXX here and the gateway keeps only
// a masked hint.
const pkMobile = z
  .string()
  .trim()
  .transform((raw, ctx) => {
    const normalized = normalizePkMobile(raw);
    if (!normalized) {
      ctx.addIssue({ code: 'custom', message: 'Enter a Pakistani mobile number, e.g. 0300 1234567' });
      return z.NEVER;
    }
    return normalized;
  })
  // An example only: a description would also change the frontend's generated types (as a doc
  // comment) for no change in shape. The accepted forms are listed in the comment above.
  .meta({ example: '0300 1234567' });

// One branch per payment method (all simulated). Each branch is strict, so a field belonging to
// another method is a 400: a card number typed before the buyer switched to JazzCash can never
// reach the server.
export const payTransactionSchema = z
  .discriminatedUnion('method', [
    z.object({
      method: z.literal('CARD'),
      // Never stored — services/payment-gateway.service.ts reads it once to decide success/
      // decline and keeps only a "Visa •••4242" hint, the same as a real processor would.
      // 12 to 19 digits (real card lengths), optionally grouped by single spaces or dashes: the
      // stored hint is the last 4, so nothing but digits may reach it.
      cardNumber: z.string().trim().max(24).regex(/^(?:\d[\s-]?){11,18}\d$/, 'Enter a card number: 12 to 19 digits'),
      ...payDelivery,
    }).strict(),
    z.object({
      method: z.enum(['JAZZCASH', 'EASYPAISA']),
      walletNumber: pkMobile,
      ...payDelivery,
    }).strict(),
    z.object({
      method: z.literal('BANK_TRANSFER'),
      // What the buyer typed from their bank's confirmation; kept so the sale can be matched.
      bankReference: z.string().trim().regex(/^[A-Za-z0-9-]{6,30}$/, 'Enter the transfer reference: 6 to 30 letters, digits or dashes'),
      ...payDelivery,
    }).strict(),
  ])
  .meta({ id: 'PayTransactionRequest' });

export const raiseDisputeSchema = z
  .object({ reason: z.string().trim().min(10).max(1000) })
  .meta({ id: 'RaiseDisputeRequest' });

// FR-02: the buyer reports a paid sale not shipped once its ship-by time has passed. The note is
// optional: the report itself says what is wrong.
export const reportNotShippedSchema = z
  .object({ note: z.string().trim().max(500).optional() })
  .meta({ id: 'ReportNotShippedRequest' });

// FR-02: a paid, unshipped sale refunded by its seller or by an admin. The reason is kept in the
// audit log and quoted to the buyer.
export const refundSaleSchema = z
  .object({ reason: z.string().trim().min(3).max(500) })
  .meta({ id: 'RefundSaleRequest' });

// The seller's one response to that dispute: the same bounds as the buyer's reason, so neither
// side can write more than the other.
export const respondToDisputeSchema = z
  .object({ response: z.string().trim().min(10).max(1000) })
  .meta({ id: 'RespondToDisputeRequest' });

// ---- reviews ----------------------------------------------------------------------

export const createReviewSchema = z
  .object({
    transactionId: z.string().min(1).max(128),
    stars: z.coerce.number().int().min(1).max(5),
    comment: z.string().max(500).optional(),
  })
  .meta({ id: 'CreateReviewRequest' });

// C6, Phase 7: same fields as create, both optional -- a buyer editing a review is changing
// either or both, not required to resend a field they aren't touching.
export const updateReviewSchema = z
  .object({
    stars: z.coerce.number().int().min(1).max(5).optional(),
    comment: z.string().max(500).optional(),
  })
  .meta({ id: 'UpdateReviewRequest' });

export const replyToReviewSchema = z
  .object({ reply: z.string().trim().min(1).max(500) })
  .meta({ id: 'ReplyToReviewRequest' });

// ---- settings ---------------------------------------------------------------------

export const updateSettingsSchema = z
  .object({
    emailNotifsEnabled: z.boolean().optional(),
    maintenanceMode: z.boolean().optional(),
    maxBidIncrement: z.coerce.number().int().positive().max(MAX_MONEY).optional(),
    minListingPrice: z.coerce.number().int().positive().max(MAX_MONEY).optional(),
    reviewTimeoutHours: z.coerce.number().int().positive().max(MAX_INT4).optional(),
    // A3, Phase 6.
    paymentDeadlineHours: z.coerce.number().int().positive().max(MAX_INT4).optional(),
    // C6, Phase 7.
    reviewEditWindowHours: z.coerce.number().int().positive().max(MAX_INT4).optional(),
    // FR-02.
    shipByHours: z.coerce.number().int().positive().max(MAX_INT4).optional(),
    // B5 PR 3a.
    newSellerMonthlyItems: z.coerce.number().int().positive().max(1000).optional(),
    newSellerMonthlyValue: z.coerce.number().int().positive().max(MAX_MONEY).optional(),
    sellerGraduationSales: z.coerce.number().int().min(0).max(1000).optional(),
    // Agentic AI. Never 0 or below: that would turn every estimate into 0 or nonsense.
    usdToPkrRate: z.coerce.number().positive().max(100_000).optional(),
    // Stores an address, so it gets the strict rule — same one register uses.
    supportEmail: strictEmail.optional(),
  })
  .meta({ id: 'UpdateSettingsRequest' });

// ---- admin ------------------------------------------------------------------------

export const voidTransactionSchema = z
  .object({ reason: z.string().trim().min(3).max(500) })
  .meta({ id: 'VoidTransactionRequest' });

// Bidder deposit: the admin returned the money by hand. How, for the audit log.
export const markDepositReturnDoneSchema = z
  .object({ note: z.string().trim().min(3).max(500) })
  .meta({ id: 'MarkDepositReturnDoneRequest' });

export const anonymizeUserSchema = z
  .object({ reason: z.string().trim().min(3).max(500) })
  .meta({ id: 'AnonymizeUserRequest' });

// C2, Phase 7. Reinstate takes no body -- same convention as /listings/{id}/approve (undoing a
// state has no "why", only doing it does).
export const suspendUserSchema = z
  .object({ reason: z.string().trim().min(3).max(500) })
  .meta({ id: 'SuspendUserRequest' });

// C3, Phase 7.
export const takedownListingSchema = z
  .object({ reason: z.string().trim().min(3).max(500) })
  .meta({ id: 'TakedownListingRequest' });

export const resolveDisputeSchema = z
  .object({
    resolution: z.enum(['REFUND', 'RELEASE']),
    note: z.string().trim().min(3).max(500),
  })
  .meta({ id: 'ResolveDisputeRequest' });

// ---- pagination ---------------------------------------------------------------------

// BV-029: query params for every cursor-paginated list endpoint. Both optional -- a caller
// that sends neither gets the first page at the default size. `cursor` is opaque and
// unvalidated here on purpose: a malformed one is treated as "no cursor" by
// utils/pagination.ts's decodeCursor, not rejected, since a stale bookmarked link should
// degrade to page one rather than error.
export const paginationQuerySchema = z.object({
  limit: z.coerce.number().int().positive().max(100).optional(),
  cursor: z.string().optional(),
});

/** The longest search a seller may send to GET /seller/items. */
export const SELLER_ITEMS_SEARCH_MAX = 100;

/**
 * GET /seller/items: the pagination pair, which tab (a missing or unknown value means "action",
 * like /auctions/mine's status, so a stale link lands on a list instead of an error), and an
 * optional search over title and listing code inside that tab.
 */
export const sellerItemsQuerySchema = paginationQuerySchema.extend({
  tab: z.enum(SELLER_ITEM_TABS).optional(),
  search: z.string().max(SELLER_ITEMS_SEARCH_MAX).optional(),
});

/** GET /auctions/mine: the pagination pair plus which of the seller's auctions (default ACTIVE). */
export const mineAuctionsQuerySchema = paginationQuerySchema.extend({
  status: z.enum(['ACTIVE', 'CLOSED', 'CANCELLED']).optional(),
});

/** The orders GET /auctions can return. The first is the default. */
export const BROWSE_SORTS = [
  'ending-soonest',
  'ending-soonest-with-bids',
  'newly-listed',
  'price-asc',
  'price-desc',
  'bids-desc',
  'bids-asc',
] as const;

/** The largest amount the database stores, so no price filter can ask for more than exists. */
export const BROWSE_PRICE_MAX = 2_000_000_000;

const browsePrice = z.coerce.number().int().min(0).max(BROWSE_PRICE_MAX);
const browseCondition = z.enum(ItemCondition.options);

/**
 * What GET /auctions and GET /auctions/facets add to the three filters they always had (status,
 * category, search): a sort and four more filters. Unlike those, a bad value here is a 400 and
 * not a quiet default: these are new, so no stale link depends on being forgiven.
 * `condition` is sent once per value (`?condition=NEW&condition=USED`).
 */
export const browseQuerySchema = z.object({
  sort: z.enum(BROWSE_SORTS).optional(),
  minPrice: browsePrice.optional(),
  maxPrice: browsePrice.optional(),
  condition: z.union([browseCondition, z.array(browseCondition)]).optional(),
  withBids: z.enum(['true', 'false']).optional(),
  /** One seller's auctions, for their public profile. An id nobody has gives an empty page. */
  sellerId: z.string().min(1).max(64).optional(),
});

// A bio is shown on the seller's public profile, so it must not carry a way to be contacted
// around the platform: no link, no e-mail address, no phone number.
const BIO_CONTACT_PATTERN = /https?:\/\/|www\.|@|\d[\d\s().-]{6,}\d/i;

export const enrollSellerSchema = z
  .object({
    acceptTerms: z.literal(true, { error: 'You must accept the seller terms' }),
    /** The version of the terms the form displayed (GET /settings/public → sellerTermsVersion). */
    termsVersion: z.string().trim().min(1).max(40),
    // Seller KYC (2026-12): `confirmAdult` was dropped; the CNIC shows the seller's age. The object
    // is not strict, so an older client that still sends it is not refused.
    city: z.string().trim().min(2).max(60),
    province: z.enum(SELLER_PROVINCES),
    /** Private. Shown only to the buyer who has paid for one of this seller's items. */
    phone: z
      .string()
      .trim()
      .regex(/^\+?[0-9][0-9\s-]{6,18}[0-9]$/, 'Enter a valid phone number')
      .optional(),
    bio: z
      .string()
      .trim()
      .max(SELLER_BIO_MAX)
      .refine((v) => !BIO_CONTACT_PATTERN.test(v), 'Do not put links, e-mail addresses or phone numbers in your bio')
      .optional(),
  })
  .meta({ id: 'EnrollSellerRequest' });

// ---- seller KYC (spec 6.2, 6.5) -----------------------------------------------------------

/** A Cloudinary public id the client got back from a signed KYC upload. Ownership is checked by the route. */
const kycPublicId = z.string().trim().min(1).max(255);

/** The payout account fields, shared by a KYC submission and a later bank change. */
const kycBankFields = {
  /** One of `banks` from GET /seller/kyc. `OTHER` needs `bankNameOther`. */
  bankName: z.string().refine((v) => KYC_BANKS.includes(v), 'Choose a bank from the list'),
  bankNameOther: z.string().trim().min(2).max(100).optional(),
  accountTitle: z.string().trim().min(2).max(100),
  /** `PK` + 24 characters in all; spaces allowed, any case. Must pass the ISO 13616 check. */
  iban: z.string().refine((v) => isValidPkIban(normalizeIban(v)), 'Enter a valid Pakistani IBAN'),
};
const otherBankNamed = (v: { bankName: string; bankNameOther?: string }) => v.bankName !== 'OTHER' || v.bankNameOther !== undefined;
const otherBankIssue = { path: ['bankNameOther'], message: "Enter the bank's name" };

export const submitKycSchema = z
  .object({
    /** 13 digits, typed as `12345-1234567-1` or bare. Never echoed back. */
    cnicNumber: z.string().trim().refine((v) => normalizeCnic(v) !== null, 'Enter the 13-digit CNIC number'),
    cnicFrontPublicId: kycPublicId,
    cnicBackPublicId: kycPublicId,
    ...kycBankFields,
  })
  .refine(otherBankNamed, otherBankIssue)
  .meta({ id: 'SubmitKycRequest' });

/** A new payout account for a verified seller (spec 6.5); it waits for an admin. */
export const bankChangeSchema = z.object(kycBankFields).refine(otherBankNamed, otherBankIssue).meta({ id: 'BankChangeRequest' });

/** The KYC statuses an admin can list (spec 6.7 queue). */
export const KYC_STATUSES = ['PENDING', 'APPROVED', 'REJECTED', 'REVERIFY_REQUIRED', 'SUPERSEDED', 'ENDED'] as const;
export const KYC_REJECT_REASONS = ['IMAGE_UNCLEAR', 'CNIC_NUMBER_MISMATCH', 'CNIC_EXPIRED', 'NAME_MISMATCH', 'IBAN_INVALID', 'OTHER'] as const;
export const KYC_NOTE_MAX = 500;

export const kycQueueQuerySchema = paginationQuerySchema.extend({
  /** Which submissions to list; PENDING when omitted. */
  status: z.enum(KYC_STATUSES).optional(),
  /** Part of the seller's name or email. */
  q: z.string().max(100).optional(),
});

/** An admin's reason for refusing documents. `OTHER` needs a note, which the seller is shown. */
export const kycDecisionSchema = z
  .object({
    reason: z.enum(KYC_REJECT_REASONS),
    note: z.string().trim().min(1).max(KYC_NOTE_MAX).optional(),
  })
  .refine((v) => v.reason !== 'OTHER' || v.note !== undefined, { path: ['note'], message: 'Say why in a note' })
  .meta({ id: 'KycDecisionRequest' });

export const BANK_STATUSES = ['PENDING', 'APPROVED', 'REJECTED', 'REPLACED', 'ENDED'] as const;
/** The reasons that apply to a bank account alone (the rest are about the CNIC). */
export const BANK_REJECT_REASONS = ['NAME_MISMATCH', 'IBAN_INVALID', 'OTHER'] as const;

export const bankQueueQuerySchema = paginationQuerySchema.extend({
  /** Which bank changes to list; PENDING when omitted. */
  status: z.enum(BANK_STATUSES).optional(),
  /** Part of the seller's name or email. */
  q: z.string().max(100).optional(),
});

/** An admin's reason for refusing a new payout account. `OTHER` needs a note. */
export const bankDecisionSchema = z
  .object({
    reason: z.enum(BANK_REJECT_REASONS),
    note: z.string().trim().min(1).max(KYC_NOTE_MAX).optional(),
  })
  .refine((v) => v.reason !== 'OTHER' || v.note !== undefined, { path: ['note'], message: 'Say why in a note' })
  .meta({ id: 'BankDecisionRequest' });

// ---- listing reports (G5) ---------------------------------------------------------------

export const REPORT_REASONS = ['PROHIBITED_ITEM', 'MISLEADING', 'COUNTERFEIT', 'OTHER'] as const;
export const REPORT_STATUSES = ['OPEN', 'ACTIONED', 'DISMISSED'] as const;
export const REPORT_NOTE_MAX = 500;

export const reportListingSchema = z
  .object({
    reason: z.enum(REPORT_REASONS),
    /** Optional; what the reporter saw. Only admins read it. */
    note: z.string().trim().max(REPORT_NOTE_MAX).optional(),
  })
  .meta({ id: 'ReportListingRequest' });

/** OPEN is not a resolution: a report is decided once, as actioned or dismissed. */
export const resolveReportSchema = z
  .object({ status: z.enum(['ACTIONED', 'DISMISSED']) })
  .meta({ id: 'ResolveReportRequest' });

export const adminReportsQuerySchema = paginationQuerySchema.extend({
  /** Which reports to list; OPEN when omitted. */
  status: z.enum(REPORT_STATUSES).optional(),
});

// ---- seller standing, admin side (B5 PR 3b) ---------------------------------------------

export const SELLER_LIMIT_ITEMS_MAX = 1000;

export const revokeSellerSchema = z
  .object({
    /** Shown to the person, and to bidders when live auctions are ended too. */
    reason: z.string().trim().min(3).max(500),
    /** D4's refinement: end the seller's live auctions as well (for fraud-type cases). Off by default. */
    endLiveAuctions: z.boolean().optional(),
  })
  .meta({ id: 'RevokeSellerRequest' });

/** Null removes that half of the override, so the platform number applies again. */
export const setSellerLimitSchema = z
  .object({
    items: z.number().int().positive().max(SELLER_LIMIT_ITEMS_MAX).nullable(),
    value: z.number().int().positive().max(MAX_MONEY).nullable(),
  })
  .meta({ id: 'SetSellerLimitRequest' });

export const sellerLimitRequestSchema = z
  .object({ note: z.string().trim().max(500).optional() })
  .meta({ id: 'SellerLimitRequest' });

