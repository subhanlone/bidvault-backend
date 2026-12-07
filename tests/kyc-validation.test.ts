import { describe, expect, it } from 'vitest';
import { isValidPkIban, kycFolder, KYC_BANKS, normalizeCnic, normalizeIban } from '../src/config/kyc.js';

describe('normalizeCnic', () => {
  it('strips the dashes from the usual format', () => {
    expect(normalizeCnic('35202-1234567-1')).toBe('3520212345671');
  });

  it('accepts 13 bare digits', () => {
    expect(normalizeCnic('3520212345671')).toBe('3520212345671');
  });

  it.each(['35202-1234567', '35202123456712', '3520a12345671', '', '35202-12345671-'])(
    'rejects %j',
    (input) => {
      expect(normalizeCnic(input)).toBeNull();
    },
  );
});

describe('isValidPkIban', () => {
  it('accepts a valid IBAN after normalising spaces and case', () => {
    expect(isValidPkIban(normalizeIban('pk36 scbl 0000 0011 2345 6702'))).toBe(true);
  });

  it('rejects the same IBAN with one digit changed', () => {
    expect(isValidPkIban(normalizeIban('pk36 scbl 0000 0011 2345 6703'))).toBe(false);
  });

  it('rejects an IBAN from another country even when its checksum is right', () => {
    expect(isValidPkIban('GB82WEST12345698765432')).toBe(false);
  });

  it('rejects the wrong length and lower case', () => {
    expect(isValidPkIban('PK36SCBL000000112345670')).toBe(false);
    expect(isValidPkIban('pk36scbl0000001123456702')).toBe(false);
  });
});

describe('KYC constants', () => {
  it('names the folder after the KYC environment', () => {
    expect(kycFolder('test')).toBe('bidvault/kyc/test');
  });

  it('ends the bank list with OTHER and has no duplicates', () => {
    expect(KYC_BANKS.at(-1)).toBe('OTHER');
    expect(new Set(KYC_BANKS).size).toBe(KYC_BANKS.length);
  });
});
