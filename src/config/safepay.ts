import { env } from './env.js';

/**
 * Safepay's keys, or null when there are none: the bidder deposit is then off and everything works
 * as it did before it. Read through this, never through `process.env`, so there is one answer to
 * "is Safepay configured?". A half-filled set never gets here (safepay-env.ts).
 */
export interface SafepayConfig {
  environment: 'sandbox' | 'production';
  publicKey: string;
  secretKey: string;
  /** Null outside production when none was given; every webhook is then refused. */
  webhookSecret: string | null;
  /** Origin only, no trailing slash. */
  apiHost: string;
  /** True only against a test stub; the checkout link then goes to the stub as well. */
  hostOverridden: boolean;
}

const API_HOSTS = {
  sandbox: 'https://sandbox.api.getsafepay.com',
  production: 'https://api.getsafepay.com',
} as const;

export function safepayConfig(): SafepayConfig | null {
  const { SAFEPAY_ENVIRONMENT, SAFEPAY_PUBLIC_KEY, SAFEPAY_SECRET_KEY, SAFEPAY_WEBHOOK_SECRET, SAFEPAY_API_HOST } = env;
  if (!SAFEPAY_ENVIRONMENT || !SAFEPAY_PUBLIC_KEY || !SAFEPAY_SECRET_KEY) return null;
  return {
    environment: SAFEPAY_ENVIRONMENT,
    publicKey: SAFEPAY_PUBLIC_KEY,
    secretKey: SAFEPAY_SECRET_KEY,
    webhookSecret: SAFEPAY_WEBHOOK_SECRET ?? null,
    apiHost: SAFEPAY_API_HOST ? new URL(SAFEPAY_API_HOST).origin : API_HOSTS[SAFEPAY_ENVIRONMENT],
    hostOverridden: Boolean(SAFEPAY_API_HOST),
  };
}
