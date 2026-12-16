import { Server, routePartykitRequest, type Connection, type ConnectionContext, type WSMessage } from "partyserver";

/**
 * NoteLoPettuko signaling relay — one Durable Object per 6-character room.
 *
 * Runs with the WebSocket Hibernation API (`static options.hibernate`): the
 * object is evicted from memory between messages, so NOTHING about peers may
 * live in instance fields. Every peer's metadata is kept in its connection
 * attachment (`conn.setState` / `conn.state`), and the room's last-activity
 * time is kept in DO storage. Heartbeat pings are answered by the runtime via
 * `setWebSocketAutoResponse` and never wake the object; stale-peer detection
 * reads `getWebSocketAutoResponseTimestamp` when an alarm does wake it.
 *
 * Protocol changes are additive only — see docs/ARCHITECTURE.md.
 */

interface PeerState {
  peerId: string;
  deviceType: string;
  isInitiator: boolean;
  deviceId: string | null; // stable per-room identity (persisted client-side) for refresh rejoin
  protocolVersion: number; // 0 = legacy client that sent no protocolVersion
  sentActivity: boolean; // has this connection ever sent {type:"activity"}?
  connectedAt: number;
  lastSeen: number; // last non-auto-responded message (auto-responded pings tracked by the runtime)
  superseded: boolean; // replaced by a same-device rejoin (or expelled as stale): no peer_left
  rlStart: number; // rate-limit window start
  rlCount: number; // messages in the current window
  iceRefreshAt: number; // last ICE-server refresh this connection asked for
}

interface Env {
  HEARTBEAT_TIMEOUT_MS?: string;
  ROOM_TTL_MS?: string;
  TURN_KEY_ID?: string;
  TURN_KEY_API_TOKEN?: string;
  TURN_DISABLED?: string;
  ALLOWED_ORIGINS?: string;
  TEST_HOOKS?: string;
}

const DEFAULT_ROOM_TTL_MS = 60 * 60 * 1000; // 60 minutes of inactivity
// Clients ping every 18s (PING_INTERVAL_MS in src/js/signaling.js); a
// connection silent for longer than this is treated as gone — a suspended tab
// (iOS Safari) often never fires a clean socket `close`.
const DEFAULT_HEARTBEAT_TIMEOUT_MS = 45 * 1000;
const PING_REQUEST = '{"type":"ping"}';
const PING_RESPONSE = '{"type":"pong"}';
const MAX_MESSAGE_BYTES = 64 * 1024;
const RATE_WINDOW_MS = 10 * 1000;
const RATE_MAX_MESSAGES = 60;
const ICE_REFRESH_MIN_INTERVAL_MS = 15 * 1000;
const TURN_TTL_SECONDS = 3600;
const TURN_TIMEOUT_MS = 5000;
const STORAGE_ACTIVITY_KEY = "activityAt";

const ROOM_CODE = /^[23456789A-HJ-NP-Z]{6}$/;
const DEVICE_TYPE = /^(desktop|mobile)$/;
const DEVICE_ID = /^[A-Za-z0-9_-]{1,64}$/;
const PROTOCOL_VERSION = /^[1-9][0-9]{0,2}$/;
const PEER_ID = /^peer_[A-Za-z0-9_-]{1,128}$/;
const PRODUCTION_ORIGINS = ["https://notelopettuko.com", "https://www.notelopettuko.com"];
const LOCALHOST_ORIGIN = /^http:\/\/localhost(:\d{1,5})?$/;

// Structured, content-free events only. Never log room ids, device ids, IPs,
// payloads or user agents.
function logEvent(event: string, fields: Record<string, string | number | boolean> = {}) {
  console.log(JSON.stringify({ event, ...fields }));
}

function positiveNumber(value: unknown, fallback: number): number {
  const n = Number(value);
  return Number.isFinite(n) && n > 0 ? n : fallback;
}

// Port 53 TURN URLs are commonly blocked or mangled by middleboxes; drop them.
function stripPort53(iceServers: unknown): RTCIceServerLike[] {
  if (!Array.isArray(iceServers)) return [];
  const out: RTCIceServerLike[] = [];
  for (const server of iceServers) {
    if (!server || typeof server !== "object") continue;
    const urls = Array.isArray(server.urls) ? server.urls : [server.urls];
    const kept = urls.filter((u: unknown) => typeof u === "string" && !/:53(?:[/?]|$)/.test(u));
    if (kept.length === 0) continue;
    out.push({ ...server, urls: kept });
  }
  return out;
}

interface RTCIceServerLike {
  urls: string[];
  username?: string;
  credential?: string;
}

export class PartyServer extends Server<any> {
  // Hibernation: the object may be evicted between events. See class comment.
  static options = { hibernate: true };

  declare ctx: DurableObjectState;
  declare env: Env;
  // Cache of the stored activity time; only an optimisation to skip redundant
  // writes. Re-read from storage whenever it is unknown (e.g. after waking).
  private activityAtCache: number | null = null;

  constructor(ctx: DurableObjectState, env: Env) {
    super(ctx, env as any);
    // Heartbeats are answered by the runtime without waking the object.
    ctx.setWebSocketAutoResponse(new WebSocketRequestResponsePair(PING_REQUEST, PING_RESPONSE));
  }

  private get heartbeatTimeoutMs(): number {
    return positiveNumber(this.env?.HEARTBEAT_TIMEOUT_MS, DEFAULT_HEARTBEAT_TIMEOUT_MS);
  }

  private get roomTtlMs(): number {
    return positiveNumber(this.env?.ROOM_TTL_MS, DEFAULT_ROOM_TTL_MS);
  }

  /* ─── Peer bookkeeping (all from connection attachments) ─────────────── */

  private peers(): Array<{ conn: Connection<PeerState>; state: PeerState }> {
    const out: Array<{ conn: Connection<PeerState>; state: PeerState }> = [];
    for (const conn of this.getConnections<PeerState>()) {
      const state = conn.state as PeerState | null;
      if (state && state.peerId) out.push({ conn, state });
    }
    return out;
  }

  private updateState(conn: Connection<PeerState>, patch: Partial<PeerState>) {
    conn.setState((prev) => ({ ...(prev as PeerState), ...patch }));
  }

  // Last time we know this connection was alive: its last real message or
  // the last ping the runtime auto-answered for it.
  private lastAlive(conn: Connection<PeerState>, state: PeerState): number {
    let ts = state.lastSeen;
    try {
      const auto = this.ctx.getWebSocketAutoResponseTimestamp(conn as unknown as WebSocket);
      if (auto) ts = Math.max(ts, auto.getTime());
    } catch {
      // Not a hibernatable socket (should not happen) — fall back to lastSeen.
    }
    return ts;
  }

  private isStale(conn: Connection<PeerState>, state: PeerState, now: number): boolean {
    return now - this.lastAlive(conn, state) > this.heartbeatTimeoutMs;
  }

  /* ─── Lifecycle ──────────────────────────────────────────────────────── */

  async onConnect(conn: Connection<PeerState>, ctx: ConnectionContext) {
    const url = new URL(ctx.request.url);
    // Already validated in onBeforeConnect; re-check defensively.
    const rawType = url.searchParams.get("deviceType") || "";
    const deviceType = DEVICE_TYPE.test(rawType) ? rawType : "desktop";
    const rawId = url.searchParams.get("deviceId");
    const deviceId = rawId && DEVICE_ID.test(rawId) ? rawId : null;
    const rawVersion = url.searchParams.get("protocolVersion");
    const protocolVersion = rawVersion && PROTOCOL_VERSION.test(rawVersion) ? Number(rawVersion) : 0;
    const now = Date.now();

    // Rejoin reclaim: a refreshed page reconnects with the same per-room
    // deviceId. If that device's previous socket is still lingering — the
    // refresh race where the new socket lands before the old one's close —
    // reclaim its slot instead of counting it as a 3rd peer (ROOM_FULL).
    // Superseded sockets stay registered until their close fires but never
    // broadcast peer_left (that would flash the survivor's UI mid-rejoin).
    let live = this.peers().filter(({ conn: c, state }) => c.id !== conn.id && !state.superseded);
    if (deviceId) {
      for (const { conn: c, state } of live) {
        if (state.deviceId === deviceId) {
          this.updateState(c, { superseded: true });
          c.close(1000, "superseded");
        }
      }
      live = live.filter(({ state }) => state.deviceId !== deviceId);
    }

    // A full room may be holding a stale (silently suspended) peer: expel it
    // lazily so the newcomer takes its slot. It is marked superseded because
    // the survivor is told via peer_joined right below.
    if (live.length > 1) {
      for (const { conn: c, state } of live) {
        if (this.isStale(c, state, now)) {
          this.updateState(c, { superseded: true });
          c.close(1000, "stale");
        }
      }
      live = live.filter(({ state }) => !state.superseded);
    }

    if (live.length > 1) {
      logEvent("room_full");
      conn.send(JSON.stringify({
        type: "error",
        code: "ROOM_FULL",
        message: "Room is already paired with 2 devices"
      }));
      conn.close(1000, "room_full");
      return;
    }

    const peerId = "peer_" + conn.id;
    conn.setState({
      peerId,
      deviceType,
      isInitiator: live.length === 0,
      deviceId,
      protocolVersion,
      sentActivity: false,
      connectedAt: now,
      lastSeen: now,
      superseded: false,
      rlStart: now,
      rlCount: 0,
      iceRefreshAt: 0
    });

    if (live.length === 1) {
      const other = live[0];
      conn.send(JSON.stringify({
        type: "room_joined",
        roomId: this.name,
        peerId,
        isInitiator: false,
        existingPeerId: other.state.peerId
      }));
      other.conn.send(JSON.stringify({ type: "peer_joined", peerId, deviceType }));
      logEvent("paired");
      // Mint TURN credentials once per pairing and hand them to both peers.
      const targets = [conn, other.conn];
      this.ctx.waitUntil(this.sendIceServers(targets).catch(() => {}));
    } else {
      conn.send(JSON.stringify({ type: "room_created", roomId: this.name, peerId, isInitiator: true }));
    }

    await this.touchActivity(true);
    await this.ensureAlarm();
  }

  async onMessage(conn: Connection<PeerState>, message: WSMessage) {
    const state = conn.state as PeerState | null;
    if (!state || !state.peerId) return; // rejected / unregistered socket
    const now = Date.now();

    // Rate cap (kept in the connection attachment so it survives hibernation).
    let { rlStart, rlCount } = state;
    if (now - rlStart >= RATE_WINDOW_MS) { rlStart = now; rlCount = 0; }
    rlCount++;
    if (rlCount > RATE_MAX_MESSAGES) {
      logEvent("rate_capped", { reason: "rate" });
      conn.close(1008, "rate limit");
      return;
    }

    // Size cap. Strings are measured in UTF-8 bytes only when they could
    // plausibly exceed the cap.
    const size = typeof message === "string"
      ? (message.length * 3 > MAX_MESSAGE_BYTES ? new TextEncoder().encode(message).byteLength : message.length)
      : (message as ArrayBuffer | ArrayBufferView).byteLength;
    if (size > MAX_MESSAGE_BYTES) {
      logEvent("rate_capped", { reason: "size" });
      conn.close(1009, "message too big");
      return;
    }

    this.updateState(conn, { rlStart, rlCount, lastSeen: now });
    if (typeof message !== "string") return; // no binary frames in the protocol

    let data: any;
    try { data = JSON.parse(message); } catch { return; }
    if (!data || typeof data !== "object" || typeof data.type !== "string") return;

    switch (data.type) {
      case "ping": {
        // A ping that didn't match the auto-response byte-for-byte. Liveness
        // was recorded above; it never touches the room TTL or the alarm.
        conn.send(PING_RESPONSE);
        break;
      }

      case "signal": {
        const { targetPeerId, signalData } = data;
        if (typeof targetPeerId !== "string" || !PEER_ID.test(targetPeerId)) break;
        const target = this.getConnection<PeerState>(targetPeerId.slice("peer_".length));
        const targetState = target?.state as PeerState | null | undefined;
        if (target && targetState && targetState.peerId === targetPeerId && target.id !== conn.id) {
          target.send(JSON.stringify({ type: "signal", fromPeerId: state.peerId, signalData }));
        }
        await this.touchActivity();
        break;
      }

      case "activity": {
        // Content-free "a human did something" marker (client throttles it to
        // once per 5 min). Also marks this connection as non-legacy.
        if (!state.sentActivity) this.updateState(conn, { sentActivity: true });
        await this.touchActivity();
        break;
      }

      case "ice_refresh": {
        if (now - state.iceRefreshAt < ICE_REFRESH_MIN_INTERVAL_MS) break;
        this.updateState(conn, { iceRefreshAt: now });
        await this.sendIceServers([conn]);
        break;
      }

      case "leave_room": {
        conn.close(1000, "left");
        break;
      }

      case "__test_drop_memory": {
        // Test-only (TEST_HOOKS=1): simulate waking from hibernation by
        // dropping every in-memory cache this instance holds.
        if (this.env?.TEST_HOOKS === "1") {
          this.activityAtCache = null;
          conn.send(JSON.stringify({ type: "__test_memory_dropped" }));
        }
        break;
      }

      default:
        // Unknown types are ignored and reset nothing.
        break;
    }
  }

  async onClose(conn: Connection<PeerState>) {
    const state = conn.state as PeerState | null;
    // Unregistered sockets (e.g. refused with ROOM_FULL) and superseded ones
    // (same device rejoined, or expelled as stale) never broadcast peer_left.
    if (!state || !state.peerId || state.superseded) return;
    const msg = JSON.stringify({ type: "peer_left", peerId: state.peerId });
    for (const { conn: other, state: s } of this.peers()) {
      if (other.id !== conn.id && !s.superseded) {
        try { other.send(msg); } catch { /* already gone */ }
      }
    }
  }

  async onAlarm() {
    const now = Date.now();
    const peers = this.peers();

    // Room TTL: last join/signal/activity — or, for legacy clients that never
    // send `activity`, their last heartbeat (Q17 back-compat rule).
    let lastActivity = (await this.loadActivity()) ?? 0;
    for (const { conn, state } of peers) {
      if (state.protocolVersion === 0 && !state.sentActivity && !state.superseded) {
        lastActivity = Math.max(lastActivity, this.lastAlive(conn, state));
      }
    }

    if (now - lastActivity >= this.roomTtlMs) {
      if (peers.length) logEvent("ttl_expired");
      this.broadcast(JSON.stringify({ type: "room_closed", reason: "room_expired" }));
      for (const { conn } of peers) this.updateState(conn, { superseded: true });
      for (const conn of this.getConnections()) conn.close(1000, "room_expired");
      // Forget the room's activity. No alarm is re-armed: the one that fired
      // was the last. (Not deleteAll(): partyserver keeps its own records.)
      this.activityAtCache = null;
      await this.ctx.storage.delete(STORAGE_ACTIVITY_KEY);
      return;
    }

    // Heartbeat sweep: closing a stale socket triggers onClose, which
    // broadcasts peer_left exactly like a clean disconnect.
    for (const { conn, state } of peers) {
      if (!state.superseded && this.isStale(conn, state, now)) conn.close(1000, "stale");
    }

    await this.armAlarm(lastActivity);
  }

  /* ─── TTL / alarm ────────────────────────────────────────────────────── */

  private async loadActivity(): Promise<number | null> {
    if (this.activityAtCache == null) {
      this.activityAtCache = (await this.ctx.storage.get<number>(STORAGE_ACTIVITY_KEY)) ?? null;
    }
    return this.activityAtCache;
  }

  // Record room activity (join / signal / activity). Never schedules an alarm
  // by itself: the next alarm re-reads this value, and the deadline only ever
  // moves later. Writes are coalesced so an ICE-candidate burst is one write.
  private async touchActivity(force = false) {
    const now = Date.now();
    const prev = await this.loadActivity();
    if (!force && prev != null && now - prev < Math.min(30_000, this.roomTtlMs / 20)) return;
    this.activityAtCache = now;
    await this.ctx.storage.put(STORAGE_ACTIVITY_KEY, now);
  }

  private async ensureAlarm() {
    const current = await this.ctx.storage.getAlarm();
    if (current == null) await this.armAlarm((await this.loadActivity()) ?? Date.now());
  }

  // One alarm per object: the earliest of the room TTL deadline and the
  // moment the freshest-looking live peer would turn stale.
  private async armAlarm(lastActivity: number) {
    const now = Date.now();
    let next = lastActivity + this.roomTtlMs;
    for (const { conn, state } of this.peers()) {
      if (state.superseded) continue;
      next = Math.min(next, this.lastAlive(conn, state) + this.heartbeatTimeoutMs + 100);
    }
    await this.ctx.storage.setAlarm(Math.max(next, now + 250));
  }

  /* ─── TURN (Cloudflare Realtime) ─────────────────────────────────────── */

  private async mintIceServers(): Promise<RTCIceServerLike[]> {
    if (this.env?.TURN_DISABLED === "1") return []; // kill switch: STUN only
    const keyId = this.env?.TURN_KEY_ID;
    const token = this.env?.TURN_KEY_API_TOKEN;
    if (!keyId || !token) {
      logEvent("turn_mint", { ok: false, status: 0 });
      return [];
    }
    try {
      const res = await fetch(
        `https://rtc.live.cloudflare.com/v1/turn/keys/${encodeURIComponent(keyId)}/credentials/generate-ice-servers`,
        {
          method: "POST",
          headers: { Authorization: `Bearer ${token}`, "Content-Type": "application/json" },
          body: JSON.stringify({ ttl: TURN_TTL_SECONDS }),
          signal: AbortSignal.timeout(TURN_TIMEOUT_MS)
        }
      );
      if (!res.ok) {
        logEvent("turn_mint", { ok: false, status: res.status });
        return [];
      }
      const data: any = await res.json();
      const servers = stripPort53(data?.iceServers);
      logEvent("turn_mint", { ok: servers.length > 0, status: res.status });
      return servers;
    } catch {
      logEvent("turn_mint", { ok: false, status: 0 });
      return [];
    }
  }

  // Always answers, possibly with an empty list (client then uses STUN only).
  private async sendIceServers(targets: Connection<PeerState>[]) {
    const iceServers = await this.mintIceServers();
    const msg = JSON.stringify({ type: "ice_servers", iceServers });
    for (const conn of targets) {
      try { conn.send(msg); } catch { /* socket already gone */ }
    }
  }
}

/* ─── Edge router ──────────────────────────────────────────────────────── */

function originAllowed(origin: string | null, env: Env): boolean {
  if (!origin) return false;
  if (PRODUCTION_ORIGINS.includes(origin) || LOCALHOST_ORIGIN.test(origin)) return true;
  const extra = (env?.ALLOWED_ORIGINS || "").split(",").map((s) => s.trim()).filter(Boolean);
  return extra.includes(origin);
}

function reject(reason: string, status: number): Response {
  logEvent("connect_rejected", { reason });
  return new Response(status === 403 ? "Forbidden" : "Bad Request", { status });
}

export default {
  async fetch(request: Request, env: Env) {
    return (
      (await routePartykitRequest(request, env as any, {
        onBeforeConnect: (req, lobby) => {
          if (!originAllowed(req.headers.get("Origin"), env)) return reject("origin", 403);
          if (!ROOM_CODE.test(lobby.name)) return reject("room", 400);
          const params = new URL(req.url).searchParams;
          if (!DEVICE_TYPE.test(params.get("deviceType") || "")) return reject("device_type", 400);
          const deviceId = params.get("deviceId");
          if (deviceId !== null && !DEVICE_ID.test(deviceId)) return reject("device_id", 400);
          const version = params.get("protocolVersion");
          if (version !== null && !PROTOCOL_VERSION.test(version)) return reject("protocol_version", 400);
        },
        // The relay only speaks WebSocket.
        onBeforeRequest: () => new Response("Not Found", { status: 404 })
      })) || new Response("Not Found", { status: 404 })
    );
  }
};
