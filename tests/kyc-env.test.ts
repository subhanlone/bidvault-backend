import { randomBytes } from 'node:crypto';
import { describe, expect, it } from 'vitest';
import { z } from 'zod';
import { checkKycEnv } from '../src/config/kyc-env.js';
import { envSchema } from '../src/config/env.js';

const key = () => randomBytes(32).toString('base64');

function valid(overrides: Record<string, string | undefined> = {}) {
  return {
    KYC_ENCRYPTION_KEY: key(),
    KYC_FINGERPRINT_KEY: key(),
    KYC_ENV: 'test',
    ...overrides,
  };
}

describe('checkKycEnv', () => {
  it('passes a complete, valid configuration', () => {
    expect(checkKycEnv(valid())).toEqual([]);
  });

  it('fails a 31-byte key and names the variable', () => {
    const messages = checkKycEnv(valid({ KYC_ENCRYPTION_KEY: randomBytes(31).toString('base64') }));
    expect(messages).toHaveLength(1);
    expect(messages[0]).toContain('KYC_ENCRYPTION_KEY');
  });

  it('fails a 33-byte fingerprint key', () => {
    const messages = checkKycEnv(valid({ KYC_FINGERPRINT_KEY: randomBytes(33).toString('base64') }));
    expect(messages).toHaveLength(1);
    expect(messages[0]).toContain('KYC_FINGERPRINT_KEY');
  });

  it('fails a missing key', () => {
    const messages = checkKycEnv(valid({ KYC_FINGERPRINT_KEY: undefined }));
    expect(messages).toHaveLength(1);
    expect(messages[0]).toContain('KYC_FINGERPRINT_KEY');
  });

  it('fails when the two keys are equal', () => {
    const same = key();
    const messages = checkKycEnv(valid({ KYC_ENCRYPTION_KEY: same, KYC_FINGERPRINT_KEY: same }));
    expect(messages).toHaveLength(1);
    expect(messages[0]).toContain('different');
  });

  it('does not put a key value in any message', () => {
    const bad = 'not base64 !!';
    const same = key();
    const all = [
      ...checkKycEnv(valid({ KYC_ENCRYPTION_KEY: bad })),
      ...checkKycEnv(valid({ KYC_ENCRYPTION_KEY: same, KYC_FINGERPRINT_KEY: same })),
    ].join('\n');
    expect(all).not.toContain(bad);
    expect(all).not.toContain(same);
  });

  it('leaves KYC_ENV to the env schema, which checks it once (one rule, one place)', () => {
    expect(checkKycEnv(valid({ KYC_ENV: 'staging' }))).toEqual([]);
    expect(checkKycEnv(valid({ KYC_ENV: undefined }))).toEqual([]);
  });

  it('does not tie KYC_ENV to NODE_ENV (D1)', () => {
    expect(checkKycEnv(valid({ KYC_ENV: 'production', NODE_ENV: 'development' }))).toEqual([]);
  });
});

describe('KYC_ENV in the env schema', () => {
  const kycEnv = envSchema.shape.KYC_ENV;

  it('fails a missing KYC_ENV, and one outside the three, without echoing the value', () => {
    expect(kycEnv.safeParse(undefined).success).toBe(false);
    const staging = kycEnv.safeParse('staging');
    expect(staging.success).toBe(false);
    expect(JSON.stringify(z.flattenError(staging.error!))).not.toContain('staging');
  });

  it.each(['production', 'development', 'test'])('accepts KYC_ENV=%s', (value) => {
    expect(kycEnv.safeParse(value).success).toBe(true);
  });
});
