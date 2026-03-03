import { FastifyInstance } from 'fastify';
import { getPool } from '../db/pool';

export async function registerHealthRoutes(app: FastifyInstance): Promise<void> {
  // GET /health — liveness probe
  app.get('/health', async (_request, reply) => {
    const memUsage = process.memoryUsage();
    return reply.code(200).send({
      status: 'alive',
      timestamp: new Date().toISOString(),
      uptime: process.uptime(),
      memoryUsageMB: Math.round(memUsage.heapUsed / 1024 / 1024),
    });
  });

  // GET /health/ready — readiness probe
  app.get('/health/ready', async (_request, reply) => {
    const checks: Record<string, { status: string; latencyMs?: number }> = {};
    let healthy = true;

    // PostgreSQL check
    try {
      const start = Date.now();
      await getPool().query('SELECT 1');
      checks.postgres = { status: 'ok', latencyMs: Date.now() - start };
    } catch {
      checks.postgres = { status: 'error' };
      healthy = false;
    }

    return reply.code(healthy ? 200 : 503).send({
      status: healthy ? 'ready' : 'degraded',
      checks,
      timestamp: new Date().toISOString(),
    });
  });
}
