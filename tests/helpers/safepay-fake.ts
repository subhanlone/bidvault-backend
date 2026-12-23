import { vi } from 'vitest';
import type { TrackerView } from '../../src/services/safepay.service.js';

/**
 * Stands in for services/safepay.service.ts, the one module that talks to Safepay. A test sets what
 * Safepay would say about each tracker in `trackers`; a tracker nobody set is OPEN for PKR 5,000.
 *
 *   vi.mock('../src/services/safepay.service.js', async (original) => (await import('./helpers/safepay-fake.js')).fakeSafepay(original));
 */
export const trackers = new Map<string, Partial<TrackerView>>();

let created = 0;
export const createTracker = vi.fn((_input: { amountPkr: number; depositId: string }) => Promise.resolve(`track_made_${++created}`));
export const createCheckoutUrl = vi.fn((input: { tracker: string; returnUrl: string; cancelUrl: string }) =>
  Promise.resolve(`https://safepay.test/checkout/${input.tracker}?link=${createCheckoutUrl.mock.calls.length}`));
export const fetchTracker = vi.fn((tracker: string): Promise<TrackerView> =>
  Promise.resolve({ state: 'OPEN', amountPaisa: 500_000, currency: 'PKR', feePaisa: null, cardHint: null, ...trackers.get(tracker) }));
export const refundPayment = vi.fn((_tracker: string, _amountPaisa: number) => Promise.resolve());

/** What Safepay says once a tracker is paid. */
export const PAID = { state: 'PAID', feePaisa: 31_675, cardHint: 'Visa •••1005' } as const;

/** The real module with the four calls to Safepay replaced: its errors, readWebhook and toPaisa stay real. */
export async function fakeSafepay(original: () => Promise<unknown>) {
  return { ...(await original() as object), createTracker, createCheckoutUrl, fetchTracker, refundPayment };
}

export function resetSafepay(): void {
  trackers.clear();
  for (const fn of [createTracker, createCheckoutUrl, fetchTracker, refundPayment]) fn.mockClear();
}
