import { createCipheriv, createDecipheriv, createHmac, randomBytes } from 'node:crypto';
import { env } from '../config/env.js';

/**
 * Encryption of the CNIC and IBAN at rest, and the keyed fingerprint used for the one-CNIC rule
 * (spec 6.3).
 *
 * Stored form: `v1:<iv>:<tag>:<ciphertext>`, each part base64url. The `v1` prefix names the key
 * version so the key can be rotated later without guessing which key wrote a row.
 *
 * Each value is bound to its column and its account as GCM additional data, so a ciphertext copied
 * onto another account's row, or moved from the CNIC column to the IBAN column, fails to decrypt
 * instead of being shown as that account's number.
 *
 * Nothing here logs, and no error carries a value: a thrown message may end up in a log line or a
 * response, and these values are exactly what must not be there.
 */

const VERSION = 'v1';
const ALGORITHM = 'aes-256-gcm';
const IV_BYTES = 12;
const TAG_BYTES = 16;

// Decoded on first use rather than at import, so importing this module never needs the environment.
let encryptionKey: Buffer | undefined;
let fingerprintKey: Buffer | undefined;

function getEncryptionKey(): Buffer {
  encryptionKey ??= Buffer.from(env.KYC_ENCRYPTION_KEY, 'base64');
  return encryptionKey;
}

function getFingerprintKey(): Buffer {
  fingerprintKey ??= Buffer.from(env.KYC_FINGERPRINT_KEY, 'base64');
  return fingerprintKey;
}

/** Which column a value lives in and whose row it is: bound into the ciphertext. */
export interface KycCipherContext {
  field: 'cnic' | 'iban';
  userId: string;
}

function additionalData(context: KycCipherContext): Buffer {
  return Buffer.from(`bidvault-kyc|${VERSION}|${context.field}|${context.userId}`, 'utf8');
}

export function encryptKyc(plain: string, context: KycCipherContext): string {
  const iv = randomBytes(IV_BYTES);
  const cipher = createCipheriv(ALGORITHM, getEncryptionKey(), iv, { authTagLength: TAG_BYTES });
  cipher.setAAD(additionalData(context));
  const ciphertext = Buffer.concat([cipher.update(plain, 'utf8'), cipher.final()]);
  const parts = [iv, cipher.getAuthTag(), ciphertext].map((bytes) => bytes.toString('base64url'));
  return [VERSION, ...parts].join(':');
}

/**
 * Throws on a wrong tag (tampering, wrong key, or a context other than the one it was written
 * with), an unknown version, or a malformed value.
 */
export function decryptKyc(stored: string, context: KycCipherContext): string {
  const parts = stored.split(':');
  if (parts.length !== 4 || parts[0] !== VERSION) {
    throw new Error('KYC value has an unknown format or key version');
  }
  const iv = Buffer.from(parts[1], 'base64url');
  const tag = Buffer.from(parts[2], 'base64url');
  const ciphertext = Buffer.from(parts[3], 'base64url');
  if (iv.length !== IV_BYTES || tag.length !== TAG_BYTES) {
    throw new Error('KYC value has an unknown format or key version');
  }
  const decipher = createDecipheriv(ALGORITHM, getEncryptionKey(), iv, { authTagLength: TAG_BYTES });
  decipher.setAuthTag(tag);
  decipher.setAAD(additionalData(context));
  return Buffer.concat([decipher.update(ciphertext), decipher.final()]).toString('utf8');
}

/** HMAC-SHA256 of a normalised (digits-only) CNIC, hex. Used only to find a second use of one CNIC. */
export function cnicFingerprint(normalisedCnic: string): string {
  return createHmac('sha256', getFingerprintKey()).update(normalisedCnic, 'utf8').digest('hex');
}
