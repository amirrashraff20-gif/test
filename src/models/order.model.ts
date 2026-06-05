import { Schema, model, Document } from 'mongoose';

// ---------------------------------------------------------------------------
// Types
// ---------------------------------------------------------------------------

/**
 * The TypeScript interface for an Order document.
 * Extends Mongoose's Document so you get _id, save(), etc. for free.
 */
export interface IOrder extends Document {
  user_id: string;
  /** Amount in smallest currency unit (cents). Never use floats for money. */
  amount: number;
  /** Array of line-item objects. Stored natively as an array in MongoDB. */
  items: Record<string, unknown>[];
  created_at: Date;
}

/**
 * Shape of the data the caller must supply when creating a new order.
 * Separated from IOrder so the service layer is not coupled to Mongoose internals.
 *
 * `_id` is optional: supply a pre-generated ObjectId when you need the ID
 * to exist before the document is written (e.g. to pass it to the payment
 * gateway before the charge succeeds). If omitted, MongoDB assigns one.
 */
export interface CreateOrderDto {
  /** Pre-generated ObjectId. Omit to let MongoDB assign one automatically. */
  _id?: import('mongoose').Types.ObjectId;
  user_id: string;
  /** Amount in smallest currency unit (cents / pence / etc.). */
  amount: number;
  items: Record<string, unknown>[];
}

// ---------------------------------------------------------------------------
// Schema
// ---------------------------------------------------------------------------

const OrderSchema = new Schema<IOrder>(
  {
    user_id: {
      type: String,
      required: true,
      index: true,    // ← Fast lookup of all orders for a user.
    },
    amount: {
      type: Number,
      required: true,
      min: [1, 'Amount must be at least 1 cent'],
    },
    items: {
      type: [Object],   // Plain Object array — Mongoose stores each element as-is.
      required: true,
      validate: {
        validator: (v: unknown[]) => Array.isArray(v) && v.length > 0,
        message: 'An order must have at least one item',
      },
    },
  },
  {
    // Map Mongoose's automatic createdAt to our snake_case field name.
    timestamps: { createdAt: 'created_at', updatedAt: false },
  }
);

// Secondary index for date-range queries and analytics.
OrderSchema.index({ created_at: 1 });

// ---------------------------------------------------------------------------
// Model
// ---------------------------------------------------------------------------

export const OrderModel = model<IOrder>('Order', OrderSchema);
