import dotenv from 'dotenv';
dotenv.config();

import { createApp } from './app';
import { connectDatabase, disconnectDatabase } from './db/database';
import { IdempotencyModel } from './models/idempotency.model';
import { OrderModel } from './models/order.model';

// ---------------------------------------------------------------------------
// Configuration
// ---------------------------------------------------------------------------

const PORT = parseInt(process.env.PORT ?? '3000', 10);

// ---------------------------------------------------------------------------
// Crash-recovery timing constants
// ---------------------------------------------------------------------------
//
// These two values MUST be consistent with each other and with the poll
// timeout in charge.service.ts (POLL_TIMEOUT_MS = 10 s):
//
//   STALE_TTL_MS       — how old a 'processing' record must be before we
//                        treat it as crashed. Must be safely above your
//                        worst-case charge latency (300 ms simulated + network
//                        overhead). 60 s gives plenty of headroom.
//
//   CLEANUP_INTERVAL_MS — how often we sweep for stale records while the
//                        server is running. 30 s means a crashed request
//                        becomes retryable within ≤ 30 s, which is well
//                        within a client's typical retry window.
//
// ── Old design (broken) ──────────────────────────────────────────────────
//   STALE_TTL = 5 min, cleanup ran ONLY at startup.
//
//   Timeline after a crash:
//     t=0      Server crashes. Record stuck at 'processing'.
//     t=0–10s  Clients poll → see 'processing' → wait.
//     t=10s    Clients hit POLL_TIMEOUT → give up.
//     t=10s–∞  Record is still 'processing'. Clients retry → still stuck.
//              No relief until the next server RESTART (which may be never).
//
// ── New design (fixed) ────────────────────────────────────────────────────
//   STALE_TTL = 60 s, cleanup runs EVERY 30 s.
//
//   Timeline after a crash:
//     t=0      Server crashes. Record stuck at 'processing'.
//     t=0–10s  Clients poll → see 'processing' → wait.
//     t=10s    Clients hit POLL_TIMEOUT → get 202/timeout → schedule retry.
//     t≤30s    Periodic cleanup marks the record 'failed'.
//     t=retry  Client retries → claimOrReset() reclaims it → reprocessed ✅
// ---------------------------------------------------------------------------

/** A 'processing' record older than this is assumed to belong to a crash. */
const STALE_TTL_MS = 60 * 1_000;         // 60 seconds

/** How often the live cleanup sweep runs while the server is up. */
const CLEANUP_INTERVAL_MS = 30 * 1_000;  // 30 seconds

// ---------------------------------------------------------------------------
// Cleanup function (shared by startup sweep and periodic timer)
// ---------------------------------------------------------------------------

/**
 * cleanupStaleProcessingRecords()
 *
 * Marks all 'processing' records older than STALE_TTL_MS as 'failed'.
 *
 * Called:
 *   1. Once at startup  — clears records left over from a previous crash
 *      before the server accepts new traffic.
 *   2. Every CLEANUP_INTERVAL_MS — resolves records that got stuck while the
 *      current process was running (e.g. an unhandled rejection, in-process
 *      hang, or a missing failRequest() call).
 *
 * A 'failed' record is retryable: the client sends the same idempotency key
 * again and claimOrReset() reclaims it for fresh processing.
 *
 * ⚠ Double-charge risk: if the payment gateway processed the charge before
 *   the crash, retrying will attempt it again. Mitigation: pass the
 *   idempotencyKey to the payment gateway as its own idempotency key so it
 *   deduplicates on its side (Stripe: `idempotency_key` header).
 */
async function cleanupStaleProcessingRecords(): Promise<void> {
  const cutoff = new Date(Date.now() - STALE_TTL_MS);

  const result = await IdempotencyModel.updateMany(
    {
      status: 'processing',
      created_at: { $lt: cutoff },
    },
    {
      $set: { status: 'failed' },
    },
  );

  if (result.modifiedCount > 0) {
    console.warn(
      `[CLEANUP] Marked ${result.modifiedCount} stale 'processing' record(s) as 'failed'. ` +
      `These likely belong to a crashed or hung request. Clients can now retry.`,
    );
  }
}

// ---------------------------------------------------------------------------
// Bootstrap
// ---------------------------------------------------------------------------

async function bootstrap(): Promise<void> {
  // 1. Connect to MongoDB
  await connectDatabase();

  // ---------------------------------------------------------------------------
  // 2. Ensure all indexes exist BEFORE accepting any traffic.
  // ---------------------------------------------------------------------------
  // CRITICAL: Mongoose builds indexes lazily by default (on first collection
  // access). This means the unique index on `idempotency_key` may NOT exist
  // yet when the first POST /charge request arrives, completely defeating the
  // idempotency guarantee — two concurrent requests could both insert the same
  // key and both proceed to charge the customer.
  //
  // `ensureIndexes()` forces a synchronous `createIndex` round-trip to MongoDB
  // for every index defined in the schema. It is a no-op if indexes already
  // exist, so it is safe to call on every startup.
  // ---------------------------------------------------------------------------
  console.log('[STARTUP] Ensuring database indexes...');
  await Promise.all([
    IdempotencyModel.ensureIndexes(),  // ← CRITICAL: unique index on idempotency_key
    OrderModel.ensureIndexes(),        // ← user_id + created_at indexes
  ]);
  console.log('[STARTUP] ✅ All indexes verified.');

  // 3. Startup sweep — resolve any records left 'processing' by a previous crash.
  await cleanupStaleProcessingRecords();

  // 4. Periodic cleanup — runs every CLEANUP_INTERVAL_MS while the server is live.
  //
  //    This is the key fix for the POLL_TIMEOUT / STALE_TTL contradiction.
  //    Without it, a crashed 'processing' record would stay stuck until the
  //    next server restart, long after clients have given up polling.
  //
  //    With it: stuck records become 'failed' within ≤ 30 s, giving clients
  //    a clean retry window.
  //
  //    .unref() prevents the timer from keeping the Node.js event loop alive
  //    after everything else has shut down (safe in tests and after SIGTERM).
  const cleanupInterval = setInterval(() => {
    cleanupStaleProcessingRecords().catch((err: unknown) => {
      // Log but never let a cleanup error crash the server.
      console.error('[CLEANUP] Periodic cleanup error (non-fatal):', err);
    });
  }, CLEANUP_INTERVAL_MS);
  cleanupInterval.unref();

  console.log(`[STARTUP] 🔁 Crash-recovery sweep running every ${CLEANUP_INTERVAL_MS / 1_000}s (TTL: ${STALE_TTL_MS / 1_000}s).`);

  // 5. Create and start the HTTP server
  const app = createApp();
  const server = app.listen(PORT, '0.0.0.0', () => {
    console.log(`🚀 Server running on http://0.0.0.0:${PORT}`);
    console.log(`   POST /charge  — idempotent charge endpoint`);
    console.log(`   GET  /health  — health check`);
  });

  // ── Graceful shutdown ────────────────────────────────────────────────────
  // Give in-flight requests up to 10 seconds to complete before forcefully
  // closing connections. This prevents request truncation during deployments.

  const shutdown = async (signal: string): Promise<void> => {
    console.log(`\n[SHUTDOWN] Received ${signal}. Gracefully shutting down...`);

    // Stop the cleanup timer first so it doesn't fire during teardown.
    clearInterval(cleanupInterval);

    server.close(async () => {
      console.log('[SHUTDOWN] HTTP server closed.');
      await disconnectDatabase();
      console.log('[SHUTDOWN] Database disconnected. Exiting.');
      process.exit(0);
    });

    // Force exit if shutdown takes too long
    setTimeout(() => {
      console.error('[SHUTDOWN] Forceful exit after timeout.');
      process.exit(1);
    }, 10_000);
  };

  process.on('SIGTERM', () => void shutdown('SIGTERM'));
  process.on('SIGINT',  () => void shutdown('SIGINT'));
}

bootstrap().catch((err: unknown) => {
  console.error('❌ Fatal error during startup:', err);
  process.exit(1);
});
