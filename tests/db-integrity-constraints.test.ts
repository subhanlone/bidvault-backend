/**
 * Database-level integrity (DB concepts review 2026-12-05, F1/F5/F7).
 *
 * The rules below used to live only in application code (Zod schemas, route handlers), so any
 * writer that skipped the API -- a seed script, a one-off fix, a future route -- could store a row
 * that breaks them. Each is now also a constraint in PostgreSQL itself, so these tests write
 * straight through Prisma, bypassing every route, and expect the database to refuse.
 *
 * Only same-row rules are CHECK constraints: PostgreSQL does not support a CHECK that reads other
 * rows (docs 5.5.1), so cross-table rules (startPrice >= the admin's minListingPrice, a review's
 * seller being the sale's seller) stay with foreign keys and locked transactions.
 */
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';
import request from 'supertest';
import { resError } from './helpers/api.js';

vi.mock('resend', () => ({
  Resend: class {
    emails = { send: vi.fn(() => Promise.resolve({ data: { id: 'email_test' }, error: null })) };
  },
}));

const { createApp } = await import('../src/app.js');
const { prisma } = await import('../src/db/prisma.js');
const { redisConnection } = await import('../src/infra/redis.js');
const { takeViolations } = await import('../src/middleware/response-contract.js');
const { seedWorld } = await import('./helpers/world.js');

type World = Awaited<ReturnType<typeof seedWorld>>;

const app = createApp();
const api = (path: string) => `/api/v1${path}`;
const auth = (token: string) => ({ Authorization: `Bearer ${token}` });

let w: World;

beforeAll(async () => {
  await prisma.$connect();
});

beforeEach(async () => {
  vi.spyOn(console, 'error').mockImplementation(() => undefined);
  w = await seedWorld();
});

afterEach(() => {
  expect(takeViolations()).toEqual([]);
  vi.restoreAllMocks();
});

afterAll(async () => {
  await prisma.$disconnect();
  redisConnection.disconnect();
});

/** The write must be refused by the named constraint, not by anything else. */
async function expectRefusedBy(write: Promise<unknown>, constraint: string) {
  await expect(write).rejects.toThrow(constraint);
}

let codeCounter = 0;
const listingData = (overrides: Record<string, unknown> = {}) => ({
  listingCode: `BV-2026-K${String(++codeCounter).padStart(9, '0')}`,
  sellerId: w.seller.id,
  title: 'Integrity Probe',
  category: 'Home & Furniture',
  condition: 'USED' as const,
  description: 'A listing written straight to the database by the integrity suite.',
  startPrice: 5_000,
  minIncrement: 500,
  durationDays: 3,
  ...overrides,
});

async function auctionData(overrides: Record<string, unknown> = {}) {
  const listing = await prisma.listing.create({ data: { ...listingData(), status: 'APPROVED' } });
  const now = Date.now();
  return {
    listingId: listing.id,
    sellerId: w.seller.id,
    title: listing.title,
    category: listing.category,
    condition: listing.condition,
    description: listing.description,
    startPrice: 5_000,
    minIncrement: 500,
    currentBid: 5_000,
    status: 'ACTIVE' as const,
    startTime: new Date(now - 60_000),
    endTime: new Date(now + 3_600_000),
    ...overrides,
  };
}

describe('Listing prices', () => {
  it('refuses a starting price of zero', async () => {
    await expectRefusedBy(prisma.listing.create({ data: listingData({ startPrice: 0 }) }), 'Listing_startPrice_check');
  });

  it('refuses a bid increment of zero', async () => {
    await expectRefusedBy(prisma.listing.create({ data: listingData({ minIncrement: 0 }) }), 'Listing_minIncrement_check');
  });

  it('refuses a reserve below the starting price', async () => {
    await expectRefusedBy(
      prisma.listing.create({ data: listingData({ startPrice: 5_000, reservePrice: 4_000 }) }),
      'Listing_reservePrice_check',
    );
  });

  it('refuses a duration of zero days', async () => {
    await expectRefusedBy(prisma.listing.create({ data: listingData({ durationDays: 0 }) }), 'Listing_durationDays_check');
  });

  it('still accepts a listing with no reserve', async () => {
    await expect(prisma.listing.create({ data: listingData() })).resolves.toBeTruthy();
  });
});

describe('Auction values', () => {
  it('refuses a current bid under the starting price', async () => {
    await expectRefusedBy(prisma.auction.create({ data: await auctionData({ currentBid: 4_999 }) }), 'Auction_currentBid_check');
  });

  it('refuses a negative bid count', async () => {
    await expectRefusedBy(prisma.auction.create({ data: await auctionData({ bidCount: -1 }) }), 'Auction_bidCount_check');
  });

  it('refuses a reserve below the starting price', async () => {
    await expectRefusedBy(prisma.auction.create({ data: await auctionData({ reservePrice: 4_000 }) }), 'Auction_reservePrice_check');
  });

  it('refuses an end time that is not after the start time', async () => {
    const at = new Date();
    await expectRefusedBy(prisma.auction.create({ data: await auctionData({ startTime: at, endTime: at }) }), 'Auction_endTime_check');
  });

  it('refuses a reserve outcome on an auction that has not ended', async () => {
    await expectRefusedBy(
      prisma.auction.create({ data: await auctionData({ reservePrice: 6_000, reserveMet: false }) }),
      'Auction_reserveMet_check',
    );
  });

  it('refuses a reserve outcome on an auction that had no reserve', async () => {
    await expectRefusedBy(
      prisma.auction.create({ data: await auctionData({ status: 'CLOSED', reserveMet: true, bidCount: 1, currentBid: 6_000 }) }),
      'Auction_reserveMet_check',
    );
  });

  it('refuses "reserve met" when the highest bid is under the reserve', async () => {
    await expectRefusedBy(
      prisma.auction.create({
        data: await auctionData({ status: 'CLOSED', reservePrice: 7_000, reserveMet: true, bidCount: 1, currentBid: 6_000 }),
      }),
      'Auction_reserveMet_check',
    );
  });
});

describe('Money and ratings', () => {
  it('refuses a bid of zero', async () => {
    await expectRefusedBy(prisma.bid.create({ data: { auctionId: w.liveAuctionId, buyerId: w.buyer.id, amount: 0 } }), 'Bid_amount_check');
  });

  it('refuses a sale for zero', async () => {
    await expectRefusedBy(
      prisma.auctionTransaction.update({ where: { id: w.transactionId }, data: { finalAmount: 0 } }),
      'AuctionTransaction_finalAmount_check',
    );
  });

  it('refuses a payout of zero', async () => {
    await expectRefusedBy(
      prisma.ledgerEntry.create({ data: { sellerId: w.seller.id, transactionId: w.transactionId, amount: 0 } }),
      'LedgerEntry_amount_check',
    );
  });

  it('refuses a negative seller balance', async () => {
    await expectRefusedBy(prisma.user.update({ where: { id: w.seller.id }, data: { ledgerBalance: -1 } }), 'User_ledgerBalance_check');
  });

  it('refuses a review outside one to five stars', async () => {
    const review = { transactionId: w.transactionId, auctionId: w.closedAuctionId, buyerId: w.buyer.id, sellerId: w.seller.id };
    await expectRefusedBy(prisma.sellerReview.create({ data: { ...review, stars: 6 } }), 'SellerReview_stars_check');
    await expectRefusedBy(prisma.sellerReview.create({ data: { ...review, stars: 0 } }), 'SellerReview_stars_check');
  });

  it('refuses platform settings that would switch a rule off, naming the setting', async () => {
    const setting = (data: Record<string, number>) =>
      prisma.platformSetting.upsert({ where: { id: 'singleton' }, create: data, update: data });
    await expectRefusedBy(setting({ minListingPrice: 0 }), 'PlatformSetting_minListingPrice_check');
    await expectRefusedBy(setting({ shipByHours: 0 }), 'PlatformSetting_shipByHours_check');
    await expectRefusedBy(setting({ sellerGraduationSales: -1 }), 'PlatformSetting_sellerGraduationSales_check');
  });
});

describe('User e-mail', () => {
  // Every auth path looks an address up lowercased, so a mixed-case row could never sign in, and
  // a plain unique index would let "A@x.com" and "a@x.com" both exist.
  it('refuses an address that is not stored lowercase', async () => {
    await expectRefusedBy(prisma.user.update({ where: { id: w.buyer.id }, data: { email: 'Buyer@Test.local' } }), 'User_email_check');
  });
});

describe('records are not deleted as a side effect (F5)', () => {
  it('refuses to delete an auction that has a sale', async () => {
    await expect(prisma.auction.delete({ where: { id: w.closedAuctionId } })).rejects.toThrow('AuctionTransaction_auctionId_fkey');
    await expect(prisma.auctionTransaction.findUnique({ where: { id: w.transactionId } })).resolves.not.toBeNull();
  });

  it('refuses to delete a sale that has a review', async () => {
    await prisma.sellerReview.create({
      data: { transactionId: w.transactionId, auctionId: w.closedAuctionId, buyerId: w.buyer.id, sellerId: w.seller.id, stars: 5 },
    });
    await expect(prisma.auctionTransaction.delete({ where: { id: w.transactionId } })).rejects.toThrow('SellerReview_transactionId_fkey');
    await expect(prisma.sellerReview.count({ where: { transactionId: w.transactionId } })).resolves.toBe(1);
  });

  // The live auction has one bid and no sale: before, deleting it silently took the bid history.
  it('refuses to delete an auction that has bids', async () => {
    await expect(prisma.auction.delete({ where: { id: w.liveAuctionId } })).rejects.toThrow('Bid_auctionId_fkey');
    await expect(prisma.bid.count({ where: { auctionId: w.liveAuctionId } })).resolves.toBe(1);
  });
});

describe('hand-written CHECKs survive the migrations Prisma generates', () => {
  // Prisma removes an enum value by creating "<Enum>_new", converting the column with USING and
  // dropping the old type (as 20260905072557_phase6_auction_cancelled_payment_deadline did). A CHECK
  // that compares status with an enum-typed literal makes that conversion fail with "operator does
  // not exist". Run the same statements in a transaction that is always rolled back.
  it('lets AuctionStatus be recreated the way Prisma does it', async () => {
    const rollback = new Error('rollback');
    const attempt = prisma.$transaction(async (tx) => {
      const labels = await tx.$queryRawUnsafe<Array<{ l: string }>>(
        `SELECT e.enumlabel AS l FROM pg_enum e JOIN pg_type t ON t.oid = e.enumtypid
         WHERE t.typname = 'AuctionStatus' ORDER BY e.enumsortorder`,
      );
      const list = labels.map((r) => `'${r.l}'`).join(', ');
      await tx.$executeRawUnsafe(`CREATE TYPE "AuctionStatus_new" AS ENUM (${list})`);
      await tx.$executeRawUnsafe(`ALTER TABLE "Auction" ALTER COLUMN "status" DROP DEFAULT`);
      await tx.$executeRawUnsafe(
        `ALTER TABLE "Auction" ALTER COLUMN "status" TYPE "AuctionStatus_new" USING ("status"::text::"AuctionStatus_new")`,
      );
      await tx.$executeRawUnsafe(`ALTER TYPE "AuctionStatus" RENAME TO "AuctionStatus_old"`);
      await tx.$executeRawUnsafe(`ALTER TYPE "AuctionStatus_new" RENAME TO "AuctionStatus"`);
      await tx.$executeRawUnsafe(`DROP TYPE "AuctionStatus_old"`);
      throw rollback;
    });
    await expect(attempt).rejects.toBe(rollback);
  });
});

describe('the API states the reserve rule itself', () => {
  const submission = (overrides: Record<string, unknown> = {}) => ({
    title: 'A Reserve Probe Item',
    category: 'Books & Education',
    condition: 'NEW',
    description: 'Submitted by the integrity suite, long enough to pass validation.',
    startPrice: 3_000,
    minIncrement: 250,
    durationDays: 5,
    attributes: { author: 'A Writer', format: 'Physical' },
    ...overrides,
  });
  const message = 'Reserve price must be higher than starting price';

  it('POST /listings: a reserve below the starting price names reservePrice', async () => {
    const res = await request(app).post(api('/listings')).set(auth(w.seller.token)).send(submission({ reservePrice: 2_000 }));
    expect(res.status).toBe(400);
    expect(resError(res).details).toEqual({ reservePrice: [message] });
  });

  it('POST /listings: a reserve equal to the starting price is refused too', async () => {
    const res = await request(app).post(api('/listings')).set(auth(w.seller.token)).send(submission({ reservePrice: 3_000 }));
    expect(res.status).toBe(400);
    expect(resError(res).details).toEqual({ reservePrice: [message] });
  });

  it('PATCH /listings/:id: the same rule applies when a listing is edited', async () => {
    const res = await request(app)
      .patch(api(`/listings/${w.pendingListingId}`))
      .set(auth(w.seller.token))
      .send(submission({ reservePrice: 1_000 }));
    expect(res.status).toBe(400);
    expect(resError(res).details).toEqual({ reservePrice: [message] });
  });

  it('a reserve above the starting price is still accepted', async () => {
    const res = await request(app).post(api('/listings')).set(auth(w.seller.token)).send(submission({ reservePrice: 4_000 }));
    expect(res.status).toBe(201);
  });
});

// 20261224120000_bidder_deposit.
describe('bidder deposits', () => {
  const deposit = (overrides: Record<string, unknown> = {}) =>
    prisma.auctionDeposit.create({ data: { auctionId: w.liveAuctionId, bidderId: w.buyer.id, amount: 5_000, ...overrides } });
  let trackers = 0;
  const payment = (depositId: string, overrides: Record<string, unknown> = {}) =>
    prisma.safepayPayment.create({ data: { depositId, tracker: `track_probe_${++trackers}`, amountPaisa: 500_000, ...overrides } });

  it('an auction deposit is positive, and its platform percent is a percentage', async () => {
    const live = { where: { id: w.liveAuctionId } };
    await expectRefusedBy(prisma.auction.update({ ...live, data: { depositAmount: 0 } }), 'Auction_depositAmount_check');
    await expectRefusedBy(prisma.auction.update({ ...live, data: { forfeitPlatformPercent: -1 } }), 'Auction_forfeitPlatformPercent_check');
    await expectRefusedBy(prisma.auction.update({ ...live, data: { forfeitPlatformPercent: 101 } }), 'Auction_forfeitPlatformPercent_check');
  });

  it('a deposit and its payment are for a positive amount, and fees and tries never go below zero', async () => {
    await expectRefusedBy(deposit({ amount: 0 }), 'AuctionDeposit_amount_check');
    const { id } = await deposit();
    await expectRefusedBy(payment(id, { amountPaisa: 0 }), 'SafepayPayment_amountPaisa_check');
    await expectRefusedBy(payment(id, { feePaisa: -1 }), 'SafepayPayment_feePaisa_check');
    await expectRefusedBy(payment(id, { refundTries: -1 }), 'SafepayPayment_refundTries_check');
  });

  it('a bidder has one deposit per auction', async () => {
    await deposit();
    await expect(deposit()).rejects.toMatchObject({ code: 'P2002' });
  });

  // 20261226120000_deposit_outcomes.
  it('the deposit in a sale is never negative and always leaves something to pay', async () => {
    const { finalAmount } = await prisma.auctionTransaction.findUniqueOrThrow({ where: { id: w.transactionId } });
    const apply = (depositApplied: number) => prisma.auctionTransaction.update({ where: { id: w.transactionId }, data: { depositApplied } });
    await expectRefusedBy(apply(-1), 'AuctionTransaction_depositApplied_check');
    await expectRefusedBy(apply(finalAmount), 'AuctionTransaction_depositApplied_check');
    await apply(finalAmount - 1);
  });

  it('a sale has one ledger entry of each kind, and the platform share is never negative', async () => {
    const entry = (overrides: Record<string, unknown> = {}) =>
      prisma.ledgerEntry.create({ data: { sellerId: w.seller.id, transactionId: w.transactionId, amount: 4_500, ...overrides } });
    await expectRefusedBy(entry({ platformShare: -1 }), 'LedgerEntry_platformShare_check');
    await entry();
    await entry({ kind: 'FORFEITED_DEPOSIT', platformShare: 500 });
    await expect(entry({ kind: 'FORFEITED_DEPOSIT' })).rejects.toMatchObject({ code: 'P2002' });
  });

  it('a deposit has at most one OPEN payment, and any number of finished ones', async () => {
    const { id } = await deposit();
    await payment(id, { status: 'CLOSED' });
    await payment(id, { status: 'CLOSED' });
    await payment(id);
    // Prisma names a partial index's columns, not the index.
    await expect(payment(id)).rejects.toMatchObject({ code: 'P2002' });
    const other = await deposit({ bidderId: w.otherBuyer.id });
    await payment(other.id);
  });

  // 20261228120000_sale_payments.
  const salePayment = (overrides: Record<string, unknown> = {}) =>
    prisma.safepayPayment.create({
      data: { transactionId: w.transactionId, payerId: w.buyer.id, tracker: `track_probe_${++trackers}`, amountPaisa: 500_000, ...overrides },
    });

  it('a Safepay payment belongs to a deposit, or to a sale and the person paying for it', async () => {
    const { id } = await deposit();
    const owner = 'SafepayPayment_owner_check';
    await expectRefusedBy(salePayment({ transactionId: undefined, payerId: undefined }), owner);
    await expectRefusedBy(salePayment({ depositId: id }), owner);
    await expectRefusedBy(salePayment({ payerId: undefined }), owner);
    await expectRefusedBy(payment(id, { payerId: w.buyer.id }), owner);
    await payment(id);
    await salePayment();
  });

  it('a buyer has at most one OPEN payment for a sale; a new buyer of the same sale has their own', async () => {
    await salePayment({ status: 'CLOSED' });
    await salePayment({ status: 'CLOSED' });
    await salePayment();
    await expect(salePayment()).rejects.toMatchObject({ code: 'P2002' });
    await salePayment({ payerId: w.otherBuyer.id });
  });

  it('a payment can be as large as the highest bid', async () => {
    const { id } = await salePayment({ amountPaisa: 200_000_000_000 });
    const { amountPaisa } = await prisma.safepayPayment.findUniqueOrThrow({ where: { id } });
    expect(Number(amountPaisa)).toBe(200_000_000_000);
  });
});

describe('the settings API refuses a number the database cannot store', () => {
  // The columns are 4-byte integers. A larger value used to reach PostgreSQL and fail there, a 500
  // to the admin; the schema now states the limit, so it is a 400 naming the setting.
  it('PUT /settings: an hours value past the column limit names the setting', async () => {
    const res = await request(app).put(api('/settings')).set(auth(w.admin.token)).send({ reviewTimeoutHours: 3_000_000_000 });
    expect(res.status).toBe(400);
    expect(resError(res).details).toHaveProperty('reviewTimeoutHours');
  });

  it('PUT /settings: a price setting past the platform money limit names the setting', async () => {
    const res = await request(app).put(api('/settings')).set(auth(w.admin.token)).send({ minListingPrice: 2_100_000_000 });
    expect(res.status).toBe(400);
    expect(resError(res).details).toHaveProperty('minListingPrice');
  });
});
