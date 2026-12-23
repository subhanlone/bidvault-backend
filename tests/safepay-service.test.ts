/**
 * The one module that talks to Safepay, against a local stub speaking its API. The fixtures are real
 * sandbox answers from 2026-12-23 with every token and personal field replaced
 * (docs/safepay-trial-2026-12-23).
 */
import { createHmac } from 'node:crypto';
import { readFileSync } from 'node:fs';
import { createServer, type Server } from 'node:http';
import type { AddressInfo } from 'node:net';
import { join } from 'node:path';
import { afterAll, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';
import type { SafepayConfig } from '../src/config/safepay.js';
import { SAFEPAY_TEST_CONFIG } from './helpers/safepay-config.js';

const safepayConfig = vi.hoisted(() => vi.fn<() => SafepayConfig | null>());
vi.mock('../src/config/safepay.js', () => ({ safepayConfig }));

const {
  createCheckoutUrl, createTracker, fetchTracker, readWebhook, refundPayment, SafepayRefusedError, SafepayTrackerMissingError, SafepayUnavailableError,
} = await import('../src/services/safepay.service.js');

type Call = { method: string; path: string; headers: Record<string, unknown>; body: unknown };
type Answer = { status?: number; body: unknown } | 'drop' | 'hang';

let server: Server;
let calls: Call[] = [];
let answer: (call: Call) => Answer = () => ({ body: {} });

const fixture = (name: string) => JSON.parse(readFileSync(join(import.meta.dirname, 'fixtures', 'safepay', name), 'utf8')) as { data: Record<string, unknown> };

beforeAll(async () => {
  server = createServer((req, res) => {
    let raw = '';
    req.on('data', (chunk: Buffer) => (raw += chunk.toString()));
    req.on('end', () => {
      const call = { method: req.method ?? '', path: req.url ?? '', headers: req.headers, body: raw ? (JSON.parse(raw) as unknown) : null };
      calls.push(call);
      const a = answer(call);
      if (a === 'hang') return;
      if (a === 'drop') { req.socket.destroy(); return; }
      res.writeHead(a.status ?? 200, { 'content-type': 'application/json' }).end(JSON.stringify(a.body));
    });
  });
  await new Promise<void>((done) => server.listen(0, '127.0.0.1', done));
});

beforeEach(() => {
  calls = [];
  answer = () => ({ body: {} });
  const { port } = server.address() as AddressInfo;
  safepayConfig.mockReturnValue({ ...SAFEPAY_TEST_CONFIG, apiHost: `http://127.0.0.1:${port}` });
});

afterAll(() => {
  server.closeAllConnections();
  server.close();
});

/** A tracker answer with only what the test is about. */
const tracker = (state: string, more: Record<string, unknown> = {}) => ({
  ok: true,
  data: { state, purchase_totals: { quote_amount: { currency: 'PKR', amount: 500_000 } }, ...more },
});

describe('starting a payment', () => {
  it('asks for a tracker in paisa and returns its token', async () => {
    answer = () => ({ body: { data: { tracker: { token: 'track_new' } }, status: { message: 'success' } } });
    await expect(createTracker({ amountPkr: 5_000, depositId: 'dep1' })).resolves.toBe('track_new');
    expect(calls).toHaveLength(1);
    expect(calls[0]).toMatchObject({
      method: 'POST',
      path: '/order/payments/v3/',
      headers: { 'x-sfpy-merchant-secret': 'test-secret-key' },
      body: {
        merchant_api_key: 'sec_test_public', intent: 'CYBERSOURCE', mode: 'payment', currency: 'PKR', amount: 500_000,
        include_fees: false,
      },
    });
    // Safepay refuses the whole payment over any other key: "unsupported meta key" (sandbox, 2026-12-24).
    expect((calls[0].body as { metadata: unknown }).metadata).toEqual({ source: 'hosted', order_id: 'dep1' });
  });

  it('refuses an answer with no tracker in it', async () => {
    await expect(createTracker({ amountPkr: 5_000, depositId: 'dep1' })).rejects.toBeInstanceOf(SafepayUnavailableError);
  });

  const link = { tracker: 'track_new', returnUrl: 'http://localhost:5173/auctions/a1?deposit=return', cancelUrl: 'http://localhost:5173/auctions/a1?deposit=cancelled' };

  it('makes a checkout link with a fresh passport, on the stub when the host is overridden', async () => {
    answer = () => ({ body: { data: 'passport-1' } });
    const url = new URL(await createCheckoutUrl(link));
    expect(calls[0].path).toBe('/client/passport/v1/token');
    expect(url.origin).toBe(safepayConfig()!.apiHost);
    expect(url.pathname).toBe('/embedded/');
    expect(Object.fromEntries(url.searchParams)).toMatchObject({
      environment: 'sandbox', tracker: 'track_new', tbt: 'passport-1', source: 'hosted', redirect_url: link.returnUrl, cancel_url: link.cancelUrl,
    });
  });

  it("makes it on Safepay's own site otherwise", async () => {
    const real = await import('../src/services/safepay.service.js');
    answer = () => ({ body: { data: 'passport-1' } });
    safepayConfig.mockReturnValue({ ...safepayConfig()!, hostOverridden: false });
    expect(new URL(await real.createCheckoutUrl(link)).origin).toBe('https://sandbox.api.getsafepay.com');
  });
});

describe('reading a tracker', () => {
  it.each([
    ['TRACKER_ENDED', 'PAID'], ['TRACKER_PARTIAL_REFUND', 'PAID'], ['TRACKER_DISPUTED', 'PAID'],
    ['TRACKER_CANCELLED', 'CLOSED'], ['TRACKER_EXPIRED', 'CLOSED'],
    ['TRACKER_REFUNDED', 'RETURNED'], ['TRACKER_REVERSED', 'RETURNED'], ['TRACKER_VOIDED', 'RETURNED'],
    ['TRACKER_STARTED', 'OPEN'], ['TRACKER_ENROLLED', 'OPEN'], ['TRACKER_AUTHORIZED', 'OPEN'], ['TRACKER_SOMETHING_NEW', 'OPEN'],
  ])('%s is %s', async (state, expected) => {
    answer = () => ({ body: tracker(state) });
    await expect(fetchTracker('track_1')).resolves.toMatchObject({ state: expected, amountPaisa: 500_000, currency: 'PKR' });
    expect(calls[0]).toMatchObject({ method: 'GET', path: '/reporter/api/v1/payments/track_1' });
  });

  it('reads a real paid answer', async () => {
    answer = () => ({ body: fixture('fetch-paid.json') });
    await expect(fetchTracker('track_1')).resolves.toEqual({
      state: 'PAID', amountPaisa: 100_000, currency: 'PKR', feePaisa: 6_335, cardHint: 'Visa •••1111',
    });
  });

  it('reads a real answer about a payment nobody has tried yet', async () => {
    answer = () => ({ body: fixture('fetch-untouched.json') });
    await expect(fetchTracker('track_1')).resolves.toEqual({ state: 'OPEN', amountPaisa: 500_000, currency: 'PKR', feePaisa: null, cardHint: null });
  });

  // What the sandbox answered on 2026-12-24: a 500, where a 404 would be expected.
  it.each([
    [500, { error: 'internal error: cannot find tracker with token track_1 using keys' }],
    [404, { message: 'not found' }],
  ])('tells a tracker Safepay does not have (%s) from Safepay being down', async (status, body) => {
    answer = () => ({ status, body });
    await expect(fetchTracker('track_1')).rejects.toBeInstanceOf(SafepayTrackerMissingError);
    answer = () => ({ status: 500, body: { error: 'internal error' } });
    await expect(fetchTracker('track_1')).rejects.not.toBeInstanceOf(SafepayTrackerMissingError);
  });

  it('reads a real refunded answer', async () => {
    answer = () => ({ body: fixture('fetch-refunded.json') });
    await expect(fetchTracker('track_1')).resolves.toMatchObject({ state: 'RETURNED', amountPaisa: 100_000 });
  });

  it('names the card that paid, not the one that failed first', async () => {
    const body = fixture('fetch-failed-then-paid.json');
    answer = () => ({ body });
    const view = await fetchTracker('track_1');
    expect(view.state).toBe('PAID');
    expect(view.cardHint).toMatch(/•••1005$/);
  });

  it('reads a payment made without a card (Raast)', async () => {
    answer = () => ({
      body: tracker('TRACKER_ENDED', { payment_method_kind: 'wallet', charge: { amount: { currency: 'PKR', amount: 500_000 } }, attempts: [{ is_success: true }] }),
    });
    await expect(fetchTracker('track_1')).resolves.toEqual({
      state: 'PAID', amountPaisa: 500_000, currency: 'PKR', feePaisa: null, cardHint: null,
    });
  });

  it('treats an answer it cannot read as Safepay being unavailable, never as an outcome', async () => {
    answer = () => ({ body: { data: { state: 'TRACKER_ENDED' } } });
    await expect(fetchTracker('track_1')).rejects.toBeInstanceOf(SafepayUnavailableError);
  });
});

describe('refunding', () => {
  it('sends the full amount in paisa', async () => {
    answer = () => ({ body: { data: {}, status: { message: 'success' } } });
    await refundPayment('track_1', 500_000);
    expect(calls[0]).toMatchObject({ method: 'POST', path: '/order/payments/v3/track_1/refund', body: { currency: 'PKR', amount: 500_000 } });
  });
});

describe('when Safepay does not answer well', () => {
  it.each<[string, Answer]>([['a 503', { status: 503, body: { message: 'down' } }], ['a 429', { status: 429, body: { message: 'slow down' } }], ['a dropped connection', 'drop']])(
    '%s means try again', async (_name, a) => {
      answer = () => a;
      await expect(refundPayment('track_1', 1)).rejects.toBeInstanceOf(SafepayUnavailableError);
    });

  it('no answer in 10 seconds means try again', async () => {
    answer = () => 'hang';
    await expect(fetchTracker('track_1')).rejects.toBeInstanceOf(SafepayUnavailableError);
  }, 15_000);

  it('a 400 is a refusal that says why, without either key', async () => {
    answer = () => ({ status: 400, body: { status: { errors: ['cannot refund tracker, key test-secret-key for sec_test_public'] } } });
    const error = await refundPayment('track_1', 1).catch((e: unknown) => e as Error);
    expect(error).toBeInstanceOf(SafepayRefusedError);
    expect((error as Error).message).toContain('cannot refund tracker');
    expect(JSON.stringify(error, Object.getOwnPropertyNames(error))).not.toMatch(/test-secret-key|sec_test_public/);
  });

  it('nothing is called while Safepay is not configured', async () => {
    safepayConfig.mockReturnValue(null);
    await expect(fetchTracker('track_1')).rejects.toBeInstanceOf(SafepayUnavailableError);
    expect(calls).toHaveLength(0);
  });
});

describe('readWebhook', () => {
  const body = Buffer.from(JSON.stringify({ token: 'evt_1', type: 'payment.succeeded', data: { tracker: 'track_1', state: 'TRACKER_ENDED' } }));
  const sign = (raw: Buffer, secret = 'test-webhook-secret') => createHmac('sha512', secret).update(raw).digest('hex');

  it('accepts a signed event and names its tracker', () => {
    expect(readWebhook(body, sign(body))).toEqual({ tracker: 'track_1' });
  });

  it('accepts a signed event that is about no tracker', () => {
    const other = Buffer.from('{"type":"something.new","data":{}}');
    expect(readWebhook(other, sign(other))).toEqual({ tracker: null });
  });

  it('refuses a changed body, a missing or malformed signature, another secret, and a body that is not JSON', () => {
    const changed = Buffer.from(body.toString().replace('track_1', 'track_2'));
    expect(readWebhook(changed, sign(body))).toBeNull();
    expect(readWebhook(body, undefined)).toBeNull();
    expect(readWebhook(body, '')).toBeNull();
    expect(readWebhook(body, 'abcd')).toBeNull();
    expect(readWebhook(body, `${sign(body)}00`)).toBeNull();
    expect(readWebhook(body, sign(body, 'another secret'))).toBeNull();
    const text = Buffer.from('not json');
    expect(readWebhook(text, sign(text))).toBeNull();
  });

  it('refuses everything when there is no webhook secret', () => {
    safepayConfig.mockReturnValue({ ...SAFEPAY_TEST_CONFIG, webhookSecret: null });
    expect(readWebhook(body, sign(body, ''))).toBeNull();
  });
});
