import { prisma } from '../db/prisma.js';
import {
  SETTINGS_INVALIDATE_CHANNEL,
  getSettingsPublishRedis,
  getSettingsSubscribeRedis,
} from '../infra/redis.js';

const SINGLETON_ID = 'singleton';
const TTL_MS = 10_000;

export interface PlatformSettingsData {
  emailNotifsEnabled: boolean;
  maintenanceMode: boolean;
  maxBidIncrement: number;
  minListingPrice: number;
  reviewTimeoutHours: number;
  // A3, Phase 6: how long a winner has to pay before the worker's sweep auto-voids the sale.
  paymentDeadlineHours: number;
  // C6, Phase 7: how long a buyer may edit or delete their own review.
  reviewEditWindowHours: number;
  // FR-02: how long a seller has, from payment, to mark the item shipped.
  shipByHours: number;
  // B5 PR 3a: a new seller's monthly limit, and the completed sales that lift it.
  newSellerMonthlyItems: number;
  newSellerMonthlyValue: number;
  sellerGraduationSales: number;
  // Agentic AI: converts eBay's USD bids into PKR.
  usdToPkrRate: number;
  supportEmail: string;
}

// Mirrors prisma/schema.prisma's @default values for PlatformSetting. Returned in place of the
// singleton row when it doesn't exist yet, so a read never needs to write one into existence
// (BV-025). prisma/seed.ts creates the real row; this is only the in-memory fallback.
const DEFAULTS: PlatformSettingsData = {
  emailNotifsEnabled: true,
  maintenanceMode: false,
  maxBidIncrement: 500_000,
  minListingPrice: 1_000,
  reviewTimeoutHours: 48,
  paymentDeadlineHours: 48,
  reviewEditWindowHours: 72,
  shipByHours: 72,
  newSellerMonthlyItems: 10,
  newSellerMonthlyValue: 150_000,
  sellerGraduationSales: 3,
  usdToPkrRate: 280,
  supportEmail: 'support@bidvault.tech',
};

let cache: { data: PlatformSettingsData; at: number } | null = null;

// Single-flight guard: without it, every request that misses the cache at the same moment (the
// thundering-herd case the TTL creates every 10s under load) issues its own query against the
// same row. Storing the in-flight promise, not just the eventual value, lets concurrent misses
// share one query instead of serialising on the database.
let inflight: Promise<PlatformSettingsData> | null = null;

type SettingRow = {
  emailNotifsEnabled: boolean;
  maintenanceMode: boolean;
  maxBidIncrement: number;
  minListingPrice: number;
  reviewTimeoutHours: number;
  paymentDeadlineHours: number;
  reviewEditWindowHours: number;
  shipByHours: number;
  newSellerMonthlyItems: number;
  newSellerMonthlyValue: number;
  sellerGraduationSales: number;
  usdToPkrRate: number;
  supportEmail: string;
};

function toData(row: SettingRow): PlatformSettingsData {
  return {
    emailNotifsEnabled: row.emailNotifsEnabled,
    maintenanceMode: row.maintenanceMode,
    maxBidIncrement: row.maxBidIncrement,
    minListingPrice: row.minListingPrice,
    reviewTimeoutHours: row.reviewTimeoutHours,
    paymentDeadlineHours: row.paymentDeadlineHours,
    reviewEditWindowHours: row.reviewEditWindowHours,
    shipByHours: row.shipByHours,
    newSellerMonthlyItems: row.newSellerMonthlyItems,
    newSellerMonthlyValue: row.newSellerMonthlyValue,
    sellerGraduationSales: row.sellerGraduationSales,
    usdToPkrRate: row.usdToPkrRate,
    supportEmail: row.supportEmail,
  };
}

async function fetchSettings(): Promise<PlatformSettingsData> {
  const row = await prisma.platformSetting.findUnique({ where: { id: SINGLETON_ID } });
  return row ? toData(row) : DEFAULTS;
}

/**
 * The moment a sale that starts waiting for payment at `from` runs out of time. Lives here, not in
 * auction-control.service, so close-auction.ts can use it without importing the queue module.
 */
export function paymentDueAtFrom(from: Date, paymentDeadlineHours: number): Date {
  return new Date(from.getTime() + paymentDeadlineHours * 60 * 60 * 1000);
}

/**
 * When a waiting sale runs out of time. A sale carries its own due date (`paymentDueAt`: set when it is
 * created and again by every second-chance offer). One created before that column existed has none, and
 * is measured the way every sale used to be: from `createdAt`, with today's paymentDeadlineHours.
 */
export function salePaymentDueAt(sale: { paymentDueAt: Date | null; createdAt: Date }, paymentDeadlineHours: number): Date {
  return sale.paymentDueAt ?? paymentDueAtFrom(sale.createdAt, paymentDeadlineHours);
}

/** FR-02: the moment a sale paid at `paidAt` must have been marked shipped. */
export function shipByAtFrom(paidAt: Date, shipByHours: number): Date {
  return new Date(paidAt.getTime() + shipByHours * 60 * 60 * 1000);
}

/** Reads the singleton settings row, falling back to defaults if it doesn't exist yet. Cached for TTL_MS. */
export async function getPlatformSettings(): Promise<PlatformSettingsData> {
  if (cache && Date.now() - cache.at < TTL_MS) return cache.data;
  if (inflight) return inflight;

  inflight = fetchSettings()
    .then((data) => {
      cache = { data, at: Date.now() };
      return data;
    })
    .finally(() => {
      inflight = null;
    });
  return inflight;
}

export async function updatePlatformSettings(
  patch: Partial<PlatformSettingsData>,
): Promise<PlatformSettingsData> {
  const row = await prisma.platformSetting.upsert({
    where: { id: SINGLETON_ID },
    update: patch,
    create: { id: SINGLETON_ID, ...patch },
  });
  const data = toData(row);
  cache = { data, at: Date.now() };
  // Tell every other process to drop its stale copy instead of waiting out the TTL. Fire-and-
  // forget: a settings write must not hang the admin's request because Redis is briefly down.
  void getSettingsPublishRedis()
    .publish(SETTINGS_INVALIDATE_CHANNEL, '1')
    .catch((err: unknown) => console.error('[settings] invalidation publish failed', err));
  return data;
}

export function invalidateSettingsCache(): void {
  cache = null;
}

let subscribed = false;

/**
 * Starts listening for other processes' settings writes. Call once at process startup
 * (server.ts, the lifecycle worker) — never from createApp()/app.ts, which is constructed
 * fresh in every test file and would otherwise open a real Redis subscriber per test run.
 *
 * Returns a promise so a test can await the subscription actually being live before it
 * publishes — a PUBLISH issued before SUBSCRIBE completes is simply never delivered, since
 * Redis pub/sub has no backlog. Production call sites fire this without awaiting it; nothing
 * there depends on the subscription being ready by any particular moment.
 */
export function subscribeToSettingsInvalidation(): Promise<void> {
  if (subscribed) return Promise.resolve();
  subscribed = true;

  const subscriber = getSettingsSubscribeRedis();
  subscriber.on('message', (channel: string) => {
    if (channel === SETTINGS_INVALIDATE_CHANNEL) invalidateSettingsCache();
  });
  return subscriber
    .subscribe(SETTINGS_INVALIDATE_CHANNEL)
    .then(() => undefined)
    .catch((err: unknown) => console.error('[settings] invalidation subscribe failed', err));
}
