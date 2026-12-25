[![CI](https://github.com/subhanlone/bidvault-backend/actions/workflows/ci.yml/badge.svg)](https://github.com/subhanlone/bidvault-backend/actions/workflows/ci.yml)

# BidVault Backend

Auction platform API. Node.js (ESM) + Express + TypeScript + Prisma/PostgreSQL,
with Redis + BullMQ for auction lifecycle jobs, Socket.IO for live bidding,
Stripe for payment, Resend for transactional email and Cloudinary for images.

Deployed on Railway as two services off this one repo: the API (`npm start`)
and the lifecycle worker (`npm run worker`).

## API

All routes are under `/api/v1`.

### Auth — `/auth`

| Method | Path | Notes |
| --- | --- | --- |
| POST | `/register` | |
| POST | `/verify-email` | body field is `otp` |
| POST | `/resend-verification` | |
| POST | `/login` | |
| POST | `/refresh` | rotating refresh token |
| POST | `/logout` | |
| POST | `/forgot-password` | |
| POST | `/verify-reset-otp` | |
| POST | `/reset-password` | |
| POST | `/change-password` | authenticated |
| GET | `/me` | |
| GET / PATCH | `/me/preferences` | outbid / wins / news email opt-outs |

### Listings — `/listings`

| Method | Path | Role |
| --- | --- | --- |
| POST | `/upload-signature` | seller — signed Cloudinary upload |
| POST | `/` | seller |
| GET | `/mine` | seller |
| GET | `/pending` | admin |
| POST | `/:listingId/approve` | admin — creates the auction |
| POST | `/approve-all` | admin |
| POST | `/:listingId/reject` | admin — `PENDING` listings only |

### Auctions — `/auctions`

| Method | Path | Role |
| --- | --- | --- |
| GET | `/` | public |
| GET | `/:auctionId` | public |
| GET | `/:auctionId/bids` | public |
| GET | `/mine/bids` | buyer |
| POST | `/:auctionId/bids` | buyer |

Reserve prices are never serialised. The DTO exposes `reserveMet`
(`true` / `false` / `null` for no reserve) and nothing else about the floor.

### Watchlist — `/watchlist`

`GET /` · `POST /:auctionId` · `DELETE /:auctionId`

### Payments — `/payments`

| Method | Path | Notes |
| --- | --- | --- |
| GET | `/my-wins` | buyer |
| GET | `/seller-stats` | seller |
| POST | `/create-intent` | Stripe PaymentIntent |
| POST | `/webhook` | Stripe — needs the raw body, mounted before `express.json` |

PKR is a zero-decimal currency, so amounts are **not** multiplied by 100.

### Notifications — `/notifications`

`GET /` · `POST /:notificationId/read` · `POST /read-all`

### Reviews — `/reviews`

`POST /` · `GET /seller/:sellerId`

### Settings — `/settings`

`GET /public` (unauthenticated) · `GET /` and `PUT /` (admin).
Backed by the `PlatformSetting` table with a 10s cache. Controls the minimum
listing price, maximum bid increment, review timeout, support email,
whether activity emails send, and maintenance mode.

### Platform — no prefix

- `GET /health` — liveness only; it does not check the database or Redis.
- `GET /stats` — public counters. Revenue counts `COMPLETED` transactions
  only, because a transaction row exists from the moment an auction closes,
  whether or not the winner ever pays.

## Background jobs

One BullMQ queue drives auction closure:

- `auction:end` — closes the auction, picks the winner, decides
  `reserveMet`, writes the transaction and fires notifications, all inside a
  single Prisma transaction with `SELECT … FOR UPDATE` on the auction row.
  If a reserve was set and not met the auction closes unsold: no transaction,
  no winner, both parties told why.
- A reconciliation sweep catches auctions whose job was lost.

`QUEUE_PREFIX` namespaces the queue. Development and production currently
share one Redis instance, so this variable is the only thing stopping a local
worker from consuming production jobs — set it before running the worker.

## Socket.IO

Authenticated through `io.use`. Clients join a room by emitting
`auction:subscribe` with the auction id **as a bare string**, not an object — the handler
rejects anything else, and the server verifies the auction exists before joining. Leave with
`auction:unsubscribe`.

The broadcast is `bid:placed`, payload `{ auctionId, bid: { bidId, amount, buyerId,
buyerName, timestamp } }` — the bid is nested, not at the top level.

## Local setup

1. `cp .env.example .env` and fill it in.
2. `npm install`
3. Start PostgreSQL and Redis.
4. `npm run prisma:generate`
5. `npx prisma migrate deploy` — applies the migrations, including the CHECK
   constraints that `prisma db push` cannot create (see [MIGRATIONS.md](./MIGRATIONS.md)).
   Do **not** run `prisma migrate dev` against Railway; it is interactive and fails there.
6. `npm run prisma:seed` (optional)
7. `npm run dev` — API on `http://localhost:4000`
8. `npm run dev:worker` — lifecycle worker

Production migrations apply on their own: `npm start` runs
`prisma migrate deploy` before booting, so a migration that fails keeps the API
down. Read [MIGRATIONS.md](./MIGRATIONS.md) before writing one.

## Seller KYC

Sellers verify their identity (CNIC photos and number, payout bank account) before they can list;
an admin reviews each submission. Three environment variables, required (the app refuses to boot
without them; see `.env.example` for how to make a key):

- `KYC_ENCRYPTION_KEY`: 32 random bytes, base64. Encrypts CNIC numbers and IBANs (AES-256-GCM).
- `KYC_FINGERPRINT_KEY`: 32 random bytes, base64, different from the first. Makes the keyed
  fingerprint behind the one-CNIC-one-account rule.
- `KYC_ENV`: `production`, `development` or `test`. Picks the Cloudinary folder,
  `bidvault/kyc/<KYC_ENV>/`, which the daily orphan sweep lists and deletes from. Only the
  production API and worker ever have `production`.

The API and the worker need the same two keys. The worker runs the daily KYC sweep: records of an
ended account are purged five years later, and photos no submission points at are deleted after
24 hours. See [MIGRATIONS.md](./MIGRATIONS.md) for the constraints Prisma cannot see.

## Safepay: bidder deposits and paying for a won sale

A bidder pays a deposit on Safepay's page before the first bid on an auction. Off by default: with no
`SAFEPAY_*` variables, new auctions need no deposit. The API and the worker need the same values;
`.env.example` lists them. Setting only some of them stops the app at boot.

- **Do not switch it on before the website can take a deposit:** until its deposit screens are deployed, an
  auction that needs one cannot be bid on.
- The winner's deposit counts toward the price. Every other one goes back when the auction ends, by the
  worker's sweep; one it cannot send back in about 12 hours waits for an admin (`GET /admin/deposit-returns`).
  A refunded sale that was paid on Safepay goes back the same way.
- A winner who does not pay in time loses it: 90% to the seller's earnings, 10% to BidVault.
- The amount is copied onto the auction when it is created, so turning this on or off never changes a
  running auction.
- The winner pays the rest of the price on Safepay's page too (`POST /payments/{id}/checkout`). An unpaid sale is
  not voided while its buyer may still be paying there, and the deposit goes back if Safepay never let them pay.
- Safepay cannot call `localhost`, so locally a payment is noticed when the bidder returns to the page, or
  by the worker's sweep within a minute.

## Notes

- Prices are integer PKR throughout.
- OTP and reset codes come back in the API response outside production, for
  local testing.
- Access + refresh tokens with refresh rotation.
- Seed accounts are defined in `prisma/seed.ts`. Their credentials are not
  listed here on purpose — this repository is public.
