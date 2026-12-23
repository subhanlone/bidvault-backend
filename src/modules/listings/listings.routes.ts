import crypto from 'node:crypto';
import { Router } from 'express';
import type { z } from 'zod';
import { Prisma } from '@prisma/client';
import type { Server } from 'socket.io';
import { v2 as cloudinary } from 'cloudinary';
import { prisma } from '../../db/prisma.js';
import { asyncHandler } from '../../utils/async-handler.js';
import { fail, failField, ok } from '../../utils/response.js';
import { requireAuth } from '../../middleware/auth.js';
import { validateBody } from '../../middleware/validate.js';
import { scheduleAuctionLifecycle } from '../../queues/auction-lifecycle.queue.js';
import {
  dispatchEmail,
  sendListingSubmittedEmail,
  sendListingApprovedEmail,
  sendListingRejectedEmail,
} from '../../services/email.service.js';
import { env } from '../../config/env.js';
import { depositSnapshot } from '../../config/deposit.js';
import { getPlatformSettings } from '../../services/settings.service.js';
import { validateCategoryAttributes } from './category-attributes.js';
import type { ListingDtoType } from '../../openapi/schemas.js';
import { submitListingSchema, rejectListingSchema } from '../../openapi/requests.js';
import { uploadSignatureRateLimit } from '../../middleware/rate-limit.js';
import { requireApprovedKyc } from '../../middleware/kyc-gate.js';
import { decodeCursor, parseLimit, slicePage } from '../../utils/pagination.js';
import { generateListingCode } from '../../utils/listing-code.js';
import { checkMonthlyLimit, lockSellerForListing, noteNearLimit } from '../../services/seller-limit.service.js';

/** B5 PR 3a: a stable code for the client, beside the message that names the limit and its reset. */
const SELLER_LIMIT_REACHED = 'SELLER_LIMIT_REACHED';

const router = Router();
const ALLOWED_UPLOAD_FORMATS = 'jpg,png,webp';

class ListingStateError extends Error {}
/** The listing was deleted (withdrawn by its seller) before the decision reached it. */
class ListingGoneError extends Error {}

/**
 * Locks a listing's row for the rest of the transaction and returns its status, or undefined when
 * the row no longer exists. Every moderation decision (approve, reject, withdraw) takes this lock
 * before deciding, so two decisions in flight together run one after the other and the second sees
 * what the first did, instead of both acting on a status read a moment earlier.
 */
async function lockListing(tx: Prisma.TransactionClient, listingId: string) {
  const [row] = await tx.$queryRaw<Array<{ status: string; sellerId: string }>>`
    SELECT status, "sellerId" FROM "Listing" WHERE id = ${listingId} FOR UPDATE
  `;
  return row;
}

// See toAuctionDto — the return type is the published contract, so drift is a build error.
function toListingDto(
  listing: Prisma.ListingGetPayload<{ include: { seller: true; auction: true } }>,
): ListingDtoType {
  return {
    listingId: listing.id,
    listingCode: listing.listingCode,
    sellerId: listing.sellerId,
    sellerName: listing.seller.name,
    title: listing.title,
    category: listing.category,
    condition: listing.condition,
    description: listing.description,
    startPrice: listing.startPrice,
    reservePrice: listing.reservePrice ?? undefined,
    minIncrement: listing.minIncrement,
    durationDays: listing.durationDays,
    status: listing.status,
    rejectionReason: listing.rejectionReason ?? undefined,
    submittedAt: listing.submittedAt.toISOString(),
    emoji: listing.emoji ?? '📦',
    imageUrl: listing.imageUrl ?? undefined,
    sellerEmail: listing.seller.email,
    attributes: (listing.attributes as Record<string, string | number> | null) ?? undefined,
    // A1, Phase 6: derived from the auction join rather than a second ListingStatus value —
    // see LIFECYCLE-IMPLEMENTATION-PLAN.md Decision 1. No auction yet (brand new) or an
    // auction that's CLOSED/CANCELLED both read as not-live; only APPROVED + ACTIVE does.
    isLive: listing.status === 'APPROVED' && listing.auction?.status === 'ACTIVE',
    auctionId: listing.auction?.id,
  };
}

function isOwnedCloudinaryImage(imageUrl: string, sellerId: string): boolean {
  const url = new URL(imageUrl);
  const expectedAccountPath = `/${env.CLOUDINARY_CLOUD_NAME}/image/upload/`;
  const expectedAssetPrefix = `/bidvault/listings/listing-${sellerId}-`;
  return (
    url.protocol === 'https:' &&
    url.hostname === 'res.cloudinary.com' &&
    url.pathname.startsWith(expectedAccountPath) &&
    url.pathname.includes(expectedAssetPrefix)
  );
}

async function approveOneListing(
  listingId: string,
  adminUserId: string,
  io: Server | undefined,
): Promise<{ listingId: string; auctionId?: string; warning?: string }> {
  const result = await prisma.$transaction(async (tx) => {
    // Decided under the row lock, and the auction is built from the row read after it: a listing
    // rejected (or withdrawn, or rejected and edited) since it was put in the review queue must be
    // seen as it is now, not as it was when "Approve all" read its batch.
    const locked = await lockListing(tx, listingId);
    if (!locked) throw new ListingGoneError('This listing no longer exists.');
    if (locked.status !== 'PENDING') throw new ListingStateError('Only pending listings can be approved.');
    const listing = await tx.listing.findUniqueOrThrow({ where: { id: listingId }, include: { seller: true } });
    // Nobody may be put on sale by someone who can no longer sell: a suspended account, one whose
    // seller capability was withdrawn, or one that was deleted (anonymising clears isSeller). The
    // listing stays in review for the admin to reject; it does not go live with nobody to ship it.
    if (listing.seller.status !== 'ACTIVE' || !listing.seller.isSeller) {
      throw new ListingStateError('This seller can no longer sell on BidVault, so the listing cannot go live.');
    }

    const startTime = new Date();
    const endTime = new Date(startTime.getTime() + listing.durationDays * 24 * 60 * 60 * 1000);

    const updatedListing = await tx.listing.update({
      where: { id: listing.id },
      data: { status: 'APPROVED', rejectionReason: null },
    });

    const existingAuction = await tx.auction.findUnique({
      where: { listingId: listing.id },
    });

    let auction = existingAuction;
    if (!auction) {
      auction = await tx.auction.create({
        data: {
          listingId: listing.id,
          sellerId: listing.sellerId,
          title: listing.title,
          category: listing.category,
          condition: listing.condition,
          description: listing.description,
          imageUrl: listing.imageUrl,
          emoji: listing.emoji,
          startPrice: listing.startPrice,
          reservePrice: listing.reservePrice,
          minIncrement: listing.minIncrement,
          currentBid: listing.startPrice,
          attributes: listing.attributes ?? undefined,
          ...depositSnapshot(listing.startPrice),
          startTime,
          endTime,
          status: 'ACTIVE',
        },
      });
    }

    // Same transaction as the state change it records, not a best-effort write after it
    // (BV-050): an audit log created afterward can be lost to a crash between the commit and
    // this call, leaving an approval with no trail of who made it. schedulingFailed isn't
    // known yet at this point -- scheduling calls an external queue and cannot itself run
    // inside a DB transaction -- so it stays out of this record; a failure there gets its own
    // console.error below, not a silent gap in this one.
    await tx.auditLog.create({
      data: {
        actorUserId: adminUserId,
        action: 'LISTING_APPROVED',
        entityType: 'Listing',
        entityId: listing.id,
        metadata: { auctionId: auction.id },
      },
    });

    return { listing, updatedListing, auction, isNewAuction: !existingAuction };
  });
  const { listing } = result;

  let schedulingFailed = false;
  if (result.auction && result.auction.status !== 'CLOSED' && result.isNewAuction) {
    try {
      await scheduleAuctionLifecycle({
        auctionId: result.auction.id,
        endTime: result.auction.endTime,
      });
    } catch (err) {
      console.error(`[listings] Failed to schedule lifecycle for auction ${result.auction.id}:`, err);
      schedulingFailed = true;
    }
  }

  io?.emit('listing:approved', { listingId: listing.id, auctionId: result.auction?.id });
  dispatchEmail(sendListingApprovedEmail(
    { email: listing.seller?.email ?? '', name: listing.seller?.name ?? '' },
    { title: listing.title, listingCode: listing.listingCode },
  ), 'listing approved');

  await prisma.notification.create({
    data: {
      userId: listing.sellerId,
      type: 'LISTING_APPROVED',
      title: 'Listing approved',
      // Auctions are created ACTIVE with startTime = now on approval — nothing is scheduled.
      // The old "is now scheduled" wording was left over from the retired SCHEDULED path and
      // contradicted the seller-facing banner in create-listing step 2, which correctly says
      // the auction goes live the moment an admin approves. A seller reading it would
      // reasonably wait for a start that had already happened.
      message: `Your listing "${listing.title}" has been approved and your auction is now live.`,
    },
    // Best-effort and logged rather than silent (BV-050): a lost in-app notification is
    // recoverable (the seller still gets the email above, and sees the listing live either
    // way) but a swallowed failure here previously left no trace it happened at all.
  }).catch((err: unknown) => console.error('[listings] approval notification failed', { listingId: listing.id, err }));

  return {
    listingId: result.updatedListing.id,
    auctionId: result.auction?.id,
    ...(schedulingFailed && { warning: 'scheduling-failed' }),
  };
}

router.post(
  '/upload-signature',
  requireAuth(['SELLER']),
  requireApprovedKyc,
  uploadSignatureRateLimit,
  asyncHandler((req, res) => {
    const timestamp = Math.round(Date.now() / 1000);
    const folder = 'bidvault/listings';
    const publicId = `listing-${req.auth!.userId}-${crypto.randomUUID()}`;
    // Normalizes every upload to JPEG. Without this, Cloudinary stores whatever format
    // the browser sent verbatim — iPhone photos default to HEIC, which Chrome/Firefox/Edge
    // cannot render in an <img> tag, so the listing's image silently never displays for
    // most visitors even though the upload itself "succeeded".
    const format = 'jpg';
    // Only parameters Cloudinary itself recognises may be signed.
    //
    // Cloudinary rebuilds the signature from the parameters it understands and ignores the
    // rest, so signing one it does not know breaks every upload: it computes over a shorter
    // string than we did and answers 401 Invalid Signature. `max_file_size` was signed here
    // and is not an Upload API parameter — verified against the live API, which returned
    // `String to sign - 'allowed_formats=...&folder=...&format=jpg&public_id=...&timestamp=...'`
    // with max_file_size absent. `allowed_formats` is real and is enforced: the same probe
    // uploading a GIF was refused with 400 "Image file format gif not allowed".
    //
    // The Upload API has no per-request size cap, so size is not server-enforceable here. What
    // does constrain abuse: the format allow-list above, a server-issued public_id that pins
    // the asset to this seller (checked again on submit by isOwnedCloudinaryImage), and the
    // per-user rate limit on this route. The client's own 5 MB check is a courtesy to the
    // user, not a control — anyone holding the signature can skip it.
    const signedParams = {
      timestamp,
      folder,
      public_id: publicId,
      format,
      allowed_formats: ALLOWED_UPLOAD_FORMATS,
    };
    const signature = cloudinary.utils.api_sign_request(
      signedParams,
      env.CLOUDINARY_API_SECRET,
    );
    ok(res, {
      signature,
      timestamp,
      apiKey:    env.CLOUDINARY_API_KEY,
      cloudName: env.CLOUDINARY_CLOUD_NAME,
      folder,
      format,
      publicId,
      allowedFormats: ALLOWED_UPLOAD_FORMATS,
    });
  }),
);

router.post(
  '/',
  requireAuth(['SELLER']),
  requireApprovedKyc,
  validateBody(submitListingSchema),
  asyncHandler<z.infer<typeof submitListingSchema>>(async (req, res) => {
    const settings = await getPlatformSettings();
    if (req.body.startPrice < settings.minListingPrice) {
      failField(res, 'startPrice', `Starting price must be at least PKR ${settings.minListingPrice.toLocaleString()}.`);
      return;
    }
    if (req.body.imageUrl && !isOwnedCloudinaryImage(req.body.imageUrl, req.auth!.userId)) {
      fail(res, 'Image must be an upload issued for this seller by BidVault.', 422);
      return;
    }
    if (req.body.minIncrement > settings.maxBidIncrement) {
      failField(res, 'minIncrement', `Minimum bid increment cannot exceed PKR ${settings.maxBidIncrement.toLocaleString()}.`);
      return;
    }

    const attributesResult = validateCategoryAttributes(req.body.category, req.body.attributes);
    if (!attributesResult.success) {
      fail(res, attributesResult.error, 422);
      return;
    }

    // BV-014: listingCode is randomly generated and unique, so a collision -- rare, but not
    // negligible at scale (see generateListingCode) -- is entirely internal and carries no
    // information the seller did anything wrong. Re-rolling and retrying is the honest fix;
    // surfacing it as a 409 (what the shared P2002 handler would otherwise turn it into) would
    // blame the seller for something they never touched, after they just filled in a 3-step form.
    //
    // B5 PR 3a: the monthly limit is checked and the listing created under the seller's row lock, so
    // two submissions at once cannot both pass with one item left. A code collision aborts the
    // transaction (Postgres refuses further statements after an error), so the whole of it is retried.
    const sellerId = req.auth!.userId;
    let listing: Prisma.ListingGetPayload<{ include: { seller: true; auction: true } }> | undefined;
    let refused: string | undefined;
    for (let attempt = 0; attempt < 3; attempt++) {
      try {
        const outcome = await prisma.$transaction(async (tx) => {
          await lockSellerForListing(tx, sellerId);
          const check = await checkMonthlyLimit(tx, sellerId, req.body.startPrice);
          if (!check.ok) return { kind: 'refused' as const, message: check.message };
          const created = await tx.listing.create({
            data: {
              listingCode: generateListingCode(),
              sellerId,
              title: req.body.title,
              category: req.body.category,
              condition: req.body.condition,
              description: req.body.description,
              startPrice: req.body.startPrice,
              reservePrice: req.body.reservePrice,
              minIncrement: req.body.minIncrement,
              durationDays: req.body.durationDays,
              imageUrl: req.body.imageUrl,
              emoji: req.body.emoji,
              attributes: attributesResult.data as Prisma.InputJsonValue,
              status: 'PENDING',
            },
            include: { seller: true, auction: true },
          });
          await noteNearLimit(tx, sellerId);
          return { kind: 'created' as const, created };
        });
        if (outcome.kind === 'refused') refused = outcome.message;
        else listing = outcome.created;
        break;
      } catch (err) {
        const isCodeCollision =
          err instanceof Prisma.PrismaClientKnownRequestError &&
          err.code === 'P2002' &&
          (err.meta?.target as string[] | undefined)?.includes('listingCode');
        if (!isCodeCollision || attempt === 2) throw err;
      }
    }
    if (refused) {
      fail(res, refused, 422, SELLER_LIMIT_REACHED);
      return;
    }
    // Unreachable except by construction: the loop above only exits via `break` (a listing or a
    // refusal) or `throw` (exhausted retries / a different error).
    if (!listing) throw new Error('unreachable: listing creation loop exited without a result');

    dispatchEmail(sendListingSubmittedEmail(
      { email: listing.seller.email, name: listing.seller.name },
      { title: listing.title, listingCode: listing.listingCode },
    ), 'listing submitted');

    const io = req.app.get('io') as Server | undefined;
    io?.emit('listing:submitted', { listingId: listing.id, title: listing.title });

    ok(res, toListingDto(listing), 201);
  }),
);

// A2, Phase 6: a rejected listing could previously only be retyped from scratch as a brand new
// submission -- the rejectionReason rendered correctly and then offered nothing. Re-validated
// exactly like a fresh POST /, since it's the same form re-submitted.
router.patch(
  '/:listingId',
  requireAuth(['SELLER']),
  requireApprovedKyc,
  validateBody(submitListingSchema),
  asyncHandler<z.infer<typeof submitListingSchema>>(async (req, res) => {
    const existing = await prisma.listing.findUnique({ where: { id: req.params.listingId } });
    if (!existing) {
      fail(res, 'Listing not found.', 404);
      return;
    }
    if (existing.sellerId !== req.auth!.userId) {
      fail(res, 'You can only edit your own listings.', 403);
      return;
    }
    if (existing.status !== 'REJECTED') {
      fail(res, 'Only a rejected listing can be edited and resubmitted.', 409);
      return;
    }

    const settings = await getPlatformSettings();
    if (req.body.startPrice < settings.minListingPrice) {
      failField(res, 'startPrice', `Starting price must be at least PKR ${settings.minListingPrice.toLocaleString()}.`);
      return;
    }
    if (req.body.imageUrl && !isOwnedCloudinaryImage(req.body.imageUrl, req.auth!.userId)) {
      fail(res, 'Image must be an upload issued for this seller by BidVault.', 422);
      return;
    }
    if (req.body.minIncrement > settings.maxBidIncrement) {
      failField(res, 'minIncrement', `Minimum bid increment cannot exceed PKR ${settings.maxBidIncrement.toLocaleString()}.`);
      return;
    }

    const attributesResult = validateCategoryAttributes(req.body.category, req.body.attributes);
    if (!attributesResult.success) {
      fail(res, attributesResult.error, 422);
      return;
    }

    // B5 PR 3a: going back to review uses the month again (the rejected listing stopped counting), so
    // the limit is checked under the same lock as a new submission, and the month is this one.
    const sellerId = req.auth!.userId;
    const outcome = await prisma.$transaction(async (tx) => {
      await lockSellerForListing(tx, sellerId);
      const check = await checkMonthlyLimit(tx, sellerId, req.body.startPrice);
      if (!check.ok) return { kind: 'refused' as const, message: check.message };
      const row = await tx.listing.update({
        where: { id: existing.id },
        data: {
          title: req.body.title,
          category: req.body.category,
          condition: req.body.condition,
          description: req.body.description,
          startPrice: req.body.startPrice,
          reservePrice: req.body.reservePrice,
          minIncrement: req.body.minIncrement,
          durationDays: req.body.durationDays,
          imageUrl: req.body.imageUrl,
          emoji: req.body.emoji,
          attributes: attributesResult.data as Prisma.InputJsonValue,
          status: 'PENDING',
          rejectionReason: null,
          submittedAt: new Date(),
        },
        include: { seller: true, auction: true },
      });
      await noteNearLimit(tx, sellerId);
      return { kind: 'updated' as const, row };
    });
    if (outcome.kind === 'refused') {
      fail(res, outcome.message, 422, SELLER_LIMIT_REACHED);
      return;
    }
    const updated = outcome.row;

    dispatchEmail(sendListingSubmittedEmail(
      { email: updated.seller.email, name: updated.seller.name },
      { title: updated.title, listingCode: updated.listingCode },
    ), 'listing resubmitted');

    const io = req.app.get('io') as Server | undefined;
    io?.emit('listing:submitted', { listingId: updated.id, title: updated.title });

    ok(res, toListingDto(updated));
  }),
);

// B4, Phase 6: a listing can be withdrawn before it has ever been auctioned. Scoped to PENDING
// only -- an APPROVED listing already has a live Auction, which is POST /auctions/{id}/cancel's
// job instead (see auctions.routes.ts), and a REJECTED one has nothing to "withdraw" beyond
// what A2's resubmit or simply leaving it already covers.
router.delete(
  '/:listingId',
  requireAuth(['BUYER', 'SELLER']),
  asyncHandler(async (req, res) => {
    const { listingId } = req.params;
    // Under the row lock, like approve and reject: an approval that commits while this waits must
    // be seen here, or the delete would hit the auction that approval just created.
    const outcome = await prisma.$transaction(async (tx) => {
      const locked = await lockListing(tx, listingId);
      if (!locked) return 'not-found' as const;
      if (locked.sellerId !== req.auth!.userId) return 'forbidden' as const;
      if (locked.status !== 'PENDING') return 'not-pending' as const;
      await tx.listing.delete({ where: { id: listingId } });
      return 'ok' as const;
    });

    if (outcome === 'not-found') { fail(res, 'Listing not found.', 404); return; }
    if (outcome === 'forbidden') { fail(res, 'You can only withdraw your own listings.', 403); return; }
    if (outcome === 'not-pending') { fail(res, 'Only a listing awaiting review can be withdrawn.', 409); return; }
    ok(res, { listingId, status: 'WITHDRAWN' });
  }),
);

// The two rules POST / and PATCH /:listingId enforce, for the create-listing form to check against
// and to show as a hint. Seller-only: they used to ride along on the unauthenticated
// /settings/public, which published them to every visitor who has no use for them.
router.get(
  '/limits',
  requireAuth(['SELLER']),
  asyncHandler(async (_req, res) => {
    const { minListingPrice, maxBidIncrement } = await getPlatformSettings();
    ok(res, { minListingPrice, maxBidIncrement });
  }),
);

router.get(
  '/mine',
  requireAuth(['BUYER', 'SELLER']),
  asyncHandler(async (req, res) => {
    const sellerId = req.auth!.userId;
    const limit = parseLimit(req.query.limit);
    const cursor = decodeCursor(req.query.cursor);

    const where: Prisma.ListingWhereInput = cursor
      ? {
          sellerId,
          OR: [
            { submittedAt: { lt: new Date(cursor.sortValue) } },
            { submittedAt: new Date(cursor.sortValue), id: { lt: cursor.id } },
          ],
        }
      : { sellerId };

    const rows = await prisma.listing.findMany({
      where,
      include: { seller: true, auction: true },
      orderBy: [{ submittedAt: 'desc' }, { id: 'desc' }],
      take: limit + 1,
    });

    const { pageRows, nextCursor } = slicePage(rows, limit, (l) => l.submittedAt, (l) => l.id);
    ok(res, { items: pageRows.map(toListingDto), nextCursor });
  }),
);

router.get(
  '/pending',
  requireAuth(['ADMIN']),
  asyncHandler(async (req, res) => {
    const limit = parseLimit(req.query.limit);
    const cursor = decodeCursor(req.query.cursor);

    const where: Prisma.ListingWhereInput = cursor
      ? {
          status: 'PENDING',
          OR: [
            { submittedAt: { gt: new Date(cursor.sortValue) } },
            { submittedAt: new Date(cursor.sortValue), id: { gt: cursor.id } },
          ],
        }
      : { status: 'PENDING' };

    const rows = await prisma.listing.findMany({
      where,
      include: { seller: true, auction: true },
      orderBy: [{ submittedAt: 'asc' }, { id: 'asc' }],
      take: limit + 1,
    });

    const { pageRows, nextCursor } = slicePage(rows, limit, (l) => l.submittedAt, (l) => l.id);
    ok(res, { items: pageRows.map(toListingDto), nextCursor });
  }),
);

router.post(
  '/:listingId/approve',
  requireAuth(['ADMIN']),
  asyncHandler(async (req, res) => {
    const io = req.app.get('io') as Server | undefined;
    try {
      const result = await approveOneListing(req.params.listingId, req.auth!.userId, io);
      ok(res, {
        listingId: result.listingId,
        status: 'APPROVED',
        auctionId: result.auctionId,
        ...(result.warning && { warning: result.warning }),
      });
    } catch (err) {
      if (err instanceof ListingGoneError) {
        fail(res, 'Listing not found.', 404);
        return;
      }
      if (err instanceof ListingStateError) {
        fail(res, err.message, 400);
        return;
      }
      throw err;
    }
  }),
);

// BV-049: a few hundred pending listings (plausible after a holiday or an outage, and made
// more likely by the absence of any review SLA -- see D1/BV-040) turned this into hundreds of
// serial transactions inside one HTTP request, long enough for Railway's request timeout or
// the client's own fetch to cut the connection partway through. The work already done commits
// regardless (each approval is its own transaction), but the admin had no way to tell how far
// it got, and no way to resume without guessing. Capped per call; the client loops on
// `remaining` for a full backlog.
const APPROVE_ALL_BATCH_SIZE = 50;

router.post(
  '/approve-all',
  requireAuth(['ADMIN']),
  asyncHandler(async (req, res) => {
    // Only the ids: each listing is read again, under its row lock, when its turn comes (see
    // approveOneListing). The batch is a list of candidates, not of decisions already made.
    const pending = await prisma.listing.findMany({
      where: { status: 'PENDING' },
      select: { id: true },
      orderBy: { submittedAt: 'asc' },
      take: APPROVE_ALL_BATCH_SIZE,
    });

    const io = req.app.get('io') as Server | undefined;
    const failures: { listingId: string; error: string }[] = [];
    let approved = 0;

    for (const { id } of pending) {
      try {
        await approveOneListing(id, req.auth!.userId, io);
        approved++;
      } catch (err) {
        // Rejected, approved or withdrawn by someone else since the batch was read: reported for
        // that listing, and the rest of the batch goes on.
        if (err instanceof ListingStateError || err instanceof ListingGoneError) {
          failures.push({ listingId: id, error: err.message });
          continue;
        }
        throw err;
      }
    }

    // Queried fresh rather than derived from pending.length - approved - failures.length: a failure
    // means the listing changed under the batch (it is no longer PENDING, or no longer exists), so
    // subtracting it would count it as still waiting.
    const remaining = await prisma.listing.count({ where: { status: 'PENDING' } });

    ok(res, { approved, failed: failures.length, failures, remaining });
  }),
);

router.post(
  '/:listingId/reject',
  requireAuth(['ADMIN']),
  validateBody(rejectListingSchema),
  asyncHandler<z.infer<typeof rejectListingSchema>>(async (req, res) => {
    // Under the row lock, like approve: a reject that waited for an approval to commit must see it
    // and refuse, instead of marking REJECTED a listing whose auction is already live.
    const decided = await prisma.$transaction(async (tx) => {
      const locked = await lockListing(tx, req.params.listingId);
      if (!locked) return { kind: 'not-found' as const };
      if (locked.status !== 'PENDING') return { kind: 'not-pending' as const };
      const updated = await tx.listing.update({
        where: { id: req.params.listingId },
        data: { status: 'REJECTED', rejectionReason: req.body.reason },
        include: { seller: true },
      });
      return { kind: 'ok' as const, updated };
    });

    if (decided.kind === 'not-found') {
      fail(res, 'Listing not found.', 404);
      return;
    }
    if (decided.kind === 'not-pending') {
      fail(res, 'Only pending listings can be rejected.', 409);
      return;
    }
    const listing = decided.updated;

    const io = req.app.get('io') as Server | undefined;
    io?.emit('listing:rejected', { listingId: listing.id });
    dispatchEmail(sendListingRejectedEmail(
      { email: listing.seller?.email ?? '', name: listing.seller?.name ?? '' },
      { title: listing.title, reason: listing.rejectionReason ?? '' },
    ), 'listing rejected');

    await prisma.auditLog.create({
      data: {
        actorUserId: req.auth!.userId,
        action: 'LISTING_REJECTED',
        entityType: 'Listing',
        entityId: listing.id,
        metadata: { reason: req.body.reason },
      },
    }).catch((err: unknown) => console.error('[listings] rejection audit log failed', { listingId: listing.id, err }));

    await prisma.notification.create({
      data: {
        userId: listing.sellerId,
        type: 'LISTING_REJECTED',
        title: 'Listing rejected',
        message: `Your listing "${listing.title}" was not approved. Reason: ${req.body.reason}`,
      },
    }).catch((err: unknown) => console.error('[listings] rejection notification failed', { listingId: listing.id, err }));

    ok(res, {
      listingId: listing.id,
      status: listing.status,
      rejectionReason: listing.rejectionReason,
    });
  }),
);

export default router;
