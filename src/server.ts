import dotenv from 'dotenv';
dotenv.config();

import { createApp } from './app';
import { connectDatabase, disconnectDatabase } from './db/database';
import { IdempotencyModel } from './models/idempotency.model';

// ---------------------------------------------------------------------------
// Configuration
// ---------------------------------------------------------------------------

const PORT = parseInt(process.env.PORT ?? '3000', 10);

/**
 * How old a 'processing' record must be (in ms) before we consider it stale.
 * A process crash leaves records in 'processing' indefinitely — this cleanup
 * converts them to 'failed' on next startup so clients can retry.
 *
 * Set to 5 minutes by default. Tune based on your worst-case charge latency.
 */
const STALE_PROCESSING_TTL_MS = 5 * 60 * 1_000;

// ---------------------------------------------------------------------------
// Startup cleanup
// ---------------------------------------------------------------------------

/**
 * cleanupStaleProcessingRecords()
 *
 * CRASH SAFETY mechanism.
 *
 * Scenario: The process crashes after chargeCustomer() returns but before
 * completeRequest() writes 'completed' to the DB. The idempotency record
 * is stuck in 'processing' forever.
 *
 * On the next server startup, this function marks all such stale records
 * as 'failed', making them retryable. The client sends the same key again,
 * sees 'failed' status, and we reprocess cleanly.
 *
 * ⚠ Double-charge risk: If the payment gateway already processed the charge
 * before the crash, retrying may charge the customer twice. Mitigation:
 * pass the idempotencyKey as the payment gateway's own idempotency key
 * (Stripe: `idempotency_key` header; Kashier: has equivalent support).
 */
async function cleanupStaleProcessingRecords(): Promise<void> {
  const cutoff = new Date(Date.now() - STALE_PROCESSING_TTL_MS);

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
      `[STARTUP CLEANUP] Marked ${result.modifiedCount} stale 'processing' record(s) as 'failed'. ` +
      `These may indicate a previous crash. Clients should retry affected keys.`,
    );
  } else {
    console.log('[STARTUP CLEANUP] No stale processing records found. All clear.');
  }
}

// ---------------------------------------------------------------------------
// Bootstrap
// ---------------------------------------------------------------------------

async function bootstrap(): Promise<void> {
  // 1. Connect to MongoDB
  await connectDatabase();

  // 2. Crash safety: clean up any records left in 'processing' from a
  //    previous crash before we start accepting new requests.
  await cleanupStaleProcessingRecords();

  // 3. Create and start the HTTP server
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
