import Fastify, { FastifyInstance } from 'fastify';
import cookie from '@fastify/cookie';
import cors from '@fastify/cors';
import rateLimit from '@fastify/rate-limit';
import { getConfig } from './config';
import { getLogger } from './utils/logger';
import { registerAuthMiddleware } from './auth/middleware';

// Route imports — Workspace system
import { registerAuthRoutes } from './routes/auth';
import { registerHealthRoutes } from './routes/health';
import { registerFolderRoutes } from './routes/folders';
import { registerFileRoutes } from './routes/files';
import { registerPermissionRoutes } from './routes/permissions';
import { registerActivityRoutes } from './routes/activity';
import { registerSearchRoutes } from './routes/search';

export async function createServer(): Promise<FastifyInstance> {
  const config = getConfig();
  const logger = getLogger();

  const app = Fastify({
    logger: false,
    trustProxy: true,
    genReqId: () => crypto.randomUUID(),
    requestTimeout: 60_000,
  });

  // Plugins
  await app.register(cookie, {
    secret: config.COOKIE_SECRET,
    parseOptions: {},
  });

  await app.register(cors, {
    origin: config.NODE_ENV === 'production' ? [config.APP_URL] : true,
    credentials: true,
  });

  await app.register(rateLimit, {
    global: true,
    max: 120,
    timeWindow: '1 minute',
  });

  app.addHook('onSend', async (_request, reply, payload) => {
    reply.header('X-Content-Type-Options', 'nosniff');
    reply.header('X-Frame-Options', 'DENY');
    reply.header('Referrer-Policy', 'strict-origin-when-cross-origin');
    reply.header('Permissions-Policy', 'camera=(), microphone=(), geolocation=()');
    reply.header('Cross-Origin-Resource-Policy', 'same-site');
    return payload;
  });

  // Auth middleware
  registerAuthMiddleware(app);

  // Error handler
  app.setErrorHandler(async (error, request, reply) => {
    const statusCode = error.statusCode ?? 500;
    if (statusCode >= 500) {
      logger.error({ err: error, reqId: request.id }, 'Unhandled server error');
    } else {
      logger.warn({ err: error, reqId: request.id }, 'Request error');
    }
    reply.code(statusCode).send({
      error: error.name || 'Error',
      message: error.message,
      statusCode,
    });
  });

  // Not found handler
  app.setNotFoundHandler(async (_request, reply) => {
    reply.code(404).send({ error: 'Not Found', message: 'Route not found' });
  });

  // Register routes — workspace system
  await registerHealthRoutes(app);
  await registerAuthRoutes(app);
  await registerFolderRoutes(app);
  await registerFileRoutes(app);
  await registerPermissionRoutes(app);
  await registerActivityRoutes(app);
  await registerSearchRoutes(app);

  logger.info('Fastify server configured with workspace routes');
  return app;
}

declare module 'fastify' {
  interface FastifyRequest {
    startTime?: number;
  }
}
