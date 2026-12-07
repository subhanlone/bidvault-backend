import { z } from 'zod';
import { KYC_ENVS } from './kyc.js';

/**
 * The KYC part of the environment check, kept apart from config/env.ts so a test can call it
 * without env.ts's validate-and-exit side effects. env.ts runs it on process.env and exits when
 * it returns any message.
 *
 * KYC_ENV is deliberately not tied to NODE_ENV (decision D1): a developer can point a local
 * process at the production KYC pool and a staging deploy can run NODE_ENV=production with
 * KYC_ENV=development. Which pool a deployment uses is stated, not inferred.
 *
 * Messages name the variable and never include its value.
 */

const KEY_BYTES = 32;

function keyProblem(name: string, value: string | undefined): string | null {
  if (value === undefined || value.trim() === '') {
    return `${name} is required (32 random bytes, base64).`;
  }
  // Buffer.from is lenient and drops characters that are not base64, so check the alphabet first.
  if (!/^[A-Za-z0-9+/_-]+={0,2}$/.test(value)) {
    return `${name} must be base64.`;
  }
  if (Buffer.from(value, 'base64').length !== KEY_BYTES) {
    return `${name} must decode to exactly ${KEY_BYTES} bytes.`;
  }
  return null;
}

export function checkKycEnv(raw: Record<string, string | undefined>): string[] {
  const messages: string[] = [];

  const encryption = raw.KYC_ENCRYPTION_KEY;
  const fingerprint = raw.KYC_FINGERPRINT_KEY;

  const encryptionProblem = keyProblem('KYC_ENCRYPTION_KEY', encryption);
  const fingerprintProblem = keyProblem('KYC_FINGERPRINT_KEY', fingerprint);
  if (encryptionProblem) messages.push(encryptionProblem);
  if (fingerprintProblem) messages.push(fingerprintProblem);

  // Separate keys so that learning one secret does not give the other (spec 6.3).
  // Compared as bytes: the same key written as base64 and as base64url is still the same key.
  if (
    encryption !== undefined &&
    fingerprint !== undefined &&
    !encryptionProblem &&
    !fingerprintProblem &&
    Buffer.from(encryption, 'base64').equals(Buffer.from(fingerprint, 'base64'))
  ) {
    messages.push('KYC_ENCRYPTION_KEY and KYC_FINGERPRINT_KEY must be different keys.');
  }

  if (!z.enum(KYC_ENVS).safeParse(raw.KYC_ENV).success) {
    messages.push(`KYC_ENV must be one of: ${KYC_ENVS.join(', ')}.`);
  }

  return messages;
}
