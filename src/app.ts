import { timingSafeEqual } from 'node:crypto';
import express from 'express';
import cors from 'cors';
import helmet from 'helmet';
import morgan from 'morgan';
import authRoutes from './modules/auth/auth.routes.js';
import auctionRoutes from './modules/auctions/auctions.routes.js';
import listingRoutes from './modules/listings/listings.routes.js';
import watchlistRoutes from './modules/watchlist/watchlist.routes.js';
import paymentRoutes from './modules/payments/payments.routes.js';
import adminRoutes from './modules/admin/admin.routes.js';
import notificationRoutes from './modules/notifications/notifications.routes.js';
import reviewRoutes from './modules/reviews/reviews.routes.js';
import settingsRoutes from './modules/settings/settings.routes.js';
import sellerItemsRoutes from './modules/seller-items/seller-items.routes.js';
import sellerRoutes from './modules/seller/seller.routes.js';
import sellerKycRoutes from './modules/seller/kyc.routes.js';
import adminKycRoutes from './modules/admin/kyc-admin.routes.js';
import sellersRoutes from './modules/sellers/sellers.routes.js';
import { adminReportRoutes, reportRoutes } from './modules/reports/reports.routes.js';
import aiRoutes from './modules/ai/ai.routes.js';
import { env, clientOrigins } from './config/env.js';
import { maintenanceGuard } from './middleware/maintenance.js';
import { errorHandler, notFound } from './middleware/error-handler.js';
import { contractMount, responseContract, violationCount } from './middleware/response-contract.js';
import { ok, fail } from './utils/response.js';
import { asyncHandler } from './utils/async-handler.js';
import { prisma } from './db/prisma.js';
import { REVENUE_STATUSES } from './services/fulfillment.service.js';
import { probeDatabase, probeRedis, getWorkerHeartbeatAgeSeconds } from './services/health.service.js';
import { document } from './openapi/document.js';
import { AppError } from './errors/app-error.js';
import { globalRateLimit } from './middleware/rate-limit.js';
import { noStore } from './middleware/no-store.js';

/**
 * Every module router, paired with the prefix it mounts under.
 *
 * Exported so scripts/verify-routes.ts can build the served-route list from this explicit
 * mapping plus each router's own flat `.stack` (still a literal `route.path` per route in
 * Express 5) instead of reverse-engineering the mount prefix from the router layer's own
 * internals. Express 5's path-to-regexp v8 rewrite replaced the old layer.regexp (a real
 * RegExp whose source could be parsed back into a literal prefix) with an opaque compiled
 * matcher function that exposes no string form at all — there is no longer anything to parse.
 * The prefix was always known statically here; this just stops asking the router to hand back
 * information it no longer carries.
 */
export const routeMounts: Array<[string, express.Router]> = [
  ['/api/v1/auth', authRoutes],
  ['/api/v1/auctions', auctionRoutes],
  // G5: POST /auctions/{auctionId}/report, beside the auctions router rather than inside it.
  ['/api/v1/auctions', reportRoutes],
  ['/api/v1/listings', listingRoutes],
  ['/api/v1/watchlist', watchlistRoutes],
  ['/api/v1/payments', paymentRoutes],
  ['/api/v1/admin/reports', adminReportRoutes],
  ['/api/v1/admin', adminRoutes],
  // Seller KYC, the admin's side: /admin/seller-verifications*.
  ['/api/v1/admin', adminKycRoutes],
  ['/api/v1/notifications', notificationRoutes],
  ['/api/v1/reviews', reviewRoutes],
  ['/api/v1/settings', settingsRoutes],
  ['/api/v1/seller/items', sellerItemsRoutes],
  ['/api/v1/seller', sellerRoutes],
  // Seller KYC: /seller/kyc*, beside the seller router rather than inside it.
  ['/api/v1/seller', sellerKycRoutes],
  ['/api/v1/sellers', sellersRoutes],
  ['/api/v1/ai', aiRoutes],
];

export function createApp() {
  const app = express();

  // Railway terminates TLS at its edge and forwards over an internal hop, so without this
  // `req.ip` is the proxy's address and X-Forwarded-For is ignored. Everything that records
  // or keys off a client address is then wrong: RefreshToken.ipAddress stores the same few
  // infrastructure IPs for every session, and any IP-based rate limit would bucket the whole
  // world under one key — express-rate-limit v7 refuses to start when it detects that.
  //
  // The hop count comes from the environment (see config/env.ts): 0 locally, and whatever the
  // deployed topology actually is in production. It is deliberately not hardcoded, because
  // the correct number can only be measured against a running deployment.
  app.set('trust proxy', env.TRUST_PROXY_HOPS);

  // TEMPORARY measurement aid for TRUST_PROXY_HOPS — remove once the number is settled. Only
  // mounted when IP_DEBUG_TOKEN is set, and it sits above the rate limiter and maintenance
  // guard on purpose so neither can interfere with what it reports. It reports the *raw*
  // headers and socket peer, which do not depend on the current TRUST_PROXY_HOPS value; `ip`
  // and `ips` show what Express derives from that value, for the after-the-change check.
  if (env.IP_DEBUG_TOKEN) {
    const expected = Buffer.from(env.IP_DEBUG_TOKEN);
    app.get('/__ip-debug', (req, res) => {
      const supplied = Buffer.from(req.get('x-debug-token') ?? '');
      if (supplied.length !== expected.length || !timingSafeEqual(supplied, expected)) {
        res.status(404).end();
        return;
      }
      res.set('Cache-Control', 'no-store').json({
        trustProxyHops: env.TRUST_PROXY_HOPS,
        remoteAddress: req.socket.remoteAddress,
        xForwardedFor: req.get('x-forwarded-for'),
        xRealIp: req.get('x-real-ip'),
        cfConnectingIp: req.get('cf-connecting-ip'),
        xRailwayEdge: req.get('x-railway-edge'),
        ip: req.ip,
        ips: req.ips,
      });
    });
  }

  // First thing on the API, so even a refused origin, a 429 or a 404 is marked no-store. See the file.
  app.use('/api/v1', noStore);

  app.use(
    cors({
      origin: (origin, callback) => {
        if (!origin || clientOrigins.includes(origin)) callback(null, true);
        else callback(new AppError(403, 'Origin not allowed.'));
      },
      credentials: true,
    }),
  );
  app.use(helmet());
  app.use(globalRateLimit);
  // Safepay signs the exact bytes, so this one path keeps them; express.json then leaves it alone.
  app.use('/api/v1/payments/webhooks/safepay', express.raw({ type: '*/*', limit: '100kb' }));
  app.use(express.json({ limit: '1mb' }));
  // Silent under test: the conformance suite makes a few hundred requests and the access
  // log buries the actual assertion output, in CI especially.
  if (env.NODE_ENV !== 'test') app.use(morgan('dev'));
  // Wraps res.json for everything below, so each response is checked against the schema
  // openapi.json publishes for it. Must sit above the routes to intercept their handlers.
  app.use(responseContract());
  app.use(asyncHandler(maintenanceGuard));

  // Liveness, with dependency state reported rather than enforced.
  //
  // This deliberately still answers 200 when Postgres or Redis is down. Railway uses this
  // path to decide whether to restart the service, and Redis is a shared instance that has
  // been observed flapping (repeated ETIMEDOUT/ECONNRESET from some networks). Returning 503
  // on a Redis blip would cycle a backend that is otherwise serving fine — and the system
  // already tolerates brief Redis loss by design: listing approval swallows scheduling
  // errors and reconcileOverdueAuctions catches up afterwards.
  //
  // So: the status code answers "is this process alive", the body answers "and how are its
  // dependencies". A caller that needs readiness reads `dependencies`.
  app.get('/api/v1/health', asyncHandler(async (req, res) => {
    // Set by server.ts's shutdown handler the moment SIGTERM/SIGINT arrives. Distinct from
    // the dependency-down case just above: that is "alive but degraded, do not restart me",
    // this is "about to stop accepting work, stop sending me new traffic" (BV-052).
    if (req.app.get('shuttingDown')) {
      fail(res, 'Shutting down.', 503);
      return;
    }
    const [database, redis, workerHeartbeatAgeSeconds] = await Promise.all([
      probeDatabase(),
      probeRedis(),
      getWorkerHeartbeatAgeSeconds(),
    ]);
    ok(res, {
      status: 'ok',
      service: 'bidvault-backend',
      version: document.info.version,
      commit: env.RAILWAY_GIT_COMMIT_SHA?.slice(0, 7) ?? 'local',
      dependencies: { database, redis },
      contractViolations: violationCount(),
      workerHeartbeatAgeSeconds,
    });
  }));

  app.get('/api/v1/stats', asyncHandler(async (_req, res) => {
    const [userCount, activeAuctionCount, txSum, listingCount, completedSalesCount] =
      await Promise.all([
        prisma.user.count(),
        prisma.auction.count({ where: { status: 'ACTIVE' } }),
        // A paid status, not just COMPLETED (BV-047 split payment from fulfilment) — a
        // transaction row exists from the moment an auction closes, long before (and whether
        // or not) the winner actually pays, so PENDING/FAILED/VOIDED still don't count, and
        // REFUNDED is excluded because the money went back.
        prisma.auctionTransaction.aggregate({
          where: { status: { in: REVENUE_STATUSES } },
          _sum: { finalAmount: true },
        }),
        // Feeds the public stat panels. They previously padded themselves out with
        // invented figures ("4.9/5 satisfaction", "99% satisfaction", "99.9% uptime")
        // that nothing measured; these are real counts so every tile traces to a query.
        //
        // A1, Phase 6: was `status: 'APPROVED'` alone, which counts a listing as live
        // inventory forever, including one whose auction sold and closed weeks ago — the
        // number only ever grew. Scoped to the join so this reports what's actually
        // biddable right now, which is also the more honest homepage claim for a live
        // marketplace ("X items up for auction now" rather than an ever-growing total).
        prisma.listing.count({ where: { status: 'APPROVED', auction: { status: 'ACTIVE' } } }),
        prisma.auctionTransaction.count({ where: { status: { in: REVENUE_STATUSES } } }),
      ]);
    ok(res, {
      userCount,
      activeAuctionCount,
      transactionTotal: txSum._sum.finalAmount ?? 0,
      listingCount,
      completedSalesCount,
    });
  }));

  // contractMount keeps each router's prefix for the response contract (see response-contract.ts).
  for (const [prefix, router] of routeMounts) app.use(prefix, contractMount, router);

  app.use(notFound);
  app.use(errorHandler);

  return app;
}
