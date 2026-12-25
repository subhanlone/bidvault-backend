import { safepayConfig } from './safepay.js';

/**
 * The bidder deposit's numbers, decided by the user (design doc 2026-12-23, sections 3 and 9). They
 * are copied onto each auction when it is created, so changing them never touches a running one.
 */

/** Of a forfeited deposit, what BidVault keeps; the seller gets the rest. */
export const FORFEIT_PLATFORM_PERCENT = 10;

/** Up to and including `max`, the deposit is `deposit`. Above the last row it is 10%. */
const SLABS = [
  { max: 10_000, deposit: 1_000 },
  { max: 50_000, deposit: 5_000 },
  { max: 200_000, deposit: 20_000 },
] as const;

/** The most a deposit can be, about PKR 21 million: what SafepayPayment.amountPaisa held as a 4-byte integer. */
const MAX_DEPOSIT = Math.floor(2_147_483_647 / 100);

/** What a bidder pays before the first bid, or null when the item is too cheap for any deposit. */
export function depositFor(startPrice: number): number | null {
  const bySlab = SLABS.find((s) => startPrice <= s.max)?.deposit ?? Math.floor(startPrice / 10);
  const deposit = Math.min(bySlab, Math.floor(startPrice / 2), MAX_DEPOSIT);
  return deposit > 0 ? deposit : null;
}

/** The two shares always add up to the deposit. */
export function splitForfeit(deposit: number, platformPercent: number): { platformShare: number; sellerShare: number } {
  const platformShare = Math.round((deposit * platformPercent) / 100);
  return { platformShare, sellerShare: deposit - platformShare };
}

/** The deposit columns of a new auction: both null while Safepay is not configured. */
export function depositSnapshot(startPrice: number): { depositAmount: number | null; forfeitPlatformPercent: number | null } {
  const depositAmount = safepayConfig() ? depositFor(startPrice) : null;
  return { depositAmount, forfeitPlatformPercent: depositAmount === null ? null : FORFEIT_PLATFORM_PERCENT };
}
