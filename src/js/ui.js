/**
 * NoteLoPettuko — UI Manager (Phase 2)
 * Open pan-and-zoom canvas (world-px blocks, local camera, Pointer Events arbiter), floating FAB, pairing overlay, and toast notifications.
 */
import { escapeHtml, safeHttpUrl, safeYouTubeId } from './safeHtml.js';
import { FileManager } from './fileManager.js';
import '../css/block-actions.css';
import { resolveCollision, clampResize, sanitizeGeometry, contentBounds } from './geometry.js';
import {
  homeCamera, screenToWorld, panBy, zoomAt, zoomTo, applyPinch, spawnPosition,
  centerOnRect, fitToRect, isRectVisible, edgeIndicatorPosition, clampCamera,
  unwrapAngle, edgeChipCue
} from './camera.js';
import { initialGestureState, reduceGesture, wheelIntent, keyIntent } from './gestures.js';

// Minimum gap between streamed in-progress drag positions (~30/s).
const LIVE_SYNC_INTERVAL_MS = 33;

// ── Mozilla pdf.js (client-side PDF rendering) ─────────────────────────────────
// Lazy, cached loader so app boot never pays for pdf.js unless a PDF actually
// appears. The worker is bundled through Vite's `?worker` import, which reliably
// wires up the ESM worker in both dev and production — no backend involved.
let pdfjsPromise = null;
async function loadPdfJs() {
  if (!pdfjsPromise) {
    pdfjsPromise = (async () => {
      const pdfjsLib = await import('pdfjs-dist');
      const { default: PdfWorker } = await import('pdfjs-dist/build/pdf.worker.min.mjs?worker');
      pdfjsLib.GlobalWorkerOptions.workerPort = new PdfWorker();
      return pdfjsLib;
    })();
  }
  return pdfjsPromise;
}

// ── Open canvas (v1.1) ─────────────────────────────────────────────────────
// Positions and sizes are world px (geometry.js); the local camera maps them
// to the screen (camera.js); one Pointer Events arbiter decides what each
// press means (gestures.js). Spec: docs/CANVAS-V1.1-SPEC.md.
const DEFAULT_CARD_WIDTH = 320;   // world px, every device (spec Q1)
const DEFAULT_CARD_HEIGHT = 140;  // spawn/collision estimate before layout
const SKETCH_CARD_WIDTH = 440;    // .drawing-block width (local compose card)
const SKETCH_CARD_HEIGHT = 450;
const GRID_BASE = 26;             // dotted grid spacing at 100% (px)
const GRID_BASE_COMPACT = 22;
const CAMERA_ANIM_MS = 200;       // nav-button / chip / edit-mode moves (spec Q16)
const NAV_ZOOM_STEP = 1.25;       // − / + buttons and Ctrl/Cmd + = / −
const RESTORE_GRACE_MS = 1200;    // after a hello: wait this long for the first restored block
const RESTORE_SETTLE_MS = 300;    // ...then this long with no new block = burst settled
const RESTORE_MAX_MS = 120000;    // a stalled transfer can't hold the restore window open past this
const EDGE_CHIP_TTL_MS = 10000;   // peer-activity chips auto-dismiss (spec Q17)
const EDGE_CHIP_INSET = 28;
const EDGE_NAMES = ['top', 'right', 'bottom', 'left'];

export class UIManager {
  constructor() {
    // Screens (landing vs app shell)
    this.landingEl = document.getElementById('landing-page');
    this.appEl = document.getElementById('app-container');

    // Top bar elements
    this.displayRoomCodeEl = document.getElementById('display-room-code');
    this.connectionDotEl = document.getElementById('connection-dot');
    this.connectionStatusTextEl = document.getElementById('connection-status-text');

    // Pairing overlay
    this.pairingOverlayEl = document.getElementById('pairing-overlay');
    this.pairingRoomCodeEl = document.getElementById('pairing-room-code');
    this.pairingStatusLabelEl = document.querySelector('.pairing-status-label');
    this.pairingStatusDotEl = document.querySelector('.pairing-status .status-dot');

    // Canvas
    this.canvasEl = document.getElementById('canvas');
    this.emptyStateEl = document.getElementById('canvas-empty-state');

    // FAB
    this.fabBtn = document.getElementById('fab-btn');
    this.fabOptions = document.getElementById('fab-options');
    this.fabBackdrop = document.getElementById('fab-backdrop');
    this.fabOpen = false;

    // Toast
    this.toastContainerEl = document.getElementById('toast-container');

    // Fullscreen Media Viewer Overlay
    this.mediaViewerOverlayEl = document.getElementById('media-viewer-overlay');
    this.mediaViewerBackdropEl = document.getElementById('media-viewer-backdrop');
    this.mediaViewerTitleEl = document.getElementById('media-viewer-title');
    this.mediaViewerSizeEl = document.getElementById('media-viewer-size');
    this.mediaViewerContentEl = document.getElementById('media-viewer-content');
    this.mediaViewerDownloadBtn = document.getElementById('media-viewer-download-btn');
    this.mediaViewerCloseBtn = document.getElementById('media-viewer-close-btn');
    this.currentMediaBlob = null;
    this.currentMediaName = '';
    this.currentPdf = null; // open PDF document in the viewer (or null)

    // Registry of active canvas blocks: blockId -> { el, x, y, w?, h? } in
    // world px (w/h only once explicitly resized).
    this.blocks = new Map();
    this.onPositionChangeCallback = null;
    this.onLivePositionChangeCallback = null;
    this.onContentChangeCallback = null;
    this.onBlockDeleteCallback = null;

    // "Almost there…" guard timer (set during 'connecting', cleared on resolved)
    this.connectingTimer = null;

    this.setupWorld();
    this.setupGestures();
    this.setupNav();
    this.setupEdgeChips();
    this.setupFab();
    this.setupMediaViewer();
    this.setupBlockMenuDismissal();
  }

  onPositionChange(callback) {
    this.onPositionChangeCallback = callback;
  }

  onContentChange(callback) {
    this.onContentChangeCallback = callback;
  }

  onLivePositionChange(callback) {
    this.onLivePositionChangeCallback = callback;
  }

  // Fired when the user deletes a block from its `...` menu (not for remote
  // deletes, which call removeBlock directly).
  onBlockDelete(callback) {
    this.onBlockDeleteCallback = callback;
  }

  /**
   * Apply an in-progress drag position streamed by the peer. Purely visual:
   * no collision nudge and no stored-position change, because the peer sends
   * the authoritative final position_update when the drag ends.
   */
  applyLivePosition(blockId, geo) {
    const stored = this.blocks.get(blockId);
    if (!stored || !stored.el || !geo) return;
    const el = stored.el;
    el.classList.add('remote-dragging');
    this.applyBlockPosition(el, { x: geo.x, y: geo.y });
    clearTimeout(el._remoteDragTimer);
    el._remoteDragTimer = setTimeout(() => el.classList.remove('remote-dragging'), 300);
  }

  /* ─── FAB Logic ───────────────────────────────────────────────────────── */

  setupFab() {
    this.fabBtn.addEventListener('click', () => this.toggleFab());
    this.fabBackdrop.addEventListener('click', () => this.closeFab());
  }

  toggleFab() {
    this.fabOpen = !this.fabOpen;
    if (this.fabOpen) {
      this.fabBtn.classList.add('open');
      this.fabBtn.classList.remove('closed');
      this.fabOptions.classList.add('visible');
      this.fabBackdrop.classList.remove('hidden');
    } else {
      this.closeFab();
    }
  }

  closeFab() {
    this.fabOpen = false;
    this.fabBtn.classList.remove('open');
    this.fabBtn.classList.add('closed');
    this.fabOptions.classList.remove('visible');
    this.fabBackdrop.classList.add('hidden');
  }

  /* ─── Fullscreen Media Viewer Logic ──────────────────────────────────── */

  setupMediaViewer() {
    if (!this.mediaViewerOverlayEl) return;

    this.mediaViewerCloseBtn?.addEventListener('click', () => this.closeMediaViewer());
    this.mediaViewerBackdropEl?.addEventListener('click', () => this.closeMediaViewer());

    this.mediaViewerDownloadBtn?.addEventListener('click', () => {
      if (this.currentMediaBlob && this.currentMediaName) {
        FileManager.downloadBlob(this.currentMediaBlob, this.currentMediaName);
        this.showToast(`Downloading ${this.currentMediaName}`, 'success');
      }
    });

    window.addEventListener('keydown', (e) => {
      if (e.key === 'Escape' && this.mediaViewerOverlayEl && !this.mediaViewerOverlayEl.classList.contains('hidden')) {
        this.closeMediaViewer();
      }
    });
  }

  openMediaViewer({ type, src, name, size, blob }) {
    if (!this.mediaViewerOverlayEl || !this.mediaViewerContentEl) return;

    this.currentMediaBlob = blob;
    this.currentMediaName = name;

    if (this.mediaViewerTitleEl) {
      this.mediaViewerTitleEl.textContent = name;
    }
    if (this.mediaViewerSizeEl) {
      this.mediaViewerSizeEl.textContent = FileManager.formatBytes(size);
    }

    this.mediaViewerContentEl.innerHTML = '';

    if (type === 'image') {
      const img = document.createElement('img');
      img.src = src;
      img.alt = name;
      this.mediaViewerContentEl.appendChild(img);
    } else if (type === 'video') {
      const video = document.createElement('video');
      video.src = src;
      video.controls = true;
      video.autoplay = true;
      video.preload = 'auto';
      this.mediaViewerContentEl.appendChild(video);
    } else if (type === 'pdf') {
      const wrap = document.createElement('div');
      wrap.className = 'media-viewer-pdf';
      wrap.innerHTML = `
        <div class="media-viewer-pdf-controls">
          <button type="button" class="media-viewer-pdf-prev" aria-label="Previous page">‹</button>
          <span class="media-viewer-pdf-page mono">1 / 1</span>
          <button type="button" class="media-viewer-pdf-next" aria-label="Next page">›</button>
        </div>
        <canvas class="media-viewer-pdf-canvas"></canvas>
      `;
      this.mediaViewerContentEl.appendChild(wrap);
      this.openPdfInViewer(blob, name);
    }

    this.mediaViewerOverlayEl.classList.remove('hidden');
  }

  /** Paint a page at a visual scale, accounting for devicePixelRatio so high-DPI
   *  screens get crisp text. The internal buffer is rendered at `dpr * scale`;
   *  the CSS display size is divided back by dpr to keep the on-screen size. */
  async renderPdfCanvas(page, scale, canvas) {
    const dpr = window.devicePixelRatio || 1;
    const renderScale = scale * dpr;
    const vp = page.getViewport({ scale: renderScale });
    canvas.width = Math.floor(vp.width);
    canvas.height = Math.floor(vp.height);
    canvas.style.width = Math.floor(vp.width / dpr) + 'px';
    canvas.style.height = Math.floor(vp.height / dpr) + 'px';
    const ctx = canvas.getContext('2d');
    await page.render({ canvasContext: ctx, viewport: vp }).promise;
  }

  /** Render one page of a loaded PDF document into a canvas, fitted to the viewer. */
  async renderPdfPage(pdf, pageNum, canvas) {
    const page = await pdf.getPage(pageNum);
    // Stable ceilings matching the CSS constraints on .media-viewer-pdf-canvas
    // (88vw / calc(78vh - 70px)) — derived from the viewport, never from the
    // canvas's own current size, so every page renders to the same footprint
    // and the CSS max-* caps never bind (which would distort the aspect ratio).
    const availW = Math.min(900, window.innerWidth * 0.88);
    const availH = window.innerHeight * 0.78 - 70;
    const base = page.getViewport({ scale: 1 });
    const scale = Math.max(0.3, Math.min(1.5, Math.min(availW / base.width, availH / base.height)));
    await this.renderPdfCanvas(page, scale, canvas);
  }

  /** Open a PDF blob in the fullscreen viewer with minimal prev/next page controls. */
  async openPdfInViewer(blob, name) {
    const wrap = this.mediaViewerContentEl.querySelector('.media-viewer-pdf');
    if (!wrap) return;
    const canvas = wrap.querySelector('.media-viewer-pdf-canvas');
    const pageLabel = wrap.querySelector('.media-viewer-pdf-page');
    const prevBtn = wrap.querySelector('.media-viewer-pdf-prev');
    const nextBtn = wrap.querySelector('.media-viewer-pdf-next');

    try {
      const pdfjsLib = await loadPdfJs();
      const data = await blob.arrayBuffer();
      const pdf = await pdfjsLib.getDocument({ data }).promise;
      const state = { pdf, pageNum: 1, busy: false };
      this.currentPdf = state;

      const goTo = async (n) => {
        if (state.busy) return;
        state.busy = true;
        state.pageNum = Math.min(Math.max(1, n), state.pdf.numPages);
        pageLabel.textContent = `${state.pageNum} / ${state.pdf.numPages}`;
        prevBtn.disabled = state.pageNum <= 1;
        nextBtn.disabled = state.pageNum >= state.pdf.numPages;
        try {
          await this.renderPdfPage(state.pdf, state.pageNum, canvas);
        } catch (err) {
          console.error('[UI] PDF page render failed:', err);
        } finally {
          state.busy = false;
        }
      };

      prevBtn.addEventListener('click', () => goTo(state.pageNum - 1));
      nextBtn.addEventListener('click', () => goTo(state.pageNum + 1));

      if (pdf.numPages <= 1) {
        prevBtn.hidden = true;
        nextBtn.hidden = true;
      }
      await goTo(1);
    } catch (err) {
      console.error('[UI] PDF viewer failed to load:', err);
      wrap.innerHTML = `<div class="media-viewer-pdf-error">Could not render this PDF.</div>`;
      this.showToast('Could not render PDF', 'error');
    }
  }

  /** Render a first-page thumbnail for a PDF file block; removed on failure (falls back to icon + download). */
  async renderPdfThumbnail(block, item) {
    const canvas = block.querySelector(`#preview-${item.id}`);
    if (!canvas) return;
    try {
      const pdfjsLib = await loadPdfJs();
      const data = await item.blob.arrayBuffer();
      const pdf = await pdfjsLib.getDocument({ data }).promise;
      const page = await pdf.getPage(1);
      const targetW = 320; // thumbnail cap (css px)
      const base = page.getViewport({ scale: 1 });
      const scale = Math.min(1, targetW / base.width);
      await this.renderPdfCanvas(page, scale, canvas);
      canvas.classList.add('ready');
      canvas._pdfNumPages = pdf.numPages;
    } catch (err) {
      console.error('[UI] PDF thumbnail render failed:', err);
      canvas.remove();
    }
  }

  closeMediaViewer() {
    if (!this.mediaViewerOverlayEl) return;

    // Stop any playing video
    const video = this.mediaViewerContentEl?.querySelector('video');
    if (video) {
      video.pause();
      video.src = '';
    }

    this.mediaViewerOverlayEl.classList.add('hidden');
    if (this.mediaViewerContentEl) {
      this.mediaViewerContentEl.innerHTML = '';
    }
    this.currentMediaBlob = null;
    this.currentMediaName = '';

    // Release any open PDF document
    if (this.currentPdf) {
      try { this.currentPdf.pdf?.destroy?.(); } catch (_) { /* noop */ }
      this.currentPdf = null;
    }
  }

  /* ─── Screen toggling (landing vs app) ───────────────────────────────── */

  showLanding() {
    if (this.landingEl) this.landingEl.classList.remove('hidden');
    if (this.appEl) this.appEl.classList.add('hidden');
  }

  showApp() {
    if (this.landingEl) this.landingEl.classList.add('hidden');
    if (this.appEl) this.appEl.classList.remove('hidden');
    // Create a history entry so browser Back returns to the landing page
    if (window.location.pathname === '/' || window.location.pathname === '') {
      window.history.pushState({ canvas: true }, '', window.location.href);
    }
  }

  /* ─── Pairing Overlay ─────────────────────────────────────────────────── */

  showPairingOverlay() {
    if (this.pairingOverlayEl) {
      this.pairingOverlayEl.classList.remove('hidden');
    }
  }

  hidePairingOverlay() {
    if (this.pairingOverlayEl) {
      this.pairingOverlayEl.classList.add('hidden');
    }
  }

  /* ─── Room Code ────────────────────────────────────────────────────── */

  setRoomCode(code) {
    if (this.displayRoomCodeEl) this.displayRoomCodeEl.textContent = code;
    if (this.pairingRoomCodeEl) this.pairingRoomCodeEl.textContent = code;
  }

  /* ─── Pairing Stage Labels & Connection ──────────────────────── */

  /**
   * Stage labels that update as connection progresses, making the
   * wait feel active rather than stalled.  Major transitions are
   * event-driven (disconnected → connecting → connected → failed).
   * "Almost there…" is a guard timer that only fires when the
   * connecting phase takes longer than 4 seconds.
   */
  setConnectionState(state) {
    if (!this.connectionDotEl || !this.connectionStatusTextEl) return;

    // Clear any pending "Almost there…" guard timer
    if (this.connectingTimer) {
      clearTimeout(this.connectingTimer);
      this.connectingTimer = null;
    }

    // Reset top-bar dot
    this.connectionDotEl.className = 'status-dot';
    // Reset pairing-card dot
    if (this.pairingStatusDotEl) {
      this.pairingStatusDotEl.className = 'status-dot';
    }

    switch (state) {
      case 'disconnected':
        this.connectionDotEl.classList.add('status-dot-disconnected');
        this.connectionStatusTextEl.textContent = 'Offline';
        this.setPairingStatus('status-dot-disconnected', 'Waiting for device…');
        break;

      case 'connecting':
        this.connectionDotEl.classList.add('status-dot-connecting');
        this.connectionStatusTextEl.textContent = 'Pairing';
        this.setPairingStatus('status-dot-connecting', 'Found your device, connecting…');

        // Guard: if still connecting after 4 s, nudge the status to
        // "Almost there…" so the user feels progress.
        this.connectingTimer = setTimeout(() => {
          this.connectingTimer = null;
          this.setPairingStatus('status-dot-connecting', 'Almost there…');
        }, 4000);
        break;

      case 'connected':
        this.connectionDotEl.classList.add('status-dot-connected');
        this.connectionStatusTextEl.textContent = 'Connected';
        this.setPairingStatus('status-dot-connected', 'Connected.');

        // Brief pause so the user sees "Connected." before the
        // pairing overlay slides away.
        setTimeout(() => this.hidePairingOverlay(), 800);
        break;

      case 'failed':
        this.connectionDotEl.classList.add('status-dot-disconnected');
        this.connectionStatusTextEl.textContent = 'Failed';
        this.setPairingStatus('status-dot-disconnected', 'Connection failed');
        this.showToast('Connection failed. Please check network/TURN settings.', 'error');
        break;
    }
  }

  /**
   * Update the pairing-card status badge (dot + label) without
   * affecting the top-bar indicators.
   */
  setPairingStatus(dotClass, label) {
    if (this.pairingStatusLabelEl) {
      this.pairingStatusLabelEl.textContent = label;
    }
    if (this.pairingStatusDotEl) {
      this.pairingStatusDotEl.className = 'status-dot';
      this.pairingStatusDotEl.classList.add(dotClass);
    }
  }

  /* ─── Toast ───────────────────────────────────────────────────────────── */

  showToast(message, type = 'info') {
    if (!this.toastContainerEl) return;

    const toast = document.createElement('div');
    toast.className = `toast toast-${type}`;
    toast.textContent = message;

    this.toastContainerEl.appendChild(toast);

    setTimeout(() => {
      toast.style.opacity = '0';
      toast.style.transform = 'translateY(6px)';
      toast.style.transition = 'all 0.2s ease';
      setTimeout(() => toast.remove(), 200);
    }, 2500);
  }

  /* ─── Canvas Helpers ──────────────────────────────────────────────────── */

  hideEmptyState() {
    if (this.emptyStateEl) this.emptyStateEl.classList.add('hidden');
  }

  formatTime(timestamp = Date.now()) {
    const d = new Date(timestamp);
    return d.toLocaleTimeString([], { hour: '2-digit', minute: '2-digit' });
  }

  escapeHtml(str) {
    return escapeHtml(str);
  }

  async copyToClipboard(text) {
    if (navigator.clipboard && navigator.clipboard.writeText) {
      try {
        await navigator.clipboard.writeText(text);
        return true;
      } catch { /* fall through */ }
    }

    const textarea = document.createElement('textarea');
    textarea.value = text;
    textarea.setAttribute('readonly', '');
    textarea.style.cssText = 'position:fixed;left:-9999px;top:-9999px;opacity:0;';
    document.body.appendChild(textarea);

    const range = document.createRange();
    const selection = window.getSelection();
    textarea.contentEditable = 'true';
    textarea.readOnly = false;
    range.selectNodeContents(textarea);
    selection.removeAllRanges();
    selection.addRange(range);
    textarea.setSelectionRange(0, text.length);

    let ok = false;
    try {
      ok = document.execCommand('copy');
    } catch { /* ignore */ }

    document.body.removeChild(textarea);
    selection.removeAllRanges();
    return ok;
  }

  /**
   * Copy text to the clipboard and confirm with a toast.
   * Returns true if the copy succeeded.
   */
  async copyContent(text) {
    const ok = await this.copyToClipboard(text);
    if (ok) {
      this.showToast('Copied', 'success');
      return true;
    }
    this.showToast('Copy failed', 'error');
    return false;
  }

  /* ─── World Layer & Camera (v1.1 open canvas) ────────────────────────── */

  /**
   * All blocks live in `#world`, styled `translate(tx, ty) scale(z)` with
   * transform-origin 0 0 (camera.js). Block left/top/width/height are world
   * px; the camera is local to this device and never synced.
   */
  setupWorld() {
    this.worldEl = document.getElementById('world');
    if (!this.worldEl && this.canvasEl) {
      this.worldEl = document.createElement('div');
      this.worldEl.id = 'world';
      this.worldEl.className = 'canvas-world';
      this.canvasEl.appendChild(this.worldEl);
    }
    this.camera = homeCamera();
    this.cameraTouched = false;   // user has moved the camera (gates the restore auto-fit)
    this.autoFitDone = false;
    this.camAnim = null;
    this.gestureActive = false;
    this.restoring = false;       // a sync_hello restore burst is in flight
    this.restoredCount = 0;
    this.restoreFiles = new Set(); // restored file blocks still transferring
    this.restoreStartedAt = 0;
    this.restoreTimer = null;
    this.applyCamera();
    // The surface is overflow:hidden but can still be scrolled by focus() or
    // scrollIntoView; any such scroll would silently offset every block.
    this.canvasEl?.addEventListener('scroll', () => {
      if (this.canvasEl.scrollTop || this.canvasEl.scrollLeft) {
        this.canvasEl.scrollTop = 0;
        this.canvasEl.scrollLeft = 0;
      }
    });
  }

  viewportSize() {
    return {
      width: this.canvasEl?.clientWidth || window.innerWidth || 1,
      height: this.canvasEl?.clientHeight || window.innerHeight || 1
    };
  }

  isCompactViewport() {
    return typeof window.matchMedia === 'function' && window.matchMedia('(max-width: 600px)').matches;
  }

  /** Write the camera to the world transform and the dotted-grid variables. */
  applyCamera() {
    if (!this.worldEl || !this.canvasEl) return;
    const { tx, ty, z } = this.camera;
    this.worldEl.style.transform = `translate(${tx}px, ${ty}px) scale(${z})`;
    // The grid is anchored to the world: spacing scales with zoom, doubles
    // below 50% so it never turns to noise, and the dots fade slightly there.
    const base = this.isCompactViewport() ? GRID_BASE_COMPACT : GRID_BASE;
    const step = base * z * (z < 0.5 ? 2 : 1);
    const s = this.canvasEl.style;
    s.setProperty('--grid-step', `${step}px`);
    s.setProperty('--grid-x', `${tx + step / 2}px`);
    s.setProperty('--grid-y', `${ty + step / 2}px`);
    s.setProperty('--grid-dot', `${Math.min(1.2, Math.max(0.5, 0.7 * z))}px`);
    s.setProperty('--grid-alpha', z < 0.5 ? '0.055' : '0.08');
    if (this.zoomLabelEl) this.zoomLabelEl.textContent = `${Math.round(z * 100)}%`;
    this.renderEdgeChips?.();
  }

  /** `cam` held inside the soft pan bounds for the current board (camera.js clampCamera). */
  boundedCamera(cam) {
    return clampCamera(cam, contentBounds(this.collectOtherRects(null)), this.viewportSize());
  }

  /**
   * A user-driven camera change (pan, wheel, pinch, arrow keys): cancels any
   * running animation and keeps the camera inside the soft pan bounds.
   */
  setCamera(cam) {
    this.cancelCameraAnim();
    this.camera = this.boundedCamera(cam);
    this.cameraTouched = true;
    this.applyCamera();
  }

  prefersReducedMotion() {
    return typeof window.matchMedia === 'function' && window.matchMedia('(prefers-reduced-motion: reduce)').matches;
  }

  /**
   * Ease the camera to `target` (~200 ms ease-out; instant under
   * prefers-reduced-motion). `touch: false` is for automatic moves (the
   * restore auto-fit) that must not count as the user moving the camera.
   */
  animateCameraTo(target, { duration = CAMERA_ANIM_MS, touch = true } = {}) {
    this.cancelCameraAnim();
    target = this.boundedCamera(target); // zoom-out steps, fit, centre-on-card
    if (touch) this.cameraTouched = true;
    const from = this.camera;
    const same = Math.abs(from.tx - target.tx) < 0.5 && Math.abs(from.ty - target.ty) < 0.5 && Math.abs(from.z - target.z) < 0.001;
    if (same || duration <= 0 || this.prefersReducedMotion()) {
      this.camera = target;
      this.applyCamera();
      return;
    }
    const anim = { raf: 0, timer: 0, target };
    const finish = () => {
      cancelAnimationFrame(anim.raf);
      clearTimeout(anim.timer);
      if (this.camAnim === anim) this.camAnim = null;
      this.camera = target;
      this.applyCamera();
      if (!this.gestureActive) this.worldEl?.classList.remove('is-moving');
    };
    this.camAnim = anim;
    this.worldEl?.classList.add('is-moving');
    const t0 = performance.now();
    const step = (now) => {
      const t = Math.min(1, (now - t0) / duration);
      if (t >= 1) { finish(); return; }
      const e = 1 - (1 - t) ** 3; // ease-out cubic
      this.camera = {
        tx: from.tx + (target.tx - from.tx) * e,
        ty: from.ty + (target.ty - from.ty) * e,
        z: from.z + (target.z - from.z) * e
      };
      this.applyCamera();
      anim.raf = requestAnimationFrame(step);
    };
    anim.raf = requestAnimationFrame(step);
    // A background tab pauses rAF: snap to the target rather than get stuck.
    anim.timer = setTimeout(finish, duration + 80);
  }

  cancelCameraAnim() {
    const anim = this.camAnim;
    if (!anim) return;
    cancelAnimationFrame(anim.raf);
    clearTimeout(anim.timer);
    this.camAnim = null;
    if (!this.gestureActive) this.worldEl?.classList.remove('is-moving');
  }

  /** Viewport (client) point → world point. */
  clientToWorld(clientX, clientY) {
    const r = this.canvasEl.getBoundingClientRect();
    return screenToWorld(this.camera, { x: clientX - r.left, y: clientY - r.top });
  }

  /** Top-left for a default-size card dropped with its header under the pointer. */
  dropPointToWorld(clientX, clientY) {
    if (!this.canvasEl || !Number.isFinite(clientX) || !Number.isFinite(clientY)) return null;
    const p = this.clientToWorld(clientX, clientY);
    return { x: Math.round(p.x - DEFAULT_CARD_WIDTH / 2), y: Math.round(p.y - 20) };
  }

  /* ─── Navigation: cluster, shortcuts, fit, restore auto-fit ───────────── */

  setupNav() {
    this.navEl = document.getElementById('canvas-nav');
    this.zoomLabelEl = document.getElementById('nav-zoom-pct');
    if (this.zoomLabelEl) this.zoomLabelEl.textContent = `${Math.round(this.camera.z * 100)}%`;
    document.getElementById('nav-zoom-out')?.addEventListener('click', () => this.zoomByStep(1 / NAV_ZOOM_STEP));
    document.getElementById('nav-zoom-in')?.addEventListener('click', () => this.zoomByStep(NAV_ZOOM_STEP));
    this.zoomLabelEl?.addEventListener('click', () => this.resetZoom());
    document.getElementById('nav-fit')?.addEventListener('click', () => this.fitToContent());
    window.addEventListener('keydown', (e) => this.handleNavKey(e));
  }

  viewportCenter() {
    const { width, height } = this.viewportSize();
    return { x: width / 2, y: height / 2 };
  }

  /** ± about the viewport centre, animated. */
  zoomByStep(factor) {
    this.animateCameraTo(zoomAt(this.baseCamera(), this.viewportCenter(), factor));
  }

  /** 100% about the viewport centre, animated. */
  resetZoom() {
    this.animateCameraTo(zoomTo(this.baseCamera(), this.viewportCenter(), 1));
  }

  /**
   * Where the camera is heading: the running animation's target, else the
   * current camera. Steps compound from here so rapid clicks / held keys land
   * on the zoom the user asked for, not a mid-frame interpolation.
   */
  baseCamera() {
    return this.camAnim?.target || this.camera;
  }

  /** A dialog or overlay owns the keyboard: pairing, media viewer, <dialog>. */
  isModalOpen() {
    const open = (el) => !!el && !el.classList.contains('hidden');
    return open(this.mediaViewerOverlayEl) || open(this.pairingOverlayEl) || !!document.querySelector('dialog[open], [role="dialog"]:not(.hidden)');
  }

  /** Camera framing every block, or the home framing on an empty canvas. */
  fitCamera() {
    const bounds = contentBounds(this.collectOtherRects(null));
    return fitToRect(bounds, this.viewportSize(), { mobile: this.isCompactViewport() });
  }

  fitToContent() {
    this.animateCameraTo(this.fitCamera());
  }

  /** Keyboard shortcuts (spec Q13): only with the app shell up, never from a text field. */
  handleNavKey(e) {
    if (!this.appEl || this.appEl.classList.contains('hidden')) return;
    if (this.isModalOpen()) return;
    const a = document.activeElement;
    // isContentEditable also covers contenteditable="plaintext-only".
    const textFocus = !!(a && (a.isContentEditable || a.closest?.('input, textarea, select')));
    // Arrow keys pan only when nothing else (button, audio control…) owns focus.
    const surfaceFocused = !a || a === document.body || a === this.canvasEl;
    const intent = keyIntent({
      key: e.key, code: e.code, ctrlKey: e.ctrlKey, metaKey: e.metaKey,
      shiftKey: e.shiftKey, altKey: e.altKey, textFocus, surfaceFocused
    });
    if (!intent) return;
    e.preventDefault(); // also stops the browser's own page zoom on Ctrl/Cmd + = / -
    switch (intent.type) {
      case 'zoomIn': this.zoomByStep(NAV_ZOOM_STEP); break;
      case 'zoomOut': this.zoomByStep(1 / NAV_ZOOM_STEP); break;
      case 'zoomReset': this.resetZoom(); break;
      case 'fit': this.fitToContent(); break;
      case 'pan': this.setCamera(panBy(this.camera, intent.dx, intent.dy)); break;
      default: break;
    }
  }

  /**
   * A sync_hello restore burst may be starting (the channel just opened or a
   * hello arrived). Blocks that arrive now are a restore, not live peer
   * activity: no edge chips, and once the burst settles the camera fits to
   * the content one time (if the user hasn't moved it).
   */
  beginRestore() {
    if (!this.restoring) this.restoreStartedAt = Date.now();
    this.restoring = true;
    this.armRestoreTimer(RESTORE_GRACE_MS);
  }

  armRestoreTimer(ms) {
    clearTimeout(this.restoreTimer);
    this.restoreTimer = setTimeout(() => this.settleRestore(), ms);
  }

  settleRestore() {
    // Not settled while a restored file is still arriving (files are re-sent
    // one at a time, so the next start card can be a long transfer away) or
    // while the user is mid-drag / mid-stroke. A stalled transfer can't hold
    // the window open forever.
    const stalled = Date.now() - (this.restoreStartedAt || 0) > RESTORE_MAX_MS;
    if (!stalled && (this.restoreFiles.size > 0 || this.gestureActive || this.dragOp || this.resizeOp || this.sketchPad)) {
      this.armRestoreTimer(RESTORE_SETTLE_MS);
      return;
    }
    this.restoring = false;
    this.restoreFiles.clear();
    const arrived = this.restoredCount;
    this.restoredCount = 0;
    if (!arrived || this.autoFitDone || this.cameraTouched || this.blocks.size === 0) return;
    this.autoFitDone = true;
    this.animateCameraTo(this.fitCamera(), { touch: false });
  }

  /** Every block creation funnels here (local ones are ignored). */
  onBlockArrived(blockId, local, { file = false } = {}) {
    if (local) return;
    if (this.restoring) {
      this.restoredCount += 1;
      if (file) this.restoreFiles.add(blockId);
      this.armRestoreTimer(RESTORE_SETTLE_MS);
      return;
    }
    this.addPeerEvent(blockId);
  }

  /** A restored file finished arriving: its block now has its real size. */
  onFileArrived(blockId) {
    if (!this.restoring || !this.restoreFiles.delete(blockId)) return;
    this.armRestoreTimer(RESTORE_SETTLE_MS);
  }

  /** The peer finished moving a block (position_update, never position_live). */
  notifyPeerMoved(blockId) {
    if (!this.restoring) this.addPeerEvent(blockId);
  }

  /* ─── Off-screen Peer Edge Chips (spec Q17) ───────────────────────────── */

  setupEdgeChips() {
    this.peerEvents = [];   // [{ id, at }], newest last
    this.chipEls = {};
    this.chipTimer = null;
    this.chipsShown = false;
    window.addEventListener('resize', () => { this.navRight = undefined; });
    if (!this.canvasEl) return;
    this.edgeLayerEl = document.createElement('div');
    this.edgeLayerEl.className = 'edge-chip-layer';
    this.edgeLayerEl.setAttribute('aria-live', 'polite');
    this.canvasEl.appendChild(this.edgeLayerEl);
  }

  addPeerEvent(blockId) {
    this.peerEvents = this.peerEvents.filter((ev) => ev.id !== blockId);
    this.peerEvents.push({ id: blockId, at: Date.now() });
    if (this.peerEvents.length > 50) this.peerEvents.shift();
    this.pulseId = blockId; // the chip that ends up pointing at it pulses once
    this.renderEdgeChips();
  }

  /** Short type cue for a chip, read from the card itself: Note, Link, Photo, Sketch, Voice, File. */
  blockKindOf(el) {
    const tag = (el.querySelector('.block-tag')?.textContent || '').toLowerCase();
    if (tag.includes('voice') || el.querySelector('audio')) return 'Voice';
    if (tag.includes('sketch') || el.classList.contains('drawing-block')) return 'Sketch';
    if (tag.includes('link')) return 'Link';
    if (tag.includes('note')) return 'Note';
    const name = (el.querySelector('.file-name')?.textContent || '').toLowerCase();
    if (name.startsWith('sketch_')) return 'Sketch';
    if (el.querySelector('img')) return 'Photo';
    if (el.querySelector('video')) return 'Video';
    return 'File';
  }

  /** World rect for a chip: stored position, laid-out size (or the default card). */
  chipRectOf(stored) {
    return {
      x: stored.x, y: stored.y,
      w: stored.el.offsetWidth || DEFAULT_CARD_WIDTH,
      h: stored.el.offsetHeight || DEFAULT_CARD_HEIGHT
    };
  }

  /**
   * One chip per viewport edge, counting the off-screen events on that edge;
   * it points at the newest. Events clear when their block is on screen, was
   * removed, or after 10 s.
   */
  renderEdgeChips() {
    // Runs on every camera frame: with nothing to show (the usual case) there
    // is no work and no layout read.
    if (!this.edgeLayerEl || (!this.peerEvents.length && !this.chipsShown)) return;
    const now = Date.now();
    const vp = this.viewportSize();
    const groups = {};
    this.peerEvents = this.peerEvents.filter((ev) => {
      const stored = this.blocks.get(ev.id);
      if (!stored || !stored.el || now - ev.at > EDGE_CHIP_TTL_MS) return false;
      const rect = this.chipRectOf(stored);
      if (isRectVisible(this.camera, rect, vp)) return false;
      const pos = edgeIndicatorPosition(this.camera, rect, vp, EDGE_CHIP_INSET);
      if (!pos) return false;
      const g = groups[pos.edge] || (groups[pos.edge] = { count: 0, kinds: [] });
      g.count += 1;
      g.kinds.push(this.blockKindOf(stored.el));
      g.newest = ev;       // events are in arrival order, so the last wins
      g.pos = pos;
      return true;
    });

    // Keep bottom-edge chips clear of the nav cluster (left) and the FAB (right).
    // Measured once per window size, not per frame.
    if (this.navRight === undefined && this.navEl) this.navRight = this.navEl.getBoundingClientRect().right + 24;
    const navRight = this.navRight || 0;
    this.chipsShown = false;
    for (const edge of EDGE_NAMES) {
      const g = groups[edge];
      let el = this.chipEls[edge];
      if (!g) { if (el) el.hidden = true; continue; }
      this.chipsShown = true;
      if (!el) el = this.chipEls[edge] = this.createEdgeChip(edge);
      let { x, y } = g.pos;
      if (y > vp.height - 84 && navRight < vp.width - 100) x = Math.min(Math.max(x, navRight), vp.width - 100);
      el.hidden = false;
      el.style.left = `${Math.round(x)}px`;
      el.style.top = `${Math.round(y)}px`;
      el.dataset.id = g.newest.id;
      // Exact bearing to the newest item, unwrapped so the arrow turns the short way.
      const angle = unwrapAngle(el._angle, g.pos.angle);
      if (angle !== el._angle) {
        el._angle = angle;
        el.style.setProperty('--chip-angle', `${angle.toFixed(4)}rad`);
      }
      const cue = edgeChipCue(g.kinds);
      const label = el.querySelector('.edge-chip-label');
      if (label.textContent !== cue) label.textContent = cue;
      el.setAttribute('aria-label', g.count === 1
        ? `New ${g.kinds[0].toLowerCase()} from your other device, off screen ${edge}. Go to it`
        : `${g.count} new items from your other device, off screen ${edge}. Go to the newest`);
      if (this.pulseId && this.pulseId === g.newest.id) {
        el.classList.remove('is-pulsing');
        void el.offsetWidth; // restart the one-shot animation (only on a new event)
        el.classList.add('is-pulsing');
      }
    }
    this.pulseId = null;

    clearTimeout(this.chipTimer);
    if (this.peerEvents.length) {
      const next = Math.min(...this.peerEvents.map((ev) => ev.at)) + EDGE_CHIP_TTL_MS - now;
      this.chipTimer = setTimeout(() => this.renderEdgeChips(), Math.max(50, next + 20));
    }
  }

  createEdgeChip(edge) {
    const el = document.createElement('button');
    el.type = 'button';
    el.className = `edge-chip edge-chip-${edge}`;
    el.hidden = true;
    el.innerHTML = `
      <svg class="edge-chip-arrow" viewBox="0 0 24 24" width="14" height="14" aria-hidden="true"><path d="M5 12h14M13 6l6 6-6 6" fill="none" stroke="currentColor" stroke-width="2.4" stroke-linecap="round" stroke-linejoin="round"/></svg>
      <span class="edge-chip-label"></span>`;
    el.addEventListener('animationend', (e) => {
      if (e.animationName === 'edgeChipPulse') el.classList.remove('is-pulsing');
    });
    el.addEventListener('click', () => {
      const stored = this.blocks.get(el.dataset.id);
      if (!stored || !stored.el) return;
      // Keep the current zoom; just bring the newest block to the centre.
      this.animateCameraTo(centerOnRect(this.chipRectOf(stored), this.viewportSize(), this.camera.z));
    });
    this.edgeLayerEl.appendChild(el);
    return el;
  }

  /* ─── Freeform Positioning & Collision (world px) ────────────────────── */

  /**
   * Where a new local card goes (spec Q15): centred on the viewport centre in
   * world px, then nudged clear of existing blocks. Integer world { x, y }.
   */
  getDefaultPosition(w = DEFAULT_CARD_WIDTH, h = DEFAULT_CARD_HEIGHT) {
    const pos = spawnPosition(this.camera, this.viewportSize(), w, h);
    const r = resolveCollision({ x: pos.x, y: pos.y, w, h }, this.collectOtherRects(null));
    return { x: r.x, y: r.y };
  }

  /** Place a block at world { x, y } (and an explicit w/h if it was resized). */
  applyBlockPosition(blockEl, geo) {
    if (!blockEl || !geo) return;
    blockEl.style.left = `${geo.x}px`;
    blockEl.style.top = `${geo.y}px`;
    if (Number.isFinite(geo.w) && Number.isFinite(geo.h)) {
      blockEl.style.width = `${geo.w}px`;
      blockEl.style.height = `${geo.h}px`;
      blockEl.classList.add('resized'); // clip content to the fixed box
    }
  }

  /** The geometry a block syncs: x/y, plus w/h only when explicitly resized. */
  blockGeometry(stored) {
    if (!stored) return null;
    return {
      x: stored.x,
      y: stored.y,
      ...(Number.isFinite(stored.w) && Number.isFinite(stored.h) ? { w: stored.w, h: stored.h } : {})
    };
  }

  /**
   * A block's world rect for collision. Size comes from offsetWidth/Height,
   * which ignore the ancestor scale, so auto-height cards (notes, previews,
   * media) are measured as they really are.
   */
  worldRectOf(stored) {
    return { x: stored.x, y: stored.y, w: stored.el.offsetWidth, h: stored.el.offsetHeight };
  }

  collectOtherRects(excludeId = null) {
    const rects = [];
    for (const [id, b] of this.blocks.entries()) {
      if (id === excludeId || !b || !b.el || !Number.isFinite(b.x)) continue;
      const r = this.worldRectOf(b);
      if (r.w <= 0 || r.h <= 0) continue; // not laid out yet
      rects.push(r);
    }
    return rects;
  }

  /**
   * Acting-device collision check (spec Q4): nudge the block clear of the
   * others if it is buried, store the result, and report what happened.
   * Receivers never call this — they take the sender's position as-is.
   */
  settleBlock(blockId) {
    const stored = this.blocks.get(blockId);
    if (!stored || !stored.el) return null;
    const r = resolveCollision(this.worldRectOf(stored), this.collectOtherRects(blockId));
    if (r.status === 'nudged') {
      stored.x = r.x;
      stored.y = r.y;
      this.applyBlockPosition(stored.el, { x: r.x, y: r.y });
    }
    return r;
  }

  emitPosition(blockId) {
    const stored = this.blocks.get(blockId);
    if (stored && this.onPositionChangeCallback) this.onPositionChangeCallback(blockId, this.blockGeometry(stored));
  }

  /**
   * Apply a synced position (and optional resized dimensions) from the paired
   * device. Both sides lay out in identical world px, so the sender's spot is
   * used as-is: no local nudge, nothing echoed back.
   */
  updateBlockPosition(blockId, geo) {
    const stored = this.blocks.get(blockId);
    if (!stored || !stored.el || !geo) return;
    stored.x = geo.x;
    stored.y = geo.y;
    if (Number.isFinite(geo.w) && Number.isFinite(geo.h)) {
      stored.w = geo.w;
      stored.h = geo.h;
    }
    this.applyBlockPosition(stored.el, this.blockGeometry(stored));
  }

  /* ─── Gesture Arbiter (Pointer Events) ───────────────────────────────── */

  /**
   * One arbiter on the surface owns every pointer. gestures.js decides what a
   * press means; this layer classifies targets and carries out the intents.
   * Capture is deferred until a pan crosses the threshold (or a header drag /
   * resize starts), so taps on buttons, links and media controls stay native.
   */
  setupGestures() {
    if (!this.canvasEl) return;
    this.gesture = initialGestureState();
    this.dragOp = null;
    this.resizeOp = null;

    const point = (e) => {
      const r = this.canvasEl.getBoundingClientRect();
      return { x: e.clientX - r.left, y: e.clientY - r.top };
    };
    const feed = (ev, domEvent) => {
      const { state, intents } = reduceGesture(this.gesture, ev);
      this.gesture = state;
      for (const intent of intents) this.runIntent(intent, domEvent);
    };

    this.canvasEl.addEventListener('pointerdown', (e) => {
      const target = this.classifyTarget(e.target);
      feed({ type: 'down', id: e.pointerId, ...point(e), t: e.timeStamp, pointerType: e.pointerType, button: e.button, target }, e);
      // Keep the browser from starting a text selection / native drag when
      // the press became a block drag, resize or space-pan.
      if (this.gesture.mode === 'drag' || this.gesture.mode === 'resize' || this.gesture.mode === 'draw' || this.gesture.spacePan) e.preventDefault();
    });
    // Moves and ends are watched on window so a press released outside the
    // surface (before capture) never leaves a pointer stuck in the arbiter.
    window.addEventListener('pointermove', (e) => feed({ type: 'move', id: e.pointerId, ...point(e), t: e.timeStamp }, e));
    window.addEventListener('pointerup', (e) => feed({ type: 'up', id: e.pointerId, ...point(e), t: e.timeStamp }, e));
    window.addEventListener('pointercancel', (e) => feed({ type: 'cancel', id: e.pointerId }, e));

    this.canvasEl.addEventListener('wheel', (e) => this.handleWheel(e), { passive: false });

    // Space-pan: only while the app shell is up and focus is not somewhere
    // that uses Space itself (text fields, buttons, links, media controls).
    const spaceOwnedByFocus = () => {
      const a = document.activeElement;
      return !!(a && a !== document.body && a.closest?.('input, textarea, select, button, a, audio, video, [contenteditable=""], [contenteditable="true"]'));
    };
    window.addEventListener('keydown', (e) => {
      if (e.key !== ' ' || !this.appEl || this.appEl.classList.contains('hidden')) return;
      feed({ type: 'focus', textFocus: spaceOwnedByFocus() });
      feed({ type: 'key', key: ' ', down: true });
      if (this.gesture.spaceDown) e.preventDefault(); // no page scroll
    });
    window.addEventListener('keyup', (e) => {
      if (e.key === ' ') feed({ type: 'key', key: ' ', down: false });
    });
    window.addEventListener('blur', () => feed({ type: 'key', key: ' ', down: false }));
  }

  /** Map a pointerdown target to the arbiter's target kinds (gestures.js). */
  classifyTarget(el) {
    if (!el || !el.closest) return { kind: 'empty' };
    if (el.closest('iframe')) return { kind: 'iframe' };
    // Sketch pads draw through the arbiter's stroke intents (150 ms rule).
    if (el.closest('.sketch-canvas')) return { kind: 'sketch' };
    const block = el.closest('.canvas-block');
    const blockId = block && block.id.startsWith('block-') ? block.id.slice(6) : null;
    const registered = blockId && this.blocks.has(blockId);
    if (registered && el.closest('.block-resize')) return { kind: 'resize', blockId };
    if (el.closest('button, a, audio, video, input, select, label, summary, [role="button"], .block-actions-trigger')) return { kind: 'control' };
    if (el.closest('textarea, [contenteditable=""], [contenteditable="true"]') || (block && block._editing)) return { kind: 'text' };
    if (registered && el.closest('.block-header')) return { kind: 'header', blockId };
    if (block) return { kind: 'body', blockId };
    return { kind: 'empty' };
  }

  setGestureActive(on) {
    this.gestureActive = on;
    if (!this.worldEl) return;
    // will-change only while moving (crisp text at rest); iframes stop eating
    // pointer events so a gesture passing over an embed never gets stuck.
    this.worldEl.classList.toggle('is-moving', on || !!this.camAnim);
    this.worldEl.classList.toggle('gesture-active', on);
  }

  runIntent(intent, domEvent) {
    switch (intent.type) {
      case 'capture':
        try { this.canvasEl.setPointerCapture(intent.id); } catch (_) { /* pointer already gone */ }
        break;
      case 'panStart':
      case 'pinchStart':
        this.setGestureActive(true);
        break;
      case 'pan':
        this.setCamera(panBy(this.camera, intent.dx, intent.dy));
        break;
      case 'pinch':
        this.setCamera(applyPinch(this.camera, intent));
        break;
      case 'panEnd':
      case 'pinchEnd':
        this.setGestureActive(false);
        break;
      case 'dragStart': this.startBlockDrag(intent.blockId); break;
      case 'dragMove': this.moveBlockDrag(intent.dx, intent.dy); break;
      case 'dragEnd': this.endBlockDrag(false); break;
      case 'dragCancel': this.endBlockDrag(true); break;
      case 'resizeStart': this.startBlockResize(intent.blockId); break;
      case 'resizeMove': this.moveBlockResize(intent.dx, intent.dy); break;
      case 'resizeEnd': this.endBlockResize(false); break;
      case 'resizeCancel': this.endBlockResize(true); break;
      case 'cursor':
        this.canvasEl.classList.toggle('is-space-grab', intent.value === 'grab');
        this.canvasEl.classList.toggle('is-space-grabbing', intent.value === 'grabbing');
        break;
      case 'strokeStart':
        this.sketchPad = domEvent?.target?.closest?.('.drawing-block')?._sketch || null;
        this.sketchPad?.start(domEvent);
        break;
      case 'strokeMove': this.sketchPad?.move(domEvent); break;
      case 'strokeEnd': this.sketchPad?.end(); this.sketchPad = null; break;
      case 'strokeCancel': this.sketchPad?.cancel(); this.sketchPad = null; break;
      default:
        // tap: the native click proceeds.
        break;
    }
    if (domEvent && (intent.type === 'pan' || intent.type === 'pinch' || intent.type === 'dragMove' || intent.type === 'resizeMove' || intent.type === 'strokeMove')) {
      domEvent.preventDefault?.();
    }
  }

  /** Wheel: pan, ctrl/cmd zoom at the cursor, or leave a scrollable card alone. */
  handleWheel(e) {
    const intent = wheelIntent({
      deltaX: e.deltaX, deltaY: e.deltaY, deltaMode: e.deltaMode,
      ctrlKey: e.ctrlKey, metaKey: e.metaKey, shiftKey: e.shiftKey,
      contentCanScroll: this.wheelCanScrollContent(e)
    });
    if (intent.type === 'native') return;
    e.preventDefault(); // no page scroll / browser zoom over the surface
    if (intent.type === 'zoom') {
      const r = this.canvasEl.getBoundingClientRect();
      this.setCamera(zoomAt(this.camera, { x: e.clientX - r.left, y: e.clientY - r.top }, intent.factor));
    } else {
      this.setCamera(panBy(this.camera, intent.dx, intent.dy));
    }
    this.setGestureActive(true);
    clearTimeout(this.wheelIdleTimer);
    this.wheelIdleTimer = setTimeout(() => this.setGestureActive(false), 160);
  }

  /** True when an element under the cursor inside a card can still scroll this way. */
  wheelCanScrollContent(e) {
    if (e.ctrlKey || e.metaKey) return false;
    const horizontal = e.shiftKey && !e.deltaX;
    const dx = horizontal ? e.deltaY : e.deltaX;
    const dy = horizontal ? 0 : e.deltaY;
    for (let el = e.target; el && el !== this.canvasEl && el.nodeType === 1; el = el.parentElement) {
      if (!el.closest('.canvas-block')) break;
      const cs = getComputedStyle(el);
      const canY = /(auto|scroll)/.test(cs.overflowY) && el.scrollHeight > el.clientHeight + 1;
      const canX = /(auto|scroll)/.test(cs.overflowX) && el.scrollWidth > el.clientWidth + 1;
      if (canY && dy) {
        if (dy > 0 && el.scrollTop + el.clientHeight < el.scrollHeight - 1) return true;
        if (dy < 0 && el.scrollTop > 0) return true;
      }
      if (canX && dx) {
        if (dx > 0 && el.scrollLeft + el.clientWidth < el.scrollWidth - 1) return true;
        if (dx < 0 && el.scrollLeft > 0) return true;
      }
    }
    return false;
  }

  /* ─── Block Drag (arbiter intents) ───────────────────────────────────── */

  startBlockDrag(blockId) {
    const stored = this.blocks.get(blockId);
    if (!stored || !stored.el) { this.dragOp = null; return; }
    this.dragOp = { id: blockId, stored, startX: stored.x, startY: stored.y, lastLiveAt: 0, sentLive: false };
    stored.el.classList.add('dragging');
    this.setGestureActive(true);
  }

  moveBlockDrag(dx, dy) {
    const op = this.dragOp;
    if (!op) return;
    // Pointer deltas are screen px; divide by zoom for world px.
    const x = Math.round(op.startX + dx / this.camera.z);
    const y = Math.round(op.startY + dy / this.camera.z);
    op.stored.el.style.left = `${x}px`;
    op.stored.el.style.top = `${y}px`;
    op.x = x;
    op.y = y;
    // Stream the in-progress position to the peer, at most ~30 times a second.
    const now = performance.now();
    if (this.onLivePositionChangeCallback && now - op.lastLiveAt >= LIVE_SYNC_INTERVAL_MS) {
      op.lastLiveAt = now;
      op.sentLive = true;
      this.onLivePositionChangeCallback(op.id, { x, y });
    }
  }

  endBlockDrag(cancelled) {
    const op = this.dragOp;
    this.dragOp = null;
    this.setGestureActive(false);
    if (!op) return;
    op.stored.el.classList.remove('dragging');
    if (cancelled || op.x === undefined) {
      // Back to where it started; tell the peer if it saw it moving.
      this.applyBlockPosition(op.stored.el, { x: op.startX, y: op.startY });
      if (op.sentLive) this.emitPosition(op.id);
      return;
    }
    op.stored.x = op.x;
    op.stored.y = op.y;
    // Acting device only: a drop that buries this block under another is
    // nudged to the nearest clear spot, and that result is what syncs.
    this.settleBlock(op.id);
    this.emitPosition(op.id);
  }

  /* ─── Block Resize (arbiter intents) ─────────────────────────────────── */

  startBlockResize(blockId) {
    const stored = this.blocks.get(blockId);
    if (!stored || !stored.el) { this.resizeOp = null; return; }
    const el = stored.el;
    this.resizeOp = {
      id: blockId, stored,
      startW: el.offsetWidth, startH: el.offsetHeight,
      wasResized: el.classList.contains('resized'),
      prevW: el.style.width, prevH: el.style.height,
      moved: false
    };
    el.classList.add('resized');                     // clip content to the box
    el.style.width = `${this.resizeOp.startW}px`;    // freeze to px so growth
    el.style.height = `${this.resizeOp.startH}px`;   // doesn't reflow the block
    this.setGestureActive(true);
  }

  moveBlockResize(dx, dy) {
    const op = this.resizeOp;
    if (!op) return;
    const { w, h } = clampResize(op.startW + dx / this.camera.z, op.startH + dy / this.camera.z);
    op.stored.el.style.width = `${w}px`;
    op.stored.el.style.height = `${h}px`;
    op.moved = true;
  }

  endBlockResize(cancelled) {
    const op = this.resizeOp;
    this.resizeOp = null;
    this.setGestureActive(false);
    if (!op) return;
    const el = op.stored.el;
    if (cancelled || !op.moved) {
      el.style.width = op.prevW;
      el.style.height = op.prevH;
      if (!op.wasResized) el.classList.remove('resized');
      return;
    }
    const { w, h } = clampResize(el.offsetWidth, el.offsetHeight);
    op.stored.w = w;
    op.stored.h = h;
    // Growing in place can bury a neighbour: settle, then sync position + size.
    this.settleBlock(op.id);
    this.emitPosition(op.id);
  }

  /* ─── Spawn Editable Text Block ───────────────────────────────────────── */

  spawnTextInputBlock(onSend) {
    this.hideEmptyState();

    const block = document.createElement('div');
    block.className = 'canvas-block text-input-block';

    const pos = this.getDefaultPosition();

    block.innerHTML = `
      <div class="block-header">
        <div class="block-drag-handle">
          <span class="drag-icon">⋮⋮</span>
          <span class="block-tag">new note</span>
        </div>
      </div>
      <textarea class="input-textarea" placeholder="Type or paste here..."></textarea>
      <div class="block-actions">
        <span class="text-input-hint mono">Ctrl+Enter to send</span>
        <button class="btn btn-primary btn-sm send-text-action">Send</button>
      </div>
    `;

    this.worldEl.appendChild(block);
    this.applyBlockPosition(block, pos);

    const textarea = block.querySelector('.input-textarea');
    const sendBtn = block.querySelector('.send-text-action');

    requestAnimationFrame(() => textarea.focus({ preventScroll: true }));

    const handleSend = () => {
      const content = textarea.value.trim();
      if (!content) return;
      block.remove();
      onSend(content, pos);
    };

    sendBtn.addEventListener('click', handleSend);
    textarea.addEventListener('keydown', (e) => {
      if (e.key === 'Enter' && (e.ctrlKey || e.metaKey)) {
        e.preventDefault();
        handleSend();
      }
    });
  }

  /* ─── Read-Only Text/Link Block ───────────────────────────────────────── */

  /**
   * `opts.local`: this device created the block, so it owns the collision
   * re-check once a link preview has grown it (spec Q4).
   */
  addTextCard(item, opts = {}) {
    // Idempotent: a block that already exists (e.g. re-sent during reconnect
    // sync) is updated in place rather than duplicated.
    if (this.blocks.has(item.id)) {
      if (typeof item.content === 'string') this.applyContentUpdate(item.id, item.content);
      const geo = sanitizeGeometry(item);
      if (geo) this.updateBlockPosition(item.id, geo);
      return;
    }
    this.hideEmptyState();

    const block = document.createElement('div');
    block.className = 'canvas-block';
    block.id = `block-${item.id}`;

    const linkHref = safeHttpUrl(item.content);
    const isLink = !!linkHref;
    const tagLabel = isLink ? 'link' : 'note';

    let contentHtml = '';
    if (isLink) {
      contentHtml = `<a href="${this.escapeHtml(linkHref)}" target="_blank" rel="noopener noreferrer" class="block-link">${this.escapeHtml(item.content)}</a>`;
    } else {
      contentHtml = `<div class="block-content">${this.escapeHtml(item.content)}</div>`;
    }

    block.innerHTML = `
      <div class="block-header">
        <div class="block-drag-handle">
          <span class="drag-icon">⋮⋮</span>
          <span class="block-tag">${tagLabel}</span>
        </div>
        <div class="block-top-right">
          <span class="block-time">${this.formatTime(item.timestamp)}</span>
        </div>
      </div>
      ${contentHtml}
      <div class="block-resize resize-action" title="Resize" aria-label="Resize"></div>
    `;

    // Double-click / double-tap anywhere on the block body copies too
    // (skipped while the block is open in inline-edit mode)
    const onDoubleCopy = (e) => {
      // The `...` action trigger is not a copy surface — exclude it so
      // double-tapping the menu affordance never copies the block.
      if (e.target.closest('.block-actions-trigger, .block-actions-wrap')) return;
      if (block._editing || e.target.closest('.block-edit-textarea, .block-edit-done, .block-edit-link-btn')) return;
      e.preventDefault();
      this.copyContent(block._content ?? item.content);
    };
    block.addEventListener('dblclick', onDoubleCopy);

    // Manual double-tap detector for touch (dblclick dispatch varies)
    let lastTapAt = 0;
    block.addEventListener('touchend', (e) => {
      if (block._editing || e.target.closest('.block-edit-textarea, .block-edit-done, .block-edit-link-btn')) return;
      if (e.target.closest('.block-resize')) return; // resize handle, not a tap
      if (e.target.closest('.block-actions-trigger, .block-actions-wrap')) return; // `...` is for actions, not copy
      const now = Date.now();
      if (now - lastTapAt < 300) {
        e.preventDefault();
        this.copyContent(block._content ?? item.content);
        lastTapAt = 0;       // reset so third tap does not count as another double
      } else {
        lastTapAt = now;
      }
    });

    // World x/y (+ resized w/h) from the packet, else spawn at the viewport centre.
    const geo = sanitizeGeometry(item) || this.getDefaultPosition();

    this.worldEl.appendChild(block);
    this.applyBlockPosition(block, geo);
    this.blocks.set(item.id, { el: block, x: geo.x, y: geo.y, w: geo.w, h: geo.h });
    block._local = !!opts.local;
    this.onBlockArrived(item.id, !!opts.local);

    // Progressive link-preview enhancement: never blocks block creation and
    // silently falls back to the plain link if the preview can't load.
    if (isLink) this.loadLinkPreview(block, item.id, item.content.trim());

    // Inline-editing source of truth (text/link blocks only). Editing is
    // entered from the `...` menu; the content itself is not click-to-edit.
    block._content = item.content;
    block._itemId = item.id;
    this.installBlockActions(block, item.id);
  }

  /* ─── Text Block Inline Editing ───────────────────────────────────────── */

  enterEditMode(block, blockId) {
    if (block._editing) return;
    const contentEl = block.querySelector('.block-content') || block.querySelector('.block-link');
    if (!contentEl) return;

    block._editing = true;
    block.classList.add('editing');

    // Swap the display text for an editable textarea pre-filled with current content
    const textarea = document.createElement('textarea');
    textarea.className = 'block-edit-textarea';
    textarea.value = block._content || '';
    contentEl.replaceWith(textarea);
    block._editTextarea = textarea;

    // Hide the progressive link preview while editing the underlying URL
    const preview = block.querySelector('.link-preview');
    if (preview) preview.style.display = 'none';

    // Explicit "Done" (✓) control, placed in the top-right cluster
    const topRight = block.querySelector('.block-top-right');
    if (topRight) {
      const done = document.createElement('button');
      done.type = 'button';
      done.className = 'block-edit-done';
      done.title = 'Done editing';
      done.setAttribute('aria-label', 'Done editing');
      done.textContent = '✓';
      done.addEventListener('click', (e) => {
        e.preventDefault();
        this.commitEdit(block, blockId);
      });
      topRight.appendChild(done);
    }

    // Blur commits, unless focus moved onto the ✓ button (whose click commits)
    textarea.addEventListener('blur', (e) => {
      if (!block._editing) return;
      const rel = e.relatedTarget;
      if (rel && rel.closest && rel.closest('.block-edit-done')) return;
      this.commitEdit(block, blockId);
    });

    // Escape cancels without saving or broadcasting
    textarea.addEventListener('keydown', (e) => {
      if (e.key === 'Escape') {
        e.preventDefault();
        e.stopPropagation();
        this.cancelEdit(block, blockId);
      }
    });

    // preventScroll: the surface must never scroll (that would offset every
    // block). Bringing the card into view is a camera move (spec step 5).
    textarea.focus({ preventScroll: true });

    // Below 100% the text is too small to edit (and iOS would zoom the page on
    // focus): ease to 100% with the card centred (spec Q12).
    const stored = this.blocks.get(blockId);
    if (stored && stored.el && this.camera.z < 1) {
      this.animateCameraTo(centerOnRect(this.worldRectOf(stored), this.viewportSize(), 1));
    }
  }

  commitEdit(block, blockId) {
    if (!block._editing) return;
    const newText = block._editTextarea ? block._editTextarea.value : block._content;
    block._editing = false;
    block.classList.remove('editing');
    this.teardownEditUI(block);

    // A deferred remote update represents a save that happened before ours —
    // our just-saved content is the latest, so it wins and the pending is dropped.
    block._pendingContent = undefined;
    block._content = newText;
    this.renderTextContent(block, blockId, newText);
    if (this.onContentChangeCallback) this.onContentChangeCallback(blockId, newText);
  }

  cancelEdit(block, blockId) {
    if (!block._editing) return;
    block._editing = false;
    block.classList.remove('editing');
    this.teardownEditUI(block);

    // Revert to last-known content (no broadcast). If a remote update arrived
    // while we were editing, it becomes the current content now that our
    // (discarded) edit no longer stands.
    const pending = block._pendingContent;
    block._pendingContent = undefined;
    const content = pending !== undefined ? pending : block._content;
    block._content = content;
    this.renderTextContent(block, blockId, content);
  }

  teardownEditUI(block) {
    if (block._editTextarea) {
      block._editTextarea.remove();
      block._editTextarea = null;
    }
    const done = block.querySelector('.block-edit-done');
    if (done) done.remove();
  }

  /** Rebuild the block's displayed text content (note or link) after an edit. */
  renderTextContent(block, blockId, content) {
    block.querySelectorAll('.block-content, .block-link, .link-preview').forEach((el) => el.remove());

    const text = content || '';
    const linkHref = safeHttpUrl(text);
    const isLink = !!linkHref;
    let el;
    if (isLink) {
      el = document.createElement('a');
      el.href = linkHref;
      el.target = '_blank';
      el.rel = 'noopener noreferrer';
      el.className = 'block-link';
      el.textContent = text;
    } else {
      el = document.createElement('div');
      el.className = 'block-content';
      el.textContent = text;
    }

    const resize = block.querySelector('.block-resize');
    if (resize) resize.insertAdjacentElement('beforebegin', el);
    else block.appendChild(el);

    if (isLink) {
      // The anchor keeps its native click (open in new tab).
      block._linkPreview = undefined; // force a fresh preview after the URL changes
      this.loadLinkPreview(block, blockId, text.trim());
    }
  }

  /**
   * Apply a received content_update to a block we already hold.
   * If the block is NOT being edited locally, apply immediately. If it IS
   * open in local edit mode, defer the update until the local session ends
   * (blur/✓/Escape), so a user's in-progress typing is never clobbered.
   */
  applyContentUpdate(blockId, content) {
    const stored = this.blocks.get(blockId);
    if (!stored || !stored.el) return;
    const block = stored.el;

    // Only text/link blocks carry editable content — ignore file/voice blocks
    const isTextBlock = block.querySelector('.block-content') || block.querySelector('.block-link') || block._editTextarea;
    if (!isTextBlock) return;

    if (block._editing) {
      block._pendingContent = content;
      return;
    }

    block._content = content;
    this.renderTextContent(block, blockId, content);
  }

  /* ─── Link Preview (progressive enhancement) ──────────────────────────── */

  /**
   * Fetch a rich preview for a URL block and render it beneath the plain link.
   * Failure or timeout is silent — the block keeps working as a plain link.
   * The result is cached on the element so the same block never re-fetches.
   */
  async loadLinkPreview(block, blockId, url) {
    if (!url || block._linkPreview !== undefined) return;
    block._linkPreview = null; // marks "in flight / attempted"; prevents re-entry
    const preview = document.createElement('div');
    preview.className = 'link-preview';
    const anchor = block.querySelector('.block-link');
    if (anchor) anchor.insertAdjacentElement('afterend', preview);

    let data;
    try {
      // POST so the shared URL never lands in a request-line / access log.
      const res = await fetch('/api/link-preview', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json', Accept: 'application/json' },
        body: JSON.stringify({ url })
      });
      if (res.status === 429) {
        console.warn('[UI] Link preview rate-limited, falling back to plain link');
        preview.remove();
        block._linkPreview = false;
        return;
      }
      if (!res.ok) throw new Error(`preview HTTP ${res.status}`);
      data = await res.json();
    } catch {
      preview.remove(); // plain link remains — graceful fallback
      block._linkPreview = false;
      return;
    }

    block._linkPreview = data;
    if (!data || !data.ok) {
      preview.remove();
      return;
    }
    this.renderLinkPreview(preview, data, block, blockId);
  }

  renderLinkPreview(preview, data, block, blockId) {
    const videoId = data.kind === 'youtube' ? safeYouTubeId(data.videoId) : null;
    if (videoId) {
      preview.classList.add('link-preview-card', 'is-youtube');
      preview.innerHTML = `
        <iframe class="link-preview-yt"
          src="https://www.youtube-nocookie.com/embed/${encodeURIComponent(videoId)}?rel=0"
          title="${this.escapeHtml(data.title || 'YouTube video')}"
          frameborder="0"
          referrerpolicy="strict-origin-when-cross-origin"
          allow="accelerometer; autoplay; clipboard-write; encrypted-media; gyroscope; picture-in-picture; web-share"
          allowfullscreen></iframe>
        <div class="link-preview-yt-meta">
          ${data.title ? `<span class="link-preview-yt-title">${this.escapeHtml(data.title)}</span>` : ''}
          ${data.author ? `<span class="link-preview-yt-author">${this.escapeHtml(data.author)}</span>` : ''}
        </div>
      `;
    } else {
      preview.classList.add('link-preview', 'link-preview-card');
      const imageUrl = safeHttpUrl(data.image);
      const image = imageUrl
        ? `<img class="link-preview-thumb" src="${this.escapeHtml(imageUrl)}" alt="" loading="lazy" referrerpolicy="no-referrer">`
        : '';
      if (imageUrl) preview.classList.add('has-image');
      const title = data.title
        ? `<span class="link-preview-title">${this.escapeHtml(data.title)}</span>`
        : '';
      const description = data.description
        ? `<span class="link-preview-desc">${this.escapeHtml(data.description)}</span>`
        : '';
      preview.innerHTML = `${image}<div class="link-preview-body">${title}${description}</div>`;
    }

    // The preview (thumbnail/title/YouTube iframe) is often 200px+ taller than
    // the plain text the block rendered when it was placed, so it may now overlap
    // a neighbour that was genuinely clear at spawn time. Re-run the collision
    // check against the block's new, real rendered size and sync a nudge the same
    // way drag-end and resize-end do.
    //
    // Runs on the next macrotask rather than inline so the freshly-injected
    // preview has its real, laid-out height (reading the rect in the same
    // synchronous task right after innerHTML would measure the pre-preview size).
    //
    // blockId is the item id, which this.blocks is keyed by for every block type
    // (text, link, file, voice), so it doubles as the collision exclude key too.
    // Only the device that created the block re-checks (spec Q4): the peer
    // gets the nudged spot as a normal position_update and never nudges.
    const runCollisionRecheck = () => {
      if (!block._local) return;
      const r = this.settleBlock(blockId);
      if (r && r.status === 'nudged') this.emitPosition(blockId);
    };
    setTimeout(runCollisionRecheck, 0);
  }

  /* ─── File Blocks ─────────────────────────────────────────────────────── */

  addFileStartCard(item) {
    // A progress card left behind by a transfer that was cut off (disconnect)
    // is replaced when the file is re-sent; a finished card is kept and
    // re-rendered when the new transfer completes.
    const existing = document.getElementById(`block-${item.id}`);
    if (existing) {
      if (!existing.querySelector('.progress-bar-bg')) return;
      existing.remove();
      this.blocks.delete(item.id);
    }
    this.hideEmptyState();

    const block = document.createElement('div');
    block.className = 'canvas-block';
    block.id = `block-${item.id}`;

    const pos = sanitizeGeometry(item) || this.getDefaultPosition();

    block.innerHTML = `
      <div class="block-header">
        <div class="block-drag-handle">
          <span class="drag-icon">⋮⋮</span>
          <span class="block-tag">file</span>
        </div>
        <div class="block-top-right">
          <span class="block-time">${this.formatTime(item.timestamp || Date.now())}</span>
        </div>
      </div>
      <div class="file-info">
        <div class="file-icon">📄</div>
        <div class="file-meta">
          <span class="file-name">${this.escapeHtml(item.name)}</span>
          <span class="file-size">${FileManager.formatBytes(item.size)}</span>
        </div>
      </div>
      <div class="progress-bar-bg">
        <div id="progress-${item.id}" class="progress-bar-fill"></div>
      </div>
      <span id="progress-text-${item.id}" class="progress-text">Receiving 0%</span>
    `;

    this.worldEl.appendChild(block);
    this.applyBlockPosition(block, pos);
    this.blocks.set(item.id, { el: block, x: pos.x, y: pos.y });
    this.onBlockArrived(item.id, false, { file: true }); // a file start card only ever comes from the peer
  }

  updateFileProgress(fileId, percent) {
    const fillEl = document.getElementById(`progress-${fileId}`);
    const textEl = document.getElementById(`progress-text-${fileId}`);
    if (fillEl) fillEl.style.width = `${percent}%`;
    if (textEl) textEl.textContent = `${percent}%`;
  }

  addFileCompleteCard(item, opts = {}) {
    let block = document.getElementById(`block-${item.id}`);
    // Re-arm after the content renders, so the settled rect is measured.
    requestAnimationFrame(() => this.onFileArrived(item.id));

    if (!block) {
      this.hideEmptyState();
      const pos = sanitizeGeometry(item) || this.getDefaultPosition();
      block = document.createElement('div');
      block.className = 'canvas-block';
      block.id = `block-${item.id}`;
      this.worldEl.appendChild(block);
      this.applyBlockPosition(block, pos);
      this.blocks.set(item.id, { el: block, x: pos.x, y: pos.y });
      block._local = !!opts.local;
      this.onBlockArrived(item.id, !!opts.local);
    }

    // ── Detect media type from MIME or extension ─────────────────────
    const mime = (item.mimeType || '').toLowerCase();
    const ext = (item.name || '').split('.').pop().toLowerCase();

    const isImage = /^image\/(jpeg|png|gif|webp|svg\+xml|bmp|avif|tiff?)/.test(mime)
      || ['jpg', 'jpeg', 'png', 'gif', 'webp', 'svg', 'bmp', 'avif', 'tif', 'tiff'].includes(ext);
    const isVideo = /^video\//.test(mime)
      || ['mp4', 'webm', 'ogg', 'mov', 'avi', 'mkv', 'm4v'].includes(ext);
    const isAudio = /^audio\//.test(mime)
      || ['mp3', 'wav', 'ogg', 'aac', 'flac', 'wma', 'm4a', 'opus'].includes(ext);
    const isPdf = /^application\/pdf/.test(mime) || ext === 'pdf';

    // ── Size thresholds (bytes) ──────────────────────────────────────
    const IMG_MAX = 10 * 1024 * 1024;    // 10 MB — thumbnail
    const VIDEO_MAX = 50 * 1024 * 1024;   // 50 MB — inline video
    const AUDIO_MAX = 20 * 1024 * 1024;   // 20 MB — inline audio
    const PDF_MAX = 10 * 1024 * 1024;     // 10 MB — inline PDF preview

    const canPreviewImage = isImage && item.size <= IMG_MAX && item.blob;
    const canPreviewVideo = isVideo && item.size <= VIDEO_MAX && item.blob;
    const canPreviewAudio = isAudio && item.size <= AUDIO_MAX && item.blob;
    const canPreviewPdf = isPdf && item.size <= PDF_MAX && item.blob;

    // ── Build preview markup ─────────────────────────────────────────
    let previewHtml = '';

    if (canPreviewImage) {
      const url = item.blobUrl || URL.createObjectURL(item.blob);
      previewHtml = `<img id="preview-${item.id}" class="file-preview file-preview-image" src="${url}" alt="${this.escapeHtml(item.name)}" title="Click to view full size" loading="lazy" />`;
    } else if (canPreviewVideo) {
      const url = item.blobUrl || URL.createObjectURL(item.blob);
      previewHtml = `<video id="preview-${item.id}" class="file-preview file-preview-video" src="${url}" controls preload="metadata" title="Click to view full size"></video>`;
    } else if (canPreviewAudio) {
      const url = item.blobUrl || URL.createObjectURL(item.blob);
      previewHtml = `<audio class="file-preview file-preview-audio" src="${url}" controls preload="metadata"></audio>`;
    } else if (canPreviewPdf) {
      // First page is rendered into this canvas asynchronously once the block
      // is in the DOM (see renderPdfThumbnail). Purely client-side.
      previewHtml = `<canvas id="preview-${item.id}" class="file-preview file-preview-pdf" title="Click to read PDF"></canvas>`;
    }

    // ── Choose a descriptive icon ────────────────────────────────────
    let icon = '📄';
    if (isImage) icon = '🖼️';
    else if (isVideo) icon = '🎬';
    else if (isAudio) icon = '🎵';
    else if (isPdf) icon = '📕';

    // ── Render block ─────────────────────────────────────────────────
    block.innerHTML = `
      <div class="block-header">
        <div class="block-drag-handle">
          <span class="drag-icon">⋮⋮</span>
          <span class="block-tag">file</span>
        </div>
        <div class="block-top-right">
          <span class="block-time">${this.formatTime(item.timestamp)}</span>
        </div>
      </div>
      ${previewHtml}
      <div class="file-info">
        <div class="file-icon">${icon}</div>
        <div class="file-meta">
          <span class="file-name">${this.escapeHtml(item.name)}</span>
          <span class="file-size">${FileManager.formatBytes(item.size)}</span>
        </div>
      </div>
      <div class="block-actions">
        <button id="dl-${item.id}" class="btn btn-secondary btn-sm">Download</button>
      </div>
    `;

    // Connect click on image preview to fullscreen media viewer
    if (canPreviewImage) {
      const imgEl = block.querySelector(`#preview-${item.id}`);
      if (imgEl) {
        imgEl.addEventListener('click', (e) => {
          e.stopPropagation();
          const url = item.blobUrl || imgEl.src;
          this.openMediaViewer({
            type: 'image',
            src: url,
            name: item.name,
            size: item.size,
            blob: item.blob
          });
        });
      }
    } else if (canPreviewVideo) {
      const videoEl = block.querySelector(`#preview-${item.id}`);
      if (videoEl) {
        videoEl.addEventListener('click', (e) => {
          // Open overlay when clicking video preview (prevent accidental background drag)
          e.stopPropagation();
          videoEl.pause();
          const url = item.blobUrl || videoEl.src;
          this.openMediaViewer({
            type: 'video',
            src: url,
            name: item.name,
            size: item.size,
            blob: item.blob
          });
        });
      }
    } else if (canPreviewPdf) {
      const pdfCanvas = block.querySelector(`#preview-${item.id}`);
      if (pdfCanvas) {
        // Fullscreen viewer reads the PDF straight from the blob (client-side).
        pdfCanvas.addEventListener('click', (e) => {
          e.stopPropagation();
          this.openMediaViewer({
            type: 'pdf',
            name: item.name,
            size: item.size,
            blob: item.blob
          });
        });
        // First-page thumbnail; on failure the canvas is removed and the block
        // falls back to icon + name + download (same pattern as size cap).
        this.renderPdfThumbnail(block, item);
      }
    }

    // Dragging needs no per-header wiring: the surface's gesture arbiter
    // handles every block header, including freshly re-rendered ones.

    block.querySelector(`#dl-${item.id}`).addEventListener('click', () => {
      FileManager.downloadBlob(item.blob, item.name);
      this.showToast(`Downloading ${item.name}`, 'success');
    });

    this.installBlockActions(block, item.id);
  }

  /* ─── Voice Recorder Block ────────────────────────────────────────────── */

  spawnVoiceRecorderBlock(recorder, onSendVoice) {
    this.hideEmptyState();

    const block = document.createElement('div');
    block.className = 'canvas-block';
    const pos = this.getDefaultPosition();

    block.innerHTML = `
      <div class="block-header">
        <div class="block-drag-handle">
          <span class="drag-icon">⋮⋮</span>
          <span class="block-tag">voice note</span>
        </div>
        <span class="block-time">${this.formatTime()}</span>
      </div>
      <div class="voice-recorder-block">
        <button class="rec-btn rec-toggle">🎙️</button>
        <span class="timer-display rec-timer">00:00</span>
        <span class="rec-status-text">Tap to record</span>
      </div>
      <div class="block-actions">
        <button class="btn btn-primary btn-sm send-voice-action hidden">Send</button>
        <button class="btn btn-ghost btn-sm cancel-voice-action">Cancel</button>
      </div>
    `;

    this.worldEl.appendChild(block);
    this.applyBlockPosition(block, pos);

    const recBtn = block.querySelector('.rec-toggle');
    const timerEl = block.querySelector('.rec-timer');
    const statusEl = block.querySelector('.rec-status-text');
    const sendBtn = block.querySelector('.send-voice-action');
    const cancelBtn = block.querySelector('.cancel-voice-action');

    let pendingAudio = null;

    recorder.on('onStart', () => {
      recBtn.classList.add('recording');
      statusEl.textContent = 'Recording...';
      sendBtn.classList.add('hidden');
    });

    recorder.on('onTimerUpdate', (t) => { timerEl.textContent = t; });

    recorder.on('onStop', (audioData) => {
      recBtn.classList.remove('recording');
      statusEl.textContent = 'Ready to send';
      sendBtn.classList.remove('hidden');
      pendingAudio = audioData;
    });

    recorder.on('onError', () => {
      this.showToast('Microphone access denied', 'error');
      block.remove();
    });

    recBtn.addEventListener('click', () => {
      if (recorder.isRecording) {
        recorder.stop();
      } else {
        recorder.start();
      }
    });

    sendBtn.addEventListener('click', () => {
      if (!pendingAudio) return;
      block.remove();
      onSendVoice(pendingAudio, pos);
    });

    cancelBtn.addEventListener('click', () => {
      if (recorder.isRecording) recorder.stop();
      block.remove();
    });
  }

  /* ─── Sketch (Freehand Drawing) Block ─────────────────────────────────── */

  /**
   * A lightweight sketch pad: draw → Send. The result is exported as a PNG and
   * handed to onSend(blob, { x, y }), which sends it like any image file, so
   * it reuses the existing preview, viewer, download, drag and sync paths.
   * Paper is always light so a sketch reads the same on both devices whatever
   * their theme.
   */
  spawnDrawingBlock(onSend) {
    this.hideEmptyState();

    const PAPER = '#FFFDF8';
    const COLORS = [
      { value: '#1F2328', label: 'Black' },
      { value: '#E5484D', label: 'Red' },
      { value: '#3E63DD', label: 'Blue' },
      { value: '#30A46C', label: 'Green' },
      { value: '#F5A524', label: 'Yellow' }
    ];
    const SIZES = [{ value: 2, label: 'Thin' }, { value: 5, label: 'Medium' }, { value: 12, label: 'Thick' }];
    const EXPORT_SCALE = 2;

    const block = document.createElement('div');
    block.className = 'canvas-block drawing-block';
    let pos = null; // set once the card is in the DOM and measurable

    const swatches = COLORS.map((c, i) => `
      <button type="button" class="sketch-swatch${i === 0 ? ' active' : ''}" data-color="${c.value}"
        style="--swatch:${c.value}" title="${c.label}" aria-label="${c.label} ink" aria-pressed="${i === 0}"></button>`).join('');
    const sizes = SIZES.map((sz, i) => `
      <button type="button" class="sketch-size${i === 1 ? ' active' : ''}" data-size="${sz.value}"
        title="${sz.label}" aria-label="${sz.label} brush" aria-pressed="${i === 1}">
        <span style="width:${Math.max(3, sz.value)}px;height:${Math.max(3, sz.value)}px"></span>
      </button>`).join('');

    block.innerHTML = `
      <div class="block-header">
        <div class="block-drag-handle">
          <span class="block-tag">sketch</span>
        </div>
        <div class="sketch-history">
          <button type="button" class="sketch-icon-btn sketch-undo" title="Undo (Ctrl+Z)" aria-label="Undo" disabled>
            <svg viewBox="0 0 24 24" width="16" height="16" aria-hidden="true"><path d="M9 14 4 9l5-5M4 9h10.5a5.5 5.5 0 0 1 0 11H11" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round"/></svg>
          </button>
          <button type="button" class="sketch-icon-btn sketch-clear" title="Clear" aria-label="Clear drawing" disabled>
            <svg viewBox="0 0 24 24" width="16" height="16" aria-hidden="true"><path d="M3 6h18M8 6V4h8v2M6 6l1 14h10l1-14" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round"/></svg>
          </button>
        </div>
      </div>
      <div class="sketch-toolbar" role="toolbar" aria-label="Drawing tools">
        <div class="sketch-group">${swatches}</div>
        <div class="sketch-group">
          ${sizes}
          <button type="button" class="sketch-icon-btn sketch-eraser" title="Eraser" aria-label="Eraser" aria-pressed="false">
            <svg viewBox="0 0 24 24" width="16" height="16" aria-hidden="true"><path d="m7 21-4-4a2 2 0 0 1 0-2.8L13.2 4a2 2 0 0 1 2.8 0l4 4a2 2 0 0 1 0 2.8L11 20M7 21h14M9.5 7.5l7 7" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round"/></svg>
          </button>
        </div>
      </div>
      <canvas class="sketch-canvas" aria-label="Drawing area"></canvas>
      <div class="block-actions">
        <span class="text-input-hint mono sketch-hint">Draw with mouse, finger or pen</span>
        <div class="sketch-actions">
          <button type="button" class="btn btn-ghost btn-sm sketch-cancel">Cancel</button>
          <button type="button" class="btn btn-primary btn-sm sketch-send" disabled>Send</button>
        </div>
      </div>
    `;

    // Spawned centred in the current view (getDefaultPosition) on its real,
    // measured size: on a phone CSS caps it below SKETCH_CARD_WIDTH.
    this.worldEl.appendChild(block);
    pos = this.getDefaultPosition(block.offsetWidth || SKETCH_CARD_WIDTH, block.offsetHeight || SKETCH_CARD_HEIGHT);
    this.applyBlockPosition(block, pos);

    const canvas = block.querySelector('.sketch-canvas');
    const ctx = canvas.getContext('2d');
    const undoBtn = block.querySelector('.sketch-undo');
    const clearBtn = block.querySelector('.sketch-clear');
    const eraserBtn = block.querySelector('.sketch-eraser');
    const sendBtn = block.querySelector('.sketch-send');
    const cancelBtn = block.querySelector('.sketch-cancel');

    const strokes = [];      // { color, size, points: [[x, y, w], ...] } in CSS px
    let current = null;
    let color = COLORS[0].value;
    let size = SIZES[1].value;
    let erasing = false;
    let cssW = 0;
    let cssH = 0;

    const fillPaper = (c, w, h) => {
      c.fillStyle = PAPER;
      c.fillRect(0, 0, w, h);
    };

    // Smooth a stroke through the midpoints of its samples (quadratic curves),
    // one segment at a time so per-sample pen pressure is preserved.
    const drawSegment = (c, stroke, i) => {
      const pts = stroke.points;
      c.strokeStyle = stroke.color;
      c.fillStyle = stroke.color;
      c.lineCap = 'round';
      c.lineJoin = 'round';
      if (pts.length === 1) {
        c.beginPath();
        c.arc(pts[0][0], pts[0][1], pts[0][2] / 2, 0, Math.PI * 2);
        c.fill();
        return;
      }
      const p0 = pts[Math.max(0, i - 2)];
      const p1 = pts[i - 1];
      const p2 = pts[i];
      const start = i < 2 ? p1 : [(p0[0] + p1[0]) / 2, (p0[1] + p1[1]) / 2];
      const end = [(p1[0] + p2[0]) / 2, (p1[1] + p2[1]) / 2];
      c.lineWidth = p2[2];
      c.beginPath();
      c.moveTo(start[0], start[1]);
      c.quadraticCurveTo(p1[0], p1[1], end[0], end[1]);
      c.stroke();
    };

    const drawStroke = (c, stroke) => {
      if (stroke.points.length === 1) { drawSegment(c, stroke, 0); return; }
      for (let i = 1; i < stroke.points.length; i++) drawSegment(c, stroke, i);
      // Close the gap between the last midpoint and the last sample.
      const pts = stroke.points;
      const a = pts[pts.length - 2];
      const b = pts[pts.length - 1];
      c.lineWidth = b[2];
      c.beginPath();
      c.moveTo((a[0] + b[0]) / 2, (a[1] + b[1]) / 2);
      c.lineTo(b[0], b[1]);
      c.stroke();
    };

    const redraw = () => {
      const dpr = window.devicePixelRatio || 1;
      ctx.setTransform(dpr, 0, 0, dpr, 0, 0);
      fillPaper(ctx, cssW, cssH);
      strokes.forEach((s) => drawStroke(ctx, s));
    };

    const resizeCanvas = () => {
      // Layout size, not getBoundingClientRect: the rect is scaled by the
      // camera zoom, but strokes are stored in the pad's own CSS px.
      if (!canvas.offsetWidth) return;
      cssW = canvas.offsetWidth;
      cssH = canvas.offsetHeight;
      const dpr = window.devicePixelRatio || 1;
      canvas.width = Math.round(cssW * dpr);
      canvas.height = Math.round(cssH * dpr);
      redraw();
    };

    const updateButtons = () => {
      const hasInk = strokes.length > 0;
      undoBtn.disabled = !hasInk;
      clearBtn.disabled = !hasInk;
      sendBtn.disabled = !hasInk;
    };

    const pointFrom = (e) => {
      // The rect is the on-screen (zoom-scaled) box: divide by the camera zoom
      // to get the pad's own CSS px (spec §5.4).
      const rect = canvas.getBoundingClientRect();
      const z = this.camera.z || 1;
      // Pen pressure varies width; mouse/touch report 0.5 (or 0) — use 1x.
      const pressure = e.pointerType === 'pen' && e.pressure > 0 ? 0.4 + e.pressure * 1.2 : 1;
      const width = (erasing ? size * 3 : size) * pressure;
      return [(e.clientX - rect.left) / z, (e.clientY - rect.top) / z, width];
    };

    const endStroke = () => {
      if (!current) return;
      current = null;
      redraw(); // repaint with the stroke's tail closed
    };

    // Driven by the surface arbiter's stroke intents (runIntent), which also
    // applies the 150 ms second-finger rule: a cancel removes the stroke.
    block._sketch = {
      start: (e) => {
        if (!cssW) resizeCanvas();
        current = { color: erasing ? PAPER : color, size, points: [pointFrom(e)] };
        strokes.push(current);
        drawSegment(ctx, current, 0);
        updateButtons();
      },
      move: (e) => {
        if (!current) return;
        // Coalesced events recover the samples the browser merged between
        // frames, so fast strokes stay smooth instead of turning into polygons.
        const events = typeof e.getCoalescedEvents === 'function' ? e.getCoalescedEvents() : [];
        for (const ev of events.length ? events : [e]) {
          current.points.push(pointFrom(ev));
          drawSegment(ctx, current, current.points.length - 1);
        }
      },
      end: endStroke,
      cancel: () => {
        if (!current) return;
        const i = strokes.indexOf(current);
        if (i >= 0) strokes.splice(i, 1);
        current = null;
        redraw();
        updateButtons();
      }
    };

    block.querySelectorAll('.sketch-swatch').forEach((btn) => {
      btn.addEventListener('click', () => {
        color = btn.dataset.color;
        erasing = false;
        eraserBtn.setAttribute('aria-pressed', 'false');
        eraserBtn.classList.remove('active');
        block.querySelectorAll('.sketch-swatch').forEach((b) => {
          b.classList.toggle('active', b === btn);
          b.setAttribute('aria-pressed', String(b === btn));
        });
      });
    });

    block.querySelectorAll('.sketch-size').forEach((btn) => {
      btn.addEventListener('click', () => {
        size = Number(btn.dataset.size);
        block.querySelectorAll('.sketch-size').forEach((b) => {
          b.classList.toggle('active', b === btn);
          b.setAttribute('aria-pressed', String(b === btn));
        });
      });
    });

    eraserBtn.addEventListener('click', () => {
      erasing = !erasing;
      eraserBtn.classList.toggle('active', erasing);
      eraserBtn.setAttribute('aria-pressed', String(erasing));
    });

    const undo = () => {
      if (!strokes.length) return;
      strokes.pop();
      redraw();
      updateButtons();
    };
    undoBtn.addEventListener('click', undo);

    clearBtn.addEventListener('click', () => {
      strokes.length = 0;
      redraw();
      updateButtons();
    });

    const onKeyDown = (e) => {
      if ((e.ctrlKey || e.metaKey) && e.key.toLowerCase() === 'z' && !e.shiftKey) {
        e.preventDefault();
        undo();
      }
    };
    document.addEventListener('keydown', onKeyDown);

    const resizeObserver = new ResizeObserver(() => resizeCanvas());
    resizeObserver.observe(canvas);

    const close = () => {
      document.removeEventListener('keydown', onKeyDown);
      resizeObserver.disconnect();
      block.remove();
    };

    cancelBtn.addEventListener('click', () => {
      if (strokes.length > 2 && !confirm('Discard this sketch?')) return;
      close();
    });

    sendBtn.addEventListener('click', () => {
      if (!strokes.length) return;
      sendBtn.disabled = true;
      // Re-render at a fixed 2x so the sent image is crisp on any screen,
      // regardless of this device's pixel ratio.
      const out = document.createElement('canvas');
      out.width = Math.round(cssW * EXPORT_SCALE);
      out.height = Math.round(cssH * EXPORT_SCALE);
      const octx = out.getContext('2d');
      octx.scale(EXPORT_SCALE, EXPORT_SCALE);
      fillPaper(octx, cssW, cssH);
      strokes.forEach((s) => drawStroke(octx, s));
      out.toBlob((blob) => {
        if (!blob) {
          sendBtn.disabled = false;
          this.showToast('Could not export sketch', 'error');
          return;
        }
        close();
        onSend(blob, pos);
      }, 'image/png');
    });

    // Size the backing store now (getBoundingClientRect forces layout), not on
    // the next frame: a backgrounded tab may not run animation frames.
    resizeCanvas();
  }

  /* ─── Voice Note Playback Block ───────────────────────────────────────── */

  addVoiceNoteCard(item, opts = {}) {
    this.hideEmptyState();
    requestAnimationFrame(() => this.onFileArrived(item.id));

    // If a progress block already exists (from addFileStartCard on the
    // receiving side), reuse it instead of creating a duplicate.
    let block = document.getElementById(`block-${item.id}`);

    if (!block) {
      const pos = sanitizeGeometry(item) || this.getDefaultPosition();
      block = document.createElement('div');
      block.className = 'canvas-block';
      block.id = `block-${item.id}`;
      this.worldEl.appendChild(block);
      this.applyBlockPosition(block, pos);
      this.blocks.set(item.id, { el: block, x: pos.x, y: pos.y });
      block._local = !!opts.local;
      this.onBlockArrived(item.id, !!opts.local);
    }

    block.innerHTML = `
      <div class="block-header">
        <div class="block-drag-handle">
          <span class="drag-icon">⋮⋮</span>
          <span class="block-tag">voice</span>
        </div>
        <div class="block-top-right">
          <span class="block-time">${this.formatTime(item.timestamp)}</span>
        </div>
      </div>
      <div class="audio-player-wrap">
        <audio controls src="${item.blobUrl}"></audio>
      </div>
      <div class="block-actions">
        <button id="dl-voice-${item.id}" class="btn btn-ghost btn-sm">Save</button>
      </div>
    `;

    block.querySelector(`#dl-voice-${item.id}`).addEventListener('click', () => {
      const mime = item.mimeType || '';
      const ext = mime.includes('ogg') ? 'ogg' : (mime.includes('mp4') || mime.includes('aac')) ? 'm4a' : 'webm';
      FileManager.downloadBlob(item.blob, `voice_${item.id}.${ext}`);
      this.showToast('Voice note saved', 'success');
    });

    // The block keeps the position it was created with (the progress card's
    // spot on the receiving side); the arbiter drags the new header as is.

    this.installBlockActions(block, item.id);
  }

  /* ─── Block Actions Menu (`...`) ──────────────────────────────────────── */

  /**
   * Give a persisted block its `...` trigger and menu. The trigger lives in
   * the block header so it moves with the block; only the menu is portaled to
   * <body> (position: fixed) so no canvas/block overflow clips it.
   *
   * Safe to call repeatedly for the same block (e.g. a progress card that is
   * re-rendered as a finished file card): any earlier menu is torn down first.
   */
  installBlockActions(block, blockId) {
    if (!block) return;
    const header = block.querySelector('.block-header');
    if (!header) return;

    this.teardownBlockMenu(blockId);
    header.querySelectorAll('.block-actions-wrap').forEach((el) => el.remove());

    // Top-right cluster: timestamp, then the trigger.
    let topRight = header.querySelector('.block-top-right');
    if (!topRight) {
      topRight = document.createElement('div');
      topRight.className = 'block-top-right';
      header.appendChild(topRight);
    }
    const headerTime = header.querySelector(':scope > .block-time');
    if (headerTime) topRight.prepend(headerTime);
    const time = topRight.querySelector('.block-time');

    const menuBtn = document.createElement('button');
    menuBtn.type = 'button';
    menuBtn.className = 'block-actions-trigger';
    menuBtn.setAttribute('aria-label', 'Block actions');
    menuBtn.setAttribute('aria-expanded', 'false');
    menuBtn.textContent = '⋯';

    const menu = document.createElement('div');
    menu.className = 'block-actions-menu';
    menu.setAttribute('role', 'menu');
    // File and voice blocks carry no text to copy or edit.
    const canEdit = !!block.querySelector('.block-content, .block-link');
    menu.innerHTML = [
      canEdit ? '<button type="button" role="menuitem" data-action="copy">Copy</button>' : '',
      canEdit ? '<button type="button" role="menuitem" data-action="edit">Edit</button>' : '',
      '<button type="button" role="menuitem" data-action="delete" class="danger">Delete</button>'
    ].join('');

    const wrapper = document.createElement('div');
    wrapper.className = 'block-actions-wrap';
    wrapper.appendChild(menuBtn);
    if (time) time.after(wrapper); else topRight.appendChild(wrapper);

    document.body.appendChild(menu);
    menu.dataset.blockId = blockId;

    let open = false;
    let followFrame = 0;
    let idleFrames = 0;
    let lastX = null;
    let lastY = null;

    const positionMenu = () => {
      if (!open) return;
      const triggerRect = menuBtn.getBoundingClientRect();
      const vpW = window.visualViewport?.width || window.innerWidth;
      const vpH = window.visualViewport?.height || window.innerHeight;
      const pad = 8;
      const gap = 6;
      const mRect = menu.getBoundingClientRect();
      const below = vpH - triggerRect.bottom - pad;
      const above = triggerRect.top - pad;
      const upward = below < mRect.height + gap && above > below;
      const left = Math.max(pad, Math.min(triggerRect.right - mRect.width, vpW - mRect.width - pad));
      let top = upward ? triggerRect.top - mRect.height - gap : triggerRect.bottom + gap;
      top = Math.max(pad, Math.min(top, vpH - mRect.height - pad));
      menu.style.left = `${Math.round(left)}px`;
      menu.style.top = `${Math.round(top)}px`;
      menu.classList.toggle('open-upward', upward);
    };

    // A drag moves the block without scroll/resize events, so while open the
    // menu follows the trigger each frame, stopping after ~30 idle frames.
    const follow = () => {
      if (!open) { followFrame = 0; return; }
      const r = menuBtn.getBoundingClientRect();
      if (r.left !== lastX || r.top !== lastY) {
        idleFrames = 0;
        lastX = r.left;
        lastY = r.top;
      } else {
        idleFrames++;
      }
      if (idleFrames > 30) { followFrame = 0; return; }
      positionMenu();
      followFrame = requestAnimationFrame(follow);
    };
    const startFollowing = () => { if (!followFrame) followFrame = requestAnimationFrame(follow); };
    const stopFollowing = () => { if (followFrame) { cancelAnimationFrame(followFrame); followFrame = 0; } };
    const wake = () => { positionMenu(); startFollowing(); };

    const close = () => {
      if (!open) return;
      open = false;
      stopFollowing();
      menu.classList.remove('visible', 'open-upward');
      menuBtn.setAttribute('aria-expanded', 'false');
      window.removeEventListener('resize', wake);
      window.removeEventListener('scroll', wake, true);
      window.visualViewport?.removeEventListener('resize', wake);
      window.visualViewport?.removeEventListener('scroll', wake);
    };

    const openMenu = () => {
      if (open) return;
      // Close any other open menu: a trigger's stopPropagation keeps the
      // global outside-click dismissal from reaching it.
      document.querySelectorAll('.block-actions-menu.visible').forEach((other) => {
        if (other !== menu) other._noteLopettukoClose?.();
      });
      open = true;
      menu.classList.add('visible');
      menuBtn.setAttribute('aria-expanded', 'true');
      positionMenu();
      startFollowing();
      window.addEventListener('resize', wake);
      window.addEventListener('scroll', wake, true);
      window.visualViewport?.addEventListener('resize', wake);
      window.visualViewport?.addEventListener('scroll', wake);
    };

    // pointerdown must NOT preventDefault: that suppresses the synthetic click
    // on Android Chrome and makes the trigger untappable. The header drag
    // handler already ignores button targets.
    menuBtn.addEventListener('pointerdown', (e) => {
      if (e.pointerType === 'mouse' && e.button !== 0) return;
      e.stopPropagation();
    });
    menuBtn.addEventListener('click', (e) => {
      e.stopPropagation();
      if (open) close(); else openMenu();
    });

    menu.addEventListener('click', async (e) => {
      const action = e.target.closest('[data-action]')?.dataset.action;
      if (!action) return;
      e.stopPropagation();
      close();
      // block._content tracks edits, so Copy always copies the current text.
      if (action === 'copy') await this.copyContent(block._content ?? '');
      if (action === 'edit') this.enterEditMode(block, blockId);
      if (action === 'delete') {
        if (!window.confirm('Delete this block?')) return;
        this.removeBlock(blockId);
        if (this.onBlockDeleteCallback) this.onBlockDeleteCallback(blockId);
        this.showToast('Block deleted', 'info');
      }
    });

    menu._noteLopettukoTrigger = menuBtn;
    menu._noteLopettukoClose = close;
  }

  teardownBlockMenu(blockId) {
    if (!blockId) return;
    document.querySelectorAll(`.block-actions-menu[data-block-id="${blockId}"]`).forEach((m) => {
      m._noteLopettukoClose?.();
      m.remove();
    });
  }

  // Close any open block menu when the user taps or clicks outside it.
  setupBlockMenuDismissal() {
    document.addEventListener('pointerdown', (e) => {
      document.querySelectorAll('.block-actions-menu.visible').forEach((menu) => {
        const trigger = menu._noteLopettukoTrigger;
        if (!trigger) return;
        if (!menu.contains(e.target) && !trigger.contains(e.target)) menu._noteLopettukoClose?.();
      });
    });
  }

  /** Remove a block (local or remote delete) and its portaled menu. */
  removeBlock(blockId) {
    this.teardownBlockMenu(blockId);
    document.getElementById(`block-${blockId}`)?.remove();
    this.blocks.delete(blockId);
    this.renderEdgeChips();
    // The empty state lives outside #world, pinned to the viewport.
    if (this.blocks.size === 0 && this.emptyStateEl) this.emptyStateEl.classList.remove('hidden');
  }

  /* ─── Clear Canvas ────────────────────────────────────────────────────── */

  clearCanvas() {
    document.querySelectorAll('.block-actions-menu').forEach((m) => {
      m._noteLopettukoClose?.();
      m.remove();
    });
    this.blocks.clear();
    this.dragOp = null;
    this.resizeOp = null;
    this.sketchPad = null;
    this.setGestureActive(false);
    // Back to the empty framing; the next restore burst may auto-fit again (Q21).
    this.cancelCameraAnim();
    clearTimeout(this.restoreTimer);
    this.restoring = false;
    this.restoredCount = 0;
    this.restoreFiles.clear();
    this.autoFitDone = false;
    this.cameraTouched = false;
    this.peerEvents = [];
    this.camera = homeCamera();
    this.applyCamera();
    if (this.worldEl) this.worldEl.innerHTML = '';
    if (this.emptyStateEl) this.emptyStateEl.classList.remove('hidden');
    this.showToast('Canvas wiped', 'info');
  }
}
