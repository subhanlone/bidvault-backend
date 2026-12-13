import { Router } from 'express';
import type { z } from 'zod';
import { asyncHandler } from '../../utils/async-handler.js';
import { fail, ok } from '../../utils/response.js';
import { requireAuth } from '../../middleware/auth.js';
import { sendValidationError, validateBody } from '../../middleware/validate.js';
import { kycSubmitRateLimit, kycUploadSignatureRateLimit } from '../../middleware/rate-limit.js';
import { bankChangeSchema, submitKycSchema } from '../../openapi/requests.js';
import { signKycUpload } from '../../services/kyc-storage.service.js';
import { getKycStatus, mayUploadKyc, requestBankChange, submitKyc } from '../../services/seller-kyc.service.js';

/**
 * Seller KYC, the seller's side (spec 6.4, 6.5, 6.12). Mounted under /api/v1/seller.
 *
 * Every route is open to any signed-in non-admin account (`BUYER` admits sellers too), because a
 * paused seller is no longer `isSeller` yet must be able to appeal. Who may do what is decided by
 * the service from the account's own rows.
 */
const router = Router();

const NOT_SELLER = 'Become a seller before verifying your identity.';

// Signed parameters for ONE photo; the client asks again for the second (the public id is signed).
router.post(
  '/kyc/upload-signature',
  requireAuth(['BUYER']),
  kycUploadSignatureRateLimit,
  asyncHandler(async (req, res) => {
    const userId = req.auth!.userId;
    if (!(await mayUploadKyc(userId))) {
      fail(res, NOT_SELLER, 403, 'not-seller');
      return;
    }
    ok(res, signKycUpload(userId));
  }),
);

router.get(
  '/kyc',
  requireAuth(['BUYER']),
  asyncHandler(async (req, res) => {
    // Personal data, even if only the last digits: never cached by a browser or a proxy.
    res.setHeader('Cache-Control', 'no-store');
    ok(res, await getKycStatus(req.auth!.userId));
  }),
);

router.post(
  '/kyc',
  requireAuth(['BUYER']),
  // After validation: a request refused as invalid never reaches the CNIC check the limit guards.
  validateBody(submitKycSchema),
  kycSubmitRateLimit,
  asyncHandler<z.infer<typeof submitKycSchema>>(async (req, res) => {
    const result = await submitKyc(req.auth!.userId, req.body);
    switch (result.kind) {
      case 'ok':
        res.setHeader('Cache-Control', 'no-store');
        ok(res, result.status, 201);
        return;
      case 'not-seller':
        fail(res, NOT_SELLER, 403, 'not-seller');
        return;
      case 'kyc-pending':
        fail(res, 'Your documents are already waiting for review.', 409, 'kyc-pending');
        return;
      case 'kyc-approved':
        fail(res, 'Your identity is already verified.', 409, 'kyc-approved');
        return;
      case 'cnic-in-use':
        fail(res, 'This CNIC is already linked to another account. Contact support.', 409, 'cnic-in-use');
        return;
      case 'cnic-changed':
        fail(res, 'Use the same CNIC as before, or contact support.', 409, 'cnic-changed');
        return;
      case 'bad-image':
        fail(res, 'Take the photos again.', 422, 'bad-image');
        return;
    }
  }),
);

// A new payout account, after approval (spec 6.5). It waits for an admin; the seller is warned.
router.post(
  '/bank-account',
  requireAuth(['BUYER']),
  validateBody(bankChangeSchema),
  asyncHandler<z.infer<typeof bankChangeSchema>>(async (req, res) => {
    const result = await requestBankChange(req.auth!.userId, req.body);
    switch (result.kind) {
      case 'ok':
        res.setHeader('Cache-Control', 'no-store');
        ok(res, result.status, 201);
        return;
      case 'not-approved':
        fail(res, 'Verify your identity before changing your payout account.', 409, 'not-approved');
        return;
      case 'change-pending':
        fail(res, 'A payout account is already waiting for review.', 409, 'bank-change-pending');
        return;
      case 'same-iban':
        sendValidationError(res, { iban: ['This is already your payout account.'] });
        return;
    }
  }),
);

export default router;
