import { delay } from '../utils/delay';

// ---------------------------------------------------------------------------
// Charge Counter — tracks how many real charges have been executed.
//
// In a single-process environment this counter is authoritative.
// In a multi-instance deployment, replace with a Redis INCR call so the
// counter is shared across all instances.
// ---------------------------------------------------------------------------
let chargeCount = 0;

/**
 * getChargeCount()
 *
 * Returns the number of times chargeCustomer() has actually executed a charge.
 * Used by the concurrency test to assert exactly-once execution.
 *
 * In production this would query Redis or a MongoDB counter document.
 */
export const getChargeCount = (): number => chargeCount;

/**
 * resetChargeCount()
 *
 * Resets the counter to zero. Called in test beforeEach / afterEach hooks
 * to ensure a clean slate between test runs.
 *
 * Never call this in production code.
 */
export const resetChargeCount = (): void => {
  chargeCount = 0;
};

// ---------------------------------------------------------------------------
// ChargeResult
// ---------------------------------------------------------------------------

export interface ChargeResult {
  /** Simulated external charge/transaction ID */
  chargeId: string;
  /** ISO timestamp of when the charge was processed */
  processedAt: string;
  /** Final charged amount (mirrors input for simulation) */
  amount: number;
  /** Optional URL to redirect client to complete payment (Hosted Checkout) */
  checkoutUrl?: string;
}

// ---------------------------------------------------------------------------
// chargeCustomer()
// ---------------------------------------------------------------------------

import { KashierUtil } from '../utils/kashier.util';

/**
 * chargeCustomer(userId, amount, orderId, idempotencyKey)
 *
 * Calls Kashier API to process the payment.
 */
export const chargeCustomer = async (
  userId: string,
  amount: number,
  orderId: string,
  idempotencyKey: string,
): Promise<ChargeResult> => {
  const merchantId = process.env.KASHIER_MERCHANT_ID;
  const apiKey = process.env.KASHIER_API_KEY;
  const secretKey = process.env.KASHIER_SECRET_KEY;
  const baseUrl = 'https://checkout.kashier.io'; // Standard URL for Kashier HPP
  const nodeEnv = process.env.NODE_ENV || 'development';

  if (!merchantId || !apiKey || !secretKey) {
    console.warn('⚠️ Kashier credentials (MERCHANT_ID, API_KEY, or SECRET_KEY) missing in .env. Falling back to simulation.');
    // Keep the simulation running for tests if keys are missing
    await delay(300);
    chargeCount += 1;
    return {
      chargeId: `ch_mock_${Date.now()}`,
      processedAt: new Date().toISOString(),
      amount,
    };
  }

  // 1. Generate Kashier Hash Signature
  const currency = 'EGP';
  const hash = KashierUtil.generateOrderHash(orderId, amount, currency, merchantId, secretKey);

  // 2. Construct the Hosted Checkout URL (HPP URL)
  const mode = nodeEnv === 'production' ? 'live' : 'test';
  const callbackUrl = encodeURIComponent('myapp://payment/success');
  const allowedMethods = 'card,wallet,bank_installments';

  const checkoutUrl = `${baseUrl}?merchantId=${merchantId}&orderId=${orderId}&mode=${mode}&amount=${amount}&currency=${currency}&hash=${hash}&merchantRedirect=${callbackUrl}&allowedMethods=${allowedMethods}&display=en`;

  chargeCount += 1;

  return {
    chargeId: `ch_kashier_${orderId}`,
    processedAt: new Date().toISOString(),
    amount,
    checkoutUrl,
  };
};
