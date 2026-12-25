import { createHmac, timingSafeEqual } from 'node:crypto';
import { Safepay } from '@sfpy/node-core';
import { z } from 'zod';
import { safepayConfig, type SafepayConfig } from '../config/safepay.js';

/**
 * The only module that talks to Safepay, imports its SDK, or knows that Safepay counts in paisa.
 *
 * The SDK types every answer as `any`, so each one is parsed here and an answer that does not parse is
 * treated as Safepay being unavailable: never as "paid" or "refunded". Errors thrown from here carry a
 * message with the keys taken out and nothing else; the SDK's own error objects never leave.
 */

/** The SDK's default is 80 seconds, longer than anyone waits on a page. */
const TIMEOUT_MS = 10_000;

/** No usable answer: network, timeout, an overloaded or broken Safepay. Trying again makes sense. */
export class SafepayUnavailableError extends Error {
  override name = 'SafepayUnavailableError';
}

/** Safepay understood and said no. */
export class SafepayRefusedError extends Error {
  override name = 'SafepayRefusedError';
}

/** Safepay has no such tracker: made with other keys, or long gone. */
export class SafepayTrackerMissingError extends SafepayUnavailableError {
  override name = 'SafepayTrackerMissingError';
}

/**
 * PAID: the money was taken. CLOSED: it cannot be paid any more. RETURNED: it was paid and has gone
 * back in full. OPEN: everything else, a failed card included, because Safepay lets the person try
 * another card on the same tracker.
 */
export type TrackerState = 'OPEN' | 'PAID' | 'CLOSED' | 'RETURNED';

export interface TrackerView {
  state: TrackerState;
  amountPaisa: number;
  currency: string;
  feePaisa: number | null;
  /** Such as "Visa •••1005"; null when the payment was not made by card. */
  cardHint: string | null;
}

const STATES: Record<string, TrackerState> = {
  TRACKER_ENDED: 'PAID',
  TRACKER_PARTIAL_REFUND: 'PAID',
  TRACKER_DISPUTED: 'PAID',
  TRACKER_CANCELLED: 'CLOSED',
  TRACKER_EXPIRED: 'CLOSED',
  TRACKER_REFUNDED: 'RETURNED',
  TRACKER_REVERSED: 'RETURNED',
  TRACKER_VOIDED: 'RETURNED',
};

const money = z.object({ currency: z.string(), amount: z.number().int() });

const trackerAnswer = z.object({
  data: z.object({
    state: z.string(),
    purchase_totals: z.object({ quote_amount: money }),
    charge: z.object({ amount: money, fees: money.nullish() }).nullish(),
    attempts: z
      .array(
        z.object({
          is_success: z.boolean().nullish(),
          payment_method: z.object({ scheme: z.string().nullish(), last_four: z.string().nullish() }).nullish(),
        }),
      )
      .nullish(),
  }),
});
const setupAnswer = z.object({ data: z.object({ tracker: z.object({ token: z.string().min(1) }) }) });
const passportAnswer = z.object({ data: z.string().min(1) });
const webhookEvent = z.object({ data: z.object({ tracker: z.string().min(1).nullish() }).nullish() });

function withoutKeys(message: string, config: SafepayConfig): string {
  return [config.secretKey, config.publicKey].reduce((text, key) => text.replaceAll(key, '[key]'), message);
}

function configured(): SafepayConfig {
  const config = safepayConfig();
  if (!config) throw new SafepayUnavailableError('Safepay is not configured.');
  return config;
}

const clientFor = (config: SafepayConfig) => new Safepay(config.secretKey, { authType: 'secret', host: config.apiHost, timeout: TIMEOUT_MS });

/** Runs one SDK call and parses its answer; anything that goes wrong becomes one of the two errors. */
async function ask<T>(what: string, answer: z.ZodType<T>, call: (client: Safepay, config: SafepayConfig) => Promise<unknown>): Promise<T> {
  const config = configured();

  let raw: unknown;
  try {
    raw = await call(clientFor(config), config);
  } catch (err) {
    // The SDK reports a dropped connection and a timeout as status 500.
    const { status, message } = err as { status?: unknown; message?: unknown };
    const text = `Safepay: ${what} failed (${typeof status === 'number' ? status : 'no status'}): ${withoutKeys(String(message), config)}`;
    // For an unknown tracker the reporter answers 500 with this text, not 404 (sandbox, 2026-12-24).
    if (status === 404 || /cannot find tracker/i.test(String(message))) throw new SafepayTrackerMissingError(text);
    const refused = typeof status === 'number' && status >= 400 && status < 500 && status !== 408 && status !== 429;
    throw refused ? new SafepayRefusedError(text) : new SafepayUnavailableError(text);
  }

  const parsed = answer.safeParse(raw);
  if (!parsed.success) {
    // Paths only: the answer itself holds the payer's name, e-mail and address.
    const paths = parsed.error.issues.map((i) => i.path.join('.')).join(', ');
    throw new SafepayUnavailableError(`Safepay: ${what} gave an answer that could not be read (${paths}).`);
  }
  return parsed.data;
}

/** Opens a payment of this many rupees and returns its tracker. Nothing is charged yet. `orderId`: our id of what it is for. */
export async function createTracker(input: { amountPkr: number; orderId: string }): Promise<string> {
  const { data } = await ask('starting a payment', setupAnswer, (client, config) =>
    client.payments.session.setup({
      merchant_api_key: config.publicKey,
      intent: 'CYBERSOURCE',
      mode: 'payment',
      currency: 'PKR',
      amount: toPaisa(input.amountPkr),
      // BidVault bears Safepay's fee; the person pays exactly what they owe.
      include_fees: false,
      // The only two keys Safepay takes; it refuses the payment over any other.
      metadata: { source: 'hosted', order_id: input.orderId },
    }),
  );
  return data.tracker.token;
}

/** Safepay's own page for a tracker. The link works for an hour; a tracker can be given another one. */
export async function createCheckoutUrl(input: { tracker: string; returnUrl: string; cancelUrl: string }): Promise<string> {
  const config = configured();
  const { data: tbt } = await ask('making a checkout link', passportAnswer, (client) => client.client.passport.create());
  const link = clientFor(config).checkout.createCheckoutUrl({
    env: config.environment, tbt, tracker: input.tracker, source: 'hosted', redirect_url: input.returnUrl, cancel_url: input.cancelUrl,
  });
  // The SDK always links to Safepay's own site; a test's stub serves its own page.
  return config.hostOverridden ? config.apiHost + link.slice(new URL(link).origin.length) : link;
}

/** What Safepay says about a tracker now. Every decision about money is made from this. */
export async function fetchTracker(tracker: string): Promise<TrackerView> {
  const { data } = await ask('reading a payment', trackerAnswer, (client) => client.reporter.payments.fetch(tracker));
  const paid = data.charge?.amount ?? data.purchase_totals.quote_amount;
  // Failed tries stay in the list, before the one that worked.
  const card = data.attempts?.filter((a) => a.is_success && a.payment_method).at(-1)?.payment_method;
  return {
    state: STATES[data.state] ?? 'OPEN',
    amountPaisa: paid.amount,
    currency: paid.currency,
    feePaisa: data.charge?.fees?.amount ?? null,
    cardHint: card?.last_four ? `${card.scheme ?? 'Card'} •••${card.last_four}` : null,
  };
}

/**
 * Sends a payment back in full. Safepay refuses a second full refund of one payment, so repeating
 * this after a lost answer cannot pay twice. A checkout payment is captured at once, so a refund is the
 * only way back: Safepay refuses to reverse one (tried in the sandbox, 2026-12-23).
 */
export async function refundPayment(tracker: string, amountPaisa: number): Promise<void> {
  await ask('refunding a payment', z.unknown(), (client) => client.order.cancel.refund(tracker, { currency: 'PKR', amount: amountPaisa }));
}

/**
 * Checks a webhook's signature over its exact bytes and says which tracker it is about, or null when it
 * did not come from Safepay. The SDK has no such check, though Safepay's docs show one. Nothing else in
 * the event is used: the tracker is always read again.
 */
export function readWebhook(raw: Buffer, signature: string | undefined): { tracker: string | null } | null {
  const secret = safepayConfig()?.webhookSecret;
  if (!secret || !signature) return null;
  const expected = Buffer.from(createHmac('sha512', secret).update(raw).digest('hex'));
  const given = Buffer.from(signature.trim().toLowerCase());
  if (given.length !== expected.length || !timingSafeEqual(given, expected)) return null;
  try {
    const event = webhookEvent.safeParse(JSON.parse(raw.toString('utf8')));
    return { tracker: (event.success && event.data.data?.tracker) || null };
  } catch {
    return null;
  }
}

/** Rupees to Safepay's unit. */
export function toPaisa(rupees: number): number {
  return rupees * 100;
}

/** And back, for a sum from Safepay or from the paisa columns, which are 8-byte integers. */
export function toRupees(paisa: number | bigint): number {
  return Number(paisa) / 100;
}
