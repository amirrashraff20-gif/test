import express, { Application, Request, Response, NextFunction } from 'express';
import chargeRouter from './routes/charge.route';
import { swaggerSpec, swaggerUi } from './utils/swagger';

// ---------------------------------------------------------------------------
// Express Application Factory
// ---------------------------------------------------------------------------

/**
 * createApp()
 *
 * Creates and configures the Express application.
 * Separated from server.ts so the app can be imported in tests without
 * actually binding to a port.
 *
 * Middleware order matters:
 *   1. express.json()      — parse incoming JSON bodies
 *   2. Routes              — business logic
 *   3. Global error handler — must be last (4-argument signature)
 */
export function createApp(): Application {
  const app = express();

  // ── Middleware ─────────────────────────────────────────────────────────────
  app.use(express.json());

  // ── Swagger UI — API Documentation ────────────────────────────────────────
  app.use(
    '/api-docs',
    swaggerUi.serve,
    swaggerUi.setup(swaggerSpec, {
      customSiteTitle: 'Charge API — Docs',
      customCss: '.swagger-ui .topbar { background: #1a1a2e; } .swagger-ui .topbar-wrapper img { content: none; } .swagger-ui .topbar-wrapper::after { content: "⚡ Idempotent Charge API"; color: #00d4aa; font-size: 1.2rem; font-weight: bold; }',
      swaggerOptions: { persistAuthorization: true },
    }),
  );

  // ── Raw Swagger JSON (for Flutter / Postman import) ───────────────────────
  app.get('/api-docs.json', (_req: Request, res: Response) => {
    res.setHeader('Content-Type', 'application/json');
    res.send(swaggerSpec);
  });

  // ── Health check — used by load balancers and monitoring ─────────────────
  app.get('/health', (_req: Request, res: Response) => {
    res.status(200).json({
      status: 'ok',
      timestamp: new Date().toISOString(),
      uptime: process.uptime(),
    });
  });

  // ── Routes ─────────────────────────────────────────────────────────────────
  app.use('/charge', chargeRouter);

  // ── 404 Handler ────────────────────────────────────────────────────────────
  app.use((_req: Request, res: Response) => {
    res.status(404).json({
      success: false,
      error: 'NOT_FOUND',
      message: 'The requested endpoint does not exist.',
    });
  });

  // ── Global Error Handler ───────────────────────────────────────────────────
  // eslint-disable-next-line @typescript-eslint/no-unused-vars
  app.use((err: Error, _req: Request, res: Response, _next: NextFunction) => {
    console.error('[UNHANDLED ERROR]', err.message, err.stack);
    res.status(500).json({
      success: false,
      error: 'INTERNAL_SERVER_ERROR',
      message:
        process.env.NODE_ENV === 'production'
          ? 'An unexpected error occurred.'
          : err.message,
    });
  });

  return app;
}
