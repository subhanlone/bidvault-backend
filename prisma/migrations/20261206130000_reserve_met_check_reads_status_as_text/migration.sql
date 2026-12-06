-- Review of PRs #67/#68: Auction_reserveMet_check compared "status" with 'ACTIVE', which PostgreSQL
-- stores as an AuctionStatus-typed literal. Prisma removes an enum value by creating
-- "AuctionStatus_new" and converting the column with USING (as
-- 20260905072557_phase6_auction_cancelled_payment_deadline did); that conversion re-checks this
-- constraint and fails with `operator does not exist: "AuctionStatus_new" <> "AuctionStatus"`.
-- Comparing the status as text keeps the same rule and lets the enum be recreated.
ALTER TABLE "Auction" DROP CONSTRAINT "Auction_reserveMet_check";
ALTER TABLE "Auction" ADD CONSTRAINT "Auction_reserveMet_check" CHECK (
  "reserveMet" IS NULL
  OR (
    "reservePrice" IS NOT NULL
    AND "status"::text <> 'ACTIVE'
    AND ("reserveMet" = false OR ("bidCount" > 0 AND "currentBid" >= "reservePrice"))
  )
);
