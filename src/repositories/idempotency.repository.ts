import { MongoServerError } from 'mongodb';
import { IdempotencyModel, IIdempotencyRecord } from '../models/idempotency.model';

/**
 * IdempotencyRepository
 *
 * Owns all database interactions for idempotency records.
 * All methods are async — Mongoose operations return Promises.
 * No business logic lives here, only data access.
 */
export class IdempotencyRepository {

  /**
   * createProcessingRecord(key)
   *
   * Inserts a new document with status = 'processing'.
   *
   * This is the first action taken when a charge request arrives — before
   * any business logic or external calls. It "claims" the key atomically.
   *
   * The unique index on `idempotency_key` means a second concurrent insert
   * of the same key throws a MongoServerError with code 11000 (duplicate key).
   * The service layer catches this to detect in-flight duplicate requests
   * and return HTTP 409 Conflict instead of processing the charge twice.
   *
   * @throws {MongoServerError} code 11000 if the key already exists.
   */
  async createProcessingRecord(key: string): Promise<void> {
    await IdempotencyModel.create({
      idempotency_key: key,
      status: 'processing',
    });
  }

  /**
   * getByKey(key)
   *
   * Fetches the full idempotency record for a given key, or null if no
   * record exists yet.
   *
   * Called at the TOP of every charge request handler:
   *   null              → first time seeing this key → proceed normally.
   *   status='processing' → request is in-flight   → return HTTP 202 or wait.
   *   status='completed'  → duplicate request      → return cached response.
   *   status='failed'     → previous attempt failed → allow the client to retry.
   *
   * `.lean()` returns a plain JS object instead of a Mongoose Document,
   * which is faster and sufficient since we only need to read the data here.
   *
   * @returns The matching document, or null if not found.
   */
  async getByKey(key: string): Promise<IIdempotencyRecord | null> {
    return IdempotencyModel
      .findOne({ idempotency_key: key })
      .lean<IIdempotencyRecord>();
  }

  /**
   * completeRequest(key, response)
   *
   * Transitions the record to 'completed' and stores the serialised response.
   *
   * Called after the payment processor confirms success AND the order document
   * has been written. The `response` argument should be JSON.stringify()'d
   * so retries receive the byte-for-byte identical response body.
   *
   * After this runs, every future retry with the same key bypasses all
   * business logic and returns the cached `response` directly.
   *
   * @param key      - The idempotency key to finalise.
   * @param response - JSON string of the HTTP response body to cache.
   */
  async completeRequest(key: string, response: string): Promise<void> {
    await IdempotencyModel.updateOne(
      { idempotency_key: key },
      { $set: { status: 'completed', response } }
    );
  }

  /**
   * failRequest(key)
   *
   * Transitions the record to 'failed' when the charge operation errors out.
   *
   * A 'failed' record is retryable — the client can send the same key again
   * and the system will attempt the charge fresh. This differs from
   * 'completed', which always replays the cached success response.
   *
   * @param key - The idempotency key to mark as failed.
   */
  async failRequest(key: string): Promise<void> {
    await IdempotencyModel.updateOne(
      { idempotency_key: key },
      { $set: { status: 'failed' } }
    );
  }

  /**
   * isDuplicateKeyError(error)
   *
   * Type-safe helper for the service layer to detect duplicate-key conflicts
   * without coupling it to MongoDB error internals.
   *
   * Usage:
   *   try {
   *     await idempotencyRepo.createProcessingRecord(key);
   *   } catch (err) {
   *     if (IdempotencyRepository.isDuplicateKeyError(err)) {
   *       // key already exists — return 409
   *     }
   *   }
   */
  static isDuplicateKeyError(error: unknown): boolean {
    return error instanceof MongoServerError && error.code === 11000;
  }
}
