import { Router, Request, Response, NextFunction } from 'express';
import { ChargeService, ChargeRequestDto, ProcessingTimeoutError } from '../services/charge.service';

const router = Router();
const chargeService = new ChargeService();

// ---------------------------------------------------------------------------
// Validation helpers
// ---------------------------------------------------------------------------

/**
 * validateChargeBody(body)
 *
 * Validates the incoming POST /charge request body.
 * Returns an error message string if validation fails, or null if valid.
 */
function validateChargeBody(body: unknown): string | null {
  if (!body || typeof body !== 'object') {
    return 'Request body must be a JSON object.';
  }

  const b = body as Record<string, unknown>;

  if (typeof b.idempotencyKey !== 'string' || b.idempotencyKey.trim() === '') {
    return '"idempotencyKey" is required and must be a non-empty string.';
  }
  if (b.idempotencyKey.length > 255) {
    return '"idempotencyKey" must not exceed 255 characters.';
  }
  if (typeof b.userId !== 'string' || b.userId.trim() === '') {
    return '"userId" is required and must be a non-empty string.';
  }
  if (typeof b.amount !== 'number' || !Number.isInteger(b.amount) || b.amount < 1) {
    return '"amount" must be a positive integer (smallest currency unit, e.g. cents).';
  }
  if (!Array.isArray(b.items) || b.items.length === 0) {
    return '"items" must be a non-empty array.';
  }

  return null;
}

// ---------------------------------------------------------------------------
// POST /charge
// ---------------------------------------------------------------------------

/**
 * POST /charge
 *
 * Accepts a payment/order webhook payload and processes it exactly once
 * per idempotencyKey, regardless of how many concurrent requests arrive
 * with the same key.
 *
 * Request body:
 *   {
 *     "idempotencyKey": "abc-123",   // Unique key from the payment gateway
 *     "userId":         "u1",
 *     "amount":         250,          // In smallest unit (cents), integer only
 *     "items":          [...]
 *   }
 *
 * Response codes:
 *   201 Created          → Fresh charge processed successfully
 *   200 OK               → Duplicate request — returning cached response
 *   202 Accepted         → Still processing (timed out waiting); client should retry
 *   422 Unprocessable    → Validation error in request body
 *   500 Internal Server  → Unexpected error
 */
router.post(
  '/',
  async (req: Request, res: Response, next: NextFunction): Promise<void> => {
    // ── 1. Validate ──────────────────────────────────────────────────────────
    const validationError = validateChargeBody(req.body);
    if (validationError) {
      res.status(422).json({
        success: false,
        error: 'VALIDATION_ERROR',
        message: validationError,
      });
      return;
    }

    const dto: ChargeRequestDto = {
      idempotencyKey: (req.body as ChargeRequestDto).idempotencyKey.trim(),
      userId:         (req.body as ChargeRequestDto).userId.trim(),
      amount:         (req.body as ChargeRequestDto).amount,
      items:          (req.body as ChargeRequestDto).items,
    };

    // ── 2. Process ───────────────────────────────────────────────────────────
    try {
      const { response, isNew } = await chargeService.processCharge(dto);

      const statusCode = isNew ? 201 : 200;

      res.status(statusCode).json({
        success: true,
        idempotent: !isNew,
        data: response,
        checkoutUrl: response.checkoutUrl,
      });
    } catch (err) {
      if (err instanceof ProcessingTimeoutError) {
        // Still processing — tell the client to retry
        res.status(202).json({
          success: false,
          error: 'STILL_PROCESSING',
          message: (err as Error).message,
        });
        return;
      }

      // All other errors — pass to global error handler
      next(err);
    }
  },
);

export default router;
