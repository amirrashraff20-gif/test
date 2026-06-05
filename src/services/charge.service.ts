import mongoose from 'mongoose';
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
/** Initial backoff delay (ms) — first poll fires quickly to catch fast winners. */
const POLL_INITIAL_MS = 100;
/** Maximum backoff delay (ms) — caps the exponential growth. */
const POLL_MAX_MS = 1_600;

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
 * ─── Order of operations (critical for correctness) ──────────────────────
 *
 *   1. claimOrReset()   — atomically claim the idempotency key.
 *   2. chargeCustomer() — call the payment gateway (external, fallible).
 *   3. createOrder()    — persist the Order document ONLY after payment succeeds.
 *   4. completeRequest()— cache the response.
 *
 * WHY charge before createOrder?
 *
 *   The old order (createOrder → chargeCustomer) produced **Orphan Orders**:
 *   if the charge failed, the DB contained an Order with no corresponding
 *   payment. This is a dangling record that corrupts analytics, inventory,
 *   and any downstream system that assumes Order ≡ paid.
 *
 *   By charging first, an Order is ONLY written when money has actually moved.
 *   A failed charge leaves zero DB side-effects — the idempotency key is
 *   marked 'failed' and the client can retry cleanly.
 *
 * HOW we still pass orderId to the payment gateway:
 *
 *   Kashier's HPP URL requires an orderId to build the hash. We generate a
 *   MongoDB ObjectId **in memory** (zero DB writes) before calling
 *   chargeCustomer(), then pass that pre-generated id to createOrder() on
 *   success so the DB document gets the exact same _id. This is safe because
 *   MongoDB ObjectIds are UUIDs — collision probability is negligible.
 *
 * ─── How the race condition is eliminated ────────────────────────────────
 *
 * The naive approach (read → check → insert) has a TOCTOU race:
 *   all 50 requests read null simultaneously, then all 50 try to insert.
 *
 * The correct approach is **atomic claim-or-reset**:
 *   1. Call claimOrReset(key) — a single findOneAndUpdate+upsert round-trip.
 *   2. Three outcomes, all handled atomically by MongoDB:
 *        • Key is NEW      → upserted as 'processing'. Caller is the winner.
 *        • Key is 'failed' → reset to 'processing'. Caller is the winner.
 *        • Key is 'processing' or 'completed' → unique index fires E11000.
 *   3. The "winner" proceeds with business logic.
 *   4. The "losers" (E11000) poll until the winner completes, then return
 *      the cached response — no reprocessing, no double charge.
 *
 * ─── Crash safety ────────────────────────────────────────────────────────
 *
 * If the process crashes after chargeCustomer() but before completeRequest():
 *   - The record stays at status='processing' indefinitely.
 *   - On server restart, startupCleanup() marks stale 'processing' records
 *     as 'failed'. The client retries → claimOrReset() reclaims it → reprocess.
 *   - ⚠ Double-charge risk: pass idempotencyKey to the payment gateway as its
 *     own idempotency key (Stripe: idempotency_key header; Kashier: orderId).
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

    // ── STEP 1: Atomic Claim-or-Reset ───────────────────────────────────────
    //
    // claimOrReset() is a single findOneAndUpdate+upsert round-trip:
    //   • Key is NEW      → upserted as 'processing' → we are the winner.
    //   • Key is 'failed' → reset to 'processing'   → we are the winner.
    //   • Key is 'processing'/'completed' → E11000 from unique index.
    //
    // Winner (claim succeeds) → proceeds to STEP 2.
    // Losers (E11000)         → jump to STEP 1b (poll loop).
    // ─────────────────────────────────────────────────────────────────────

    let iAmTheWinner = false;

    try {
      await this.idempotencyRepo.claimOrReset(idempotencyKey);
      iAmTheWinner = true;
    } catch (err) {
      if (!IdempotencyRepository.isDuplicateKeyError(err)) {
        // Unexpected DB error — propagate immediately.
        throw err;
      }
      // E11000 — key is already 'processing' or 'completed'.
      // Fall through to the poll loop below.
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
    // Deliberate order — charge FIRST, persist Order SECOND:
    //
    //   a. Pre-generate orderId  — MongoDB ObjectId created in memory only.
    //                              Zero DB writes. Safe to discard on failure.
    //   b. chargeCustomer()      — call the payment gateway with the pre-
    //                              generated orderId for hash/URL construction.
    //   c. createOrder()         — write the Order to DB ONLY after the charge
    //                              succeeds. No charge = no Order record.
    //   d. completeRequest()     — cache the full response in the idempotency
    //                              record so retries get the identical reply.
    //
    // This order eliminates Orphan Orders: a failed charge leaves zero DB
    // side-effects. If we crash between (b) and (d), startup cleanup marks
    // the key 'failed' and the client retries cleanly from step (a).
    // ─────────────────────────────────────────────────────────────────────

    try {
      // (a) Generate the Order ID in memory — no DB write yet.
      //     We pass this id to chargeCustomer() so Kashier can build the
      //     hash and checkout URL before the Order exists in the database.
      const orderId = new mongoose.Types.ObjectId();

      // (b) Call the payment gateway.
      //     If this throws, we jump to the catch block, mark the key 'failed',
      //     and return. No Order document will ever be written.
      const chargeResult = await chargeCustomer(
        dto.userId,
        dto.amount,
        orderId.toString(),
        idempotencyKey,
      );

      // (c) Charge succeeded — now it is safe to persist the Order.
      //     We supply the pre-generated _id so the document ID matches the
      //     orderId we already passed to Kashier.
      await this.orderRepo.createOrder({
        _id: orderId,
        user_id: dto.userId,
        amount: dto.amount,
        items: dto.items,
      });

      // (d) Build and cache the response.
      const responsePayload: ChargeResponseDto = {
        orderId: orderId.toString(),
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
   *
   * ── Exponential backoff ────────────────────────────────────────────────
   *
   * Problem with a fixed 100 ms interval:
   *   50 concurrent losers × (10 000 ms / 100 ms) = 5 000 DB queries
   *   per winning request. Under load this hammers MongoDB.
   *
   * Fix — double the wait after each miss, capped at POLL_MAX_MS:
   *   attempt:  1    2    3    4     5+
   *   delay:  100  200  400  800  1600 ms  (then stays at 1600)
   *
   * The first poll still fires at 100 ms so fast winners are caught
   * immediately. Worst-case latency added ≈ sum of early delays (< 2 s)
   * which is well within the 10 s timeout budget.
   *
   * DB query count for the same 50-loser scenario:
   *   ~50 × 8 polls each ≈ 400 queries  (≈ 10× reduction)
   */
  private async _waitForCompletion(
    key: string,
  ): Promise<{ response: ChargeResponseDto; isNew: boolean }> {
    const deadline = Date.now() + POLL_TIMEOUT_MS;
    let delay = POLL_INITIAL_MS;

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
        // Winner failed — signal the client to retry with the same key.
        // claimOrReset() will reclaim it on the next attempt.
        throw new Error(`Processing failed for key "${key}". Please retry.`);
      }

      // Still 'processing' — back off and poll again.
      // Cap at POLL_MAX_MS so we don't wait longer than necessary near the
      // timeout boundary.
      const remaining = deadline - Date.now();
      await _sleep(Math.min(delay, POLL_MAX_MS, remaining));
      delay = Math.min(delay * 2, POLL_MAX_MS);
    }

    throw new ProcessingTimeoutError(key);
  }
}

// ---------------------------------------------------------------------------
// Private helpers
// ---------------------------------------------------------------------------

const _sleep = (ms: number): Promise<void> =>
  new Promise(resolve => setTimeout(resolve, ms));
