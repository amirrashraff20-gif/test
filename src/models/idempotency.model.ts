import { Schema, model, Document } from 'mongoose';

// ---------------------------------------------------------------------------
// Types
// ---------------------------------------------------------------------------

/**
 * Lifecycle of an idempotency key:
 *
 *   processing ──► completed   (charge succeeded, response cached)
 *              └─► failed      (charge failed, key is retryable)
 */
export type IdempotencyStatus = 'processing' | 'completed' | 'failed';

/**
 * The TypeScript interface for an IdempotencyRequest document.
 * Extends Mongoose's Document so you get _id, save(), etc. for free.
 */
export interface IIdempotencyRecord extends Document {
  idempotency_key: string;
  status: IdempotencyStatus;
  /** JSON-serialised HTTP response body; null until the request completes. */
  response: string | null;
  created_at: Date;
}

// ---------------------------------------------------------------------------
// Schema
// ---------------------------------------------------------------------------

const IdempotencySchema = new Schema<IIdempotencyRecord>(
  {
    idempotency_key: {
      type: String,
      required: true,
      unique: true,   // ← Mongoose creates a unique index in MongoDB.
                      //   This is the database-level dedup guarantee.
    },
    status: {
      type: String,
      enum: ['processing', 'completed', 'failed'],
      default: 'processing',
      required: true,
    },
    response: {
      type: String,
      default: null,
    },
  },
  {
    // Map Mongoose's automatic createdAt to our snake_case field name.
    // updatedAt is disabled — we do not need it.
    timestamps: { createdAt: 'created_at', updatedAt: false },
  }
);

// Secondary index for TTL / cleanup queries (find old records to purge).
IdempotencySchema.index({ created_at: 1 });

// ---------------------------------------------------------------------------
// Model
// ---------------------------------------------------------------------------

export const IdempotencyModel = model<IIdempotencyRecord>(
  'IdempotencyRequest',   // Collection will be 'idempotencyrequests' in MongoDB
  IdempotencySchema
);
