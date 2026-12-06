import type { z } from 'zod';
import { prisma } from '../db/prisma.js';
import { redisConnection } from '../infra/redis.js';
import { ConsistencyReportDto } from '../openapi/schemas.js';

/**
 * DB concepts review F4: three stored values are derived from other rows, and only the code keeps
 * them equal. Each has one write path, in the same transaction as the rows it is derived from:
 *
 *   User.ledgerBalance  = SUM(LedgerEntry.amount) of that seller   (fulfillment.service.ts)
 *   Auction.bidCount    = COUNT(Bid) of that auction                (auctions.routes.ts, place bid)
 *   Auction.currentBid  = MAX(Bid.amount), or startPrice with none  (the same, and auction creation)
 *
 * A foreign key cannot hold these, so the lifecycle worker checks them on a timer instead. It only
 * reports (an error log naming the rows, and the counts on GET /health): it never rewrites a value,
 * because which side is wrong, the stored value or the rows, is for a person to decide, and one of
 * them is money. A bid by a deleted account keeps its row (Bid.buyerId becomes null), so it still
 * counts.
 *
 * Each check is one SQL statement, so it reads one snapshot: a bid or payout committing meanwhile
 * changes both sides at once and is never seen half done.
 */

/** Where the worker leaves its latest report for GET /health. Not expiring: checkedAt says how old it is. */
export const CONSISTENCY_REPORT_KEY = 'worker:consistency:report';

/** At most this many ids of each kind go into the log line. */
const IDS_IN_LOG = 20;

export interface DerivedValueDrift {
  /** Users whose ledgerBalance is not the sum of their ledger entries. */
  ledgerBalance: string[];
  /** Auctions whose bidCount is not the number of their bids. */
  bidCount: string[];
  /** Auctions whose currentBid is not their highest bid, or their startPrice when there is none. */
  currentBid: string[];
}

export async function findDerivedValueDrift(): Promise<DerivedValueDrift> {
  const users = await prisma.$queryRaw<Array<{ id: string }>>`
    SELECT u.id
    FROM "User" u
    LEFT JOIN (SELECT "sellerId", SUM(amount) AS total FROM "LedgerEntry" GROUP BY "sellerId") l
      ON l."sellerId" = u.id
    WHERE u."ledgerBalance" <> COALESCE(l.total, 0)
    ORDER BY u.id
  `;
  const auctions = await prisma.$queryRaw<Array<{ id: string; badCount: boolean; badBid: boolean }>>`
    SELECT a.id,
           a."bidCount" <> COALESCE(b.n, 0) AS "badCount",
           a."currentBid" <> COALESCE(b.top, a."startPrice") AS "badBid"
    FROM "Auction" a
    LEFT JOIN (SELECT "auctionId", COUNT(*) AS n, MAX(amount) AS top FROM "Bid" GROUP BY "auctionId") b
      ON b."auctionId" = a.id
    WHERE a."bidCount" <> COALESCE(b.n, 0) OR a."currentBid" <> COALESCE(b.top, a."startPrice")
    ORDER BY a.id
  `;
  return {
    ledgerBalance: users.map((u) => u.id),
    bidCount: auctions.filter((a) => a.badCount).map((a) => a.id),
    currentBid: auctions.filter((a) => a.badBid).map((a) => a.id),
  };
}

/** The stored report: the same shape GET /health serves. */
export const ConsistencyReportSchema = ConsistencyReportDto;
export type ConsistencyReport = z.infer<typeof ConsistencyReportDto>;

/**
 * One run of the worker's check: logs every mismatch at error level and stores the counts for
 * GET /health. Returns the report it stored.
 */
export async function runConsistencyCheck(now: Date = new Date()): Promise<ConsistencyReport> {
  const drift = await findDerivedValueDrift();
  const report: ConsistencyReport = {
    checkedAt: now.toISOString(),
    ledgerBalance: drift.ledgerBalance.length,
    bidCount: drift.bidCount.length,
    currentBid: drift.currentBid.length,
  };
  for (const [kind, ids] of Object.entries(drift) as Array<[keyof DerivedValueDrift, string[]]>) {
    if (ids.length === 0) continue;
    const shown = ids.slice(0, IDS_IN_LOG).join(', ');
    const more = ids.length > IDS_IN_LOG ? ` and ${ids.length - IDS_IN_LOG} more` : '';
    console.error(`[consistency] ${ids.length} row(s) whose ${kind} disagrees with the rows it comes from: ${shown}${more}`);
  }
  await redisConnection.set(CONSISTENCY_REPORT_KEY, JSON.stringify(report));
  return report;
}
