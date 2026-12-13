import type { User } from '@prisma/client';
import { prisma } from '../db/prisma.js';
import { SELLER_TERMS_VERSION } from '../config/seller.js';
import { invalidateUserStatusCache } from './user-status.service.js';
import { sellerWelcomeMessage } from './seller-limit.service.js';

export { SELLER_TERMS_VERSION };

export interface EnrollSellerInput {
  termsVersion: string;
  city: string;
  province: string;
  phone?: string;
  bio?: string;
}

export type EnrollSellerResult =
  | { kind: 'ok'; user: User }
  | { kind: 'not-found' }
  | { kind: 'revoked' }
  | { kind: 'terms-changed' };

/**
 * B5: turns an account into a seller. Instant -- there is no approval step; the safeguards are the
 * terms they accept, the details they give and (in the next PR) a monthly listing limit for new
 * sellers.
 *
 * Idempotent: an account that is already a seller gets its current record back, untouched. That is
 * what makes a double-click, a retry after a dropped response, or a stale second tab harmless --
 * it never overwrites the details or the acceptance time of the first enrolment, and never writes
 * a second audit row. The row lock is what makes that true for two requests in flight at once.
 */
export async function enrollSeller(userId: string, input: EnrollSellerInput): Promise<EnrollSellerResult> {
  const outcome = await prisma.$transaction(async (tx) => {
    const [row] = await tx.$queryRaw<Array<{ id: string; isSeller: boolean; sellerRevokedAt: Date | null }>>`
      SELECT id, "isSeller", "sellerRevokedAt" FROM "User" WHERE id = ${userId} FOR UPDATE
    `;
    if (!row) return { kind: 'not-found' as const };
    if (row.isSeller) {
      return { kind: 'ok' as const, user: await tx.user.findUniqueOrThrow({ where: { id: userId } }) };
    }
    // B5 PR 3b: an admin paused this account's selling. Only an admin's restore gives it back; enrolling
    // again must not, or the pause would last as long as it takes to tick the terms box.
    if (row.sellerRevokedAt) return { kind: 'revoked' as const };
    if (input.termsVersion !== SELLER_TERMS_VERSION) return { kind: 'terms-changed' as const };

    const now = new Date();
    const user = await tx.user.update({
      where: { id: userId },
      data: {
        isSeller: true,
        sellerSince: now,
        sellerTermsAcceptedAt: now,
        sellerTermsVersion: input.termsVersion,
        // Seller KYC: ageConfirmedAt is no longer written. The CNIC a seller verifies with shows
        // their age (one is issued at 18), so the old 18+ checkbox is gone.
        sellerCity: input.city,
        sellerProvince: input.province,
        sellerPhone: input.phone ?? null,
        sellerBio: input.bio ?? null,
      },
    });
    await tx.auditLog.create({
      data: {
        actorUserId: userId,
        action: 'SELLER_ENROLLED',
        entityType: 'User',
        entityId: userId,
        // Which terms, not the personal details: the audit trail says it happened, the user row
        // says what was given.
        metadata: { termsVersion: input.termsVersion, province: input.province },
      },
    });
    // B5 PR 3a (section 3.6): the welcome states the monthly limit the new seller starts with.
    await tx.notification.create({
      data: { userId, type: 'SELLER_WELCOME', title: 'Welcome to selling on BidVault', message: await sellerWelcomeMessage() },
    });
    return { kind: 'ok' as const, user };
  });

  if (outcome.kind === 'ok') invalidateUserStatusCache(userId);
  return outcome;
}
