/**
 * The bidder deposit's numbers and its switch (docs/superpowers/specs/2026-12-23-bidder-deposit-safepay-design.md
 * 3 and 6.1): how much an auction needs, how a forfeited one is split, and that the feature exists
 * only when Safepay's keys do.
 */
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { depositFor, splitForfeit } from '../src/config/deposit.js';
import { checkSafepayEnv } from '../src/config/safepay-env.js';

const NAMES = [
  'SAFEPAY_ENVIRONMENT', 'SAFEPAY_PUBLIC_KEY', 'SAFEPAY_SECRET_KEY', 'SAFEPAY_WEBHOOK_SECRET', 'SAFEPAY_API_HOST',
] as const;
const FULL = {
  SAFEPAY_ENVIRONMENT: 'sandbox', SAFEPAY_PUBLIC_KEY: 'sec_public', SAFEPAY_SECRET_KEY: 'top-secret', SAFEPAY_WEBHOOK_SECRET: 'hook-secret',
};

beforeEach(() => {
  vi.resetModules();
});

afterEach(() => {
  // Blank, not deleted: @prisma/client fills an unset variable from the developer's .env.
  for (const k of NAMES) process.env[k] = '';
});

describe('depositFor', () => {
  it.each([
    [1, null], [500, 250], [1_000, 500], [1_999, 999], [2_000, 1_000], [10_000, 1_000], [10_001, 5_000],
    [50_000, 5_000], [50_001, 20_000], [200_000, 20_000], [200_001, 20_000], [1_000_000, 100_000],
    // Paisa are stored in a 4-byte integer, so a deposit stops where that column does.
    [2_000_000_000, 21_474_836],
  ])('start price %i needs a deposit of %s', (start, deposit) => {
    expect(depositFor(start)).toBe(deposit);
  });
});

describe('splitForfeit', () => {
  it.each([[5_000, 500, 4_500], [999, 100, 899], [250, 25, 225]])('splits %i', (deposit, platformShare, sellerShare) => {
    expect(splitForfeit(deposit, 10)).toEqual({ platformShare, sellerShare });
  });
});

describe('checkSafepayEnv', () => {
  it('accepts none of the variables, and all of them', () => {
    expect(checkSafepayEnv({})).toEqual([]);
    expect(checkSafepayEnv(FULL)).toEqual([]);
  });

  it('names each missing variable when only some are set', () => {
    const problems = checkSafepayEnv({ SAFEPAY_PUBLIC_KEY: 'sec_public', SAFEPAY_SECRET_KEY: '  ' }).join('\n');
    expect(problems).toContain('SAFEPAY_ENVIRONMENT');
    expect(problems).toContain('SAFEPAY_SECRET_KEY');
    expect(problems).not.toContain('SAFEPAY_PUBLIC_KEY');
  });

  it('needs the webhook secret in production only: nothing can call a webhook on localhost', () => {
    const { SAFEPAY_WEBHOOK_SECRET: _omitted, ...withoutHook } = FULL;
    expect(checkSafepayEnv({ ...withoutHook, NODE_ENV: 'development' })).toEqual([]);
    expect(checkSafepayEnv({ ...withoutHook, NODE_ENV: 'production' }).join()).toContain('SAFEPAY_WEBHOOK_SECRET');
  });

  it('refuses an unknown environment', () => {
    expect(checkSafepayEnv({ ...FULL, SAFEPAY_ENVIRONMENT: 'staging' }).join()).toContain('SAFEPAY_ENVIRONMENT');
  });

  it('refuses another API host in production, for the server or for Safepay', () => {
    const host = { SAFEPAY_API_HOST: 'http://127.0.0.1:4010' };
    expect(checkSafepayEnv({ ...FULL, ...host })).toEqual([]);
    expect(checkSafepayEnv({ ...FULL, ...host, NODE_ENV: 'production' }).join()).toContain('SAFEPAY_API_HOST');
    expect(checkSafepayEnv({ ...FULL, ...host, SAFEPAY_ENVIRONMENT: 'production' }).join()).toContain('SAFEPAY_API_HOST');
  });

  it('never puts a value in a message', () => {
    const all = checkSafepayEnv({ ...FULL, SAFEPAY_ENVIRONMENT: 'staging', SAFEPAY_API_HOST: 'not a url', NODE_ENV: 'production' }).join();
    for (const value of ['sec_public', 'top-secret', 'hook-secret', 'staging', 'not a url']) expect(all).not.toContain(value);
  });
});

describe('the switch', () => {
  it('is off with no keys, or blank ones: a new auction gets no deposit', async () => {
    for (const k of NAMES) process.env[k] = '  ';
    const { safepayConfig } = await import('../src/config/safepay.js');
    const { depositSnapshot } = await import('../src/config/deposit.js');
    expect(safepayConfig()).toBeNull();
    expect(depositSnapshot(20_000)).toEqual({ depositAmount: null, forfeitPlatformPercent: null });
  });

  it('is on with the keys: a new auction carries its deposit and the split', async () => {
    Object.assign(process.env, FULL);
    const { safepayConfig } = await import('../src/config/safepay.js');
    const { depositSnapshot } = await import('../src/config/deposit.js');
    expect(safepayConfig()).toEqual({
      environment: 'sandbox', publicKey: 'sec_public', secretKey: 'top-secret', webhookSecret: 'hook-secret',
      apiHost: 'https://sandbox.api.getsafepay.com', hostOverridden: false,
    });
    expect(depositSnapshot(20_000)).toEqual({ depositAmount: 5_000, forfeitPlatformPercent: 10 });
    // Too cheap for any deposit: no percent either.
    expect(depositSnapshot(1)).toEqual({ depositAmount: null, forfeitPlatformPercent: null });
  });
});
