import { IdempotencyRepository } from '../repositories/idempotency.repository';
import { OrderRepository } from '../repositories/order.repository';
import { chargeCustomer } from './processor.service';

// ---------------------------------------------------------------------------
// DTOs
// ---------------------------------------------------------------------------

export interface ChargeRequestDto {
  idempotencyKey: string;
  userId: string;
  /** Amount in smallest currency unit (e.g. cents). Never use floats. */
  amount: number;
  items: Record<string, unknown>[];
}

export interface ChargeResponseDto {
  orderId: string;
  chargeId?: string;
  amount: number;
  userId: string;
  processedAt?: string;
  checkoutUrl?: string;
}

// ---------------------------------------------------------------------------
// Internal constants
// ---------------------------------------------------------------------------

/** How long (ms) to poll while another request is processing the same key. */
const POLL_TIMEOUT_MS = 10_000;
/** Interval (ms) between poll attempts. */
const POLL_INTERVAL_MS = 100;

// ---------------------------------------------------------------------------
// Custom errors — let the route layer map these to HTTP status codes
// ---------------------------------------------------------------------------

export class DuplicateInFlightError extends Error {
  constructor(key: string) {
    super(`Key "${key}" is currently being processed by another request.`);
    this.name = 'DuplicateInFlightError';
  }
}

export class ProcessingTimeoutError extends Error {
  constructor(key: string) {
    super(`Timed out waiting for key "${key}" to complete processing.`);
    this.name = 'ProcessingTimeoutError';
  }
}

// ---------------------------------------------------------------------------
// ChargeService
// ---------------------------------------------------------------------------

/**
 * ChargeService
 *
 * Orchestrates idempotent charge processing. The core guarantee:
 *
 *   For any given idempotencyKey, chargeCustomer() and createOrder()
 *   are executed **exactly once**, even under 50 simultaneous requests.
 *
 * ─── How the race condition is eliminated ────────────────────────────────
 *
 * The naive approach (read → check → insert) has a TOCTOU race:
 *   all 50 requests read null simultaneously, then all 50 try to insert.
 *
 * The correct approach is **insert-first**:
 *   1. Attempt insertOne({key, status:'processing'})
 *   2. MongoDB's unique index on idempotency_key ensures only ONE insert
 *      succeeds. The other 49 get MongoServerError E11000 immediately.
 *   3. The "winner" proceeds with business logic.
 *   4. The "losers" poll until the winner completes, then return the
 *      cached response — no reprocessing, no double charge.
 *
 * ─── Crash safety ────────────────────────────────────────────────────────
 *
 * If the process crashes after chargeCustomer() but before completeRequest():
 *   - The record stays at status='processing' indefinitely.
 *   - On server restart, startupCleanup() marks stale 'processing' records
 *     (older than STALE_PROCESSING_TTL_MS) as 'failed'.
 *   - The client retries → sees 'failed' → we reprocess.
 *   - ⚠ This can cause a double charge if the payment gateway already
 *     processed the first attempt. Mitigation: pass idempotencyKey to the
 *     payment SDK (Stripe natively supports this via idempotency_key header).
 */
export class ChargeService {
  private readonly idempotencyRepo: IdempotencyRepository;
  private readonly orderRepo: OrderRepository;

  constructor() {
    this.idempotencyRepo = new IdempotencyRepository();
    this.orderRepo = new OrderRepository();
  }

  // ── Public API ────────────────────────────────────────────────────────────

  /**
   * processCharge(dto)
   *
   * Entry point for the POST /charge handler.
   *
   * Returns { response, isNew }:
   *   isNew = true  → fresh execution, respond 201 Created
   *   isNew = false → replayed from cache, respond 200 OK
   */
  async processCharge(
    dto: ChargeRequestDto,
  ): Promise<{ response: ChargeResponseDto; isNew: boolean }> {
    const { idempotencyKey } = dto;

    // ── STEP 1: Atomic Claim ───────────────────────────────────────────────
    //
    // Try to insert a 'processing' record. MongoDB's unique index makes this
    // a compare-and-insert in a single round-trip — no separate SELECT needed.
    //
    // Winner (insert succeeds) → proceeds to STEP 2.
    // Losers (E11000)          → jump to STEP 1b (poll loop).
    // ─────────────────────────────────────────────────────────────────────

    let iAmTheWinner = false;

    try {
      await this.idempotencyRepo.createProcessingRecord(idempotencyKey);
      iAmTheWinner = true;
    } catch (err) {
      if (!IdempotencyRepository.isDuplicateKeyError(err)) {
        // Unexpected DB error — propagate immediately.
        throw err;
      }
      // E11000 — another request (or a previous attempt) already claimed
      // this key. Fall through to the poll loop below.
    }

    // ── STEP 1b: Poll Loop (losers only) ──────────────────────────────────
    //
    // Poll until the winner transitions the record to 'completed' or 'failed'.
    // After POLL_TIMEOUT_MS we give up and return 202 so the client can retry.
    // ─────────────────────────────────────────────────────────────────────

    if (!iAmTheWinner) {
      return this._waitForCompletion(idempotencyKey);
    }

    // ── STEP 2: Execute Business Logic (winner only) ──────────────────────
    //
    // Order of operations is deliberate — see README Q2 for full reasoning:
    //
    //   a. createOrder()    — write to DB first (idempotent on retry if we add
    //                          a unique constraint on orderId+key)
    //   b. chargeCustomer() — external call with intentional 300ms delay
    //   c. completeRequest()— atomically save cached response
    //
    // If we crash between (b) and (c), the record stays 'processing'.
    // Startup cleanup marks it 'failed', client retries, we re-run.
    // The payment-gateway-level idempotency key prevents double charging.
    // ─────────────────────────────────────────────────────────────────────

    try {
      // (a) Persist the order document
      const order = await this.orderRepo.createOrder({
        user_id: dto.userId,
        amount: dto.amount,
        items: dto.items,
      });

      // (b) Call the payment processor
      const chargeResult = await chargeCustomer(
        dto.userId,
        dto.amount,
        order._id.toString(),
        idempotencyKey,
      );

      // (c) Build and cache the response
      const responsePayload: ChargeResponseDto = {
        orderId: order._id.toString(),
        chargeId: chargeResult.chargeId,
        amount: chargeResult.amount,
        userId: dto.userId,
        processedAt: chargeResult.processedAt,
        checkoutUrl: chargeResult.checkoutUrl,
      };

      await this.idempotencyRepo.completeRequest(
        idempotencyKey,
        JSON.stringify(responsePayload),
      );

      return { response: responsePayload, isNew: true };
    } catch (err) {
      // Mark the key as failed so clients can retry with the same key.
      await this.idempotencyRepo.failRequest(idempotencyKey);
      throw err;
    }
  }

  // ── Private Helpers ───────────────────────────────────────────────────────

  /**
   * _waitForCompletion(key)
   *
   * Polls the idempotency record until the winner finishes processing.
   * Returns the cached response when status transitions to 'completed'.
   * Throws ProcessingTimeoutError if POLL_TIMEOUT_MS is exceeded.
   */
  private async _waitForCompletion(
    key: string,
  ): Promise<{ response: ChargeResponseDto; isNew: boolean }> {
    const deadline = Date.now() + POLL_TIMEOUT_MS;

    while (Date.now() < deadline) {
      const record = await this.idempotencyRepo.getByKey(key);

      if (!record) {
        // Edge case: record was deleted between our E11000 and this read.
        // Treat as a retryable failure.
        throw new Error(`Idempotency record for key "${key}" disappeared unexpectedly.`);
      }

      if (record.status === 'completed' && record.response) {
        // Winner finished — replay the cached response.
        return {
          response: JSON.parse(record.response) as ChargeResponseDto,
          isNew: false,
        };
      }

      if (record.status === 'failed') {
        // Winner failed — signal the client to retry with a fresh key or
        // the same key (our failRequest() makes the key retryable).
        throw new Error(`Processing failed for key "${key}". Please retry.`);
      }

      // Still 'processing' — wait and poll again.
      await _sleep(POLL_INTERVAL_MS);
    }

    throw new ProcessingTimeoutError(key);
  }
}

// ---------------------------------------------------------------------------
// Private helpers
// ---------------------------------------------------------------------------

const _sleep = (ms: number): Promise<void> =>
  new Promise(resolve => setTimeout(resolve, ms));
