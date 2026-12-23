import type { SafepayConfig } from '../../src/config/safepay.js';

/** A complete configuration for a test that turns the bidder deposit on. The values are made up. */
export const SAFEPAY_TEST_CONFIG: SafepayConfig = {
  environment: 'sandbox',
  publicKey: 'sec_test_public',
  secretKey: 'test-secret-key',
  webhookSecret: 'test-webhook-secret',
  apiHost: 'http://127.0.0.1:1',
  hostOverridden: true,
};
