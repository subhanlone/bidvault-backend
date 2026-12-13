/**
 * Seller KYC: constants and input validators (spec 6.2, 6.3, 6.8).
 *
 * Side-effect-free with no imports, like config/seller.ts, so the request schemas -- which the
 * OpenAPI generator imports -- can use it without dragging in Prisma or the environment.
 */

/**
 * Which Cloudinary folder family and which pool of records a process belongs to. Set per
 * deployment through KYC_ENV (see config/kyc-env.ts); deliberately independent of NODE_ENV.
 */
export const KYC_ENVS = ['production', 'development', 'test'] as const;
export type KycEnv = (typeof KYC_ENVS)[number];

/**
 * The banks a seller can pick as the payout account's bank. Source: the State Bank of Pakistan's
 * list of scheduled banks (full official names; conventional, Islamic, specialised, foreign).
 * 'OTHER' is last and covers any bank not listed. Served to the frontend through GET /seller/kyc
 * (`banks`), so this is the one place the list lives.
 */
export const KYC_BANKS: readonly string[] = [
  // Public sector
  'National Bank of Pakistan',
  'The Bank of Khyber',
  'The Bank of Punjab',
  'Sindh Bank Limited',
  'First Women Bank Limited',
  // Private, conventional
  'Allied Bank Limited',
  'Askari Bank Limited',
  'Bank Alfalah Limited',
  'Bank AL Habib Limited',
  'Faysal Bank Limited',
  'Habib Bank Limited',
  'Habib Metropolitan Bank Limited',
  'JS Bank Limited',
  'MCB Bank Limited',
  'Soneri Bank Limited',
  'Silk Bank Limited',
  'United Bank Limited',
  // Islamic
  'Al Baraka Bank (Pakistan) Limited',
  'BankIslami Pakistan Limited',
  'Dubai Islamic Bank Pakistan Limited',
  'Meezan Bank Limited',
  // Specialised
  'Zarai Taraqiati Bank Limited',
  'Punjab Provincial Cooperative Bank Limited',
  // Foreign
  'Standard Chartered Bank (Pakistan) Limited',
  'Citibank N.A.',
  'Deutsche Bank AG',
  'Industrial and Commercial Bank of China Limited',
  'Bank of China Limited',
  'OTHER',
];

/** How long a signed URL for a KYC image stays valid. */
export const KYC_IMAGE_URL_TTL_SECONDS = 300;

/** How long KYC records are kept after the account relationship ends. */
export const KYC_RETENTION_YEARS = 5;

/** An uploaded KYC image not attached to a submission after this long is deleted as an orphan. */
export const KYC_ORPHAN_AGE_MS = 24 * 60 * 60 * 1000;

/** The worker's KYC sweep (the five-year purge and the orphan uploads) runs once a day... */
export const KYC_SWEEP_INTERVAL_MS = 24 * 60 * 60 * 1000;
/** ...and once a minute after the worker starts, so a redeploy does not push it back a day. */
export const KYC_SWEEP_FIRST_RUN_MS = 60 * 1000;

/** The Cloudinary folder KYC images live in for one KYC_ENV. */
export function kycFolder(env: KycEnv): string {
  return `bidvault/kyc/${env}`;
}

/** 13 digits from `#####-#######-#` or 13 bare digits; anything else is null. */
export function normalizeCnic(input: string): string | null {
  const trimmed = input.trim();
  const match = /^(\d{5})-(\d{7})-(\d)$/.exec(trimmed);
  if (match) {
    return `${match[1]}${match[2]}${match[3]}`;
  }
  return /^\d{13}$/.test(trimmed) ? trimmed : null;
}

/** Spaces removed, uppercased. Does not validate. */
export function normalizeIban(input: string): string {
  return input.replace(/\s+/g, '').toUpperCase();
}

/** A Pakistani IBAN: `PK` + 2 check digits + 4-letter bank code + 16 digits, ISO 13616 mod-97 = 1. */
export function isValidPkIban(iban: string): boolean {
  if (!/^PK\d{2}[A-Z]{4}\d{16}$/.test(iban)) {
    return false;
  }
  // Move the first four characters to the end, turn letters into numbers (A=10 ... Z=35), and
  // reduce digit by digit so the number never has to fit a float.
  const rearranged = iban.slice(4) + iban.slice(0, 4);
  let remainder = 0;
  for (const char of rearranged) {
    const value = char >= 'A' && char <= 'Z' ? String(char.charCodeAt(0) - 55) : char;
    for (const digit of value) {
      remainder = (remainder * 10 + Number(digit)) % 97;
    }
  }
  return remainder === 1;
}
