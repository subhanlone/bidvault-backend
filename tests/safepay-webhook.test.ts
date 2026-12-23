/**
 * POST /payments/webhooks/safepay (design doc 2026-12-23, 6.3): signed over the exact bytes, open to
 * nobody else, and never believed about the money -- the tracker is always read again.
 */
import { createHmac } from 'node:crypto';
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';
import request from 'supertest';
import type { SafepayConfig } from '../src/config/safepay.js';
import { resData } from './helpers/api.js';
import { SAFEPAY_TEST_CONFIG } from './helpers/safepay-config.js';
import { fetchTracker, PAID, resetSafepay, trackers } from './helpers/safepay-fake.js';

const safepayConfig = vi.hoisted(() => vi.fn<() => SafepayConfig | null>());
vi.mock('../src/config/safepay.js', () => ({ safepayConfig }));
vi.mock('../src/services/safepay.service.js', async (original) => (await import('./helpers/safepay-fake.js')).fakeSafepay(original));

const { createApp } = await import('../src/app.js');
const { prisma } = await import('../src/db/prisma.js');
const { redisConnection } = await import('../src/infra/redis.js');
const { takeViolations } = await import('../src/middleware/response-contract.js');
const { invalidateSettingsCache } = await import('../src/services/settings.service.js');
const { SafepayUnavailableError } = await import('../src/services/safepay.service.js');
const { seedWorld } = await import('./helpers/world.js');
const { givenDepositAuction, givenOpenDeposit } = await import('./helpers/deposit.js');

const app = createApp();
let w: Awaited<ReturnType<typeof seedWorld>>;
let logged: ReturnType<typeof vi.spyOn>;

beforeAll(async () => {
  await prisma.$connect();
});

beforeEach(async () => {
  logged = vi.spyOn(console, 'error').mockImplementation(() => undefined);
  safepayConfig.mockReturnValue(SAFEPAY_TEST_CONFIG);
  resetSafepay();
  w = await seedWorld();
});

afterEach(() => {
  expect(takeViolations()).toEqual([]);
  vi.restoreAllMocks();
});

afterAll(async () => {
  await prisma.$disconnect();
  redisConnection.disconnect();
});

// Spaced as JSON.stringify would not, so a check over re-serialised JSON fails here.
const event = (tracker: string, type = 'payment.succeeded') => `{ "token": "evt_1",  "type": "${type}", "data": { "tracker": "${tracker}", "amount": 1 } }`;
const send = (body: string, signedBody = body) =>
  request(app)
    .post('/api/v1/payments/webhooks/safepay')
    .set('Content-Type', 'application/json')
    .set('X-SFPY-SIGNATURE', createHmac('sha512', 'test-webhook-secret').update(signedBody).digest('hex'))
    .send(body);
const statusOf = async (depositId: string) => (await prisma.auctionDeposit.findUniqueOrThrow({ where: { id: depositId } })).status;

describe('POST /payments/webhooks/safepay', () => {
  it('a signed event settles the payment it names, with nobody signed in', async () => {
    const { id } = await givenDepositAuction(w);
    const open = await givenOpenDeposit(id, w.buyer.id);
    trackers.set(open.tracker, PAID);
    const res = await send(event(open.tracker));
    expect(res.status).toBe(200);
    expect(resData(res)).toEqual({ received: true });
    await vi.waitFor(async () => expect(await statusOf(open.depositId)).toBe('HELD'));
  });

  it('works in maintenance mode', async () => {
    await prisma.platformSetting.upsert({ where: { id: 'singleton' }, update: { maintenanceMode: true }, create: { id: 'singleton', maintenanceMode: true } });
    invalidateSettingsCache();
    expect((await send(event('track_x'))).status).toBe(200);
  });

  it('a "succeeded" event for a payment Safepay says is open credits nothing', async () => {
    const { id } = await givenDepositAuction(w);
    const open = await givenOpenDeposit(id, w.buyer.id);
    expect((await send(event(open.tracker))).status).toBe(200);
    await vi.waitFor(() => expect(fetchTracker).toHaveBeenCalledWith(open.tracker));
    expect(await statusOf(open.depositId)).toBe('PENDING');
  });

  it('a changed body or a missing signature gets 400 and nothing is asked or settled', async () => {
    const { id } = await givenDepositAuction(w);
    const open = await givenOpenDeposit(id, w.buyer.id);
    trackers.set(open.tracker, PAID);
    expect((await send(event(open.tracker), event('track_other'))).status).toBe(400);
    const unsigned = await request(app).post('/api/v1/payments/webhooks/safepay').set('Content-Type', 'application/json').send(event(open.tracker));
    expect(unsigned.status).toBe(400);
    expect((await request(app).post('/api/v1/payments/webhooks/safepay')).status).toBe(400);
    expect(fetchTracker).not.toHaveBeenCalled();
    expect(await statusOf(open.depositId)).toBe('PENDING');
  });

  it('a tracker that is not ours, and an event about none, get 200', async () => {
    expect((await send(event('track_unknown'))).status).toBe(200);
    expect((await send('{"type":"something.new"}')).status).toBe(200);
  });

  it('still answers 200 when Safepay then cannot be asked', async () => {
    const { id } = await givenDepositAuction(w);
    const open = await givenOpenDeposit(id, w.buyer.id);
    fetchTracker.mockRejectedValueOnce(new SafepayUnavailableError('down'));
    expect((await send(event(open.tracker))).status).toBe(200);
    await vi.waitFor(() => expect(logged).toHaveBeenCalledWith(expect.stringContaining('SafepayUnavailableError')));
  });

  it('is not there while the feature is off', async () => {
    safepayConfig.mockReturnValue(null);
    expect((await send(event('track_x'))).status).toBe(404);
  });
});
