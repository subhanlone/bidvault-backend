import type { NextFunction, Request, Response } from 'express';
import { fail } from '../utils/response.js';
import { hasApprovedKyc } from '../services/seller-kyc.service.js';

/**
 * Seller KYC, the listing gate (spec 6.6): the caller must have an APPROVED identity verification.
 * Placed after requireAuth, on the routes that put an item up for review (create, the image
 * signature, edit/resubmit) and on relisting an unpaid sale (decision D2). Nothing about a sale
 * already made is gated: shipping, payout, disputes and reviews carry on without it.
 */
export async function requireApprovedKyc(req: Request, res: Response, next: NextFunction): Promise<void> {
  if (!(await hasApprovedKyc(req.auth!.userId))) {
    fail(res, 'Verify your identity before listing items.', 403, 'kyc-required');
    return;
  }
  next();
}
