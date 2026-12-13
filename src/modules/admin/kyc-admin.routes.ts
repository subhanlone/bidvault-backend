import { Router, type Response } from 'express';
import { z } from 'zod';
import { asyncHandler } from '../../utils/async-handler.js';
import { fail, ok } from '../../utils/response.js';
import { requireAuth } from '../../middleware/auth.js';
import { sendValidationError, validateBody } from '../../middleware/validate.js';
import { parseLimit } from '../../utils/pagination.js';
import { bankDecisionSchema, bankQueueQuerySchema, kycDecisionSchema, kycQueueQuerySchema } from '../../openapi/requests.js';
import {
  approveBankChange,
  approveVerification,
  getBankChangeDetail,
  getVerificationDetail,
  listBankChanges,
  listVerifications,
  rejectBankChange,
  rejectVerification,
  requestReverification,
  type KycDecisionResult,
} from '../../services/kyc-review.service.js';

/**
 * Seller KYC, the admin's side (spec 6.7). Mounted under /api/v1/admin. Every route is for admins
 * only; the detail is the one place a CNIC number or an IBAN is ever decrypted.
 */
const router = Router();

function answer(res: Response, result: KycDecisionResult, status: string, missing = 'Verification not found.'): void {
  if (result.kind === 'not-found') {
    fail(res, missing, 404);
    return;
  }
  if (result.kind === 'conflict') {
    fail(res, result.message, 409);
    return;
  }
  ok(res, { status });
}

router.get(
  '/seller-verifications',
  requireAuth(['ADMIN']),
  asyncHandler(async (req, res) => {
    const parsed = kycQueueQuerySchema.safeParse(req.query);
    if (!parsed.success) {
      sendValidationError(res, z.flattenError(parsed.error).fieldErrors);
      return;
    }
    const query = parsed.data;
    ok(
      res,
      await listVerifications({
        status: query.status ?? 'PENDING',
        search: query.q?.trim() || undefined,
        cursor: query.cursor,
        limit: parseLimit(query.limit),
      }),
    );
  }),
);

router.get(
  '/seller-verifications/:id',
  requireAuth(['ADMIN']),
  asyncHandler(async (req, res) => {
    // Decrypted identity documents: never kept by a browser or a proxy.
    res.setHeader('Cache-Control', 'no-store');
    const detail = await getVerificationDetail(req.params.id, req.auth!.userId);
    if (!detail) {
      fail(res, 'Verification not found.', 404);
      return;
    }
    ok(res, detail);
  }),
);

router.post(
  '/seller-verifications/:id/approve',
  requireAuth(['ADMIN']),
  asyncHandler(async (req, res) => {
    answer(res, await approveVerification(req.params.id, req.auth!.userId), 'APPROVED');
  }),
);

router.post(
  '/seller-verifications/:id/reject',
  requireAuth(['ADMIN']),
  validateBody(kycDecisionSchema),
  asyncHandler<z.infer<typeof kycDecisionSchema>>(async (req, res) => {
    answer(res, await rejectVerification(req.params.id, req.auth!.userId, req.body.reason, req.body.note), 'REJECTED');
  }),
);

// An approved seller is asked for new documents (spec 6.12).
router.post(
  '/seller-verifications/:id/request-reverification',
  requireAuth(['ADMIN']),
  validateBody(kycDecisionSchema),
  asyncHandler<z.infer<typeof kycDecisionSchema>>(async (req, res) => {
    answer(res, await requestReverification(req.params.id, req.auth!.userId, req.body.reason, req.body.note), 'REVERIFY_REQUIRED');
  }),
);

// ---- bank account changes (spec 6.7) ------------------------------------------------------------

const BANK_CHANGE_NOT_FOUND = 'Bank account change not found.';

router.get(
  '/seller-bank-accounts',
  requireAuth(['ADMIN']),
  asyncHandler(async (req, res) => {
    const parsed = bankQueueQuerySchema.safeParse(req.query);
    if (!parsed.success) {
      sendValidationError(res, z.flattenError(parsed.error).fieldErrors);
      return;
    }
    const query = parsed.data;
    ok(
      res,
      await listBankChanges({
        status: query.status ?? 'PENDING',
        search: query.q?.trim() || undefined,
        cursor: query.cursor,
        limit: parseLimit(query.limit),
      }),
    );
  }),
);

router.get(
  '/seller-bank-accounts/:id',
  requireAuth(['ADMIN']),
  asyncHandler(async (req, res) => {
    // Decrypted IBANs: never kept by a browser or a proxy.
    res.setHeader('Cache-Control', 'no-store');
    const detail = await getBankChangeDetail(req.params.id, req.auth!.userId);
    if (!detail) {
      fail(res, BANK_CHANGE_NOT_FOUND, 404);
      return;
    }
    ok(res, detail);
  }),
);

router.post(
  '/seller-bank-accounts/:id/approve',
  requireAuth(['ADMIN']),
  asyncHandler(async (req, res) => {
    answer(res, await approveBankChange(req.params.id, req.auth!.userId), 'APPROVED', BANK_CHANGE_NOT_FOUND);
  }),
);

router.post(
  '/seller-bank-accounts/:id/reject',
  requireAuth(['ADMIN']),
  validateBody(bankDecisionSchema),
  asyncHandler<z.infer<typeof bankDecisionSchema>>(async (req, res) => {
    answer(res, await rejectBankChange(req.params.id, req.auth!.userId, req.body.reason, req.body.note), 'REJECTED', BANK_CHANGE_NOT_FOUND);
  }),
);

export default router;
