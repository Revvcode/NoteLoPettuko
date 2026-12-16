/**
 * NoteLoPettuko — Application Orchestrator (Phase 2)
 * Connects Cloudflare partyserver signaling, WebRTC, voice recorder, file transfer, and freeform canvas UI.
 */

import { SignalingClient, PROTOCOL_VERSION } from './signaling.js';
import { WebRTCManager, MAX_FILE_SIZE_BYTES } from './webrtc.js';
import { UIManager } from './ui.js';
import { VoiceRecorder } from './voiceRecorder.js';
import { QRGenerator } from './qrScanner.js';
import { buildHello, planSync, peerIsNewer } from './sessionSync.js';

// Text larger than this goes across as a .txt file instead of a text packet:
// a single data-channel message must stay under Safari's 64 KiB limit.
const MAX_TEXT_PACKET_BYTES = 48 * 1024;
// Peer-supplied ids end up in DOM ids/selectors and Map keys: enforce the same
// shape webrtc.js and sessionSync.js already require.
const VALID_ID = /^[A-Za-z0-9_-]{1,64}$/;
const validId = (id) => typeof id === 'string' && VALID_ID.test(id);
const OFFLINE_TOAST = 'Added — syncs when your other device connects';
// Same alphabet the relay enforces (no 0/O/1/I); anything else is refused.
const ROOM_CODE_RE = /^[23456789A-HJ-NP-Z]{6}$/;
const NEWER_PEER_TOAST = 'Your other device has a newer version — refresh';

const audioExtension = (mimeType = '') => {
  if (mimeType.includes('ogg')) return 'ogg';
  if (mimeType.includes('mp4') || mimeType.includes('aac')) return 'm4a';
  return 'webm';
};

class NoteLoPettukoApp {
  constructor() {
    this.ui = new UIManager();
    this.signaling = new SignalingClient();
    this.webrtc = new WebRTCManager(this.signaling);

    this.currentRoomId = null;
    this.peerId = null;

    // In-memory record of every block on this canvas (local or received), so
    // a device that refreshes or reconnects can be sent what it is missing.
    // id -> { id, kind: 'text' | 'file' | 'audio', ...payload }
    this.items = new Map();
    // Ids deleted or wiped this session, so a reconnecting peer drops them too.
    this.deletedIds = new Set();
    // Re-sent files go one at a time (the receiver caps concurrent transfers).
    this.syncSendQueue = Promise.resolve();
    this.newerPeerToastShown = false;
    this.deviceType = /Android|iPhone|iPad|iPod|Mobile/i.test(navigator.userAgent) ? 'mobile' : 'desktop';
  }

  async init() {
    console.log(`⚡ NoteLoPettuko Phase 2 (${this.deviceType})`);

    this.setupSignalingEvents();
    this.setupWebRTCEvents();
    this.setupFabActions();
    this.setupTopBarActions();
    this.setupPositionSync();
    this.setupContentSync();
    this.setupSessionSync();

    // The room code lives in the fragment (#room=CODE) so it never reaches
    // a server log or Referer. ?room= is still read for one release.
    const rawRoom = new URLSearchParams(window.location.hash.slice(1)).get('room') ||
      new URLSearchParams(window.location.search).get('room');
    const roomFromUrl = rawRoom && ROOM_CODE_RE.test(rawRoom.trim().toUpperCase()) ? rawRoom : null;

    if (roomFromUrl) {
      this.ui.showApp();
      this.ui.hidePairingOverlay();
      this.currentRoomId = this.signaling.joinRoom(roomFromUrl, this.deviceType);
      this.ui.setRoomCode(this.currentRoomId);
      this.ui.setConnectionState('connecting');
    } else {
      // Landing page shown by default — defer room creation until the CTA is clicked.
      this.setupLandingActions();
    }
  }

  /* ─── Landing Actions ─────────────────────────────────────── */

  setupLandingActions() {
    const startButtons = document.querySelectorAll('.landing-start-btn');
    startButtons.forEach((btn) => {
      btn.addEventListener('click', () => this.startSession());
    });
  }

  startSession() {
    this.ui.showApp();
    this.ui.showPairingOverlay();
    this.currentRoomId = this.signaling.createRoom(this.deviceType);
    this.ui.setRoomCode(this.currentRoomId);
    this.ui.setConnectionState('disconnected');
    this.renderQRCode(this.currentRoomId);
  }

  /* ─── Signaling Events ───────────────────────────────────────────────── */

  setupSignalingEvents() {
    this.signaling.on('onRoomCreated', (data) => {
      this.currentRoomId = data.roomId;
      this.peerId = data.peerId;
      this.persistRoomInUrl(data.roomId);
      this.ui.setRoomCode(data.roomId);
      this.ui.setConnectionState('disconnected');
      this.renderQRCode(data.roomId);
    });

    this.signaling.on('onRoomJoined', (data) => {
      this.currentRoomId = data.roomId;
      this.peerId = data.peerId;
      this.persistRoomInUrl(data.roomId);
      this.ui.setRoomCode(data.roomId);
      this.ui.setConnectionState('connecting');
      if (data.existingPeerId) {
        // The relay follows room_joined with this pairing's ice_servers.
        this.webrtc.expectFreshIceServers();
        this.webrtc.init(data.existingPeerId, false);
      }
    });

    this.signaling.on('onPeerJoined', (data) => {
      this.ui.setConnectionState('connecting');
      this.ui.showToast(`${data.deviceType} device joined`, 'info');
      this.webrtc.expectFreshIceServers();
      this.webrtc.init(data.peerId, true);
    });

    this.signaling.on('onIceServers', (data) => {
      this.webrtc.setIceServers(data.iceServers);
    });

    this.signaling.on('onSignal', (data) => {
      this.webrtc.handleSignal(data.signalData);
    });

    this.signaling.on('onPeerLeft', () => {
      this.ui.setConnectionState('disconnected');
      this.ui.showToast('Peer disconnected', 'info');
    });

    this.signaling.on('onRoomClosed', (data) => {
      this.ui.setConnectionState('disconnected');
      this.ui.showToast(`Session ended (${data.reason})`, 'error');
    });

    this.signaling.on('onError', (err) => {
      this.ui.showToast(err.message || 'Signaling error', 'error');
    });
  }

  /* ─── WebRTC Events ──────────────────────────────────────────────────── */

  setupWebRTCEvents() {
    this.webrtc.on('onConnected', () => {
      this.ui.setConnectionState('connected');
      this.ui.showToast('Devices connected', 'success');
    });

    this.webrtc.on('onConnectionFailed', () => {
      this.ui.setConnectionState('failed');
    });

    // ICE restart in progress after a 'failed' / lingering 'disconnected'.
    this.webrtc.on('onReconnecting', () => {
      this.ui.setConnectionState('connecting');
    });

    this.webrtc.on('onDisconnected', () => {
      this.ui.setConnectionState('disconnected');
    });

    this.webrtc.on('onMessage', (packet) => {
      if (!packet || !validId(packet.id) && packet.type !== 'wipe_session') return;
      if (packet.type === 'text' || packet.type === 'link') {
        if (typeof packet.content !== 'string' || this.deletedIds.has(packet.id)) return;
        this.ui.addTextCard(packet);
        this.registerItem({ id: packet.id, kind: 'text', type: packet.type, content: packet.content, timestamp: packet.timestamp });
      } else if (packet.type === 'delete') {
        this.ui.removeBlock(packet.id);
        this.forgetItem(packet.id);
      } else if (packet.type === 'wipe_session') {
        this.wipeLocal();
      }
    });

    this.webrtc.on('onPositionLive', (packet) => {
      if (!validId(packet?.id)) return;
      this.ui.applyLivePosition(packet.id, packet.xPct, packet.yPct);
    });

    this.webrtc.on('onPositionUpdate', (packet) => {
      if (!validId(packet?.id)) return;
      this.ui.updateBlockPosition(packet.id, packet.xPct, packet.yPct, packet.wPct, packet.hPct);
    });

    this.webrtc.on('onContentUpdate', (packet) => {
      if (!validId(packet?.id) || typeof packet.content !== 'string') return;
      this.ui.applyContentUpdate(packet.id, packet.content);
      this.updateItemContent(packet.id, packet.content);
    });

    this.webrtc.on('onFileStart', (packet) => {
      if (!validId(packet?.id)) return;
      if (this.deletedIds.has(packet.id)) return;
      this.ui.addFileStartCard(packet);
    });

    this.webrtc.on('onFileTransferProgress', (id, percent) => {
      this.ui.updateFileProgress(id, percent);
    });

    this.webrtc.on('onFileComplete', (item) => {
      if (this.deletedIds.has(item.id)) return;
      if (item.type === 'audio') {
        this.ui.addVoiceNoteCard(item);
      } else {
        this.ui.addFileCompleteCard(item);
      }
      this.registerItem({
        id: item.id, kind: item.type === 'audio' ? 'audio' : 'file',
        name: item.name, mimeType: item.mimeType, blob: item.blob, timestamp: item.timestamp
      });
    });
  }

  /* ─── Drag & Drop Position Sync ──────────────────────────────────────── */

  setupPositionSync() {
    // Intermediate drag positions stream to the peer so it sees the block
    // move, not jump. The final position_update still follows on release.
    this.ui.onLivePositionChange((blockId, xPct, yPct) => {
      this.webrtc.sendJSON({ type: 'position_live', id: blockId, xPct, yPct });
    });

    this.ui.onPositionChange((blockId, xPct, yPct, wPct, hPct) => {
      this.userActed();
      this.webrtc.sendJSON({
        type: 'position_update',
        id: blockId,
        xPct,
        yPct,
        // Resized dimensions travel only when the block carries them.
        ...(wPct !== undefined ? { wPct, hPct } : {})
      });
    });
  }

  // Text edits made in a text block's inline editor are broadcast as a
  // content_update over the existing data channel.
  setupContentSync() {
    this.ui.onContentChange((blockId, content) => {
      this.userActed();
      this.updateItemContent(blockId, content);
      this.webrtc.sendJSON({ type: 'content_update', id: blockId, content });
    });
  }

  /* ─── Reconnect Sync ─────────────────────────────────────────────────── */

  setupSessionSync() {
    // A local delete is sent to the peer and tombstoned, so a peer that
    // misses it (offline) still removes the block on reconnect.
    this.ui.onBlockDelete((id) => {
      this.userActed();
      this.forgetItem(id);
      this.webrtc.sendJSON({ type: 'delete', id });
    });

    this.webrtc.on('onChannelOpen', () => {
      this.webrtc.sendJSON(buildHello(this.items.keys(), this.deletedIds, PROTOCOL_VERSION));
    });

    this.webrtc.on('onSyncHello', (hello) => {
      if (!this.newerPeerToastShown && peerIsNewer(hello, PROTOCOL_VERSION)) {
        this.newerPeerToastShown = true;
        this.ui.showToast(NEWER_PEER_TOAST, 'info');
      }
      const { toSend, toDelete } = planSync(this.items.keys(), hello);

      for (const id of toDelete) {
        this.ui.removeBlock(id);
        this.forgetItem(id);
      }

      for (const id of toSend) {
        const item = this.items.get(id);
        if (item) this.resendItem(item);
      }
      if (toSend.length) {
        this.ui.showToast(`Synced ${toSend.length} item${toSend.length === 1 ? '' : 's'} to your other device`, 'info');
      }
    });
  }

  // A real user action: tells the relay the room is in use (keeps its
  // 60-minute TTL alive). Content-free and throttled in SignalingClient.
  userActed() {
    this.signaling.noteActivity();
  }

  // Drop a deleted block from the registry and remember it as deleted.
  forgetItem(id) {
    this.items.delete(id);
    this.deletedIds.add(id);
  }

  registerItem(item) {
    if (!item || !item.id) return;
    this.items.set(item.id, item);
  }

  updateItemContent(id, content) {
    const item = this.items.get(id);
    if (item && item.kind === 'text' && typeof content === 'string') item.content = content;
  }

  // Current on-canvas geometry, so a re-sent block lands where it is now.
  currentGeometry(id) {
    const stored = this.ui.blocks.get(id) || {};
    // Prefer the block's home coordinates: stored.xPct/yPct may be a local
    // collision nudge for this screen, which must not overwrite the peer's spot.
    return {
      xPct: stored.homeXPct ?? stored.xPct,
      yPct: stored.homeYPct ?? stored.yPct,
      wPct: stored.wPct,
      hPct: stored.hPct
    };
  }

  resendItem(item) {
    const geo = this.currentGeometry(item.id);
    if (item.kind === 'text') {
      this.webrtc.sendJSON({
        type: item.type, id: item.id, content: item.content, timestamp: item.timestamp,
        xPct: geo.xPct, yPct: geo.yPct,
        ...(geo.wPct !== undefined ? { wPct: geo.wPct, hPct: geo.hPct } : {})
      });
      return;
    }
    const fileType = item.kind === 'audio' ? 'audio' : 'file';
    this.syncSendQueue = this.syncSendQueue
      .then(() => {
        // Skip if it was deleted while queued.
        if (!this.items.has(item.id)) return;
        return this.webrtc.sendFile(item.id, item.name, fileType, item.blob, item.mimeType || '', geo.xPct, geo.yPct);
      })
      .catch((err) => console.error('[Sync] Re-send failed:', err));
  }

  // Wipe this canvas. Wiped ids become tombstones, so a peer that was offline
  // during the wipe also drops them when it reconnects.
  wipeLocal() {
    for (const id of this.items.keys()) this.deletedIds.add(id);
    this.items.clear();
    this.ui.clearCanvas();
  }

  /* ─── FAB Actions ────────────────────────────────────────────────────── */

  setupFabActions() {
    const fabText = document.getElementById('fab-text');
    const fabFile = document.getElementById('fab-file');
    const fabVoice = document.getElementById('fab-voice');
    const fileInput = document.getElementById('file-input');

    // Text: spawn editable block on canvas
    fabText.addEventListener('click', () => {
      this.ui.closeFab();
      this.ui.spawnTextInputBlock((content, xPct, yPct) => {
        this.sendText(content, { xPct, yPct });
      });
    });

    // File: trigger file picker
    fabFile.addEventListener('click', () => {
      this.ui.closeFab();
      fileInput.click();
    });

    fileInput.addEventListener('change', (e) => {
      if (e.target.files.length > 0) {
        this.handleFileUploads(Array.from(e.target.files));
        fileInput.value = ''; // reset for re-selection
      }
    });

    // Voice: spawn recorder block on canvas
    fabVoice.addEventListener('click', () => {
      this.ui.closeFab();
      const recorder = new VoiceRecorder();
      this.ui.spawnVoiceRecorderBlock(recorder, async (audioData, xPct, yPct) => {
        this.userActed();
        const audioId = 'vn_' + Math.random().toString(36).substring(2, 9);

        const item = {
          id: audioId,
          type: 'audio',
          blob: audioData.blob,
          blobUrl: audioData.blobUrl,
          mimeType: audioData.mimeType,
          xPct,
          yPct,
          timestamp: Date.now()
        };

        this.ui.addVoiceNoteCard(item);
        const voiceName = `voice_${audioId}.${audioExtension(audioData.mimeType)}`;
        this.registerItem({
          id: audioId, kind: 'audio', name: voiceName,
          mimeType: audioData.mimeType, blob: audioData.blob, timestamp: item.timestamp
        });

        const sent = await this.webrtc.sendFile(
          audioId,
          voiceName,
          'audio',
          audioData.blob,
          audioData.mimeType,
          xPct,
          yPct
        );

        if (!sent) {
          this.ui.showToast(OFFLINE_TOAST, 'info');
        } else {
          this.ui.showToast('Voice note sent', 'success');
        }
      });
    });

    // Draw: spawn a sketch pad; the finished drawing is sent as a PNG image,
    // so it reuses the image preview, viewer, download and sync paths.
    const fabDraw = document.getElementById('fab-draw');
    fabDraw.addEventListener('click', () => {
      this.ui.closeFab();
      this.ui.spawnDrawingBlock((pngBlob, xPct, yPct) => {
        const stamp = new Date().toISOString().slice(0, 19).replace(/[:T]/g, '-');
        const file = new File([pngBlob], `sketch_${stamp}.png`, { type: 'image/png' });
        this.handleFileUpload(file, { xPct, yPct });
      });
    });

    // Global drag & drop on canvas
    const canvas = document.getElementById('canvas');
    canvas.addEventListener('dragover', (e) => {
      e.preventDefault();
      e.dataTransfer.dropEffect = 'copy';
    });
    canvas.addEventListener('drop', (e) => {
      e.preventDefault();
      const pos = this.canvasPointToPos(e.clientX, e.clientY);
      if (e.dataTransfer.files.length > 0) {
        this.handleFileUploads(Array.from(e.dataTransfer.files), pos);
        return;
      }
      // Links and text dragged in from a browser or another app.
      const uri = (e.dataTransfer.getData('text/uri-list') || '')
        .split(/\r?\n/).find((line) => line && !line.startsWith('#'));
      const text = (uri || e.dataTransfer.getData('text/plain') || '').trim();
      if (text) this.sendText(text, pos);
    });

    this.setupPaste();
  }

  /* ─── Paste & Text ───────────────────────────────────────────────────── */

  // Ctrl/Cmd+V anywhere on the canvas sends what's on the clipboard: images
  // and files as file blocks, everything else as a note or link.
  setupPaste() {
    document.addEventListener('paste', (e) => {
      const appContainer = document.getElementById('app-container');
      if (!appContainer || appContainer.classList.contains('hidden')) return;
      const target = e.target;
      if (target && (target.closest?.('input, textarea, [contenteditable=""], [contenteditable="true"]'))) return;
      const data = e.clipboardData;
      if (!data) return;

      const files = Array.from(data.files || []);
      if (files.length) {
        e.preventDefault();
        const named = files.map((f) => this.namePastedFile(f));
        this.handleFileUploads(named);
        const label = named.length > 1 ? `${named.length} files` : (named[0].type.startsWith('image/') ? 'image' : 'file');
        this.ui.showToast(`Pasted ${label}`, 'success');
        return;
      }

      const text = (data.getData('text/plain') || '').trim();
      if (text) {
        e.preventDefault();
        const kind = this.sendText(text);
        this.ui.showToast(`Pasted ${kind}`, 'success');
      }
    });
  }

  // Clipboard images arrive with generic names ("image.png"); give them a
  // timestamped one so several pasted screenshots stay distinguishable.
  namePastedFile(file) {
    if (!/^image\.(png|jpe?g|gif|webp)$/i.test(file.name || '')) return file;
    const ext = file.name.split('.').pop().toLowerCase();
    const stamp = new Date().toISOString().slice(0, 19).replace(/[:T]/g, '-');
    return new File([file], `pasted_${stamp}.${ext}`, { type: file.type });
  }

  // Convert a viewport point to canvas percentage coordinates (drop target).
  canvasPointToPos(clientX, clientY) {
    const canvasEl = this.ui.canvasEl;
    if (!canvasEl || !Number.isFinite(clientX)) return null;
    const rect = canvasEl.getBoundingClientRect();
    const width = canvasEl.clientWidth || 1;
    const height = canvasEl.clientHeight || 1;
    const blockWidth = Math.min(320, width * 0.85);
    const left = Math.min(Math.max(0, clientX - rect.left - blockWidth / 2), Math.max(0, width - blockWidth));
    const top = Math.max(0, clientY - rect.top + canvasEl.scrollTop - 20);
    return {
      xPct: parseFloat(((left / width) * 100).toFixed(1)),
      yPct: parseFloat(((top / height) * 100).toFixed(1))
    };
  }

  /**
   * Create a note/link block and send it. Returns 'link', 'note' or
   * 'text file' (oversized text travels as a .txt file).
   */
  sendText(content, pos = null) {
    this.userActed();
    pos = pos || this.ui.getDefaultPosition();
    if (new TextEncoder().encode(content).length > MAX_TEXT_PACKET_BYTES) {
      const stamp = new Date().toISOString().slice(0, 19).replace(/[:T]/g, '-');
      this.handleFileUpload(new File([content], `text_${stamp}.txt`, { type: 'text/plain' }), pos);
      return 'text file';
    }

    const isLink = /^https?:\/\/[^\s]+/i.test(content);
    const packet = {
      id: 'txt_' + Math.random().toString(36).substring(2, 9),
      type: isLink ? 'link' : 'text',
      content,
      xPct: pos.xPct,
      yPct: pos.yPct,
      timestamp: Date.now()
    };

    this.ui.addTextCard(packet);
    this.registerItem({ id: packet.id, kind: 'text', type: packet.type, content, timestamp: packet.timestamp });

    if (!this.webrtc.sendJSON(packet)) {
      this.ui.showToast(OFFLINE_TOAST, 'info');
    }
    return isLink ? 'link' : 'note';
  }

  /* ─── Top Bar Actions ────────────────────────────────────────────────── */

  setupTopBarActions() {
    const roomCodePill = document.getElementById('room-code-pill');
    roomCodePill.addEventListener('click', () => this.copyRoomLink());

    const copyLinkBtn = document.getElementById('copy-room-link-btn');
    copyLinkBtn.addEventListener('click', () => this.copyRoomLink());

    const manualToggle = document.getElementById('pair-manual-toggle');
    const manualSection = document.getElementById('pair-manual-section');
    const submitJoinBtn = document.getElementById('submit-join-room-btn');
    const manualRoomInput = document.getElementById('manual-room-input');

    const toggleManualEntry = () => {
      const isHidden = manualSection.classList.contains('hidden');
      manualSection.classList.toggle('hidden', !isHidden);
      manualToggle.textContent = isHidden ? 'Hide code entry' : 'Enter a code manually';
      manualToggle.setAttribute('aria-expanded', String(isHidden));
      if (isHidden) manualRoomInput.focus();
    };

    const handleManualJoin = () => {
      const code = manualRoomInput.value.trim().toUpperCase();
      if (!ROOM_CODE_RE.test(code)) {
        this.ui.showToast('Enter a valid 6-character code', 'error');
        return;
      }
      manualSection.classList.add('hidden');
      manualToggle.textContent = 'Enter a code manually';
      manualToggle.setAttribute('aria-expanded', 'false');
      this.currentRoomId = this.signaling.joinRoom(code, this.deviceType);
      this.ui.setRoomCode(this.currentRoomId);
      this.ui.setConnectionState('connecting');
    };

    manualToggle.addEventListener('click', toggleManualEntry);
    submitJoinBtn.addEventListener('click', handleManualJoin);
    manualRoomInput.addEventListener('keydown', (e) => {
      if (e.key === 'Enter') handleManualJoin();
    });

    const wipeBtn = document.getElementById('wipe-session-btn');
    wipeBtn.addEventListener('click', () => {
      if (confirm('Wipe session? All data will be deleted.')) {
        this.userActed();
        this.wipeLocal();
        this.webrtc.sendJSON({ type: 'wipe_session' });
      }
    });
  }

  /* ─── File Upload ────────────────────────────────────────────────────── */

  // Several files are sent one after another: the receiver caps concurrent
  // incoming transfers, and sequential sends each get the full bandwidth.
  // `pos` (e.g. a drop point) places the first file; the rest use the
  // default placement, which avoids stacking on top of each other.
  async handleFileUploads(files, pos = null) {
    for (let i = 0; i < files.length; i++) {
      await this.handleFileUpload(files[i], i === 0 ? pos : null, files.length > 1);
    }
    if (files.length > 1 && this.webrtc.dataChannel?.readyState === 'open') {
      this.ui.showToast(`${files.length} files sent`, 'success');
    }
  }

  async handleFileUpload(file, pos = null, quiet = false) {
    this.userActed();
    const fileId = 'file_' + Math.random().toString(36).substring(2, 9);
    pos = pos || this.ui.getDefaultPosition();

    if (file.size > MAX_FILE_SIZE_BYTES) {
      this.ui.showToast(`${file.name} is over the 100 MB limit`, 'error');
      return;
    }

    try {
      // The File itself is a Blob: no up-front copy into memory. It is read
      // from disk in windows while sending.
      const item = {
        id: fileId,
        type: 'file',
        name: file.name,
        size: file.size,
        mimeType: file.type,
        blob: file,
        xPct: pos.xPct,
        yPct: pos.yPct,
        timestamp: Date.now()
      };

      this.ui.addFileCompleteCard(item);
      this.registerItem({
        id: fileId, kind: 'file', name: file.name, mimeType: file.type, blob: file, timestamp: item.timestamp
      });

      const sent = await this.webrtc.sendFile(
        fileId, file.name, 'file', file, file.type, pos.xPct, pos.yPct
      );

      if (!sent) {
        if (!quiet) this.ui.showToast(OFFLINE_TOAST, 'info');
      } else if (!quiet) {
        this.ui.showToast('File sent', 'success');
      }
    } catch (err) {
      console.error('[App] File upload error:', err);
      this.ui.showToast('Failed to process file', 'error');
    }
  }

  /* ─── Helpers ────────────────────────────────────────────────────────── */

  // Persist the room code in the URL so an accidental reload returns to the
  // same session instead of dropping back to the landing page (the PC-refresh
  // bug: a room created from the landing page left the code nowhere but the
  // in-page pill, so a refresh lost it). replaceState, not pushState, so it
  // doesn't spam history.
  //
  // The code goes in the fragment (#room=CODE, other fragment params such as
  // #debug are kept). A legacy ?room= is moved into the fragment in place.
  persistRoomInUrl(roomId) {
    if (!roomId) return;
    const url = new URL(window.location.href);
    const hashParams = new URLSearchParams(url.hash.slice(1));
    const hadLegacyQuery = url.searchParams.has('room');
    if (hashParams.get('room') === roomId && !hadLegacyQuery) return;
    url.searchParams.delete('room');
    hashParams.set('room', roomId);
    url.hash = hashParams.toString().replace(/=(&|$)/g, '$1');
    if (hadLegacyQuery) {
      window.history.replaceState({ room: roomId }, '', url.toString());
    } else {
      // pushState so the session URL becomes a separate history entry that
      // the user can return from via browser Back.
      window.history.pushState({ room: roomId }, '', url.toString());
    }
  }

  roomLink(roomId) {
    return `${window.location.origin}${window.location.pathname}#room=${roomId}`;
  }

  async copyRoomLink() {
    if (!this.currentRoomId) return;
    const roomUrl = this.roomLink(this.currentRoomId);
    const ok = await this.ui.copyToClipboard(roomUrl);
    if (ok) {
      this.ui.showToast('Room link copied', 'success');
    } else {
      this.ui.showToast('Could not copy link', 'error');
    }
  }

  renderQRCode(roomId) {
    const canvas = document.getElementById('qr-canvas');
    if (canvas) {
      const roomUrl = this.roomLink(roomId);
      QRGenerator.renderQRCode(canvas, roomUrl);
    }
  }
}

// Boot
document.addEventListener('DOMContentLoaded', () => {
  const app = new NoteLoPettukoApp();
  app.init();

  // ── Theme toggle ────────────────────────────────────────────────────
  function applyTheme(theme) {
    if (theme === 'dark') {
      document.documentElement.setAttribute('data-theme', 'dark');
      localStorage.setItem('nlp-theme', 'dark');
    } else if (theme === 'light') {
      document.documentElement.setAttribute('data-theme', 'light');
      localStorage.setItem('nlp-theme', 'light');
    } else {
      document.documentElement.removeAttribute('data-theme');
      localStorage.removeItem('nlp-theme');
    }
  }

  function toggleTheme() {
    const isDark = document.documentElement.getAttribute('data-theme') === 'dark'
      || (!document.documentElement.hasAttribute('data-theme') && window.matchMedia('(prefers-color-scheme: dark)').matches);
    applyTheme(isDark ? 'light' : 'dark');
  }

  document.querySelectorAll('.theme-toggle').forEach(function(btn) {
    btn.addEventListener('click', toggleTheme);
  });

  // ── Simple page switcher (no pushState/popstate) ─────────────────
  // Sub-pages (about, how-it-works, privacy, help) are sections within
  // index.html.  Vercel's SPA rewrites serve index.html for all routes,
  // and the initial path check below shows the correct section.
  // The canvas session uses pushState for Back support.
  const PAGE_IDS = {
    '/about': 'page-about',
    '/how-it-works': 'page-how-it-works',
    '/privacy': 'page-privacy',
    '/help': 'page-help',
  };

  var currentPage = null;

  function showPage(pageId) {
    // Hide all page-frames
    document.querySelectorAll('.page-frame').forEach(function(el) {
      el.classList.add('hidden');
    });
    // Show the target page-frame if specified
    if (pageId) {
      var el = document.getElementById(pageId);
      if (el) el.classList.remove('hidden');
    }
    // Ensure landing page is visible when no sub-page is active
    var landing = document.getElementById('landing-page');
    if (landing) landing.classList.remove('hidden');
    currentPage = pageId;
  }

  function showLandingWithPage(pageId) {
    // Hide the app container if it's visible (returning to informational page)
    var appContainer = document.getElementById('app-container');
    if (appContainer) appContainer.classList.add('hidden');
    showPage(pageId);
  }

  // Handle nav link clicks — simple page switching, no history manipulation
  document.addEventListener('click', function(e) {
    var link = e.target.closest('[data-nav]');
    if (link) {
      e.preventDefault();
      var path = '/' + link.getAttribute('data-nav');
      if (path === '/home') path = '/';
      var pageId = PAGE_IDS[path];
      if (pageId) {
        showLandingWithPage(pageId);
      } else {
        // Home — show landing with no sub-page
        showLandingWithPage(null);
      }
    }
  });

  // Show the correct section on initial load based on URL path
  var initialPath = window.location.pathname;
  var initialPageId = PAGE_IDS[initialPath];
  if (initialPageId) {
    showLandingWithPage(initialPageId);
  }

  // Centralized GitHub URL for the public repository.
  const GITHUB_URL = 'https://github.com/Revvcode/NoteLoPettuko';

  // Point every GitHub link at the centralized URL
  document.querySelectorAll('a[href^="https://github.com/"]').forEach(function(a) {
    a.href = GITHUB_URL;
  });

  // Handle browser Back from canvas session — restore landing page UI
  window.addEventListener('popstate', function(e) {
    var appContainer = document.getElementById('app-container');
    if (appContainer && !appContainer.classList.contains('hidden')) {
      // User pressed Back from the canvas session — return to landing
      if (app.ui) app.ui.showLanding();
    }
  });
});
