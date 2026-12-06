# Database migrations

How a schema change reaches production, and what to check before it does. Written after the
review of PRs #67 and #68 (the CHECK constraints and the categorical enums), whose minor findings
were all about this. Companion to [COMPATIBILITY.md](./COMPATIBILITY.md), which covers the API.

## How a migration ships

- The API service's start script is `prisma migrate deploy && node dist/server.js`. Every deploy
  applies the pending migrations, then boots.
- **A migration that fails keeps the API down.** Because of the `&&`, the server does not start
  until the migration is fixed and redeployed. Nothing rolls back on its own.
- The worker is a separate service with no migrate step. It runs against whatever schema the API
  last applied, so for a while old worker code can run on the new schema, or new worker code on
  the old one.

## Before adding a CHECK, NOT NULL or UNIQUE to a table that has rows

`ADD CONSTRAINT` checks every existing row. One row that breaks the rule fails the migration, and
the API then stays down (above). Do one of these:

1. **Preflight.** Write the SELECT that finds the breaking rows, for example
   `SELECT id FROM "Auction" WHERE "currentBid" < "startPrice"`. Have it run against production
   before merging; the owner runs it, since no one else signs in there. Fix the rows, or fold an
   UPDATE into the migration, as `20261205120000_db_integrity_constraints` does for mixed-case
   emails.
2. **Split it.** Add the constraint `NOT VALID` in one migration: new writes are checked, old rows
   are not. In a later migration, once the old rows are fixed, run
   `ALTER TABLE ... VALIDATE CONSTRAINT ...`.

**Lock cost.** `ADD CONSTRAINT` and `ALTER COLUMN ... TYPE` hold an exclusive lock while they scan
or rewrite the table. At today's sizes (the production database was flushed on 2026-12-05) that
takes milliseconds. On a large table, prefer `NOT VALID` + `VALIDATE`: the validation takes a
weaker lock that lets reads and writes go on.

## Changing a column's type: expand, then contract

Old code keeps running for a while after the migration: the worker, and any API instance still
draining. The migration must accept what the old code writes.

- **Expand.** Add what is new, so that old code and new code both work. For a text to enum change
  (as in #68), every value the old code can write must already be in the enum.
- **Contract.** Remove what is old in a *later* deploy, once no running code uses it. First stop the
  code using it, then drop it in the deploy after that. Prisma Client selects every field of a
  model, so code that never mentions a column still reads it. Mark the field `@ignore` in the
  stop-using deploy, which takes it out of the client, and drop it in the next one.

#68 converted three text columns to enums in one step. That was safe only because every value any
deployed code could write was already in the enum (checked against the full git history). Do not
rely on that. When it cannot be shown, split the change.

**Contract steps still to do.** Remove an entry only in the PR that does the step.

| Expanded in | Still to do | When |
|---|---|---|
| `20261207120000_transaction_previous_winner` (DB concepts review F2). Code moved to the table and the array copied again in `20261207130000_previous_winner_recopy`; the field is `@ignore` | Drop the column `AuctionTransaction.previousWinnerIds` and remove the field from `schema.prisma` | Once `20261207130000` is live in production. Not in the same deploy: the API still running from before selects the column until then |

## What Prisma cannot see

The CHECK constraints are hand-written SQL in the migrations. Prisma's schema language has no
CHECK, so:

- `prisma db push` does not create them. **A database built with `db push` has none of them**, and
  code that passes there can fail in production. To work with them locally, apply the migrations:
  `npm run test:db` for the test database, or `npx prisma migrate deploy`.
- `prisma migrate diff`, and so the CI drift gate, never reports one missing or changed. The tests
  in `tests/db-integrity-constraints.test.ts` are what catch that: each one names the constraint
  it expects to refuse a write.
- Each model in `prisma/schema.prisma` lists its CHECKs in a comment. Keep it in step.
- Name every CHECK `<Table>_<column>_check`, one rule per constraint, so a refused write names
  what was wrong.
- **Compare an enum column as text in a CHECK:** `"status"::text <> 'ACTIVE'`. A literal compared
  with the enum itself is typed as that enum. Prisma removes an enum value by creating
  `<Enum>_new` and converting the column with `USING`, and that conversion then fails with
  `operator does not exist`. The test "lets AuctionStatus be recreated the way Prisma does it"
  runs that conversion.

## Accepted limits

- **Clock skew.** End Now sets `endTime` from the API's clock, and the database requires
  `endTime > startTime`, where `startTime` came from whichever instance started the auction. If two
  instances' clocks disagreed by more than the time between the start and End Now, End Now would
  fail with that CHECK, and the auction would stay live, with nothing lost. End Now needs a bid,
  and a bid comes after the start, so the gap is at least that long. With one API instance, both
  times come from the same clock.
- **The ledger is credits only.** `User.ledgerBalance >= 0` and `LedgerEntry.amount > 0` fit
  today's code, which only pays sellers in. A refund that takes back money already paid out would
  need both rules reconsidered first.
