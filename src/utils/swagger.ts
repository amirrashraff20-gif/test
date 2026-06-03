import swaggerJSDoc from 'swagger-jsdoc';
import swaggerUi from 'swagger-ui-express';

const options: swaggerJSDoc.Options = {
  definition: {
    openapi: '3.0.0',
    info: {
      title: 'Idempotent Payment Charge API',
      version: '1.0.0',
      description:
        'HTTP service that guarantees **exactly-once execution** for payment webhooks. ' +
        'Send 50 concurrent requests with the same `idempotencyKey` — only one charge fires.',
    },
    servers: [
      { url: 'http://localhost:3000',     description: 'Local (dev)' },
      { url: 'http://192.168.1.20:3000',  description: 'LAN — use this in Flutter' },
    ],
    tags: [
      { name: 'Charge',  description: 'Payment charge endpoint' },
      { name: 'Health',  description: 'Health & uptime' },
    ],
    components: {
      schemas: {
        ChargeRequest: {
          type: 'object',
          required: ['idempotencyKey', 'userId', 'amount', 'items'],
          properties: {
            idempotencyKey: {
              type: 'string',
              maxLength: 255,
              example: 'order-abc-123',
              description: 'Unique key from the payment gateway. Duplicate requests with the same key return the cached response.',
            },
            userId: {
              type: 'string',
              example: 'u1',
              description: 'ID of the customer being charged.',
            },
            amount: {
              type: 'integer',
              minimum: 1,
              example: 250,
              description: 'Amount in smallest currency unit (e.g. cents). Must be a positive integer.',
            },
            items: {
              type: 'array',
              minItems: 1,
              items: { type: 'object' },
              example: [{ id: 'item-001', name: 'Widget', qty: 2, unitPrice: 125 }],
              description: 'Line items included in the order.',
            },
          },
        },
        ChargeResponse: {
          type: 'object',
          properties: {
            success:    { type: 'boolean', example: true },
            idempotent: { type: 'boolean', example: false, description: 'true = replayed from cache; false = freshly processed' },
            data: {
              type: 'object',
              properties: {
                orderId:     { type: 'string', example: '6a2006048c6151f6d4e3cf64' },
                chargeId:    { type: 'string', example: 'ch_1780483593552_num1fe2' },
                amount:      { type: 'integer', example: 250 },
                userId:      { type: 'string', example: 'u1' },
                processedAt: { type: 'string', format: 'date-time', example: '2026-06-03T10:46:33.552Z' },
              },
            },
          },
        },
        ErrorResponse: {
          type: 'object',
          properties: {
            success: { type: 'boolean', example: false },
            error:   { type: 'string', example: 'VALIDATION_ERROR' },
            message: { type: 'string', example: '"amount" must be a positive integer.' },
          },
        },
      },
    },
    paths: {
      '/charge': {
        post: {
          tags: ['Charge'],
          summary: 'Process an idempotent payment charge',
          description:
            '**Exactly-once guarantee:** No matter how many concurrent requests arrive with the same `idempotencyKey`, ' +
            '`chargeCustomer()` fires exactly once and all duplicates receive the cached response.\n\n' +
            '**Atomic lock:** MongoDB unique index on `idempotency_key` — only the first insert succeeds (E11000 for the rest).\n\n' +
            '**Crash safety:** `status=processing` records older than 5 min are marked `failed` on startup.',
          requestBody: {
            required: true,
            content: {
              'application/json': {
                schema: { $ref: '#/components/schemas/ChargeRequest' },
                examples: {
                  basic: {
                    summary: 'Basic charge',
                    value: { idempotencyKey: 'order-abc-123', userId: 'u1', amount: 250, items: [{ id: 'item-001', name: 'Widget', qty: 1 }] },
                  },
                  retry: {
                    summary: 'Retry with same key (idempotent)',
                    value: { idempotencyKey: 'order-abc-123', userId: 'u1', amount: 250, items: [{ id: 'item-001', name: 'Widget', qty: 1 }] },
                  },
                },
              },
            },
          },
          responses: {
            '201': {
              description: '✅ New charge processed successfully',
              content: { 'application/json': { schema: { $ref: '#/components/schemas/ChargeResponse' } } },
            },
            '200': {
              description: '♻️ Duplicate request — returning cached response (idempotent replay)',
              content: { 'application/json': { schema: { $ref: '#/components/schemas/ChargeResponse' } } },
            },
            '202': {
              description: '⏳ Request is still being processed — client should retry',
              content: { 'application/json': { schema: { $ref: '#/components/schemas/ErrorResponse' } } },
            },
            '422': {
              description: '❌ Validation error in request body',
              content: { 'application/json': { schema: { $ref: '#/components/schemas/ErrorResponse' } } },
            },
            '500': {
              description: '💥 Unexpected server error',
              content: { 'application/json': { schema: { $ref: '#/components/schemas/ErrorResponse' } } },
            },
          },
        },
      },
      '/health': {
        get: {
          tags: ['Health'],
          summary: 'Health check',
          description: 'Returns server uptime and current timestamp. Used by load balancers.',
          responses: {
            '200': {
              description: 'Server is healthy',
              content: {
                'application/json': {
                  schema: {
                    type: 'object',
                    properties: {
                      status:    { type: 'string', example: 'ok' },
                      timestamp: { type: 'string', format: 'date-time' },
                      uptime:    { type: 'number', example: 42.5, description: 'Seconds since process started' },
                    },
                  },
                },
              },
            },
          },
        },
      },
    },
  },
  apis: [],
};

export const swaggerSpec = swaggerJSDoc(options);
export { swaggerUi };
