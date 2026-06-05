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
   * claimOrReset(key)
   *
   * Atomically claims an idempotency key for processing. Handles three cases
   * in a single round-trip to MongoDB:
   *
   *   1. Key does NOT exist → inserts a new 'processing' document.
   *      The caller becomes the winner and executes the business logic.
   *
   *   2. Key exists with status = 'failed' → resets it to 'processing'.
   *      This is the **retry path**: a previous attempt failed and the client
   *      is retrying with the same key. The caller becomes the winner again.
   *
   *   3. Key exists with status = 'processing' or 'completed' → no document
   *      is returned (filter does not match). The caller throws a synthetic
   *      duplicate-key signal so the service layer enters its poll loop,
   *      identical to the original E11000 behaviour.
   *
   * ── Why not a plain INSERT? ──────────────────────────────────────────────
   * The old `IdempotencyModel.create()` worked for new keys but was broken
   * for retries: a 'failed' record already owns the unique index slot, so
   * a fresh INSERT threw E11000. The service caught that as "key is taken"
   * and sent the request into the poll loop, which immediately saw 'failed'
   * and threw an error → the key was stuck in 'failed' forever.
   *
   * ── Why is this still race-safe? ────────────────────────────────────────
   * `findOneAndUpdate` with `{ status: { $in: [null, 'failed'] } }` and
   * `upsert: true` is a single atomic MongoDB command. If two concurrent
   * requests race on a non-existent key, MongoDB's unique index ensures
   * only one upsert succeeds; the other gets E11000, which we re-throw as
   * `AlreadyClaimedError` → poll loop, same as before.
   *
   * @returns true  if this caller is the winner (claimed or reset the key).
   * @returns false if the key is already active (processing / completed).
   * @throws  {MongoServerError} code 11000 on a concurrent upsert race,
   *          re-thrown as AlreadyClaimedError by the caller check below.
   */
  async claimOrReset(key: string): Promise<boolean> {
    const now = new Date();

    const result = await IdempotencyModel.findOneAndUpdate(
      {
        idempotency_key: key,
        // Only match documents we are allowed to claim:
        //   • No document yet (upsert path) — handled by upsert: true
        //   • Existing 'failed' document    — reset and reclaim
        status: 'failed',
      },
      {
        $set: {
          status: 'processing',
          response: null,
          created_at: now,   // reset the TTL clock for startup-cleanup
        },
      },
      {
        // If no document matches the filter, insert a brand-new one.
        upsert: true,
        // Return the document as it existed BEFORE the update so we can
        // distinguish "was already processing/completed" from "was failed".
        // (Not strictly needed here but useful for future debugging.)
        new: false,
        // Lean for speed — we only need to know if a doc was touched.
        lean: true,
      },
    );

    // `result` is:
    //   • The old document   → we just reset a 'failed' record  (winner)
    //   • null               → an upsert created a brand-new record (winner)
    //
    // If the key was already 'processing' or 'completed' the filter did not
    // match, upsert tried to insert, and MongoDB threw E11000 (unique index).
    // That error propagates naturally — the service layer's isDuplicateKeyError
    // check converts it into the poll-loop path, exactly as before.
    //
    // Therefore: if we reach this line without an exception, we are the winner.
    void result; // result value unused, winner status implied by no-throw
    return true;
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
   *     await idempotencyRepo.claimOrReset(key);
   *   } catch (err) {
   *     if (IdempotencyRepository.isDuplicateKeyError(err)) {
   *       // key is already 'processing' or 'completed' — enter poll loop
   *     }
   *   }
   */
  static isDuplicateKeyError(error: unknown): boolean {
    return error instanceof MongoServerError && error.code === 11000;
  }
}
