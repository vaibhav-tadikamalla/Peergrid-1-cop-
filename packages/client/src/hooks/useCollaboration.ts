import { useCallback, useEffect, useRef, useState } from 'react';
import * as Y from 'yjs';
import * as awarenessProtocol from 'y-protocols/awareness';
import * as syncProtocol from 'y-protocols/sync';
import * as encoding from 'lib0/encoding';
import * as decoding from 'lib0/decoding';
import { tokenManager } from '@/lib/auth/tokenManager';

const MSG_SYNC = 0;
const MSG_AWARENESS = 1;

export type ConnectionStatus = 'connecting' | 'connected' | 'disconnected' | 'error';

interface CollabUser {
  id: string;
  displayName: string;
  color: string;
}

interface UseCollaborationOptions {
  fileId: string | null;
  userName: string;
}

interface UseCollaborationReturn {
  ydoc: Y.Doc;
  awareness: awarenessProtocol.Awareness;
  status: ConnectionStatus;
  connectedUsers: CollabUser[];
  userColor: string;
  disconnect: () => void;
}

export function useCollaboration({ fileId, userName }: UseCollaborationOptions): UseCollaborationReturn {
  const ydocRef = useRef(new Y.Doc());
  const awarenessRef = useRef(new awarenessProtocol.Awareness(ydocRef.current));
  const wsRef = useRef<WebSocket | null>(null);
  const reconnectTimerRef = useRef<ReturnType<typeof setTimeout>>();
  const [status, setStatus] = useState<ConnectionStatus>('disconnected');
  const [connectedUsers, setConnectedUsers] = useState<CollabUser[]>([]);
  const [userColor, setUserColor] = useState('#6366f1');
  const fileIdRef = useRef<string | null>(null);

  const disconnect = useCallback(() => {
    if (reconnectTimerRef.current) {
      clearTimeout(reconnectTimerRef.current);
      reconnectTimerRef.current = undefined;
    }
    if (wsRef.current) {
      wsRef.current.onclose = null;
      wsRef.current.onerror = null;
      wsRef.current.onmessage = null;
      wsRef.current.close();
      wsRef.current = null;
    }
    setStatus('disconnected');
    setConnectedUsers([]);
  }, []);

  useEffect(() => {
    if (!fileId) {
      disconnect();
      return;
    }

    // If fileId changed mid-lifecycle (not initial mount), recreate doc + awareness.
    // On initial mount fileIdRef.current is null — skip destroy so the useRef doc
    // stays valid for the current render (TipTap's useEditor already captured it).
    if (fileIdRef.current !== fileId) {
      if (fileIdRef.current !== null) {
        ydocRef.current.destroy();
        ydocRef.current = new Y.Doc();
        awarenessRef.current = new awarenessProtocol.Awareness(ydocRef.current);
      }
      fileIdRef.current = fileId;
    }

    const doc = ydocRef.current;
    const awareness = awarenessRef.current;
    let authenticated = false;
    let retryCount = 0;
    let destroyed = false;

    const connect = async () => {
      if (destroyed) return;
      const token = await tokenManager.getValidToken();
      if (!token || destroyed) return;

      setStatus('connecting');
      const protocol = window.location.protocol === 'https:' ? 'wss:' : 'ws:';
      const ws = new WebSocket(`${protocol}//${window.location.host}/ws`);
      wsRef.current = ws;
      authenticated = false;

      ws.binaryType = 'arraybuffer';

      ws.onopen = () => {
        // Send auth message
        ws.send(JSON.stringify({ type: 'auth', accessToken: token, fileId }));
      };

      ws.onmessage = (event) => {
        if (!authenticated) {
          // Expect JSON auth response
          try {
            const msg = JSON.parse(event.data as string);
            if (msg.type === 'auth_success') {
              authenticated = true;
              setStatus('connected');
              setUserColor(msg.color || '#6366f1');
              retryCount = 0;

              // Set local awareness
              awareness.setLocalStateField('user', {
                name: userName,
                color: msg.color || '#6366f1',
                userId: msg.userId,
              });

              // Listen for doc updates → send to server
              const onUpdate = (update: Uint8Array, origin: unknown) => {
                if (origin === 'remote' || ws.readyState !== WebSocket.OPEN) return;
                const encoder = encoding.createEncoder();
                encoding.writeVarUint(encoder, MSG_SYNC);
                syncProtocol.writeUpdate(encoder, update);
                ws.send(encoding.toUint8Array(encoder));
              };
              doc.on('update', onUpdate);

              // Listen for awareness updates → send to server
              const onAwareness = (changes: { added: number[]; updated: number[]; removed: number[] }) => {
                if (ws.readyState !== WebSocket.OPEN) return;
                const changedClients = [...changes.added, ...changes.updated, ...changes.removed];
                const encoder = encoding.createEncoder();
                encoding.writeVarUint(encoder, MSG_AWARENESS);
                encoding.writeVarUint8Array(
                  encoder,
                  awarenessProtocol.encodeAwarenessUpdate(awareness, changedClients),
                );
                ws.send(encoding.toUint8Array(encoder));
              };
              awareness.on('change', onAwareness);

              // Send sync step 1
              const syncEncoder = encoding.createEncoder();
              encoding.writeVarUint(syncEncoder, MSG_SYNC);
              syncProtocol.writeSyncStep1(syncEncoder, doc);
              ws.send(encoding.toUint8Array(syncEncoder));

              // Track user list from awareness
              const updateUsers = () => {
                const users: CollabUser[] = [];
                awareness.getStates().forEach((state) => {
                  if (state.user) {
                    users.push({
                      id: state.user.userId || 'unknown',
                      displayName: state.user.name || 'Unknown',
                      color: state.user.color || '#888',
                    });
                  }
                });
                setConnectedUsers(users);
              };
              awareness.on('change', updateUsers);
              updateUsers();

              return;
            }
            if (msg.type === 'auth_error') {
              setStatus('error');
              ws.close();
              return;
            }
            // Handle user_joined / user_left
            if (msg.type === 'user_joined' || msg.type === 'user_left') {
              return;
            }
          } catch {
            // Not JSON — ignore
          }
          return;
        }

        // Binary Yjs message
        if (event.data instanceof ArrayBuffer) {
          const data = new Uint8Array(event.data);
          const decoder = decoding.createDecoder(data);
          const msgType = decoding.readVarUint(decoder);

          if (msgType === MSG_SYNC) {
            const encoder = encoding.createEncoder();
            encoding.writeVarUint(encoder, MSG_SYNC);
            const syncMsgType = syncProtocol.readSyncMessage(decoder, encoder, doc, 'remote');
            if (syncMsgType === 0) {
              // Response message from sync step 1 → send to server
              if (encoding.length(encoder) > 1) {
                ws.send(encoding.toUint8Array(encoder));
              }
            }
          } else if (msgType === MSG_AWARENESS) {
            const update = decoding.readVarUint8Array(decoder);
            awarenessProtocol.applyAwarenessUpdate(awareness, update, 'remote');
          }
        }
      };

      ws.onclose = () => {
        if (destroyed) return;
        setStatus('disconnected');
        authenticated = false;
        // Reconnect with backoff
        retryCount++;
        const delay = Math.min(1000 * Math.pow(2, retryCount), 10000);
        reconnectTimerRef.current = setTimeout(() => void connect(), delay);
      };

      ws.onerror = () => {
        setStatus('error');
      };
    };

    void connect();

    return () => {
      destroyed = true;
      disconnect();
    };
  }, [fileId, userName, disconnect]);

  return {
    ydoc: ydocRef.current,
    awareness: awarenessRef.current,
    status,
    connectedUsers,
    userColor,
    disconnect,
  };
}
