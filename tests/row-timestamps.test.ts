/**
 * Three rows that change without saying when (found 2026-12-07, after the DB concepts review):
 *
 *  - AuctionTransaction had no updatedAt, though it changes many times (paid, shipped, refunded,
 *    and re-targeted at a new buyer by a second-chance offer, which clears paidAt and the rest).
 *  - Listing had no createdAt: only submittedAt, which a resubmission moves, so the date a listing
 *    was first made was lost.
 *  - Notification had isRead but no readAt.
 */
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';
import request from 'supertest';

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
const { offerToNextBidder } = await import('../src/services/auction-control.service.js');

type World = Awaited<ReturnType<typeof seedWorld>>;

const app = createApp();
const api = (path: string) => `/api/v1${path}`;
const auth = (token: string) => ({ Authorization: `Bearer ${token}` });
const A_WHILE_AGO = new Date('2026-01-01T00:00:00Z');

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

describe('AuctionTransaction.updatedAt', () => {
  it('moves when a second-chance offer re-targets the sale', async () => {
    await prisma.bid.create({ data: { auctionId: w.closedAuctionId, buyerId: w.otherBuyer.id, amount: 7_000 } });
    await prisma.$executeRawUnsafe(
      `UPDATE "AuctionTransaction" SET status = 'VOIDED', "updatedAt" = $1 WHERE id = $2`,
      A_WHILE_AGO,
      w.transactionId,
    );

    expect((await offerToNextBidder(w.transactionId, w.seller.id)).kind).toBe('ok');

    const sale = await prisma.auctionTransaction.findUniqueOrThrow({ where: { id: w.transactionId } });
    expect(sale.updatedAt.getTime()).toBeGreaterThan(A_WHILE_AGO.getTime());
  });
});

describe('Listing.createdAt', () => {
  it('stays put when a rejected listing is resubmitted, while submittedAt moves', async () => {
    const listing = await prisma.listing.create({
      data: {
        listingCode: 'TEST-TIMESTAMPS-1',
        sellerId: w.seller.id,
        title: 'Original Title',
        category: 'Electronics & Gadgets',
        condition: 'NEW',
        description: 'Original description before it was rejected by an admin.',
        startPrice: 10_000,
        minIncrement: 500,
        durationDays: 3,
        status: 'REJECTED',
        rejectionReason: 'Description too short.',
        attributes: { brand: 'Sony', model: 'A7' },
        createdAt: A_WHILE_AGO,
        submittedAt: A_WHILE_AGO,
      },
    });

    const res = await request(app)
      .patch(api(`/listings/${listing.id}`))
      .set(auth(w.seller.token))
      .send({
        title: 'Resubmitted Vintage Camera',
        category: 'Electronics & Gadgets',
        condition: 'USED',
        description: 'A film camera in good working condition, fully tested before listing.',
        startPrice: 15_000,
        minIncrement: 500,
        durationDays: 5,
        attributes: { brand: 'Canon', model: 'AE-1' },
      });
    expect(res.status).toBe(200);

    const row = await prisma.listing.findUniqueOrThrow({ where: { id: listing.id } });
    expect(row.createdAt).toEqual(A_WHILE_AGO);
    expect(row.submittedAt.getTime()).toBeGreaterThan(A_WHILE_AGO.getTime());
  });
});

describe('Notification.readAt', () => {
  const unread = (title: string) =>
    prisma.notification.create({ data: { userId: w.buyer.id, type: 'BID_OUTBID', title, message: 'M' } });

  it('is set when one notification is read, and kept if it is read again', async () => {
    const n = await unread('One');
    expect(n.readAt).toBeNull();

    expect((await request(app).post(api(`/notifications/${n.id}/read`)).set(auth(w.buyer.token))).status).toBe(200);
    const first = (await prisma.notification.findUniqueOrThrow({ where: { id: n.id } })).readAt;
    expect(first).not.toBeNull();

    expect((await request(app).post(api(`/notifications/${n.id}/read`)).set(auth(w.buyer.token))).status).toBe(200);
    expect((await prisma.notification.findUniqueOrThrow({ where: { id: n.id } })).readAt).toEqual(first);
  });

  it('is set by read-all on every unread one', async () => {
    await unread('A');
    await unread('B');

    expect((await request(app).post(api('/notifications/read-all')).set(auth(w.buyer.token))).status).toBe(200);

    const rows = await prisma.notification.findMany({ where: { userId: w.buyer.id } });
    expect(rows.length).toBeGreaterThan(0);
    for (const row of rows) {
      expect(row.isRead).toBe(true);
      expect(row.readAt).not.toBeNull();
    }
  });

  it('still answers 404 for a notification that is not yours', async () => {
    const n = await unread('Mine');
    const res = await request(app).post(api(`/notifications/${n.id}/read`)).set(auth(w.otherBuyer.token));
    expect(res.status).toBe(404);
  });

  it('cannot be set on an unread notification', async () => {
    const n = await unread('Never read');
    await expect(
      prisma.notification.update({ where: { id: n.id }, data: { readAt: new Date() } }),
    ).rejects.toThrow('Notification_readAt_check');
  });
});
