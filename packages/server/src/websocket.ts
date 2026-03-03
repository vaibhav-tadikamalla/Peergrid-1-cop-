import { IncomingMessage } from 'node:http';
import { Duplex } from 'node:stream';
import { WebSocketServer, WebSocket, RawData } from 'ws';
import * as Y from 'yjs';
import * as syncProtocol from 'y-protocols/sync';
import * as awarenessProtocol from 'y-protocols/awareness';
import * as encoding from 'lib0/encoding';
import * as decoding from 'lib0/decoding';

import { getLogger } from './utils/logger';
import { verifyAccessToken } from './auth/jwt';
import { permissionService, WorkspaceRole } from './services/workspacePermissionService';
import { fileService } from './services/fileService';
import { editTrackingService } from './services/editTrackingService';
import { activityService } from './services/activityService';

const logger = getLogger();

const MSG_SYNC = 0;
const MSG_AWARENESS = 1;

const AUTH_TIMEOUT_MS = 5_000;
const SAVE_INTERVAL_MS = 10_000;

const CURSOR_COLORS = [
  '#E57373', '#81C784', '#64B5F6', '#FFD54F',
  '#BA68C8', '#4DB6AC', '#FF8A65', '#A1887F',
  '#90A4AE', '#F06292', '#AED581', '#7986CB',
] as const;

interface AuthMessage {
  type: 'auth';
  accessToken: string;
  fileId: string;
}

interface ClientConnection {
  ws: WebSocket;
  connectionId: string;
  authenticated: boolean;
  disconnected: boolean;
  sessionStarted: boolean;
  userId?: string;
  fileId?: string;
  role?: WorkspaceRole;
  displayName?: string;
  email?: string;
  color: string;
  joinedAt: number;
  lastPing: number;
  authTimeout?: ReturnType<typeof setTimeout>;
}

interface FileRoom {
  doc: Y.Doc;
  awareness: awarenessProtocol.Awareness;
  connections: Map<string, ClientConnection>;
  dirty: boolean;
  saving: boolean;
  saveTimer?: ReturnType<typeof setInterval>;
}

export class CollaborationServer {
  private wss: WebSocketServer;
  private rooms = new Map<string, FileRoom>();
  private roomCreationLocks = new Map<string, Promise<FileRoom>>();
  private allConnections = new Map<string, ClientConnection>();
  private colorIndex = 0;
  private pingInterval: ReturnType<typeof setInterval>;
  private editFlushInterval: ReturnType<typeof setInterval>;

  // In-memory edit counters: Map<`${fileId}::${userId}`, count>
  // Flushed to DB periodically instead of on every keystroke
  private pendingEdits = new Map<string, number>();
  // Track which file+user combos need a lastEdited update
  private pendingLastEdited = new Set<string>();

  constructor() {
    this.wss = new WebSocketServer({ noServer: true });
    this.wss.on('connection', (ws: WebSocket) => {
      this.handleConnection(ws);
    });
    this.pingInterval = setInterval(() => this.pingAll(), 30_000);
    // Flush accumulated edit counts to DB every 5 seconds
    this.editFlushInterval = setInterval(() => void this.flushPendingEdits(), 5_000);
  }

  async handleUpgrade(request: IncomingMessage, socket: Duplex, head: Buffer): Promise<void> {
    const url = new URL(request.url ?? '', `http://${request.headers.host}`);
    if (url.pathname !== '/ws') {
      socket.destroy();
      return;
    }
    this.wss.handleUpgrade(request, socket, head, (ws) => {
      this.wss.emit('connection', ws, request);
    });
  }

  private handleConnection(ws: WebSocket): void {
    const connectionId = `ws-${Date.now()}-${Math.random().toString(36).slice(2)}`;
    const color = CURSOR_COLORS[this.colorIndex % CURSOR_COLORS.length] as string;
    this.colorIndex++;

    const connection: ClientConnection = {
      ws,
      connectionId,
      authenticated: false,
      disconnected: false,
      sessionStarted: false,
      color,
      joinedAt: Date.now(),
      lastPing: Date.now(),
    };

    this.allConnections.set(connectionId, connection);

    connection.authTimeout = setTimeout(() => {
      if (!connection.authenticated) {
        this.sendJson(connection, { type: 'auth_error', reason: 'auth_timeout' });
        ws.close(1008, 'Auth timeout');
      }
    }, AUTH_TIMEOUT_MS);

    ws.on('message', (data: RawData, isBinary: boolean) => {
      if (!connection.authenticated) {
        void this.handleAuthMessage(connection, data, isBinary);
        return;
      }
      this.handleDataMessage(connection, data, isBinary);
    });

    ws.on('pong', () => {
      connection.lastPing = Date.now();
    });

    ws.on('close', () => {
      this.handleDisconnect(connection);
    });

    ws.on('error', (err) => {
      logger.error({ err, connectionId }, 'WebSocket error');
      this.handleDisconnect(connection);
    });
  }

  private async handleAuthMessage(connection: ClientConnection, data: RawData, isBinary: boolean): Promise<void> {
    if (isBinary) {
      this.sendJson(connection, { type: 'auth_error', reason: 'unauthorized' });
      connection.ws.close(1008, 'First message must be auth JSON');
      return;
    }

    let auth: AuthMessage;
    try {
      const raw = typeof data === 'string' ? data : Buffer.from(data as Buffer).toString('utf8');
      auth = JSON.parse(raw) as AuthMessage;
    } catch {
      this.sendJson(connection, { type: 'auth_error', reason: 'unauthorized' });
      connection.ws.close(1008, 'Invalid auth payload');
      return;
    }

    if (auth.type !== 'auth' || !auth.accessToken || !auth.fileId) {
      this.sendJson(connection, { type: 'auth_error', reason: 'unauthorized' });
      connection.ws.close(1008, 'Invalid auth message');
      return;
    }

    try {
      const tokenPayload = await verifyAccessToken(auth.accessToken);
      const userId = tokenPayload.sub;

      // Check permission via folder_permissions (file → folder → permission)
      const role = await permissionService.getRoleForFile(auth.fileId, userId);
      if (!role) {
        this.sendJson(connection, { type: 'auth_error', reason: 'unauthorized' });
        connection.ws.close(1008, 'Unauthorized');
        return;
      }

      connection.authenticated = true;
      connection.userId = userId;
      connection.fileId = auth.fileId;
      connection.role = role;
      connection.displayName = tokenPayload.displayName;
      connection.email = tokenPayload.email;

      if (connection.authTimeout) {
        clearTimeout(connection.authTimeout);
        connection.authTimeout = undefined;
      }

      // Get or create a room for this file
      const room = await this.getOrCreateRoom(auth.fileId);
      room.connections.set(connection.connectionId, connection);

      // Log user joined (but do NOT start edit session here — defer to first write)
      try {
        await activityService.log(userId, 'user_joined_file', 'file', auth.fileId, {
          displayName: tokenPayload.displayName,
        });
      } catch (err) {
        logger.error({ err, fileId: auth.fileId, userId }, 'Failed to log join activity');
      }

      this.sendJson(connection, {
        type: 'auth_success',
        userId,
        role,
        color: connection.color,
      });

      // Notify others
      this.broadcastJson(auth.fileId, connection.connectionId, {
        type: 'user_joined',
        userId,
        displayName: tokenPayload.displayName,
        color: connection.color,
      });

      // Start Yjs sync
      this.startYjsSync(connection, room);

      logger.info({ userId, fileId: auth.fileId, role, connectionId: connection.connectionId }, 'WebSocket authenticated');
    } catch (err) {
      logger.warn({ err, connectionId: connection.connectionId }, 'WebSocket auth failed');
      this.sendJson(connection, { type: 'auth_error', reason: 'unauthorized' });
      connection.ws.close(1008, 'Unauthorized');
    }
  }

  private async getOrCreateRoom(fileId: string): Promise<FileRoom> {
    // Fast path: room already exists
    let room = this.rooms.get(fileId);
    if (room) return room;

    // Coalesce concurrent creation calls — if another caller is already
    // creating this room, await its promise instead of creating a duplicate
    const existingLock = this.roomCreationLocks.get(fileId);
    if (existingLock) return existingLock;

    const creationPromise = this.createRoom(fileId);
    this.roomCreationLocks.set(fileId, creationPromise);

    try {
      room = await creationPromise;
      return room;
    } finally {
      this.roomCreationLocks.delete(fileId);
    }
  }

  private async createRoom(fileId: string): Promise<FileRoom> {
    const doc = new Y.Doc();

    // Load existing state from DB
    const savedState = await fileService.loadYdocState(fileId);
    if (savedState) {
      Y.applyUpdate(doc, new Uint8Array(savedState));
    }

    const awareness = new awarenessProtocol.Awareness(doc);

    const room: FileRoom = {
      doc,
      awareness,
      connections: new Map(),
      dirty: false,
      saving: false,
    };

    // Listen for updates to mark room dirty
    doc.on('update', () => {
      const r = this.rooms.get(fileId);
      if (r) r.dirty = true;
    });

    // Periodic save
    room.saveTimer = setInterval(() => {
      void this.saveRoom(fileId);
    }, SAVE_INTERVAL_MS);

    this.rooms.set(fileId, room);
    return room;
  }

  private async saveRoom(fileId: string): Promise<void> {
    const room = this.rooms.get(fileId);
    if (!room || !room.dirty || room.saving) return;

    room.saving = true;
    try {
      const state = Y.encodeStateAsUpdate(room.doc);
      await fileService.saveYdocState(fileId, Buffer.from(state));
      room.dirty = false;
      logger.debug({ fileId }, 'Saved Yjs state to DB');
    } catch (err) {
      logger.error({ err, fileId }, 'Failed to save Yjs state');
    } finally {
      room.saving = false;
    }
  }

  /** Flush accumulated in-memory edit counts to the database in batch. */
  private async flushPendingEdits(): Promise<void> {
    if (this.pendingEdits.size === 0) return;

    // Snapshot and clear so new edits accumulate into a fresh map
    const edits = new Map(this.pendingEdits);
    const lastEdited = new Set(this.pendingLastEdited);
    this.pendingEdits.clear();
    this.pendingLastEdited.clear();

    for (const [key, count] of edits.entries()) {
      const [fileId, userId] = key.split('::');
      try {
        await editTrackingService.incrementEditsBy(fileId, userId, count);
      } catch (err) {
        logger.error({ err, fileId, userId, count }, 'Failed to flush edit count');
      }
    }

    for (const key of lastEdited) {
      const [fileId, userId] = key.split('::');
      try {
        await fileService.updateLastEdited(fileId, userId);
      } catch (err) {
        logger.error({ err, fileId, userId }, 'Failed to flush lastEdited');
      }
    }
  }

  private startYjsSync(connection: ClientConnection, room: FileRoom): void {
    // Send sync step 1
    const encoder1 = encoding.createEncoder();
    encoding.writeVarUint(encoder1, MSG_SYNC);
    syncProtocol.writeSyncStep1(encoder1, room.doc);
    this.sendBinary(connection, encoding.toUint8Array(encoder1));

    // Send current awareness states
    const awarenessStates = room.awareness.getStates();
    if (awarenessStates.size > 0) {
      const awarenessEncoder = encoding.createEncoder();
      encoding.writeVarUint(awarenessEncoder, MSG_AWARENESS);
      encoding.writeVarUint8Array(
        awarenessEncoder,
        awarenessProtocol.encodeAwarenessUpdate(room.awareness, Array.from(awarenessStates.keys())),
      );
      this.sendBinary(connection, encoding.toUint8Array(awarenessEncoder));
    }
  }

  private handleDataMessage(connection: ClientConnection, rawData: RawData, isBinary: boolean): void {
    if (!connection.fileId || !connection.userId || !connection.role) return;

    if (!isBinary) return; // Ignore text messages after auth

    const room = this.rooms.get(connection.fileId);
    if (!room) return;

    const data = rawData instanceof Buffer ? rawData : Buffer.from(rawData as ArrayBuffer);
    const uint8 = new Uint8Array(data.buffer, data.byteOffset, data.byteLength);

    try {
      const decoder = decoding.createDecoder(uint8);
      const msgType = decoding.readVarUint(decoder);

      if (msgType === MSG_SYNC) {
        this.handleSyncMessage(connection, room, decoder);
      } else if (msgType === MSG_AWARENESS) {
        this.handleAwarenessMessage(connection, room, decoder);
      }
    } catch (err) {
      logger.error({ err, connectionId: connection.connectionId }, 'Error handling binary message');
    }
  }

  private handleSyncMessage(connection: ClientConnection, room: FileRoom, decoder: decoding.Decoder): void {
    const syncMessageType = decoding.readVarUint(decoder);

    if (syncMessageType === 0) {
      // Sync step 1: client sends state vector, server responds with diff
      const encodedStateVector = decoding.readVarUint8Array(decoder);
      const encoder = encoding.createEncoder();
      encoding.writeVarUint(encoder, MSG_SYNC);
      syncProtocol.writeSyncStep2(encoder, room.doc, encodedStateVector);
      this.sendBinary(connection, encoding.toUint8Array(encoder));
      return;
    }

    if (syncMessageType === 1 || syncMessageType === 2) {
      // Sync step 2 or update: apply and broadcast
      const update = decoding.readVarUint8Array(decoder);

      // Only editors and owners can write
      if (connection.role === 'viewer') return;

      Y.applyUpdate(room.doc, update);

      // Lazily start edit session on first actual write
      if (!connection.sessionStarted) {
        connection.sessionStarted = true;
        void editTrackingService.startSession(connection.fileId!, connection.userId!).catch((err) => {
          logger.error({ err, fileId: connection.fileId, userId: connection.userId }, 'Failed to start edit session');
        });
      }

      // Accumulate edits in memory — flushed to DB periodically
      const editKey = `${connection.fileId!}::${connection.userId!}`;
      this.pendingEdits.set(editKey, (this.pendingEdits.get(editKey) ?? 0) + 1);
      this.pendingLastEdited.add(editKey);

      // Broadcast to other connections in this room
      const encoder = encoding.createEncoder();
      encoding.writeVarUint(encoder, MSG_SYNC);
      syncProtocol.writeUpdate(encoder, update);
      const message = encoding.toUint8Array(encoder);

      for (const [connId, conn] of room.connections.entries()) {
        if (connId !== connection.connectionId && conn.ws.readyState === WebSocket.OPEN) {
          this.sendBinary(conn, message);
        }
      }
    }
  }

  private handleAwarenessMessage(connection: ClientConnection, room: FileRoom, decoder: decoding.Decoder): void {
    const update = decoding.readVarUint8Array(decoder);
    awarenessProtocol.applyAwarenessUpdate(room.awareness, update, connection);

    // Broadcast awareness to other connections
    const encoder = encoding.createEncoder();
    encoding.writeVarUint(encoder, MSG_AWARENESS);
    encoding.writeVarUint8Array(encoder, update);
    const message = encoding.toUint8Array(encoder);

    for (const [connId, conn] of room.connections.entries()) {
      if (connId !== connection.connectionId && conn.ws.readyState === WebSocket.OPEN) {
        this.sendBinary(conn, message);
      }
    }
  }

  private async handleDisconnect(connection: ClientConnection): Promise<void> {
    // Guard: prevent double-disconnect (error event fires close event)
    if (connection.disconnected) return;
    connection.disconnected = true;

    const { connectionId, fileId, userId, authTimeout } = connection;

    if (authTimeout) {
      clearTimeout(authTimeout);
      connection.authTimeout = undefined;
    }

    this.allConnections.delete(connectionId);

    if (!fileId || !userId) return;

    logger.info({ userId, fileId, connectionId }, 'WebSocket disconnected');

    const room = this.rooms.get(fileId);
    if (room) {
      room.connections.delete(connectionId);

      // Remove awareness states for this client so others don't see ghost cursors
      awarenessProtocol.removeAwarenessStates(room.awareness, [room.doc.clientID], null);

      // Broadcast user left
      this.broadcastJson(fileId, connectionId, {
        type: 'user_left',
        userId,
      });

      // If room is empty, save and clean up
      if (room.connections.size === 0) {
        await this.saveRoom(fileId);
        if (room.saveTimer) clearInterval(room.saveTimer);
        room.doc.destroy();
        this.rooms.delete(fileId);
        logger.info({ fileId }, 'Room closed, no more connections');
      }
    }

    // End edit session — only if this was the user's last connection to this file
    // (a user may have the same file open in multiple tabs)
    const room2 = this.rooms.get(fileId);
    const userStillConnected = room2
      ? Array.from(room2.connections.values()).some((c) => c.userId === userId)
      : false;

    if (!userStillConnected) {
      // Flush any pending edits for this user+file before ending session
      const editKey = `${fileId}::${userId}`;
      const pendingCount = this.pendingEdits.get(editKey);
      if (pendingCount) {
        this.pendingEdits.delete(editKey);
        this.pendingLastEdited.delete(editKey);
        try {
          await editTrackingService.incrementEditsBy(fileId, userId, pendingCount);
          await fileService.updateLastEdited(fileId, userId);
        } catch (err) {
          logger.error({ err, fileId, userId, pendingCount }, 'Failed to flush edits on disconnect');
        }
      }

      try {
        await editTrackingService.endSession(fileId, userId);
      } catch (err) {
        logger.error({ err, fileId, userId }, 'Failed to end edit session on disconnect');
      }
    }

    try {
      await activityService.log(userId, 'user_left_file', 'file', fileId, {});
    } catch (err) {
      logger.error({ err, fileId, userId }, 'Failed to log disconnect activity');
    }
  }

  private sendJson(connection: ClientConnection, payload: Record<string, unknown>): void {
    if (connection.ws.readyState !== WebSocket.OPEN) return;
    try {
      connection.ws.send(JSON.stringify(payload));
    } catch {
      // Ignore
    }
  }

  private broadcastJson(fileId: string, sourceConnectionId: string, payload: Record<string, unknown>): void {
    const room = this.rooms.get(fileId);
    if (!room) return;
    for (const [connId, conn] of room.connections.entries()) {
      if (connId !== sourceConnectionId && conn.ws.readyState === WebSocket.OPEN) {
        this.sendJson(conn, payload);
      }
    }
  }

  private sendBinary(connection: ClientConnection, data: Uint8Array): void {
    if (connection.ws.readyState !== WebSocket.OPEN) return;
    try {
      connection.ws.send(data);
    } catch {
      // Ignore
    }
  }

  private pingAll(): void {
    const now = Date.now();
    const PING_TIMEOUT = 60_000;

    // Memory growth instrumentation: log key metrics every ping cycle
    const totalConnections = this.allConnections.size;
    const activeRooms = this.rooms.size;
    let totalRoomConnections = 0;
    for (const room of this.rooms.values()) {
      totalRoomConnections += room.connections.size;
    }
    logger.info(
      { activeRooms, totalConnections, totalRoomConnections, pendingEdits: this.pendingEdits.size },
      'WS metrics snapshot',
    );

    for (const [, conn] of this.allConnections.entries()) {
      if (now - conn.lastPing > PING_TIMEOUT) {
        logger.warn({ connectionId: conn.connectionId, userId: conn.userId }, 'Connection timed out');
        conn.ws.terminate();
        // Explicitly trigger disconnect since terminate() may not fire 'close' in all envs
        void this.handleDisconnect(conn);
        continue;
      }
      if (conn.ws.readyState === WebSocket.OPEN) {
        try { conn.ws.ping(); } catch { /* ignore */ }
      }
    }
  }

  async shutdown(): Promise<void> {
    // Stop all timers FIRST to prevent concurrent saves during shutdown
    clearInterval(this.pingInterval);
    clearInterval(this.editFlushInterval);
    for (const room of this.rooms.values()) {
      if (room.saveTimer) {
        clearInterval(room.saveTimer);
        room.saveTimer = undefined;
      }
    }

    // Flush any pending edits before shutdown
    await this.flushPendingEdits();

    // End all active edit sessions
    for (const conn of this.allConnections.values()) {
      if (conn.fileId && conn.userId && conn.sessionStarted) {
        try {
          await editTrackingService.endSession(conn.fileId, conn.userId);
        } catch (err) {
          logger.error({ err, fileId: conn.fileId, userId: conn.userId }, 'Failed to end session on shutdown');
        }
      }
    }

    // Save all rooms (safe now — no interval timers can interfere)
    for (const fileId of this.rooms.keys()) {
      await this.saveRoom(fileId);
    }

    // Close all connections
    for (const conn of this.allConnections.values()) {
      try { conn.ws.close(1001, 'Server shutting down'); } catch { /* ignore */ }
    }

    // Clean up rooms — timers already cleared above
    for (const room of this.rooms.values()) {
      room.doc.destroy();
    }
    this.rooms.clear();

    this.wss.close();
    logger.info('WebSocket server closed');
  }

  /**
   * Disconnect all WebSocket connections for a user in a specific folder.
   * Called when a permission is revoked so the user can't continue editing.
   */
  disconnectUserFromFolder(userId: string, folderId: string): void {
    for (const conn of this.allConnections.values()) {
      if (conn.userId !== userId || !conn.fileId) continue;

      // Immediately downgrade role to prevent further writes while we
      // asynchronously verify folder membership and close the socket.
      // handleSyncMessage checks `connection.role === 'viewer'` to block writes.
      conn.role = 'viewer';

      void (async () => {
        try {
          const { query: dbQuery } = await import('./db/pool');
          const result = await dbQuery<{ folder_id: string }>(
            'SELECT folder_id FROM files WHERE id = $1',
            [conn.fileId!],
          );
          const actualFolderId = result.rows[0]?.folder_id;
          if (actualFolderId === folderId) {
            this.sendJson(conn, { type: 'auth_error', reason: 'permission_revoked' });
            conn.ws.close(1008, 'Permission revoked');
          } else {
            // Not this folder — restore original role
            // (role was already revoked in DB, so re-query)
            const newRole = await permissionService.getRoleForFile(conn.fileId!, userId);
            if (newRole) {
              conn.role = newRole;
            }
          }
        } catch (err) {
          logger.error({ err, userId, folderId }, 'Error disconnecting user after permission revocation');
        }
      })();
    }
  }

  /**
   * Close all WebSocket connections and destroy rooms for files in a folder.
   * Called when a folder is deleted so clients don't keep editing phantom files.
   */
  closeRoomsForFolder(fileIds: string[]): void {
    for (const fileId of fileIds) {
      const room = this.rooms.get(fileId);
      if (!room) continue;

      // Close all connections in the room
      for (const conn of room.connections.values()) {
        this.sendJson(conn, { type: 'auth_error', reason: 'file_deleted' });
        try { conn.ws.close(1008, 'File deleted'); } catch { /* ignore */ }
      }

      // Stop save timer and destroy Y.Doc immediately
      if (room.saveTimer) clearInterval(room.saveTimer);
      room.doc.destroy();
      this.rooms.delete(fileId);
      logger.info({ fileId }, 'Room force-closed due to folder deletion');
    }
  }
}

// Module-level singleton for cross-module access (e.g., permission revocation)
let _instance: CollaborationServer | null = null;

export function setCollaborationServerInstance(server: CollaborationServer): void {
  _instance = server;
}

export function getCollaborationServerInstance(): CollaborationServer | null {
  return _instance;
}