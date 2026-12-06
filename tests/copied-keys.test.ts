/**
 * Copied keys are held to their parent by the database (DB concepts review F4).
 *
 * Four columns repeat a value of the row they point at: Auction.sellerId (the listing's seller),
 * AuctionTransaction.sellerId (the auction's seller), LedgerEntry.sellerId (the sale's seller), and
 * SellerReview's auctionId, buyerId and sellerId (the sale's auction, winner and seller). Only the
 * code kept them equal. Composite foreign keys now refuse a row whose copy disagrees, and
 * ON UPDATE RESTRICT refuses changing the parent's value alone.
 */
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';

vi.mock('resend', () => ({
  Resend: class {
    emails = { send: vi.fn(() => Promise.resolve({ data: { id: 'email_test' }, error: null })) };
  },
}));

const { prisma } = await import('../src/db/prisma.js');
const { redisConnection } = await import('../src/infra/redis.js');
const { takeViolations } = await import('../src/middleware/response-contract.js');
const { seedWorld } = await import('./helpers/world.js');

type World = Awaited<ReturnType<typeof seedWorld>>;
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

const deliver = () =>
  prisma.auctionTransaction.update({ where: { id: w.transactionId }, data: { status: 'DELIVERED' } });

const review = (over: Partial<{ auctionId: string; buyerId: string; sellerId: string }> = {}) =>
  prisma.sellerReview.create({
    data: {
      transactionId: w.transactionId,
      auctionId: w.closedAuctionId,
      buyerId: w.buyer.id,
      sellerId: w.seller.id,
      stars: 5,
      ...over,
    },
  });

describe('a row whose copy disagrees with its parent is refused', () => {
  it('Auction.sellerId must be the listing seller', async () => {
    const listing = await prisma.listing.findUniqueOrThrow({ where: { id: w.pendingListingId } });
    expect(listing.sellerId).toBe(w.seller.id);
    const now = Date.now();
    await expect(
      prisma.auction.create({
        data: {
          listingId: listing.id,
          sellerId: w.otherSeller.id,
          title: listing.title,
          category: listing.category,
          condition: listing.condition,
          description: listing.description,
          startPrice: listing.startPrice,
          minIncrement: listing.minIncrement,
          currentBid: listing.startPrice,
          status: 'ACTIVE',
          startTime: new Date(now),
          endTime: new Date(now + 60 * 60 * 1000),
        },
      }),
    ).rejects.toThrow('Auction_listingId_sellerId_fkey');
  });

  it('AuctionTransaction.sellerId must be the auction seller', async () => {
    await expect(
      prisma.auctionTransaction.create({
        data: { auctionId: w.liveAuctionId, winnerId: w.buyer.id, sellerId: w.otherSeller.id, finalAmount: 6_000 },
      }),
    ).rejects.toThrow('AuctionTransaction_auctionId_sellerId_fkey');
  });

  it('LedgerEntry.sellerId must be the sale seller', async () => {
    await expect(
      prisma.ledgerEntry.create({ data: { transactionId: w.transactionId, sellerId: w.otherSeller.id, amount: 8_000 } }),
    ).rejects.toThrow('LedgerEntry_transactionId_sellerId_fkey');
  });

  it('SellerReview must name the sale auction, winner and seller', async () => {
    await deliver();
    const fk = 'SellerReview_transactionId_auctionId_buyerId_sellerId_fkey';
    await expect(review({ buyerId: w.otherBuyer.id })).rejects.toThrow(fk);
    await expect(review({ sellerId: w.otherSeller.id })).rejects.toThrow(fk);
    await expect(review({ auctionId: w.liveAuctionId })).rejects.toThrow(fk);
    await expect(review()).resolves.toMatchObject({ buyerId: w.buyer.id, sellerId: w.seller.id });
  });
});

describe('changing a copied value on one side alone is refused', () => {
  it('a listing that has an auction keeps its seller', async () => {
    const closed = await prisma.auction.findUniqueOrThrow({ where: { id: w.closedAuctionId } });
    await expect(
      prisma.listing.update({ where: { id: closed.listingId }, data: { sellerId: w.otherSeller.id } }),
    ).rejects.toThrow('Auction_listingId_sellerId_fkey');
  });

  it('an auction keeps its listing seller', async () => {
    await expect(
      prisma.auction.update({ where: { id: w.liveAuctionId }, data: { sellerId: w.otherSeller.id } }),
    ).rejects.toThrow('Auction_listingId_sellerId_fkey');
  });

  it('a sale that was paid out keeps its seller', async () => {
    await prisma.ledgerEntry.create({ data: { transactionId: w.transactionId, sellerId: w.seller.id, amount: 8_000 } });
    await expect(
      prisma.auctionTransaction.update({ where: { id: w.transactionId }, data: { sellerId: w.otherSeller.id } }),
    ).rejects.toThrow(/_fkey/);
  });

  it('a reviewed sale keeps its winner', async () => {
    await deliver();
    await review();
    await expect(
      prisma.auctionTransaction.update({ where: { id: w.transactionId }, data: { winnerId: w.otherBuyer.id } }),
    ).rejects.toThrow('SellerReview_transactionId_auctionId_buyerId_sellerId_fkey');
  });

  it('a sale with no review can still change winner, as a second-chance offer does', async () => {
    await expect(
      prisma.auctionTransaction.update({ where: { id: w.transactionId }, data: { winnerId: w.otherBuyer.id } }),
    ).resolves.toMatchObject({ winnerId: w.otherBuyer.id });
  });
});
