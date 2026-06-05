/**
 * concurrency.test.ts
 *
 * Acceptance test for the idempotency guarantee under 50 concurrent requests.
 *
 * This test DIRECTLY calls ChargeService.processCharge() without going through
 * HTTP, which makes it:
 *   - Faster (no network overhead)
 *   - More reliable (no port-binding issues in CI)
 *   - Easier to assert on internal state (chargeCount)
 *
 * It still tests the exact same race condition because all 50 calls share the
 * same MongoDB connection and race to insert the same idempotencyKey.
 */

import { connectDatabase, disconnectDatabase } from '../db/database';
import { ChargeService, ChargeRequestDto, ChargeResponseDto } from '../services/charge.service';
import { IdempotencyModel } from '../models/idempotency.model';
import { OrderModel } from '../models/order.model';
import { getChargeCount, resetChargeCount } from '../services/processor.service';

// ── Increase timeout — the test involves 300ms delays + DB round-trips ──────
jest.setTimeout(30_000);

// ── Test fixtures ────────────────────────────────────────────────────────────

const TEST_KEY = `idem-test-${Date.now()}`;

const testPayload: ChargeRequestDto = {
  idempotencyKey: TEST_KEY,
  userId: 'u1',
  amount: 250,
  items: [
    { id: 'item-001', name: 'Widget', qty: 2, unitPrice: 125 },
  ],
};

// ── Suite ────────────────────────────────────────────────────────────────────

describe('POST /charge — Idempotency Concurrency Test', () => {
  const service = new ChargeService();

  // Connect once before all tests in this suite
  beforeAll(async () => {
    await connectDatabase();
  });

  // Clean up the specific test records between tests to allow re-runs
  beforeEach(async () => {
    await IdempotencyModel.deleteMany({ idempotency_key: { $regex: /^idem-test-/ } });
    await OrderModel.deleteMany({ user_id: 'u1' });
    resetChargeCount();
  });

  afterAll(async () => {
    // Clean up after ourselves
    await IdempotencyModel.deleteMany({ idempotency_key: { $regex: /^idem-test-/ } });
    await OrderModel.deleteMany({ user_id: 'u1' });
    await disconnectDatabase();
  });

  // ── Main Concurrency Test ─────────────────────────────────────────────────

  test(
    '50 concurrent requests with the same key → exactly 1 charge, 1 order, all responses identical',
    async () => {
      console.log('\n─────────────────────────────────────────────────────────');
      console.log('CONCURRENCY TEST: Firing 50 simultaneous requests...');
      console.log(`Idempotency Key: ${TEST_KEY}`);
      console.log('─────────────────────────────────────────────────────────\n');

      const CONCURRENCY = 50;
      const uniqueKey = `idem-test-${Date.now()}-concurrent`;

      const requests = Array.from({ length: CONCURRENCY }, () =>
        service.processCharge({ ...testPayload, idempotencyKey: uniqueKey }),
      );

      // ── Fire all 50 at once ──────────────────────────────────────────────
      const startTime = Date.now();
      const results = await Promise.all(requests);
      const elapsed = Date.now() - startTime;

      console.log(`\n✅ All ${CONCURRENCY} requests completed in ${elapsed}ms`);

      // ── Extract response bodies ──────────────────────────────────────────
      const responseBodies = results.map(r => r.response);
      const firstResponse: ChargeResponseDto = responseBodies[0];

      // ── ASSERTION 1: chargeCustomer() called exactly once ─────────────────
      const finalChargeCount = getChargeCount();
      console.log(`\n📊 chargeCustomer() execution count: ${finalChargeCount}`);
      expect(finalChargeCount).toBe(1);

      // ── ASSERTION 2: exactly one order row in the DB ──────────────────────
      const orderCount = await OrderModel.countDocuments({ user_id: 'u1' });
      console.log(`📊 Order documents in DB: ${orderCount}`);
      expect(orderCount).toBe(1);

      // ── ASSERTION 3: all 50 responses are identical ───────────────────────
      console.log(`\n📋 First response body:`);
      console.log(JSON.stringify(firstResponse, null, 2));

      const allResponsesIdentical = responseBodies.every(
        body => JSON.stringify(body) === JSON.stringify(firstResponse),
      );
      console.log(`\n📊 All 50 responses identical: ${allResponsesIdentical}`);
      expect(allResponsesIdentical).toBe(true);

      // ── ASSERTION 4: response shape is correct ────────────────────────────
      expect(firstResponse).toHaveProperty('orderId');
      expect(firstResponse).toHaveProperty('chargeId');
      expect(firstResponse).toHaveProperty('amount', 250);
      expect(firstResponse).toHaveProperty('userId', 'u1');
      expect(firstResponse).toHaveProperty('processedAt');

      // ── ASSERTION 5: idempotency record in DB is 'completed' ─────────────
      const idemRecord = await IdempotencyModel.findOne({ idempotency_key: uniqueKey });
      expect(idemRecord).not.toBeNull();
      expect(idemRecord!.status).toBe('completed');
      expect(idemRecord!.response).toBe(JSON.stringify(firstResponse));

      // ── Count new vs. replayed ─────────────────────────────────────────────
      const newResponses = results.filter(r => r.isNew).length;
      const replayedResponses = results.filter(r => !r.isNew).length;
      console.log(`\n📊 New executions:      ${newResponses}   (expected: 1)`);
      console.log(`📊 Replayed responses: ${replayedResponses}  (expected: ${CONCURRENCY - 1})`);

      expect(newResponses).toBe(1);
      expect(replayedResponses).toBe(CONCURRENCY - 1);

      console.log('\n─────────────────────────────────────────────────────────');
      console.log('✅ ALL ASSERTIONS PASSED — Idempotency guarantee verified');
      console.log('─────────────────────────────────────────────────────────\n');
    },
  );

  // ── Sequential idempotency test ──────────────────────────────────────────

  test(
    'Sequential duplicate requests return the same cached response',
    async () => {
      const seqKey = `idem-test-${Date.now()}-sequential`;

      const first  = await service.processCharge({ ...testPayload, idempotencyKey: seqKey });
      const second = await service.processCharge({ ...testPayload, idempotencyKey: seqKey });
      const third  = await service.processCharge({ ...testPayload, idempotencyKey: seqKey });

      // Only 1 charge should have happened
      expect(getChargeCount()).toBe(1);

      // First call returns isNew=true, subsequent ones isNew=false
      expect(first.isNew).toBe(true);
      expect(second.isNew).toBe(false);
      expect(third.isNew).toBe(false);

      // All responses identical
      expect(JSON.stringify(second.response)).toBe(JSON.stringify(first.response));
      expect(JSON.stringify(third.response)).toBe(JSON.stringify(first.response));
    },
  );

  // ── Distinct keys test ───────────────────────────────────────────────────

  test(
    'Different idempotency keys each trigger a unique charge',
    async () => {
      const key1 = `idem-test-${Date.now()}-key1`;
      const key2 = `idem-test-${Date.now()}-key2`;
      const key3 = `idem-test-${Date.now()}-key3`;

      await service.processCharge({ ...testPayload, idempotencyKey: key1 });
      await service.processCharge({ ...testPayload, idempotencyKey: key2 });
      await service.processCharge({ ...testPayload, idempotencyKey: key3 });

      // 3 distinct keys → 3 charges
      expect(getChargeCount()).toBe(3);

      const orderCount = await OrderModel.countDocuments({ user_id: 'u1' });
      expect(orderCount).toBe(3);
    },
  );
});
