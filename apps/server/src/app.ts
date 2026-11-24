import Fastify, { type FastifyInstance } from 'fastify';
import cookie from '@fastify/cookie';
import helmet from '@fastify/helmet';
import fastifyStatic from '@fastify/static';
import { existsSync } from 'node:fs';
import type { Services } from './context';
import { uuidv7 } from './lib/crypto';
import { AppError } from './lib/errors';
import authRoutes from './routes/auth';
import billingRoutes from './routes/billing';
import customerRoutes from './routes/customers';
import expenseRoutes from './routes/expenses';
import aiRoutes from './routes/ai';
import itemRoutes from './routes/items';
import reportRoutes from './routes/reports';
import shopRoutes from './routes/shops';
import supplierBillRoutes from './routes/supplier-bills';
import stockRoutes from './routes/stock';
import whatsappRoutes from './routes/whatsapp';

declare module 'fastify' {
  interface FastifyInstance {
    routeList: Array<{ method: string; url: string }>;
  }
}

export async function buildApp(svc: Services): Promise<FastifyInstance> {
  const prod = svc.cfg.NODE_ENV === 'production';
  const app = Fastify({
    logger:
      svc.cfg.NODE_ENV === 'test'
        ? false
        : {
            level: prod ? 'info' : 'debug',
            // never log secrets, tokens, cookies or bodies
            redact: { paths: ['req.headers.authorization', 'req.headers.cookie', 'req.headers["x-owner-approval"]', 'res.headers["set-cookie"]'], censor: '[redacted]' },
            serializers: {
              req: (r) => ({ id: r.id, method: r.method, url: r.url.split('?')[0], ip: r.ip }),
              res: (r) => ({ statusCode: r.statusCode }),
            },
          },
    bodyLimit: 256 * 1024,
    trustProxy: svc.cfg.TRUST_PROXY === 'true',
    genReqId: () => uuidv7(),
    requestIdHeader: false,
    return503OnClosing: true,
    routerOptions: { caseSensitive: true, ignoreTrailingSlash: false, maxParamLength: 100 },
  });

  const routes: Array<{ method: string; url: string }> = [];
  app.decorate('routeList', routes);
  app.addHook('onRoute', (r) => {
    for (const m of [r.method].flat()) if (m !== 'HEAD' && r.url.startsWith('/v1')) routes.push({ method: m, url: r.url });
  });

  await app.register(cookie);
  await app.register(helmet, {
    contentSecurityPolicy: {
      useDefaults: false,
      directives: {
        defaultSrc: ["'self'"],
        scriptSrc: ["'self'"],
        styleSrc: ["'self'"],
        imgSrc: ["'self'", 'data:'],
        fontSrc: ["'self'"],
        connectSrc: ["'self'"],
        mediaSrc: ["'self'"],
        objectSrc: ["'none'"],
        baseUri: ["'none'"],
        formAction: ["'self'"],
        frameAncestors: ["'none'"],
        manifestSrc: ["'self'"],
        workerSrc: ["'self'"],
        upgradeInsecureRequests: prod ? [] : null,
      },
    },
    strictTransportSecurity: prod ? { maxAge: 63072000, includeSubDomains: true, preload: true } : false,
    crossOriginEmbedderPolicy: false,
    crossOriginOpenerPolicy: { policy: 'same-origin' },
    crossOriginResourcePolicy: { policy: 'same-origin' },
    referrerPolicy: { policy: 'no-referrer' },
    frameguard: { action: 'deny' },
  });

  app.addHook('onSend', async (req, reply, payload) => {
    reply.header('permissions-policy', 'microphone=(self), camera=(), geolocation=(), payment=(), usb=()');
    if (req.url.startsWith('/v1/')) reply.header('cache-control', 'no-store');
    return payload;
  });

  // Global per-IP limit; endpoint-specific limits live next to the handlers.
  app.addHook('onRequest', async (req) => {
    const wait = await svc.limiter.hit(`ip:${req.ip}`, 600, 60);
    if (wait) throw new AppError(429, 'RATE_LIMITED', 'Too many requests.', { retry_after_s: wait }, true);
    if (req.auth) delete req.auth;
  });
  // Per-user write limit once authenticated.
  app.addHook('preHandler', async (req) => {
    if (req.auth && req.method !== 'GET') {
      const wait = await svc.limiter.hit(`user-w:${req.auth.userId}`, 240, 60);
      if (wait) throw new AppError(429, 'RATE_LIMITED', 'Too many requests.', { retry_after_s: wait }, true);
    }
  });

  app.setErrorHandler((err, req, reply) => {
    if (err instanceof AppError) {
      if (err.status === 429 && err.extra?.retry_after_s) reply.header('retry-after', String(err.extra.retry_after_s));
      return reply.code(err.status).send({ error: { code: err.code, message: err.message, retryable: err.retryable, ...(err.extra ?? {}) } });
    }
    const e = err as { statusCode?: number; code?: string; validation?: unknown };
    // Fastify's own client errors (bad JSON, too large, wrong content type)
    if (e.statusCode && e.statusCode >= 400 && e.statusCode < 500) {
      const code = e.statusCode === 413 ? 'TOO_LARGE' : e.statusCode === 415 ? 'UNSUPPORTED_MEDIA_TYPE' : 'BAD_REQUEST';
      return reply.code(e.statusCode).send({ error: { code, message: 'The request could not be read.', retryable: false } });
    }
    // Database constraint errors that slipped through: never expose details.
    if (e.code === 'P0001' || e.code === '23514' || e.code === '23505' || e.code === '23503') {
      req.log.warn({ code: e.code }, 'constraint rejected request');
      return reply.code(409).send({ error: { code: 'CONFLICT', message: 'That change is not allowed.', retryable: false } });
    }
    req.log.error({ err }, 'unhandled error');
    if (svc.cfg.NODE_ENV === 'test') console.error('UNHANDLED', err);
    return reply.code(500).send({ error: { code: 'INTERNAL', message: 'Something went wrong. Please try again.', retryable: true } });
  });

  app.setNotFoundHandler((req, reply) => {
    if (req.url.startsWith('/v1/') || !staticDir) return reply.code(404).send({ error: { code: 'NOT_FOUND', message: 'Not found.', retryable: false } });
    return reply.sendFile('index.html');
  });

  await app.register(
    async (v1) => {
      v1.get('/health', async () => ({ ok: true }));
      await v1.register(async (r) => authRoutes(r, svc));
      await v1.register(async (r) => shopRoutes(r, svc));
      await v1.register(async (r) => itemRoutes(r, svc));
      await v1.register(async (r) => customerRoutes(r, svc));
      await v1.register(async (r) => billingRoutes(r, svc));
      await v1.register(async (r) => stockRoutes(r, svc));
      await v1.register(async (r) => expenseRoutes(r, svc));
      await v1.register(async (r) => reportRoutes(r, svc));
      await v1.register(async (r) => whatsappRoutes(r, svc));
      await v1.register(async (r) => supplierBillRoutes(r, svc));
      await v1.register(async (r) => aiRoutes(r, svc));
    },
    { prefix: '/v1' },
  );

  const staticDir = svc.cfg.STATIC_DIR && existsSync(svc.cfg.STATIC_DIR) ? svc.cfg.STATIC_DIR : undefined;
  if (staticDir) await app.register(fastifyStatic, { root: staticDir, wildcard: false, index: 'index.html', dotfiles: 'deny' });

  return app;
}
