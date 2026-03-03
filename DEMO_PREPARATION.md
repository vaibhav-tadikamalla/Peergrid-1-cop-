# PeerGrid — Demo Preparation Kit

---

## 1. Five-Minute Demo Script

### Setup (Before Demo Starts)

- PostgreSQL running via `docker compose up -d`
- Server running on `:3001`, client on `:5173`
- Two browser windows open side by side (Chrome + Firefox, or two Chrome profiles)
- One pre-created account ("alice@demo.com") already has a folder with a file

---

### Minute 0:00–0:30 — Context & Hook

**Say:**

> "This is PeerGrid — a real-time collaborative workspace I built from scratch. Think of it as a simplified Notion where multiple users can edit the same document simultaneously with zero conflicts. The interesting part isn't the UI — it's the engineering underneath. Every edit merges automatically using CRDTs, permissions are enforced at both the REST and WebSocket layer, and the whole system handles ungraceful disconnects, concurrent room creation, and ordered shutdown without data loss."

**Do:** Show the architecture diagram from the README briefly (scroll, don't read it aloud).

---

### Minute 0:30–1:30 — Auth & Workspace

**Do:**
1. In Browser A — log in as `alice@demo.com`
2. Show the folder sidebar: folders, files, permission badges
3. Create a new folder ("Interview Demo")
4. Create a file inside it ("Design Doc")
5. Click the file — the TipTap editor opens

**Say:**

> "Auth uses JWT RS256 — asymmetric keys. Access tokens are short-lived, refresh tokens are in httpOnly secure cookies. Every API call validates a Zod schema before touching business logic. Folders use RBAC with three roles: owner, editor, viewer."

**Highlight:** Mention Zod validation on every endpoint. Mention `sameSite: lax`, `Secure` flag in production.

---

### Minute 1:30–3:00 — Real-Time Collaboration (The Core Demo)

**Do:**
1. In Browser B — register or log in as `bob@demo.com`
2. In Browser A — go to Permissions, invite Bob as "editor"
3. In Browser B — open the shared folder and click the same file
4. **Type in both browsers simultaneously** — show that edits appear instantly in both windows
5. Move cursors around — show awareness (colored cursors)

**Say:**

> "This is the CRDT layer — Yjs. Here's how it works: every character gets a unique ID based on a logical clock and a client ID. When two users type at the same position, the CRDT merge function is commutative and idempotent — the result is the same regardless of operation order or network delay. There's no central ordering server like OT requires. Both browsers maintain a local Y.Doc, edits propagate as binary updates over a raw WebSocket, the server applies them to its own Y.Doc and broadcasts to all peers. The server auto-saves to PostgreSQL every 10 seconds — the Y.Doc state is stored as a BYTEA column, which is the entire CRDT state in one compact binary blob."

**Highlight:** Stress that this is *not* Operational Transformation. No transform functions, no server ordering. Mathematically convergent.

---

### Minute 3:00–3:45 — Permission Enforcement Live

**Do:**
1. In Browser A — change Bob's role from "editor" to "viewer"
2. Show that Browser B's connection drops immediately (permission revocation disconnects the socket)
3. Bob can re-open the file but can only read — typing does nothing
4. In Browser A — remove Bob entirely
5. Bob can no longer see the folder

**Say:**

> "Permission enforcement happens at three layers: REST middleware checks role before every API call, the WebSocket server rejects sync updates from viewers at the protocol level, and when a permission is revoked, the server immediately downgrades the in-memory role to 'viewer' to close the write window, then disconnects the socket. There's no race condition — the role is downgraded synchronously before the async folder-membership check even starts."

---

### Minute 3:45–4:30 — Engineering Depth

**Do:**
1. Show the activity log for the folder (sidebar tab) — join events, edits, permission changes
2. Create a second file, delete it, show it in Trash, restore it
3. Hit the `/health/ready` endpoint in a new tab — show the JSON response

**Say:**

> "Edit tracking uses in-memory batching — instead of writing to the database on every keystroke, edits accumulate in a Map and flush every 5 seconds. On disconnect, any pending edits for that user are flushed immediately before the edit session is closed. On shutdown, the server flushes all pending edits, saves all Y.Doc rooms, ends all sessions, drains the connection pool — in that order. It handles SIGTERM and SIGINT."

**Highlight:** "Orders of magnitude fewer DB writes" — this is a real performance optimization, not cosmetic.

---

### Minute 4:30–5:00 — Wrap-Up

**Say:**

> "The stack is Fastify, PostgreSQL, Yjs, React with TipTap, all in TypeScript. It's a pnpm monorepo with a shared types package. The production setup is Dockerized — multi-stage builds, non-root containers, Nginx reverse proxy, health checks. I've run it through a full production audit and stress-validated concurrency scenarios: duplicate room creation races, multi-tab session tracking, ghost room cleanup, save-timer shutdown races. Every edge case I could find is handled."

**Do:** Briefly show the project structure in VS Code if you have time.

---

## 2. Thirty-Second Elevator Pitch

> "I built PeerGrid — a real-time collaborative workspace where multiple users edit rich-text documents simultaneously with zero conflicts. It uses CRDTs via Yjs instead of Operational Transformation, so merges are mathematically convergent regardless of network conditions. The backend is Fastify with raw WebSockets, PostgreSQL stores CRDT state as binary, and permissions are enforced at both the API and protocol level — including live revocation that closes the write window before the socket disconnects. I stress-tested it against concurrency races like duplicate room creation, multi-tab session leaks, and shutdown ordering. The whole system is Dockerized, audited, and production-ready."

---

## 3. Ten Interview Questions & Senior-Level Answers

### Q1: Why did you choose CRDTs over Operational Transformation?

**Answer:** OT requires a central server to impose a total order on operations, and the transform functions grow in complexity combinatorially with operation types — for rich text with formatting, that's dozens of transform pairs, each a source of bugs. CRDTs eliminate this entirely. Each character has a globally unique ID (client ID + logical clock), and the merge function is commutative, associative, and idempotent. The tradeoff is metadata overhead — every character carries its ID — but Yjs uses highly optimized encoding (run-length, variable-length integers) that keeps the state compact. For a collaborative editor where correctness matters more than byte-level efficiency, CRDTs are the right call.

---

### Q2: How does PeerGrid handle concurrent edits at the exact same position?

**Answer:** Yjs assigns each insertion a unique item ID composed of a client identifier and a monotonically increasing logical clock. When two clients insert at the same position concurrently, the conflict is resolved deterministically by comparing client IDs — the one with the lower ID is placed first. This is a property of the YATA CRDT algorithm that Yjs implements. The result is identical on every client without any coordination. On the server, the Y.Doc applies both updates and broadcasts the merged state. No lock, no retry, no conflict dialog.

---

### Q3: Walk me through what happens when a WebSocket connects.

**Answer:** The client sends an HTTP upgrade to `/ws`. The server uses `noServer` mode — Fastify's HTTP server emits the `upgrade` event, and I handle it manually, verifying the path is `/ws` before calling `wss.handleUpgrade`. Once connected, the client has 5 seconds to send a JSON auth message with their JWT access token and the file ID. The server verifies the JWT (RS256), checks folder-level permissions via a DB query, assigns a cursor color, and joins the user to a Y.Doc room. If the room doesn't exist, it's created — the CRDT state is loaded from PostgreSQL (BYTEA column), applied to a fresh Y.Doc, and an awareness instance is attached. Then Yjs sync step 1 begins — the server sends its state vector, the client responds with its diff, and they converge. If the user doesn't authenticate within 5 seconds, the socket is terminated with code 1008.

---

### Q4: How do you prevent duplicate room creation under concurrent connections?

**Answer:** If two users connect to the same file at the same instant, both calls hit `getOrCreateRoom`. Without protection, both would create separate Y.Doc instances and one would overwrite the other. I use a `roomCreationLocks` Map that stores the Promise from the first `createRoom` call. When the second call arrives, it sees the lock and awaits the existing Promise instead of creating a new room. The lock is deleted in a `finally` block so it's always cleaned up, even on error.

---

### Q5: What happens if the server crashes mid-edit? Do users lose work?

**Answer:** The worst-case data loss window is bounded. Auto-save runs every 10 seconds, so at most 10 seconds of CRDT state is unsaved. Additionally, edit counts are batched in memory and flushed every 5 seconds, so at most 5 seconds of edit metrics are lost — but that's just counters, not document content. On graceful shutdown (SIGTERM/SIGINT), the server flushes all pending edits, saves all Y.Doc rooms, ends all edit sessions, closes all sockets, and drains the DB pool — in that specific order. On ungraceful crash, the Y.Doc binary in PostgreSQL represents the last save point, and Yjs sync will bring client and server back into consistency on the next connect.

---

### Q6: How is RBAC enforced at the WebSocket layer — not just REST?

**Answer:** Every sync update message passes through `handleSyncMessage`, which checks `connection.role === 'viewer'` before applying `Y.applyUpdate`. If the user is a viewer, the update is silently dropped — it's never applied to the server Y.Doc and never broadcast. When a permission is revoked via the REST API, the server immediately sets `connection.role = 'viewer'` on the in-memory connection object — this closes the write window *synchronously*, before the async DB query to verify folder membership even starts. Then it disconnects the socket. This means there's no race window where a user could sneak in a write after their permission is revoked.

---

### Q7: How would you scale this horizontally?

**Answer:** Currently it's single-instance — Y.Doc state lives in memory per server. To scale horizontally, I'd add three things: (1) Redis Pub/Sub for cross-instance CRDT propagation — when server A receives an update, it publishes the binary delta to a Redis channel, and server B applies it to its own Y.Doc; (2) sticky sessions or smart client reconnect — so a client reconnects to the same server, or if it can't, it re-syncs via the standard Yjs sync protocol; (3) a distributed lock for save coordination — so two instances don't both try to save the same Y.Doc to PostgreSQL simultaneously. The architecture is designed so this is additive, not a rewrite — the `CollaborationServer` class already encapsulates all room state.

---

### Q8: Why store CRDT state as PostgreSQL BYTEA instead of a separate document store?

**Answer:** Three reasons. First, it eliminates an operational dependency — no Redis, no MongoDB, no S3. For a project at this scale, one database is the right answer. Second, BYTEA handles binary blobs natively with no encoding overhead. Third, the Y.Doc state is a single binary blob — it's not queryable as structured data anyway, so a document store wouldn't add value. The tradeoff is that you can't SQL-query document contents, but that's what the search index is for — full-text search uses a GIN index on separately indexed text, not the CRDT blob.

---

### Q9: How do you track edit metrics without hammering the database?

**Answer:** Every keystroke increments a counter in a `Map<string, number>` keyed by `fileId::userId`. Every 5 seconds, a timer flushes this map — it snapshots and clears, then writes each entry to the `edit_sessions` table in a loop. On disconnect, if the user has pending edits, they're flushed immediately before the session is ended. On shutdown, all pending edits are flushed before rooms are saved. This turns potentially thousands of per-keystroke writes into a handful of batched writes per flush cycle — orders of magnitude reduction in DB pressure.

---

### Q10: What's your graceful shutdown sequence and why does the order matter?

**Answer:** The order is: (1) stop all timers (ping, edit-flush, per-room save timers) so no concurrent operations fire during shutdown; (2) flush all pending edits to DB; (3) end all active edit sessions; (4) save all Y.Doc rooms to PostgreSQL; (5) close all WebSocket connections with code 1001; (6) destroy all Y.Doc instances; (7) close the Fastify HTTP server; (8) drain the PostgreSQL connection pool; (9) exit. The order matters because if you drain the DB pool before saving rooms, the save fails silently. If you don't stop timers first, a save-timer could fire mid-shutdown and race with the explicit save. If you don't flush edits before ending sessions, the session closes with stale counters. Every step depends on the previous one completing.

---

## 4. Why This Is Production-Ready

### Architecture Reasoning

PeerGrid is a monorepo with hard module boundaries: `shared` (types + protocol constants), `server` (Fastify + WebSocket + services), `client` (React SPA). The server follows a clean layered pattern: routes → services → database, with Zod validation at the boundary, permission checks in services, and parameterized SQL everywhere. The WebSocket collaboration server is a single class (`CollaborationServer`) that owns all room lifecycle, sync protocol, awareness, edit tracking, and shutdown — making it auditable as one unit. This is deliberate: collaboration state is inherently stateful and tightly coupled, so trying to decompose it into microservices would add complexity without benefit at this scale.

### Concurrency Safety

- **Duplicate room creation race:** A `roomCreationLocks` Map ensures only one `createRoom` call executes per file ID; concurrent callers await the same Promise.
- **Multi-tab session tracking:** Edit sessions are only ended when the user's *last* connection to a file disconnects, not on every socket close. The server checks `room.connections` for remaining connections from the same user.
- **Save mutex:** The `room.saving` flag prevents overlapping save operations on the same Y.Doc. Auto-save timers check this flag before starting.
- **Shutdown timer race:** All interval timers (ping, edit-flush, per-room save) are cleared *before* any flush or save logic runs, preventing concurrent execution during shutdown.

### RBAC Enforcement

Permission enforcement is not a single check — it's defense in depth at three layers:

1. **REST middleware:** Every route handler calls `permissionService.getRole()` and returns 403 before any mutation.
2. **WebSocket protocol:** `handleSyncMessage()` drops updates from connections with `role === 'viewer'` — they never reach `Y.applyUpdate()`.
3. **Live revocation:** When a permission is revoked via REST, the server sets `connection.role = 'viewer'` on the in-memory object (synchronous, no await) to close the write window, then asynchronously verifies folder membership and disconnects the socket. No race condition exists because the role downgrade happens before any async operation.

Folder deletion calls `closeRoomsForFolder()`, which force-closes every WebSocket room for files in that folder, sends `file_deleted` messages to all connected clients, clears save timers, and destroys Y.Doc instances. Accessing a soft-deleted file via WebSocket is blocked at auth time — the file's folder is checked for deletion status.

### Shutdown Guarantees

The shutdown sequence is deterministic and ordered:

```
SIGTERM/SIGINT
  → stop all timers (ping, edit-flush, room save-timers)
  → flush pending edits to DB
  → end all active edit sessions
  → save all dirty Y.Doc rooms to PostgreSQL
  → close all WebSocket connections (code 1001)
  → destroy all Y.Doc instances
  → close Fastify HTTP server
  → drain PostgreSQL connection pool
  → process.exit(0)
```

Timer stopping must precede data operations to prevent races. Edit flushing must precede session ending so final counts are accurate. Room saving must precede pool draining so the save queries execute successfully. This isn't a "best effort close" — it's an ordered pipeline where each step's precondition is the previous step's completion.

### Tradeoffs — Explained Honestly

| Decision | What You Gain | What You Give Up | Why It's Right |
|---|---|---|---|
| Single-process, no Redis | Zero operational complexity, one binary to deploy | No horizontal scaling | Correct for single-server. Redis Pub/Sub is an additive upgrade, not a rewrite |
| CRDT binary in PostgreSQL BYTEA | One database, no operational deps, compact storage | Can't SQL-query document contents | CRDT state is opaque binary by nature. Full-text search uses a separate GIN index |
| In-memory edit batching (5s flush) | Orders of magnitude fewer DB writes per active session | Up to 5s of edit *counters* lost on crash (not document content) | Edit counts are metrics, not user content. Documents auto-save every 10s separately |
| Folder-level RBAC only | Simple mental model, fewer DB joins, faster permission checks | No per-file access control | Matches real-world workspace patterns (Google Drive, Dropbox). Per-file ACLs are a future addition if needed |
| Auto-save every 10s, not on every edit | Dramatically lower DB write load | Up to 10s of CRDT state lost on crash | CRDTs re-sync on reconnect. Clients hold the full state locally — they don't lose it on server crash |

---

## 5. Three Advanced Improvements

### Improvement 1: Redis Pub/Sub for Cross-Instance CRDT Sync

**What:** Add a Redis Pub/Sub layer so multiple server instances can each maintain a Y.Doc for the same file. When server A receives a CRDT update, it publishes the binary delta to a Redis channel keyed by file ID. Server B subscribes to that channel and applies the update to its own Y.Doc.

**Why it's non-trivial:** You need to handle message ordering (Redis Pub/Sub is ordered per-channel, but you need to handle reconnect gaps), avoid echo loops (don't re-apply your own published updates), coordinate saves (only one instance should write to PostgreSQL — use a distributed lock or leader election), and handle split-brain scenarios where two instances diverge during a Redis outage (CRDTs make this safe — they converge on reconnect, but you need to re-sync state vectors).

**Why it matters:** This is the standard path to horizontal scaling for CRDT-based systems. It shows you understand distributed systems patterns beyond single-node concurrency.

---

### Improvement 2: Operational Transform–Free Version History with CRDT Snapshots

**What:** Periodically snapshot the Y.Doc state (e.g., every 100 updates or every 5 minutes) and store snapshots in a `doc_snapshots` table with a timestamp and compressed CRDT binary. Users can browse version history and restore any snapshot. The restore operation creates a new Y.Doc from the snapshot state, computes the diff against the current state, and applies a "rollback update" that all connected clients receive in real-time.

**Why it's non-trivial:** CRDT snapshots aren't like Git commits — you can't just replace state. You need to compute a reverse update or use `Y.diff()` to generate a minimal update that transforms the current state into the target snapshot, then broadcast it. You also need to decide on a compaction strategy — storing every intermediate snapshot is wasteful, so you'd use exponential decay (keep more recent snapshots at higher resolution).

**Why it matters:** Version history is the #1 feature request in collaborative editors. Implementing it on CRDTs (not OT) demonstrates deep understanding of the data structure's properties — specifically that you can serialize, deserialize, and diff Y.Doc states without losing convergence guarantees.

---

### Improvement 3: Conflict-Aware Presence with Intent Broadcasting

**What:** Extend the awareness protocol to broadcast not just cursor position but *edit intent* — when a user selects a block of text, position their cursor on a heading, or starts typing in a specific paragraph, broadcast a "focus zone" to other users. The UI highlights the paragraph or block that each user is actively editing, before they type. If two users focus on the same block, show a soft warning ("Alice is also editing this section").

**Why it's non-trivial:** The awareness protocol in Yjs supports arbitrary state per client, but you need to translate ProseMirror selection state into document-semantic regions (paragraphs, headings, list items), handle rapid focus changes without flooding the WebSocket with updates (throttle to ~200ms), and design the UI overlay so it's informative without being distracting. You also need to handle stale focus zones — if a user stops typing but doesn't move their cursor, the zone should fade after a timeout.

**Why it matters:** This moves beyond "we show colored cursors" into genuine conflict-prevention UX. It's the kind of feature that demonstrates product thinking on top of systems thinking — you're not just solving the technical problem of convergence, you're reducing the likelihood that two users even *create* a conflict worth merging.

---

*This document is a presentation aid. No code was modified.*
