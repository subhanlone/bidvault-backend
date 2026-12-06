-- DB concepts review F2, contract step 1 of 2 (MIGRATIONS.md). From this deploy on no code reads
-- or writes AuctionTransaction.previousWinnerIds (@ignore in schema.prisma); the next migration drops
-- it. Before that, copy into TransactionPreviousWinner anything the array holds that the table does
-- not: an id written by API code from before 20261207120000 during that deploy, after its copy ran.
--
-- Only missing ids are inserted, so nothing already in the table moves, and none is dropped: each
-- goes after the sale's existing rows (max position + 1, + 2, ...), in the array's order. Every id
-- was once the sale's winnerId, a foreign key to User, and accounts are never deleted; if one
-- named no user, this INSERT would fail and stop the deploy rather than lose it.
INSERT INTO "TransactionPreviousWinner" ("transactionId", "userId", "position")
SELECT
  m."transactionId",
  m."userId",
  (COALESCE(mx."maxPosition", 0) + row_number() OVER (PARTITION BY m."transactionId" ORDER BY m."ord"))::int
FROM (
  SELECT t."id" AS "transactionId", p."userId", p."ord"
  FROM "AuctionTransaction" t
  CROSS JOIN LATERAL unnest(t."previousWinnerIds") WITH ORDINALITY AS p("userId", "ord")
  WHERE NOT EXISTS (
    SELECT 1 FROM "TransactionPreviousWinner" w
    WHERE w."transactionId" = t."id" AND w."userId" = p."userId"
  )
) m
LEFT JOIN (
  SELECT "transactionId", max("position") AS "maxPosition"
  FROM "TransactionPreviousWinner"
  GROUP BY "transactionId"
) mx ON mx."transactionId" = m."transactionId";
