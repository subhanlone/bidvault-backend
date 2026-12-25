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

A connection opened before a column's type changed can also fail to read that table until its process
restarts (`cached plan must not change result type`). `20261228120000_sale_payments` does this to
`SafepayPayment`: until the old API and worker are replaced, starting or settling a deposit and the
return sweep can fail. The sweeps repeat, so no money is lost, but check that the worker restarted.

**Contract steps still to do.** None open. When an expand step leaves one, list it here (what
was expanded, what is left, and when it can go), and remove the entry in the PR that does it.

The last one, for the record: `AuctionTransaction.previousWinnerIds` (DB concepts review F2) moved
to `TransactionPreviousWinner` in three deploys. `20261207120000` added the table and wrote both.
`20261207130000` stopped using the array (`@ignore`) and copied again. `20261207140000` dropped it.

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

### Seller KYC (20261208120000_seller_kyc)

Prisma cannot declare an exclusion constraint or a partial unique index either, so these are
hand-written in that migration, and `prisma migrate diff` (the CI drift gate) never sees them.
`tests/kyc-schema.test.ts` is what notices one missing or changed:

- **`btree_gist`**, the extension the exclusion constraint needs (it compares the fingerprint with
  `=` and the user with `<>`, which a plain unique index cannot say, using GiST). The datasource
  lists it, so Prisma writes the `CREATE EXTENSION`. A database must have it available: on a new
  host, check that `SELECT name FROM pg_available_extensions WHERE name = 'btree_gist';` returns one
  row before deploying.
- **`SellerVerification_cnic_one_holder`**, an exclusion constraint: one CNIC fingerprint may be held
  by one account at a time, while its row is PENDING, APPROVED or REVERIFY_REQUIRED.
- **Four partial unique indexes**: at most one PENDING and at most one APPROVED row per user, on
  `SellerVerification` and on `SellerBankAccount`. They are checked per statement, not at commit, so
  every approval moves the old row out of APPROVED (to SUPERSEDED or REPLACED) before the new one
  moves in.
- **An index condition compares the enum with an enum literal**, `"status" = 'PENDING'`, not
  `"status"::text`: PostgreSQL refuses `::text` there (42P17, functions in an index predicate must be
  IMMUTABLE). This is the opposite of the CHECK rule above, and it has a cost: the conditions are
  typed as the enum.
- **So changing a `KycStatus` or `BankAccountStatus` value is a by-hand migration.** Prisma recreates
  an enum as `<Enum>_new` and converts the column with `USING`, which fails while an index or the
  constraint names the old type. Drop the exclusion constraint and the partial indexes first, change
  the enum, then create them again with the same names and conditions.
- **`20261213120000_kyc_purge_personal_fields`** makes `SellerVerification.cnicLast4`,
  `SellerBankAccount.accountTitle` and `SellerBankAccount.ibanLast4` nullable, so the five-year purge
  can clear them along with the numbers, photos, notes and fingerprint, keeping only status, reasons
  and dates (spec 6.8). On a live row they are always set; only a purged row has them null.

### Bidder deposit (20261224120000_bidder_deposit)

- **`SafepayPayment_one_open_per_deposit`**, a partial unique index: at most one OPEN payment per
  deposit, so two clicks on "Pay" cannot leave two payable checkouts. Hand-written and invisible to
  the drift gate, like the ones above; `tests/db-integrity-constraints.test.ts` notices it missing.
  Its condition names `SafepayPaymentStatus`, so changing a value of that enum is a by-hand migration
  too: drop the index, change the enum, create it again.

### Deposit outcomes (20261226120000_deposit_outcomes)

- **`AuctionTransaction_depositApplied_check`** compares two columns, `depositApplied` and
  `finalAmount`. A second-chance offer re-targets a sale at a lower bid, so it must set
  `depositApplied` to 0 in the same UPDATE.

### Sale payments (20261228120000_sale_payments)

- **`SafepayPayment_owner_check`**: a payment belongs to a deposit, or to a sale together with its payer,
  never both. The payer is stored because a second-chance offer gives the same sale row to another buyer.
- **`SafepayPayment_one_open_per_sale_payer`**, a partial unique index: at most one OPEN payment per sale
  and payer. Like the deposit's, its condition names `SafepayPaymentStatus`, so changing a value of that
  enum means dropping and recreating both.

## Accepted limits

- **Clock skew.** End Now sets `endTime` from the API's clock, and the database requires
  `endTime > startTime`, where `startTime` came from whichever instance started the auction. If two
  instances' clocks disagreed by more than the time between the start and End Now, End Now would
  fail with that CHECK, and the auction would stay live, with nothing lost. End Now needs a bid,
  and a bid comes after the start, so the gap is at least that long. With one API instance, both
  times come from the same clock.
- **The ledger is credits only.** `User.ledgerBalance >= 0` and `LedgerEntry.amount > 0` fit
  today's code, which pays sellers in and never out. A kept deposit can be taken back
  (`LedgerEntry.reversedAt`), which is safe because that credit is still in the balance. Paying
  balances out would need both rules reconsidered first.
