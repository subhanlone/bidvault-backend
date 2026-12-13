import type { Request, Response } from 'express';
import { ipKeyGenerator, MemoryStore, rateLimit, type Store } from 'express-rate-limit';
import { RedisStore, type RedisReply } from 'rate-limit-redis';
import { env } from '../config/env.js';
import { getRateLimitRedis } from '../infra/redis.js';
import { verifyAccessToken } from '../utils/jwt.js';

const MINUTE = 60_000;
const HOUR = 60 * MINUTE;

/**
 * Every store handed to a limiter, so the suite can clear them between tests.
 *
 * Limiter state is process-global and deliberately outlives a request, which means it also
 * outlives a test. Without a way to clear it, whether a test passes depends on how many
 * requests the tests before it happened to make — `resend-verification` returning 429 because
 * three earlier cases had already spent the per-address budget is exactly that failure, and it
 * is indistinguishable from a real regression until you go looking.
 */
const stores: Store[] = [];

/**
 * Clears every limiter's counters. Test-only; see tests/helpers/world.ts.
 *
 * Sequential rather than Promise.all because `resetAll` is optional and may return void — the
 * aggregate would be handed a mix of promises and undefined, which is exactly what
 * `await-thenable` objects to and is not worth the parallelism on a handful of in-memory maps.
 */
export async function resetRateLimits(): Promise<void> {
  for (const store of stores) await store.resetAll?.();
}

function storeFor(name: string): Store {
  // The store is always constructed here rather than left to rateLimit()'s own default,
  // because the middleware it returns does not expose the store it chose — and without a
  // reference there is nothing for resetRateLimits() to clear.
  //
  // Tests get a process-local MemoryStore. Production uses Redis so limits hold across API
  // replicas; development also uses Redis so local behaviour matches the deployment rather
  // than quietly diverging from it.
  if (env.NODE_ENV === 'test') return new MemoryStore();

  const client = getRateLimitRedis();
  return new RedisStore({
    prefix: `bidvault:rate-limit:${env.NODE_ENV}:${name}:`,
    sendCommand: (command: string, ...args: string[]) =>
      client.call(command, ...args) as Promise<RedisReply>,
  });
}

function keyByIp(req: Request): string {
  return ipKeyGenerator(req.ip ?? req.socket.remoteAddress ?? 'unknown');
}

function keyByEmail(req: Request): string {
  // Runs before validateBody (rate limiting must apply even to a malformed request), so the
  // body is genuinely unknown here -- narrowed by hand rather than trusting Express's `any`.
  const body: unknown = req.body;
  const email =
    body && typeof body === 'object' && 'email' in body && typeof body.email === 'string'
      ? body.email.trim().toLowerCase()
      : 'invalid';
  return email;
}

function tooMany(res: Response, message: string): void {
  res.status(429).json({ success: false, error: message });
}

function makeLimiter(params: {
  name: string;
  windowMs: number;
  limit: number;
  keyGenerator?: (req: Request) => string;
  message: string;
  skip?: (req: Request) => boolean;
  skipSuccessfulRequests?: boolean;
}) {
  const store = storeFor(params.name);
  stores.push(store);

  return rateLimit({
    windowMs: params.windowMs,
    limit: params.limit,
    standardHeaders: 'draft-8',
    legacyHeaders: false,
    keyGenerator: params.keyGenerator,
    handler: (_req, res) => tooMany(res, params.message),
    ...(params.skip && { skip: params.skip }),
    ...(params.skipSuccessfulRequests && { skipSuccessfulRequests: true }),
    // A Redis outage must not turn the limiter into a platform outage. This is only true
    // because getRateLimitRedis() rejects on an outage rather than queueing — see the note
    // in infra/redis.ts. The global and route-specific controls fail open; the OTP attempt
    // counters, which are the control that actually bounds the OTP keyspace, are in SQL and
    // are unaffected.
    passOnStoreError: true,
    store,
  });
}

/**
 * True when the request carries an access token that verifies. The public browse routes never check
 * a token themselves, so the mere presence of an Authorization header proves nothing: anyone could
 * send one to skip a limit meant for anonymous callers.
 */
function hasValidAccessToken(req: Request): boolean {
  const header = req.headers.authorization;
  if (!header?.startsWith('Bearer ')) return false;
  try {
    verifyAccessToken(header.slice('Bearer '.length));
    return true;
  } catch {
    return false;
  }
}

/** The reads that cost the database a scan: a word search over the auctions, and the facet counts. */
function isExpensiveRead(req: Request): boolean {
  if (req.path === '/facets') return true;
  const search = req.query.search;
  return typeof search === 'string' && search.trim() !== '';
}

/**
 * G6 (guest browsing, decision I): anonymous callers get 60 expensive reads a minute per IP, search
 * and facets together. Mounted on GET /auctions and GET /auctions/facets only. Opening an auction and
 * the plain list are left to the global limit: a mobile carrier puts many real people behind one IP,
 * and those reads are cheap. A signed-in person is not counted.
 */
export const anonymousSearchRateLimit = makeLimiter({
  name: 'anonymous-search',
  windowMs: MINUTE,
  limit: 60,
  keyGenerator: keyByIp,
  skip: (req) => !isExpensiveRead(req) || hasValidAccessToken(req),
  message: 'Too many searches. Please try again shortly.',
});

export const globalRateLimit = makeLimiter({
  name: 'global',
  windowMs: MINUTE,
  limit: 300,
  keyGenerator: keyByIp,
  message: 'Too many requests. Please try again shortly.',
});

// Both login limiters count only FAILED attempts.
//
// What they exist to bound is guessing, and a successful sign-in is not a guess. Counting
// successes made the IP limiter an availability bug waiting for a busy network: everyone behind
// one office NAT or a mobile carrier's CGNAT shares a key, so the eleventh person to sign in
// correctly within fifteen minutes was locked out along with everyone after them, with nothing
// in the logs naming the cause. Pakistan's mobile networks are heavily CGNAT'd, so that is the
// normal case here, not the edge one. The per-address limiter is skipped for the same reason at
// smaller scale -- a person with several devices should not lock their own account by using it.
//
// This is deliberately NOT applied to the auth-email limiters below. Those endpoints answer 200
// whether or not the address exists, because telling the difference is the enumeration leak they
// were built to close, so "successful" there means every request and skipping them would leave
// no limit at all.
export const loginIpRateLimit = makeLimiter({
  name: 'login-ip',
  windowMs: 15 * MINUTE,
  limit: 10,
  keyGenerator: keyByIp,
  message: 'Too many login attempts. Please try again later.',
  skipSuccessfulRequests: true,
});

export const loginEmailRateLimit = makeLimiter({
  name: 'login-email',
  windowMs: 15 * MINUTE,
  limit: 10,
  keyGenerator: keyByEmail,
  message: 'Too many login attempts. Please try again later.',
  skipSuccessfulRequests: true,
});

// Shared by forgot-password and resend-verification, so alternating endpoints does not
// double the allowance.
export const authEmailIpRateLimit = makeLimiter({
  name: 'auth-email-ip',
  windowMs: HOUR,
  limit: 10,
  keyGenerator: keyByIp,
  message: 'Too many email requests. Please try again later.',
});

export const authEmailAddressRateLimit = makeLimiter({
  name: 'auth-email-address',
  windowMs: HOUR,
  limit: 3,
  keyGenerator: keyByEmail,
  message: 'Too many email requests. Please try again later.',
});

export const uploadSignatureRateLimit = makeLimiter({
  name: 'upload-signature-user',
  windowMs: HOUR,
  limit: 10,
  keyGenerator: (req) => req.auth?.userId ?? keyByIp(req),
  message: 'Too many upload requests. Please try again later.',
});

/**
 * Seller KYC: signatures for the two CNIC photos. Its own counter, not the listings' 10 an hour,
 * so a seller who has just listed heavily can still verify; 20 leaves room for retakes.
 */
export const kycUploadSignatureRateLimit = makeLimiter({
  name: 'kyc-upload-signature-user',
  windowMs: HOUR,
  limit: 20,
  keyGenerator: (req) => req.auth?.userId ?? keyByIp(req),
  message: 'Too many photo uploads. Please try again later.',
});

/**
 * Seller KYC: submissions. Five a day per account. Without a limit, `cnic-in-use` would tell
 * anyone with a seller account, as often as they liked, whether a CNIC is registered here. Mounted
 * after body validation, so a request refused as invalid (400) does not count.
 */
export const kycSubmitRateLimit = makeLimiter({
  name: 'kyc-submit-user',
  windowMs: 24 * HOUR,
  limit: 5,
  keyGenerator: (req) => req.auth?.userId ?? keyByIp(req),
  message: 'Too many verification attempts today. Please try again tomorrow.',
});
