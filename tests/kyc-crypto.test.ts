import { createHash } from 'node:crypto';
import { describe, expect, it } from 'vitest';
import { normalizeCnic } from '../src/config/kyc.js';
import { cnicFingerprint, decryptKyc, encryptKyc } from '../src/security/kyc-crypto.js';

const PLAIN = '3520212345671';

describe('encryptKyc / decryptKyc', () => {
  it('round trips', () => {
    expect(decryptKyc(encryptKyc(PLAIN))).toBe(PLAIN);
  });

  it('gives a different result each time for the same value', () => {
    expect(encryptKyc(PLAIN)).not.toBe(encryptKyc(PLAIN));
  });

  it('is versioned base64url and does not contain the plaintext', () => {
    const stored = encryptKyc(PLAIN);
    expect(stored).toMatch(/^v1:[\w-]+:[\w-]+:[\w-]+$/);
    expect(stored).not.toContain(PLAIN);
  });

  it('refuses a tampered ciphertext', () => {
    const [version, iv, tag, ciphertext] = encryptKyc(PLAIN).split(':');
    const flipped = (ciphertext[0] === 'A' ? 'B' : 'A') + ciphertext.slice(1);
    expect(() => decryptKyc([version, iv, tag, flipped].join(':'))).toThrow();
  });

  it('refuses a tampered tag', () => {
    const [version, iv, tag, ciphertext] = encryptKyc(PLAIN).split(':');
    const flipped = (tag[0] === 'A' ? 'B' : 'A') + tag.slice(1);
    expect(() => decryptKyc([version, iv, flipped, ciphertext].join(':'))).toThrow();
  });

  it('refuses an unknown version', () => {
    expect(() => decryptKyc(encryptKyc(PLAIN).replace(/^v1:/, 'v2:'))).toThrow();
  });

  it('refuses malformed input without echoing it', () => {
    expect(() => decryptKyc('not-a-ciphertext')).toThrow();
    try {
      decryptKyc('secret-looking-value');
    } catch (error) {
      expect((error as Error).message).not.toContain('secret-looking-value');
    }
  });
});

describe('cnicFingerprint', () => {
  it('is 64 hex characters and stable', () => {
    expect(cnicFingerprint(PLAIN)).toMatch(/^[0-9a-f]{64}$/);
    expect(cnicFingerprint(PLAIN)).toBe(cnicFingerprint(PLAIN));
  });

  it('differs for different CNICs', () => {
    expect(cnicFingerprint(PLAIN)).not.toBe(cnicFingerprint('3520212345672'));
  });

  it('ignores dashes once normalised', () => {
    expect(cnicFingerprint(normalizeCnic('35202-1234567-1')!)).toBe(
      cnicFingerprint(normalizeCnic('3520212345671')!),
    );
  });

  it('does not equal a plain hash of the CNIC (it is keyed)', () => {
    expect(cnicFingerprint(PLAIN)).not.toBe(createHash('sha256').update(PLAIN).digest('hex'));
  });
});
