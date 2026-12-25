import type { Prisma } from '@prisma/client';
import { notAnonymized } from './account.service.js';

/**
 * What Safepay payments have in common, whatever they are for: a bidder's deposit or what a winner still
 * owes on their sale. What a payment means is decided by the service of its kind (deposit.service.ts,
 * sale-payment.service.ts), and safepay-return.service.ts sends money back.
 */
export type PaymentKind = 'DEPOSIT' | 'SALE';

/** Puts paid payments in line to be sent back. */
export async function queueReturns(tx: Prisma.TransactionClient, paymentIds: string[], now: Date): Promise<void> {
  await tx.safepayPayment.updateMany({ where: { id: { in: paymentIds } }, data: { refundStatus: 'PENDING', refundNextTryAt: now } });
}

/** A person has to look at a payment. */
export async function notifyAdmins(tx: Prisma.TransactionClient, kind: PaymentKind, title: string, message: string): Promise<void> {
  const admins = await tx.user.findMany({ where: { role: 'ADMIN', status: 'ACTIVE', ...notAnonymized }, select: { id: true } });
  const type = kind === 'SALE' ? 'PAYMENT_NEEDS_ADMIN' : 'DEPOSIT_NEEDS_ADMIN';
  await tx.notification.createMany({ data: admins.map((a) => ({ userId: a.id, type, title, message })) });
}
