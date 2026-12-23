/**
 * The Safepay part of the environment check, apart from config/env.ts for the same reasons as
 * kyc-env.ts. env.ts runs it on process.env and exits when it returns any message.
 *
 * No variable set means the bidder deposit is off. A half-filled set is a mistake, so it stops the
 * server instead of quietly switching the feature off.
 *
 * Messages name the variable and never include its value.
 */

const REQUIRED = ['SAFEPAY_ENVIRONMENT', 'SAFEPAY_PUBLIC_KEY', 'SAFEPAY_SECRET_KEY'] as const;

export function checkSafepayEnv(raw: Record<string, string | undefined>): string[] {
  const has = (name: string) => (raw[name] ?? '').trim() !== '';
  const messages: string[] = [];

  if ([...REQUIRED, 'SAFEPAY_WEBHOOK_SECRET'].some(has)) {
    for (const name of REQUIRED) {
      if (!has(name)) messages.push(`${name} is required when any other SAFEPAY_ variable is set.`);
    }
    // Safepay cannot call a webhook on localhost, so only a deployment has a secret to give.
    if (raw.NODE_ENV === 'production' && !has('SAFEPAY_WEBHOOK_SECRET')) {
      messages.push('SAFEPAY_WEBHOOK_SECRET is required in production when any other SAFEPAY_ variable is set.');
    }
  }

  if (has('SAFEPAY_ENVIRONMENT') && !['sandbox', 'production'].includes(raw.SAFEPAY_ENVIRONMENT!.trim())) {
    messages.push('SAFEPAY_ENVIRONMENT must be sandbox or production.');
  }

  if (has('SAFEPAY_API_HOST')) {
    if (raw.NODE_ENV === 'production' || raw.SAFEPAY_ENVIRONMENT?.trim() === 'production') {
      messages.push('SAFEPAY_API_HOST is for tests against a stub and must not be set in production.');
    }
    if (!URL.canParse(raw.SAFEPAY_API_HOST!.trim())) messages.push('SAFEPAY_API_HOST must be a full address, such as http://127.0.0.1:4010.');
  }

  return messages;
}
