/**
 * debug.ts
 *
 * Temporary observability endpoint for stress testing.
 * Returns live in-memory state from CollaborationServer — no DB calls.
 *
 * Enable the 5-second console logger by starting the server with:
 *   STRESS_DEBUG=true node dist/index.js
 *
 * Remove this file (and its registration in server.ts) before shipping to
 * a publicly-routable production environment.
 */

import type { FastifyInstance } from 'fastify';
import { getCollaborationServerInstance } from '../websocket';

export async function registerDebugRoutes(app: FastifyInstance): Promise<void> {
  /**
   * GET /debug/state
   *
   * Returns a snapshot of live collaboration-server metrics.
   * All values are O(1) reads except `sessions` (O(n) scan of allConnections,
   * which is bounded by MAX_SESSIONS_PER_USER × unique users).
   *
   * Metric glossary (relevant to S1 — 50 concurrent editors):
   *
   *   connections          All open WS sockets including unauthenticated ones.
   *                        Rises to 50 during ramp-up; should stabilise there.
   *
   *   sessions             Connections that completed auth and joined a room.
   *                        Should equal `connections` once all 50 auth.
   *
   *   rooms                Live Yjs Y.Doc objects. Should be exactly 1 (one
   *                        shared file) for the entire S1 run.
   *
   *   userConnectionMapSize Distinct authenticated users. Should equal `sessions`
   *                        when each user has exactly one tab open.
   *
   *   burstTrackerSize     Per-connection burst-throttle entries.  Allocated on
   *                        first sync frame; deleted on disconnect.  A value
   *                        lower than `sessions` means some connections have not
   *                        yet sent a sync frame.
   *
   *   sessionTrackerSize   Sessions registered in SessionTrackingService (used
   *                        by the dashboard). Should converge to `sessions`.
   *
   *   editsPerMinute       Rolling 60-second Yjs update count server-wide.
   *                        Confirms editing load is actually reaching the server.
   *
   *   memory.heapUsed      V8 heap in bytes. Watch for monotonic growth (leak).
   *   memory.heapTotal     V8 heap capacity committed from OS.
   *   memory.rss           Resident set size. Includes native buffers and Yjs
   *                        ArrayBuffers outside V8 heap.
   */
  app.get('/debug/state', async (_request, reply) => {
    const collab = getCollaborationServerInstance();
    if (!collab) {
      return reply.code(503).send({ error: 'Collaboration server not initialised' });
    }

    const m = process.memoryUsage();

    return reply.send({
      connections: collab.getConnectionCount(),
      sessions: collab.getSessionCount(),
      rooms: collab.getRoomCount(),
      userConnectionMapSize: collab.getUserConnectionCount(),
      burstTrackerSize: collab.getBurstTrackerSize(),
      sessionTrackerSize: collab.getSessionTrackerSize(),
      editsPerMinute: collab.getEditsPerMinute(),
      memory: {
        rss: m.rss,
        heapUsed: m.heapUsed,
        heapTotal: m.heapTotal,
      },
    });
  });

  /**
   * GET /debug/rooms
   *
   * Per-room runtime observability snapshot.
   * Returns per-room stats (editors, viewers, connections, mirrors,
   * updatesApplied, updatesBroadcast, ownerNode) plus aggregate totals.
   *
   * Complexity: O(rooms × connections-per-room).
   * No DB calls, no CRDT access, no locks.
   */
  app.get('/debug/rooms', async (_request, reply) => {
    const collab = getCollaborationServerInstance();
    if (!collab) {
      return reply.code(503).send({ error: 'Collaboration server not initialised' });
    }

    return reply.send(collab.getDebugRoomsSummary());
  });
}
