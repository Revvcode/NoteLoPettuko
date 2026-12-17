/**
 * NoteLoPettuko — WebRTC Peer-to-Peer Manager
 * Manages RTCPeerConnection, RTCDataChannel, binary chunking, relay-minted TURN with ICE restart, and live message/position exchange.
 */
import { geometryFields, sanitizeGeometry } from './geometry.js';

const STUN_SERVERS = [{ urls: 'stun:stun.cloudflare.com:3478' }];
// TURN credentials are minted by the signaling relay when a room pairs and
// arrive as an `ice_servers` message. Wait this long for them before falling
// back to the last known set (STUN-only when there is none).
const ICE_SERVERS_WAIT_MS = 4000;
// ICE recovery: 'disconnected' often heals by itself, so give it a moment;
// 'failed' restarts at once. Give up (and surface 'failed') after this many
// consecutive restarts without reaching 'connected'.
const DISCONNECTED_GRACE_MS = 3000;
const MAX_ICE_RESTARTS = 3;
const ICE_RESTART_MIN_GAP_MS = 5000;

// Diagnostics only behind #debug / ?debug=1. Never logs addresses.
function debugEnabled() {
  try {
    const hash = new URLSearchParams(window.location.hash.slice(1));
    const query = new URLSearchParams(window.location.search);
    return hash.has('debug') || query.get('debug') === '1';
  } catch {
    return false;
  }
}

// Binary chunk frame layout (one data-channel message per chunk):
//   [u8 idLength][id bytes, ASCII][u32 chunkIndex, big-endian][payload]
// The header makes every frame self-describing, so no JSON metadata message is
// needed per chunk and concurrent transfers can never be confused.
// Frames are kept under 64 KiB: Safari advertises a 64 KiB SCTP max-message-size,
// and sending a larger message to it throws.
const MAX_FRAME_BYTES = 64 * 1024;
const MAX_ID_LENGTH = 64;
const FRAME_HEADER_MAX = 1 + MAX_ID_LENGTH + 4;
export const CHUNK_SIZE = MAX_FRAME_BYTES - 128; // payload bytes per frame
// Read the file from disk in windows (a whole number of chunks) instead of
// loading it all into memory up front.
const READ_WINDOW_BYTES = CHUNK_SIZE * 16; // ~1 MiB
// Backpressure: keep the send buffer between these marks. Large enough to
// cover the bandwidth-delay product of a relayed (TURN) link, well under the
// ~16 MiB at which browsers start throwing from send().
const BUFFER_HIGH_WATER = 2 * 1024 * 1024;
const BUFFER_LOW_WATER = 512 * 1024;
// Defensive protocol limits: a paired peer is trusted to transfer data, but
// malformed or hostile metadata must not be able to grow memory without bound.
export const MAX_FILE_SIZE_BYTES = 100 * 1024 * 1024; // 100 MiB
const MAX_FILE_CHUNKS = Math.ceil(MAX_FILE_SIZE_BYTES / CHUNK_SIZE);
const MAX_CONCURRENT_INCOMING_FILES = 3;
const MAX_CHUNK_BYTES = CHUNK_SIZE;
const VALID_ID = /^[A-Za-z0-9_-]{1,64}$/;

const textEncoder = new TextEncoder();
const textDecoder = new TextDecoder();

export class WebRTCManager {
  constructor(signalingClient) {
    this.signaling = signalingClient;
    this.peerConnection = null;
    this.dataChannel = null;
    this.targetPeerId = null;
    this.isInitiator = false;
    this.callbacks = {};
    this.incomingFiles = new Map();
    this._peerConnectionReady = null;
    this._resolvePeerConnectionReady = null;
    this._turnServers = []; // last TURN set the relay sent ([] = STUN only)
    this._turnFresh = false; // has a set arrived since expectFreshIceServers()?
    this._turnWaiters = [];
    this._iceRestartAttempts = 0;
    this._iceRestarting = false;
    this._lastIceRestartAt = 0;
    this._disconnectTimer = null;
  }

  on(event, callback) {
    this.callbacks[event] = callback;
  }

  /* ─── ICE servers (delivered by the signaling relay) ─────────────────── */

  // Called for every `ice_servers` message from the relay.
  setIceServers(list) {
    this._turnServers = Array.isArray(list) ? list : [];
    this._turnFresh = true;
    const waiters = this._turnWaiters;
    this._turnWaiters = [];
    for (const resolve of waiters) resolve();
  }

  // A new pairing / refresh is under way: the next set the relay sends is
  // the one to use.
  expectFreshIceServers() {
    this._turnFresh = false;
  }

  // Resolves with the ICE server list to use: STUN plus the freshest TURN
  // set, waiting briefly for one in flight. Never rejects.
  async iceServersForConnection() {
    if (!this._turnFresh) {
      await new Promise((resolve) => {
        const timer = setTimeout(() => {
          this._turnWaiters = this._turnWaiters.filter((w) => w !== done);
          resolve();
        }, ICE_SERVERS_WAIT_MS);
        const done = () => { clearTimeout(timer); resolve(); };
        this._turnWaiters.push(done);
      });
    }
    return [...STUN_SERVERS, ...this._turnServers];
  }

  /* ─── ICE recovery ──────────────────────────────────────────────────── */

  // Fetch fresh TURN credentials, apply them, and restart ICE. The
  // initiator drives the restart offer; the other side asks it to.
  async recoverIce() {
    const pc = this.peerConnection;
    if (!pc || pc.signalingState === 'closed' || this._iceRestarting) return;
    if (Date.now() - this._lastIceRestartAt < ICE_RESTART_MIN_GAP_MS) return;
    if (this._iceRestartAttempts >= MAX_ICE_RESTARTS) {
      if (this.callbacks.onConnectionFailed) this.callbacks.onConnectionFailed();
      return;
    }
    this._iceRestarting = true;
    this._iceRestartAttempts++;
    this._lastIceRestartAt = Date.now();
    if (this.callbacks.onReconnecting) this.callbacks.onReconnecting();
    try {
      this.expectFreshIceServers();
      this.signaling.requestIceServers();
      const iceServers = await this.iceServersForConnection();
      if (pc !== this.peerConnection) return;
      try {
        pc.setConfiguration({ ...pc.getConfiguration(), iceServers });
      } catch (err) {
        console.warn('[WebRTC] setConfiguration failed:', err);
      }
      if (this.isInitiator) {
        pc.restartIce();
        const offer = await pc.createOffer({ iceRestart: true });
        await pc.setLocalDescription(offer);
        this.signaling.sendSignal(this.targetPeerId, { offer: pc.localDescription });
      } else {
        pc.restartIce();
        this.signaling.sendSignal(this.targetPeerId, { restartIce: true });
      }
    } catch (err) {
      console.error('[WebRTC] ICE restart failed:', err);
    } finally {
      this._iceRestarting = false;
    }
  }

  // Debug only: which candidate types / transport the selected pair uses.
  async logSelectedCandidatePair() {
    const pc = this.peerConnection;
    if (!pc || !debugEnabled()) return;
    try {
      const stats = await pc.getStats();
      let pair = null;
      stats.forEach((r) => {
        if (r.type === 'transport' && r.selectedCandidatePairId) pair = stats.get(r.selectedCandidatePairId) || pair;
      });
      if (!pair) {
        stats.forEach((r) => {
          if (r.type === 'candidate-pair' && (r.selected || (r.nominated && r.state === 'succeeded'))) pair = r;
        });
      }
      if (!pair) return;
      const local = stats.get(pair.localCandidateId) || {};
      const remote = stats.get(pair.remoteCandidateId) || {};
      console.log('[WebRTC debug] selected pair', {
        local: local.candidateType, remote: remote.candidateType,
        protocol: local.protocol, relayProtocol: local.relayProtocol || null
      });
    } catch (err) {
      console.log('[WebRTC debug] getStats failed:', err && err.name);
    }
  }

  async init(targetPeerId, isInitiator) {
    this.targetPeerId = targetPeerId;
    this.isInitiator = isInitiator;
    this.cleanup();

    this._peerConnectionReady = new Promise((resolve) => {
      this._resolvePeerConnectionReady = resolve;
    });

    this._iceRestartAttempts = 0;
    this._lastIceRestartAt = 0;
    const iceServers = await this.iceServersForConnection();
    this.peerConnection = new RTCPeerConnection({ iceServers });
    this._resolvePeerConnectionReady();

    this.peerConnection.onicecandidate = (event) => {
      if (event.candidate) {
        this.signaling.sendSignal(this.targetPeerId, { candidate: event.candidate });
      }
    };

    const pc = this.peerConnection;
    pc.onconnectionstatechange = () => {
      if (pc !== this.peerConnection) return;
      const state = pc.connectionState;
      console.log('[WebRTC] Connection state:', state);
      if (state !== 'disconnected' && this._disconnectTimer) {
        clearTimeout(this._disconnectTimer);
        this._disconnectTimer = null;
      }
      if (state === 'connected') {
        this._iceRestartAttempts = 0;
        if (this.callbacks.onConnected) this.callbacks.onConnected();
        this.logSelectedCandidatePair();
      } else if (state === 'failed') {
        // Not terminal: fetch fresh TURN credentials and restart ICE. Only
        // after MAX_ICE_RESTARTS does recoverIce() emit onConnectionFailed.
        this.recoverIce();
      } else if (state === 'disconnected') {
        if (this.callbacks.onDisconnected) this.callbacks.onDisconnected();
        if (!this._disconnectTimer) {
          this._disconnectTimer = setTimeout(() => {
            this._disconnectTimer = null;
            if (pc === this.peerConnection && pc.connectionState === 'disconnected') this.recoverIce();
          }, DISCONNECTED_GRACE_MS);
        }
      } else if (state === 'closed') {
        if (this.callbacks.onDisconnected) this.callbacks.onDisconnected();
      }
    };

    if (this.isInitiator) {
      this.dataChannel = this.peerConnection.createDataChannel('notelopettuko-channel', { ordered: true });
      this.setupDataChannel(this.dataChannel);

      this.peerConnection.createOffer()
        .then((offer) => this.peerConnection.setLocalDescription(offer))
        .then(() => {
          this.signaling.sendSignal(this.targetPeerId, { offer: this.peerConnection.localDescription });
        })
        .catch((err) => console.error('[WebRTC] Error creating offer:', err));
    } else {
      this.peerConnection.ondatachannel = (event) => {
        this.dataChannel = event.channel;
        this.setupDataChannel(this.dataChannel);
      };
    }
  }

  setupDataChannel(channel) {
    channel.binaryType = 'arraybuffer';
    channel.bufferedAmountLowThreshold = BUFFER_LOW_WATER;
    channel.onopen = () => {
      console.log('[WebRTC DataChannel] Open & Ready!');
      if (this.callbacks.onConnected) this.callbacks.onConnected();
      // Only the open channel can carry data: sync starts here, not on the
      // peer connection's 'connected' state (which can fire first).
      if (this.callbacks.onChannelOpen) this.callbacks.onChannelOpen();
    };
    channel.onclose = () => {
      console.log('[WebRTC DataChannel] Closed');
      if (this.callbacks.onDisconnected) this.callbacks.onDisconnected();
    };
    channel.onerror = (error) => {
      console.error('[WebRTC DataChannel] Error:', error);
    };
    channel.onmessage = (event) => {
      this.handleIncomingData(event.data);
    };
  }

  async handleSignal(signalData) {
    if (this._peerConnectionReady) await this._peerConnectionReady;
    if (!this.peerConnection) return;

    try {
      if (signalData.offer) {
        await this.peerConnection.setRemoteDescription(new RTCSessionDescription(signalData.offer));
        const answer = await this.peerConnection.createAnswer();
        await this.peerConnection.setLocalDescription(answer);
        this.signaling.sendSignal(this.targetPeerId, { answer: this.peerConnection.localDescription });
      } else if (signalData.answer) {
        await this.peerConnection.setRemoteDescription(new RTCSessionDescription(signalData.answer));
      } else if (signalData.candidate) {
        await this.peerConnection.addIceCandidate(new RTCIceCandidate(signalData.candidate));
      } else if (signalData.restartIce && this.isInitiator) {
        // The other side lost the path: the initiator drives the restart
        // (a no-op if it already restarted within the last few seconds).
        this.recoverIce();
      }
    } catch (err) {
      console.error('[WebRTC] Signal handling error:', err);
    }
  }

  sendJSON(payload) {
    if (this.dataChannel && this.dataChannel.readyState === 'open') {
      this.dataChannel.send(JSON.stringify(payload));
      return true;
    }
    return false;
  }

  // Resolves when the send buffer drains below the low-water mark (or the
  // channel closes). The timeout is only a safety net for a missed event.
  waitForDrain(channel) {
    return new Promise((resolve) => {
      let timer = null;
      const done = () => {
        clearTimeout(timer);
        channel.removeEventListener?.('bufferedamountlow', done);
        channel.removeEventListener?.('close', done);
        resolve();
      };
      timer = setTimeout(done, 250);
      channel.addEventListener?.('bufferedamountlow', done);
      channel.addEventListener?.('close', done);
    });
  }

  /**
   * Send a file to the peer. `data` may be a Blob/File (read from disk in
   * windows, so large files never sit fully in memory) or an ArrayBuffer.
   * `geo` is the block's world { x, y } (protocol v3); file_start carries it
   * plus the derived legacy % fields for v2 peers.
   */
  async sendFile(fileId, name, type, data, mimeType = '', geo = null) {
    const channel = this.dataChannel;
    if (!channel || channel.readyState !== 'open') return false;

    const blob = data instanceof Blob ? data : (data ? new Blob([data]) : null);
    if (!blob || blob.size > MAX_FILE_SIZE_BYTES) {
      console.warn('[WebRTC] Refusing file larger than 100 MiB:', name);
      if (this.callbacks.onFileTransferRejected) this.callbacks.onFileTransferRejected(fileId, 'file too large');
      return false;
    }
    if (!VALID_ID.test(fileId)) return false;

    const totalBytes = blob.size;
    const totalChunks = Math.max(1, Math.ceil(totalBytes / CHUNK_SIZE));
    if (totalChunks > MAX_FILE_CHUNKS) return false;

    const idBytes = textEncoder.encode(fileId);
    const headerLen = 1 + idBytes.length + 4;

    this.sendJSON({
      type: 'file_start', id: fileId, name, fileType: type, size: totalBytes,
      totalChunks, mimeType, ...geometryFields(geo)
    });

    let chunkIndex = 0;
    let lastPercent = -1;
    for (let offset = 0; offset < totalBytes; offset += READ_WINDOW_BYTES) {
      const windowBuf = await blob.slice(offset, Math.min(offset + READ_WINDOW_BYTES, totalBytes)).arrayBuffer();

      for (let p = 0; p < windowBuf.byteLength; p += CHUNK_SIZE) {
        while (channel.readyState === 'open' && channel.bufferedAmount > BUFFER_HIGH_WATER) {
          await this.waitForDrain(channel);
        }
        if (this.dataChannel !== channel || channel.readyState !== 'open') return false;

        const payloadLen = Math.min(CHUNK_SIZE, windowBuf.byteLength - p);
        const frame = new Uint8Array(headerLen + payloadLen);
        frame[0] = idBytes.length;
        frame.set(idBytes, 1);
        new DataView(frame.buffer).setUint32(1 + idBytes.length, chunkIndex);
        frame.set(new Uint8Array(windowBuf, p, payloadLen), headerLen);
        channel.send(frame.buffer);
        chunkIndex++;

        const percent = Math.round((chunkIndex / totalChunks) * 100);
        if (percent !== lastPercent && this.callbacks.onFileTransferProgress) {
          lastPercent = percent;
          this.callbacks.onFileTransferProgress(fileId, percent);
        }
      }
    }

    this.sendJSON({ type: 'file_complete', id: fileId });
    return true;
  }

  rejectIncomingFile(id, reason) {
    this.incomingFiles.delete(id);
    if (this.callbacks.onFileTransferRejected) this.callbacks.onFileTransferRejected(id, reason);
  }

  handleIncomingData(data) {
    if (typeof data === 'string') {
      try {
        const packet = JSON.parse(data);

        switch (packet.type) {
          case 'text':
          case 'link':
          case 'delete':
          case 'wipe_session':
            if (this.callbacks.onMessage) this.callbacks.onMessage(packet);
            break;

          case 'sync_hello':
            if (this.callbacks.onSyncHello) this.callbacks.onSyncHello(packet);
            break;

          case 'position_live':
            if (this.callbacks.onPositionLive) this.callbacks.onPositionLive(packet);
            break;

          case 'position_update':
            if (this.callbacks.onPositionUpdate) this.callbacks.onPositionUpdate(packet);
            break;

          case 'content_update':
            if (this.callbacks.onContentUpdate) this.callbacks.onContentUpdate(packet);
            break;

          case 'file_start': {
            if (typeof packet.id !== 'string' || !VALID_ID.test(packet.id)) {
              this.rejectIncomingFile(packet.id, 'invalid file id');
              break;
            }
            if (!Number.isSafeInteger(packet.size) || packet.size < 0 || packet.size > MAX_FILE_SIZE_BYTES) {
              this.rejectIncomingFile(packet.id, 'invalid file size');
              break;
            }
            if (!Number.isSafeInteger(packet.totalChunks) || packet.totalChunks < 1 || packet.totalChunks > MAX_FILE_CHUNKS) {
              this.rejectIncomingFile(packet.id, 'invalid chunk count');
              break;
            }
            const expectedChunks = Math.max(1, Math.ceil(packet.size / CHUNK_SIZE));
            if (packet.totalChunks !== expectedChunks) {
              this.rejectIncomingFile(packet.id, 'inconsistent chunk metadata');
              break;
            }
            if (this.incomingFiles.has(packet.id)) this.incomingFiles.delete(packet.id);
            if (this.incomingFiles.size >= MAX_CONCURRENT_INCOMING_FILES) {
              this.rejectIncomingFile(packet.id, 'too many concurrent transfers');
              break;
            }
            this.incomingFiles.set(packet.id, {
              id: packet.id,
              name: typeof packet.name === 'string' ? packet.name.slice(0, 512) : 'download',
              fileType: packet.fileType === 'audio' ? 'audio' : 'file',
              size: packet.size,
              totalChunks: packet.totalChunks,
              mimeType: typeof packet.mimeType === 'string' ? packet.mimeType.slice(0, 200) : '',
              // Sanitized world position (v3 x/y, else v2 % via the fixed
              // frame); null when the sender gave none — the UI spawns it.
              geo: sanitizeGeometry(packet),
              chunks: [],
              receivedBytes: 0,
              receivedChunks: 0,
              lastPercent: -1
            });
            if (this.callbacks.onFileStart) this.callbacks.onFileStart(packet);
            break;
          }

          case 'file_complete': {
            const incoming = this.incomingFiles.get(packet.id);
            if (!incoming) break;
            // A zero-byte file has one declared chunk and no frames.
            const expectedFrames = incoming.size === 0 ? 0 : incoming.totalChunks;
            if (incoming.receivedChunks !== expectedFrames || incoming.receivedBytes !== incoming.size) {
              this.rejectIncomingFile(packet.id, 'incomplete file transfer');
              break;
            }

            const blob = new Blob(incoming.chunks, { type: incoming.mimeType || 'application/octet-stream' });
            const completedItem = {
              id: incoming.id,
              type: incoming.fileType,
              name: incoming.name,
              size: incoming.size,
              mimeType: incoming.mimeType,
              blob,
              blobUrl: URL.createObjectURL(blob),
              ...(incoming.geo ? { x: incoming.geo.x, y: incoming.geo.y } : {}),
              timestamp: Date.now()
            };
            this.incomingFiles.delete(packet.id);
            if (this.callbacks.onFileComplete) this.callbacks.onFileComplete(completedItem);
            break;
          }
        }
      } catch (err) {
        console.error('[WebRTC DataChannel] Error parsing text frame:', err);
      }
    } else if (data instanceof ArrayBuffer) {
      this.handleChunkFrame(data);
    }
  }

  handleChunkFrame(data) {
    // Malformed or unknown-transfer frames are dropped, never buffered.
    if (data.byteLength < 6 || data.byteLength > FRAME_HEADER_MAX + MAX_CHUNK_BYTES) {
      // An oversized frame for a known transfer is a protocol violation.
      if (data.byteLength >= 6) {
        const id = this.frameId(data);
        if (id && this.incomingFiles.has(id)) this.rejectIncomingFile(id, 'invalid chunk size');
      }
      return;
    }
    const id = this.frameId(data);
    if (!id) return;
    const incoming = this.incomingFiles.get(id);
    if (!incoming) return;

    const headerLen = 1 + id.length + 4;
    const chunkIndex = new DataView(data).getUint32(1 + id.length);
    const payloadLen = data.byteLength - headerLen;

    if (payloadLen <= 0 || payloadLen > MAX_CHUNK_BYTES || incoming.receivedBytes + payloadLen > incoming.size) {
      this.rejectIncomingFile(id, 'invalid chunk size');
      return;
    }
    // The data channel is ordered, so chunks must arrive strictly in sequence.
    if (chunkIndex !== incoming.receivedChunks) {
      this.rejectIncomingFile(id, 'out-of-order chunk');
      return;
    }

    incoming.chunks.push(new Uint8Array(data, headerLen, payloadLen));
    incoming.receivedBytes += payloadLen;
    incoming.receivedChunks += 1;

    const percent = Math.round((incoming.receivedBytes / incoming.size) * 100);
    if (percent !== incoming.lastPercent && this.callbacks.onFileTransferProgress) {
      incoming.lastPercent = percent;
      this.callbacks.onFileTransferProgress(id, percent);
    }
  }

  frameId(data) {
    const idLen = new Uint8Array(data, 0, 1)[0];
    if (idLen === 0 || idLen > MAX_ID_LENGTH || data.byteLength < 1 + idLen + 4) return null;
    const id = textDecoder.decode(new Uint8Array(data, 1, idLen));
    return VALID_ID.test(id) ? id : null;
  }

  cleanup() {
    if (this._disconnectTimer) {
      clearTimeout(this._disconnectTimer);
      this._disconnectTimer = null;
    }
    this._peerConnectionReady = null;
    this._resolvePeerConnectionReady = null;
    if (this.dataChannel) {
      this.dataChannel.close();
      this.dataChannel = null;
    }
    if (this.peerConnection) {
      this.peerConnection.close();
      this.peerConnection = null;
    }
    this.incomingFiles.clear();
  }
}
