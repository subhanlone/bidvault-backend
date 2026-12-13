import { createHash } from 'node:crypto';
import { describe, expect, it } from 'vitest';
import { normalizeCnic } from '../src/config/kyc.js';
import { cnicFingerprint, decryptKyc, encryptKyc } from '../src/security/kyc-crypto.js';

const PLAIN = '3520212345671';
const CTX = { field: 'cnic', userId: 'user-a' } as const;

/** Runs fn and returns what it threw; fails the test if it threw nothing. */
function thrownBy(fn: () => unknown): Error {
  try {
    fn();
  } catch (error) {
    expect(error).toBeInstanceOf(Error);
    return error as Error;
  }
  throw new Error('expected a throw, got none');
}

describe('encryptKyc / decryptKyc', () => {
  it('round trips', () => {
    expect(decryptKyc(encryptKyc(PLAIN, CTX), CTX)).toBe(PLAIN);
  });

  it('gives a different result each time for the same value', () => {
    expect(encryptKyc(PLAIN, CTX)).not.toBe(encryptKyc(PLAIN, CTX));
  });

  it('is versioned base64url and does not contain the plaintext', () => {
    const stored = encryptKyc(PLAIN, CTX);
    expect(stored).toMatch(/^v1:[\w-]+:[\w-]+:[\w-]+$/);
    expect(stored).not.toContain(PLAIN);
  });

  it('refuses a value copied onto another account (it is bound to the account)', () => {
    expect(() => decryptKyc(encryptKyc(PLAIN, CTX), { field: 'cnic', userId: 'user-b' })).toThrow();
  });

  it('refuses a value moved to the other column (a CNIC read as an IBAN)', () => {
    expect(() => decryptKyc(encryptKyc(PLAIN, CTX), { field: 'iban', userId: 'user-a' })).toThrow();
  });

  it('refuses a tampered ciphertext', () => {
    const [version, iv, tag, ciphertext] = encryptKyc(PLAIN, CTX).split(':');
    const flipped = (ciphertext[0] === 'A' ? 'B' : 'A') + ciphertext.slice(1);
    expect(() => decryptKyc([version, iv, tag, flipped].join(':'), CTX)).toThrow();
  });

  it('refuses a tampered tag', () => {
    const [version, iv, tag, ciphertext] = encryptKyc(PLAIN, CTX).split(':');
    const flipped = (tag[0] === 'A' ? 'B' : 'A') + tag.slice(1);
    expect(() => decryptKyc([version, iv, flipped, ciphertext].join(':'), CTX)).toThrow();
  });

  it('refuses an IV or a tag of the wrong length', () => {
    const [version, iv, tag, ciphertext] = encryptKyc(PLAIN, CTX).split(':');
    const short = Buffer.alloc(8).toString('base64url');
    expect(thrownBy(() => decryptKyc([version, short, tag, ciphertext].join(':'), CTX)).message).toMatch(/unknown format/);
    expect(thrownBy(() => decryptKyc([version, iv, short, ciphertext].join(':'), CTX)).message).toMatch(/unknown format/);
  });

  it('refuses an unknown version', () => {
    expect(() => decryptKyc(encryptKyc(PLAIN, CTX).replace(/^v1:/, 'v2:'), CTX)).toThrow();
  });

  it('refuses malformed input without echoing it', () => {
    const error = thrownBy(() => decryptKyc('secret-looking-value', CTX));
    expect(error.message).toMatch(/unknown format/);
    expect(error.message).not.toContain('secret-looking-value');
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
