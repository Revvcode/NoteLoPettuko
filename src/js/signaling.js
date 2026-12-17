/**
 * NoteLoPettuko — Signaling Client
 * Connects to the Cloudflare partyserver room relay for room creation,
 * joining, and WebRTC SDP/ICE exchange.
 */
import PartySocket from 'partysocket';

const PING_INTERVAL_MS = 18 * 1000;
// Room activity is reported to the relay at most this often, and only for
// real user actions — it is what keeps the room's 60-minute TTL alive.
const ACTIVITY_MIN_INTERVAL_MS = 5 * 60 * 1000;
// Wire protocol version, sent in the WS query and in sync_hello. Changes to
// the protocol are additive only (see docs/ARCHITECTURE.md); bump this when a
// new message/field is added so an older peer can prompt its user to refresh.
export const PROTOCOL_VERSION = 3;
const ROOM_ALPHABET = '23456789ABCDEFGHJKLMNPQRSTUVWXYZ'; // 32 symbols, no 0/O/1/I

function randomDeviceId() {
  if (globalThis.crypto && typeof globalThis.crypto.randomUUID === 'function') {
    return globalThis.crypto.randomUUID();
  }
  // randomUUID needs a secure context; plain-http LAN dev falls back here.
  const bytes = globalThis.crypto.getRandomValues(new Uint8Array(16));
  return Array.from(bytes, (b) => b.toString(16).padStart(2, '0')).join('');
}

export class SignalingClient {
  constructor() {
    this.ws = null;
    this.callbacks = {};
    this.connected = false;
    this.pingTimer = null;
    this._memoryDeviceIds = {};
    this._lastActivityAt = 0;
  }

  // 32-symbol alphabet: a random byte masked to 5 bits is unbiased.
  static generateRoomCode() {
    const bytes = crypto.getRandomValues(new Uint8Array(6));
    let code = '';
    for (const b of bytes) code += ROOM_ALPHABET[b & 31];
    return code;
  }

  getSignalingHost() {
    if (window.SIGNALING_HOST) return window.SIGNALING_HOST;
    if (import.meta.env && import.meta.env.VITE_SIGNALING_HOST) return import.meta.env.VITE_SIGNALING_HOST;
    // Backward-compatible fallback while existing deployments migrate their env name.
    if (import.meta.env && import.meta.env.VITE_PARTYKIT_HOST) return import.meta.env.VITE_PARTYKIT_HOST;
    if (
      window.location.hostname === 'localhost' ||
      window.location.hostname === '127.0.0.1' ||
      /^192\.168\./.test(window.location.hostname) ||
      /^10\./.test(window.location.hostname) ||
      /^172\.(1[6-9]|2\d|3[01])\./.test(window.location.hostname) ||
      window.location.hostname.endsWith('.local')
    ) {
      return `${window.location.hostname}:8787`;
    }
    console.error('[Signaling] Signaling host is not configured.');
    return null;
  }

  // Stable per-room identity so a refreshed page can reclaim its slot on the
  // relay instead of being counted as a 3rd device (the refresh / room-full
  // race). Kept in sessionStorage: it survives a reload of the same tab
  // (all rejoin needs) but is per-tab, so two tabs in one browser are two
  // devices rather than one tab stealing the other's slot. Falls back to
  // in-memory when storage is unavailable (e.g. privacy mode) — rejoin then
  // simply waits for the old socket's close.
  getDeviceId(roomId) {
    if (!roomId) return null;
    const key = `nlp_dev_${roomId}`;
    try {
      const stored = sessionStorage.getItem(key);
      if (stored) return stored;
      const fresh = randomDeviceId();
      sessionStorage.setItem(key, fresh);
      return fresh;
    } catch {
      return this._memoryDeviceIds[key] ||
        (this._memoryDeviceIds[key] = randomDeviceId());
    }
  }

  connect(roomId, deviceType = 'desktop', deviceId = null) {
    if (this.ws) this.ws.close();
    const signalingHost = this.getSignalingHost();
    if (!signalingHost) {
      this.connected = false;
      if (this.callbacks.onError) this.callbacks.onError({ message: 'Signaling host is not configured.' });
      return;
    }

    console.log(`[Signaling] Connecting to room ${roomId} at ${signalingHost}...`);
    this.ws = new PartySocket({
      host: signalingHost,
      room: roomId,
      party: 'party-server',
      query: { deviceType, protocolVersion: String(PROTOCOL_VERSION), ...(deviceId ? { deviceId } : {}) }
    });

    this.ws.addEventListener('open', () => {
      console.log('[Signaling] Connected');
      this.connected = true;
      if (this.pingTimer) clearInterval(this.pingTimer);
      // Must stay byte-identical to the relay's auto-response request
      // ('{"type":"ping"}') so heartbeats never wake the Durable Object.
      this.pingTimer = setInterval(() => {
        if (this.ws && this.connected) this.ws.send('{"type":"ping"}');
      }, PING_INTERVAL_MS);
      if (this.callbacks.onConnect) this.callbacks.onConnect();
    });

    this.ws.addEventListener('message', (event) => {
      try { this.handleMessage(JSON.parse(event.data)); }
      catch (err) { console.error('[Signaling] Failed to parse JSON message:', err); }
    });

    this.ws.addEventListener('close', () => {
      console.log('[Signaling] Disconnected');
      this.connected = false;
      if (this.pingTimer) { clearInterval(this.pingTimer); this.pingTimer = null; }
      if (this.callbacks.onDisconnect) this.callbacks.onDisconnect();
    });

    this.ws.addEventListener('error', (error) => console.error('[Signaling] WebSocket error:', error));
  }

  on(event, callback) { this.callbacks[event] = callback; }

  handleMessage(data) {
    switch (data.type) {
      case 'room_created': if (this.callbacks.onRoomCreated) this.callbacks.onRoomCreated(data); break;
      case 'room_joined': if (this.callbacks.onRoomJoined) this.callbacks.onRoomJoined(data); break;
      case 'peer_joined': if (this.callbacks.onPeerJoined) this.callbacks.onPeerJoined(data); break;
      case 'signal': if (this.callbacks.onSignal) this.callbacks.onSignal(data); break;
      case 'peer_left': if (this.callbacks.onPeerLeft) this.callbacks.onPeerLeft(data); break;
      case 'room_closed': if (this.callbacks.onRoomClosed) this.callbacks.onRoomClosed(data); break;
      case 'ice_servers': if (this.callbacks.onIceServers) this.callbacks.onIceServers(data); break;
      case 'error': if (this.callbacks.onError) this.callbacks.onError(data); break;
      case 'pong': break;
      default: console.log('[Signaling] Unhandled message type:', data.type);
    }
  }

  createRoom(deviceType = 'desktop') { const roomId = SignalingClient.generateRoomCode(); this.connect(roomId, deviceType, this.getDeviceId(roomId)); return roomId; }

  joinRoom(roomId, deviceType = 'mobile') {
    const cleanRoomId = (roomId || '').toUpperCase().trim();
    this.connect(cleanRoomId, deviceType, this.getDeviceId(cleanRoomId));
    return cleanRoomId;
  }

  sendSignal(targetPeerId, signalData) {
    if (this.ws && this.connected) this.ws.send(JSON.stringify({ type: 'signal', targetPeerId, signalData }));
  }

  // Ask the relay for a freshly minted TURN set (answered with ice_servers).
  requestIceServers() {
    if (this.ws && this.connected) this.ws.send(JSON.stringify({ type: 'ice_refresh' }));
  }

  // Call on real user actions only. Content-free; throttled to once per 5 min.
  noteActivity() {
    const now = Date.now();
    if (!this.ws || !this.connected || now - this._lastActivityAt < ACTIVITY_MIN_INTERVAL_MS) return;
    this._lastActivityAt = now;
    this.ws.send(JSON.stringify({ type: 'activity' }));
  }

  leaveRoom() {
    if (this.ws) {
      this.ws.send(JSON.stringify({ type: 'leave_room' }));
      this.ws.close();
      this.ws = null;
    }
  }
}
