/**
 * The people a sale was taken away from get a table of their own (DB concepts review F2).
 *
 * AuctionTransaction.previousWinnerIds was a text array: several values in one cell (not 1NF), and
 * no foreign key, so nothing made sure the ids were real users. TransactionPreviousWinner holds one
 * row per person, in order, with a foreign key to the sale and to the user.
 *
 * The array is no longer read or written: the field is @ignore in the schema, so Prisma Client
 * never selects it, and the next PR drops the column. The test at the end drops it inside a
 * transaction that is rolled back, to show the code already works without it.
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
const { offerToNextBidder } = await import('../src/services/auction-control.service.js');

type World = Awaited<ReturnType<typeof seedWorld>>;
let w: World;
let thirdBuyerId: string;

beforeAll(async () => {
  await prisma.$connect();
});

beforeEach(async () => {
  vi.spyOn(console, 'error').mockImplementation(() => undefined);
  w = await seedWorld();
  const third = await prisma.user.create({
    data: { name: 'Third Buyer', email: 'third-buyer@test.local', passwordHash: 'x', role: 'BUYER', isEmailVerified: true },
  });
  thirdBuyerId = third.id;
});

afterEach(() => {
  expect(takeViolations()).toEqual([]);
  vi.restoreAllMocks();
});

afterAll(async () => {
  await prisma.$disconnect();
  redisConnection.disconnect();
});

// The seeded closed auction has one bid, `buyer` at 8,000, who owes the PENDING sale.
const bid = (buyerId: string, amount: number) =>
  prisma.bid.create({ data: { auctionId: w.closedAuctionId, buyerId, amount } });
const voidSale = () =>
  prisma.auctionTransaction.update({ where: { id: w.transactionId }, data: { status: 'VOIDED' } });
const offer = () => offerToNextBidder(w.transactionId, w.seller.id);
const sale = () => prisma.auctionTransaction.findUniqueOrThrow({ where: { id: w.transactionId } });
const previousRows = () =>
  prisma.transactionPreviousWinner.findMany({
    where: { transactionId: w.transactionId },
    orderBy: { position: 'asc' },
    select: { userId: true, position: true },
  });

describe('a second-chance offer records who the sale was taken from', () => {
  it('writes one row per person, in order', async () => {
    await bid(w.otherBuyer.id, 7_000);
    await bid(thirdBuyerId, 6_000);
    await voidSale();
    expect((await offer()).kind).toBe('ok');
    await voidSale();
    expect((await offer()).kind).toBe('ok');

    expect((await sale()).winnerId).toBe(thirdBuyerId);
    expect(await previousRows()).toEqual([
      { userId: w.buyer.id, position: 1 },
      { userId: w.otherBuyer.id, position: 2 },
    ]);
  });

  it('never offers the sale back to someone recorded only in the table', async () => {
    await bid(w.otherBuyer.id, 7_000);
    await voidSale();
    // otherBuyer already had this sale once; only the table says so.
    await prisma.transactionPreviousWinner.create({
      data: { transactionId: w.transactionId, userId: w.otherBuyer.id, position: 1 },
    });

    expect((await offer()).kind).toBe('no-other-bidder');
  });
});

describe('the database keeps the list honest', () => {
  it('refuses an id that is not a user', async () => {
    await expect(
      prisma.transactionPreviousWinner.create({
        data: { transactionId: w.transactionId, userId: 'not-a-user', position: 1 },
      }),
    ).rejects.toThrow('TransactionPreviousWinner_userId_fkey');
  });

  it('refuses the same person twice on one sale', async () => {
    await prisma.transactionPreviousWinner.create({
      data: { transactionId: w.transactionId, userId: w.otherBuyer.id, position: 1 },
    });
    await expect(
      prisma.transactionPreviousWinner.create({
        data: { transactionId: w.transactionId, userId: w.otherBuyer.id, position: 2 },
      }),
    ).rejects.toThrow(/Unique constraint/);
  });

  it('refuses a position below 1', async () => {
    await expect(
      prisma.transactionPreviousWinner.create({
        data: { transactionId: w.transactionId, userId: w.otherBuyer.id, position: 0 },
      }),
    ).rejects.toThrow('TransactionPreviousWinner_position_check');
  });
});

describe('nothing reads the old array any more', () => {
  // What the next PR's migration does, tried here in a transaction that is always rolled back:
  // drop the column, then read sales the way the app does. A read that still asked for the column
  // would fail with "column does not exist"; @ignore keeps Prisma Client from asking.
  it('reads a sale, with its earlier winners, once the column is gone', async () => {
    await prisma.transactionPreviousWinner.create({
      data: { transactionId: w.transactionId, userId: w.otherBuyer.id, position: 1 },
    });
    const rollback = new Error('rollback');
    let seen: unknown;
    const attempt = prisma.$transaction(async (tx) => {
      await tx.$executeRawUnsafe(`ALTER TABLE "AuctionTransaction" DROP COLUMN "previousWinnerIds"`);
      const sales = await tx.auctionTransaction.findMany({
        where: { id: w.transactionId },
        include: { previousWinners: { orderBy: { position: 'asc' }, select: { userId: true } } },
      });
      await tx.auction.findUniqueOrThrow({ where: { id: w.closedAuctionId }, include: { transactions: true } });
      seen = sales[0]?.previousWinners;
      throw rollback;
    });
    await expect(attempt).rejects.toBe(rollback);
    expect(seen).toEqual([{ userId: w.otherBuyer.id }]);
  });
});
