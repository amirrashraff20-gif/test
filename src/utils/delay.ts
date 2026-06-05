/**
 * delay(ms)
 *
 * Returns a Promise that resolves after `ms` milliseconds.
 *
 * Used deliberately inside chargeCustomer() to expand the race window
 * so that the concurrency test can reliably expose idempotency bugs
 * if the locking mechanism is incorrect.
 *
 * @param ms - Milliseconds to wait.
 */
export const delay = (ms: number): Promise<void> =>
  new Promise(resolve => setTimeout(resolve, ms));
