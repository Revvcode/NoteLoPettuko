/**
 * NoteLoPettuko — UI Manager (Phase 2)
 * Freeform percentage-positioned canvas blocks, drag-and-drop repositioning, floating FAB, pairing overlay, and toast notifications.
 */
import { escapeHtml, safeHttpUrl, safeYouTubeId } from './safeHtml.js';
import { FileManager } from './fileManager.js';
import '../css/block-actions.css';

// Percentage coordinates are tied to the stable canvas viewport height, never
// the content-dependent scrollHeight, so a stored % means the same thing on
// both devices however much content each canvas holds.
const logicalHeight = (ui) => ui.canvasEl?.clientHeight || window.innerHeight || 1;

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

// ── Collision-aware auto-separation ───────────────────────────────────────────
// A dropped/synced block is nudged only when more than ~40% of it is covered by
// an existing block. Below that it stays exactly where placed — no grid, no
// snapping. The nudge searches outward in rings for the nearest clear spot.
const COLLISION_OVERLAP_THRESHOLD = 0.4;  // fraction of block covered → nudge
const COLLISION_SEARCH_RINGS = 16;        // max outward rings before giving up
const COLLISION_CANVAS_MARGIN = 8;        // px clearance kept from canvas edge

// ── Text-block resize handle ───────────────────────────────────────────────────
// Resized dimensions are stored as % of the canvas (like position) so a card
// keeps its proportions on mismatched screens. A block that grows in place can
// bury a neighbour, so resize also runs the collision-resolution check.
const RESIZE_MIN_WIDTH = 180;          // px floor so cards stay usable
const RESIZE_MIN_HEIGHT = 72;
const RESIZE_MAX_WIDTH_RATIO = 0.92;    // ceilings as a fraction of canvas size
const RESIZE_MAX_HEIGHT_RATIO = 0.85;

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

    // Registry of active canvas blocks: blockId -> { el, xPct, yPct }
    this.blocks = new Map();
    this.onPositionChangeCallback = null;
    this.onLivePositionChangeCallback = null;
    this.onContentChangeCallback = null;
    this.onBlockDeleteCallback = null;

    // "Almost there…" guard timer (set during 'connecting', cleared on resolved)
    this.connectingTimer = null;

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
  applyLivePosition(blockId, xPct, yPct) {
    const stored = this.blocks.get(blockId);
    if (!stored || !stored.el || !Number.isFinite(xPct) || !Number.isFinite(yPct)) return;
    const el = stored.el;
    el.classList.add('remote-dragging');
    this.applyBlockPosition(el, xPct, yPct);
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
    // Also hide any sub-page frame
    document.querySelectorAll('.page-frame').forEach(function(el) { el.classList.add('hidden'); });
  }

  showApp() {
    if (this.landingEl) this.landingEl.classList.add('hidden');
    if (this.appEl) this.appEl.classList.remove('hidden');
    // Hide any sub-page frame
    document.querySelectorAll('.page-frame').forEach(function(el) { el.classList.add('hidden'); });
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

  /* ─── Freeform Positioning & Collision Cascade ───────────────────────── */

  getDefaultPosition() {
    const canvasRect = this.canvasEl.getBoundingClientRect();
    const canvasWidth = canvasRect.width || window.innerWidth || 1;
    const canvasHeight = logicalHeight(this);
    const blockWidthPx = Math.min(320, canvasWidth * 0.85);
    const blockHeightPx = 140;
    const targetLeftPx = (canvasWidth - blockWidthPx) / 2;
    const targetTopPx = this.canvasEl.scrollTop + 60;
    const xPct = (targetLeftPx / canvasWidth) * 100;
    const yPct = (targetTopPx / canvasHeight) * 100;
    const others = this.collectOtherRects(null);
    let pos = { xPct: parseFloat(xPct.toFixed(1)), yPct: parseFloat(yPct.toFixed(1)) };
    if (others.length) {
      const probe = this.rectFromPos(xPct, yPct, blockWidthPx, blockHeightPx);
      if (this.anyOverlap(probe, others)) {
        const clearRect = this.clearRectFromSearch(probe, others);
        if (clearRect) pos = this.rectToPos(clearRect);
      }
    }
    const maxXPct = Math.max(0, ((canvasWidth - blockWidthPx) / canvasWidth) * 100);
    pos.xPct = Math.min(Math.max(2, pos.xPct), maxXPct);
    pos.yPct = Math.max(2, pos.yPct);
    return pos;
  }

  /**
   * Place a block from % coordinates. Converted to px at the moment of
   * applying: CSS percentage `top` would resolve against the canvas's current
   * height, which changes as this method itself grows the canvas.
   */
  applyBlockPosition(blockEl, xPct, yPct, wPct, hPct) {
    const canvasWidth = this.canvasEl.clientWidth || window.innerWidth || 1;
    const canvasHeight = logicalHeight(this);
    const blockWidthPx = blockEl.offsetWidth || 320;
    const maxXPct = Math.max(0, ((canvasWidth - blockWidthPx) / canvasWidth) * 100);

    const clampedXPct = Math.min(Math.max(0, xPct), maxXPct);
    const clampedYPct = Math.max(0, yPct);

    blockEl.style.left = `${(clampedXPct / 100) * canvasWidth}px`;
    blockEl.style.top = `${(clampedYPct / 100) * canvasHeight}px`;

    // Optional resized dimensions — carried as % of canvas, converted back to
    // px here, so a resized card keeps its proportions on the paired device.
    if (wPct !== undefined && hPct !== undefined) {
      blockEl.style.width = `${(wPct / 100) * canvasWidth}px`;
      blockEl.style.height = `${(hPct / 100) * canvasHeight}px`;
      blockEl.classList.add('resized'); // clip content to the fixed box
    }

    // Grow the canvas when a block extends beyond the fold.
    const blockTopPx = (clampedYPct / 100) * canvasHeight;
    const blockHeightPx = blockEl.offsetHeight || 200;
    if (blockTopPx + blockHeightPx + 32 > this.canvasEl.scrollHeight) {
      this.canvasEl.style.minHeight = `${blockTopPx + blockHeightPx + 300}px`;
    }
  }

  /* ─── Collision Detection (pixel-space, rendered sizes) ────────────────── */

  /**
   * True when two rects overlap by more than the nudge threshold. The ratio is
   * intersection ÷ area of the smaller rect, so either block hiding the other
   * trips the check regardless of which one was moved.
   */
  overlapsSignificantly(a, b) {
    const interW = Math.max(0, Math.min(a.right, b.right) - Math.max(a.left, b.left));
    const interH = Math.max(0, Math.min(a.bottom, b.bottom) - Math.max(a.top, b.top));
    if (!interW || !interH) return false;
    const inter = interW * interH;
    const minArea = Math.min(a.width * a.height, b.width * b.height);
    if (minArea <= 0) return false;
    return inter / minArea > COLLISION_OVERLAP_THRESHOLD;
  }

  anyOverlap(rect, others) {
    for (const o of others) {
      if (this.overlapsSignificantly(rect, o)) return true;
    }
    return false;
  }

  /** Rendered rects of every block except `excludeId` (viewport px). */
  collectOtherRects(excludeId = null) {
    const rects = [];
    for (const [id, b] of this.blocks.entries()) {
      if (id === excludeId || !b || !b.el) continue;
      const r = b.el.getBoundingClientRect();
      if (r.width <= 0 || r.height <= 0) continue; // not laid out yet
      rects.push(r);
    }
    return rects;
  }

  /**
   * Map a % position to the viewport rect a block of that size would occupy.
   * Inverts the px→% math used in drag drop / onEnd so search coordinates line
   * up with what applyBlockPosition will actually render.
   */
  rectFromPos(xPct, yPct, width, height) {
    const canvasRect = this.canvasEl.getBoundingClientRect();
    const canvasWidth = this.canvasEl.clientWidth || window.innerWidth || 1;
    const canvasHeight = logicalHeight(this);
    const left = canvasRect.left + (xPct / 100) * canvasWidth;
    const top = canvasRect.top + (yPct / 100) * canvasHeight - this.canvasEl.scrollTop;
    return { left, top, right: left + width, bottom: top + height, width, height };
  }

  /**
   * Map a viewport rect back to canvas % coords (same inversion as onEnd).
   */
  rectToPos(rect) {
    const canvasRect = this.canvasEl.getBoundingClientRect();
    const canvasWidth = this.canvasEl.clientWidth || window.innerWidth || 1;
    const canvasHeight = logicalHeight(this);
    const leftPx = rect.left - canvasRect.left;
    const topPx = rect.top - canvasRect.top + this.canvasEl.scrollTop;
    let xPct = parseFloat(((leftPx / canvasWidth) * 100).toFixed(1));
    const maxXPct = Math.max(0, ((canvasWidth - rect.width) / canvasWidth) * 100);
    xPct = Math.min(Math.max(0, xPct), maxXPct);
    const yPct = Math.max(0, parseFloat(((topPx / canvasHeight) * 100).toFixed(1)));
    return { xPct, yPct };
  }

  /**
   * Search outward from `rect` in expanding rings (cardinal + diagonal) for the
   * nearest spot that doesn't significantly overlap any `others` rect, clamped
   * inside the visible canvas. Returns the nudged viewport rect, or null if no
   * clear space exists within the search radius. Nearest is decided by true
   * Euclidean distance so off-axis candidates don't unfairly win.
   */
  clearRectFromSearch(rect, others) {
    const stepX = Math.max(14, Math.round(rect.width * 0.5));
    const stepY = Math.max(14, Math.round(rect.height * 0.45));
    const dirs = [
      [0, 1],  [1, 0],  [-1, 0], [0, -1],
      [1, 1],  [1, -1], [-1, 1], [-1, -1]
    ];

    const candidates = [];
    for (let ring = 1; ring <= COLLISION_SEARCH_RINGS; ring++) {
      for (const [dx, dy] of dirs) {
        const left = rect.left + dx * stepX * ring;
        const top = rect.top + dy * stepY * ring;
        candidates.push({
          left,
          top,
          width: rect.width,
          height: rect.height,
          dist: Math.round(Math.hypot(dx * stepX * ring, dy * stepY * ring))
        });
      }
    }
    candidates.sort((p, q) => p.dist - q.dist);

    const canvasRect = this.canvasEl.getBoundingClientRect();
    const maxLeft = canvasRect.left + this.canvasEl.clientWidth - rect.width - COLLISION_CANVAS_MARGIN;
    const minLeft = canvasRect.left + COLLISION_CANVAS_MARGIN;

    for (const c of candidates) {
      c.left = Math.min(Math.max(c.left, minLeft), Math.max(minLeft, maxLeft));
      if (c.top < canvasRect.top + COLLISION_CANVAS_MARGIN) {
        c.top = canvasRect.top + COLLISION_CANVAS_MARGIN;
      }
      c.right = c.left + c.width;
      c.bottom = c.top + c.height;
      if (!this.anyOverlap(c, others)) return c;
    }
    return null;
  }

  /**
   * If `blockEl` currently overlaps an existing block by >40%, return the
   * nearest clear { xPct, yPct }. Returns null when the block is in the clear.
   */
  resolveCollisionForElement(blockEl, excludeId) {
    const others = this.collectOtherRects(excludeId);
    if (!others.length) return null;

    const rect = blockEl.getBoundingClientRect();
    if (!this.anyOverlap(rect, others)) return null;

    const clearRect = this.clearRectFromSearch(rect, others);
    if (!clearRect) return null;
    return this.rectToPos(clearRect);
  }

  setupDrag(blockEl, blockId) {
    const dragHeader = blockEl.querySelector('.block-header');
    if (!dragHeader) return;
    let isDragging = false;
    let startX = 0;
    let startY = 0;
    let initialLeftPx = 0;
    let initialTopPx = 0;
    let lastLiveSentAt = 0;

    const onStart = (clientX, clientY) => {
      isDragging = true;
      blockEl.classList.add('dragging');
      const canvasRect = this.canvasEl.getBoundingClientRect();
      const blockRect = blockEl.getBoundingClientRect();
      startX = clientX;
      startY = clientY;
      initialLeftPx = blockRect.left - canvasRect.left;
      initialTopPx = blockRect.top - canvasRect.top + this.canvasEl.scrollTop;
    };

    const onMove = (clientX, clientY) => {
      if (!isDragging) return;
      const canvasWidth = this.canvasEl.clientWidth || window.innerWidth || 1;
      const canvasHeight = logicalHeight(this);
      // Rendered as px during the drag, consistent with applyBlockPosition.
      const leftPx = Math.max(0, Math.min(initialLeftPx + clientX - startX, canvasWidth - blockEl.offsetWidth));
      const topPx = Math.max(0, initialTopPx + clientY - startY);
      blockEl.style.left = `${leftPx}px`;
      blockEl.style.top = `${topPx}px`;

      // Stream the in-progress position to the peer, at most ~30 times a second.
      const now = performance.now();
      if (this.onLivePositionChangeCallback && now - lastLiveSentAt >= LIVE_SYNC_INTERVAL_MS) {
        lastLiveSentAt = now;
        this.onLivePositionChangeCallback(
          blockId,
          parseFloat(((leftPx / canvasWidth) * 100).toFixed(2)),
          parseFloat(((topPx / canvasHeight) * 100).toFixed(2))
        );
      }
    };

    const onEnd = () => {
      if (!isDragging) return;
      isDragging = false;
      blockEl.classList.remove('dragging');
      const canvasWidth = this.canvasEl.clientWidth || window.innerWidth || 1;
      const canvasHeight = logicalHeight(this);
      const blockRect = blockEl.getBoundingClientRect();
      const canvasRect = this.canvasEl.getBoundingClientRect();
      const leftPx = blockRect.left - canvasRect.left;
      const topPx = blockRect.top - canvasRect.top + this.canvasEl.scrollTop;
      let xPct = parseFloat(((leftPx / canvasWidth) * 100).toFixed(1));
      let yPct = parseFloat(((topPx / canvasHeight) * 100).toFixed(1));
      // Collision-aware: a drop that buries this block under another nudges it
      // to the nearest clear space instead of leaving it hidden.
      const resolved = this.resolveCollisionForElement(blockEl, blockId);
      if (resolved) {
        xPct = resolved.xPct;
        yPct = resolved.yPct;
        this.applyBlockPosition(blockEl, xPct, yPct);
      }
      const stored = this.blocks.get(blockId);
      if (stored) {
        stored.xPct = xPct;
        stored.yPct = yPct;
        // A deliberate drag redefines the block's home (desktop) spot.
        stored.homeXPct = xPct;
        stored.homeYPct = yPct;
      }
      // Sync the final (possibly nudged) position. Carry the stored dimensions
      // so a drag also re-syncs a resize the peer might have missed.
      if (this.onPositionChangeCallback) {
        this.onPositionChangeCallback(blockId, xPct, yPct, stored && stored.wPct, stored && stored.hPct);
      }
    };

    const isControl = (target) => target.closest('button') || target.closest('a') || target.closest('input');

    dragHeader.addEventListener('mousedown', (e) => {
      if (isControl(e.target)) return;
      e.preventDefault();
      onStart(e.clientX, e.clientY);
      const handleMouseMove = (me) => onMove(me.clientX, me.clientY);
      const handleMouseUp = () => {
        onEnd();
        window.removeEventListener('mousemove', handleMouseMove);
        window.removeEventListener('mouseup', handleMouseUp);
      };
      window.addEventListener('mousemove', handleMouseMove);
      window.addEventListener('mouseup', handleMouseUp);
    });

    dragHeader.addEventListener('touchstart', (e) => {
      if (isControl(e.target)) return;
      if (e.touches.length !== 1) return;
      e.preventDefault();
      e.stopPropagation();
      const touch = e.touches[0];
      onStart(touch.clientX, touch.clientY);
      const handleTouchMove = (te) => {
        if (te.touches.length !== 1) return;
        te.preventDefault();
        onMove(te.touches[0].clientX, te.touches[0].clientY);
      };
      const handleTouchEnd = () => {
        onEnd();
        window.removeEventListener('touchmove', handleTouchMove);
        window.removeEventListener('touchend', handleTouchEnd);
        window.removeEventListener('touchcancel', handleTouchEnd);
      };
      window.addEventListener('touchmove', handleTouchMove, { passive: false });
      window.addEventListener('touchend', handleTouchEnd);
      window.addEventListener('touchcancel', handleTouchEnd);
    }, { passive: false });
  }

  /* ─── Resize (text blocks) ─────────────────────────────────────────────── */

  /**
   * Bottom-right resize handle for text blocks. Pointer-dragging the handle
   * sets an explicit width/height on the block (clamped to sensible min/max);
   * on release the final %-of-canvas dimensions are stored and synced, and the
   * block re-runs collision resolution in case growing buried a neighbour.
   */
  setupResize(blockEl, blockId) {
    const handle = blockEl.querySelector('.block-resize');
    if (!handle) return;

    let active = false;
    let startX = 0;
    let startY = 0;
    let startW = 0;
    let startH = 0;
    let moved = false;

    const onStart = (clientX, clientY) => {
      active = true;
      moved = false;
      startX = clientX;
      startY = clientY;
      startW = blockEl.offsetWidth;
      startH = blockEl.offsetHeight;
      blockEl.classList.add('resized');            // clip content to the box
      blockEl.style.width = `${startW}px`;         // freeze to px so growth
      blockEl.style.height = `${startH}px`;        // doesn't reflow the block
    };

    const doResize = (clientX, clientY) => {
      if (!active) return;
      const canvasRect = this.canvasEl.getBoundingClientRect();
      const maxW = Math.max(RESIZE_MIN_WIDTH, canvasRect.width * RESIZE_MAX_WIDTH_RATIO);
      const maxH = Math.max(RESIZE_MIN_HEIGHT, canvasRect.height * RESIZE_MAX_HEIGHT_RATIO);
      const w = Math.min(maxW, Math.max(RESIZE_MIN_WIDTH, startW + (clientX - startX)));
      const h = Math.min(maxH, Math.max(RESIZE_MIN_HEIGHT, startH + (clientY - startY)));
      blockEl.style.width = `${w}px`;
      blockEl.style.height = `${h}px`;
      moved = true;
    };

    const onEnd = () => {
      if (!active) return;
      active = false;
      window.removeEventListener('mousemove', onMouseMove);
      window.removeEventListener('mouseup', onMouseUp);
      window.removeEventListener('touchmove', onTouchMove);
      window.removeEventListener('touchend', onTouchEnd);
      window.removeEventListener('touchcancel', onTouchCancel);
      if (moved) this.finalizeResize(blockEl, blockId);
    };

    // Hoisted so the shared onEnd can unbind them.
    const onMouseMove = (e) => doResize(e.clientX, e.clientY);
    const onMouseUp = () => onEnd();
    const onTouchMove = (te) => {
      if (te.touches.length === 1) doResize(te.touches[0].clientX, te.touches[0].clientY);
    };
    const onTouchEnd = () => onEnd();
    const onTouchCancel = () => {
      active = false;
    };

    handle.addEventListener('mousedown', (e) => {
      if (e.target.closest('button') || e.target.closest('a')) return;
      e.preventDefault();
      e.stopPropagation();
      onStart(e.clientX, e.clientY);
      window.addEventListener('mousemove', onMouseMove);
      window.addEventListener('mouseup', onMouseUp);
    });

    // touch-action: none (CSS) suppresses scroll/gesture during a resize drag.
    handle.addEventListener('touchstart', (e) => {
      if (e.touches.length !== 1) return;
      e.stopPropagation();
      onStart(e.touches[0].clientX, e.touches[0].clientY);
      window.addEventListener('touchmove', onTouchMove, { passive: true });
      window.addEventListener('touchend', onTouchEnd);
      window.addEventListener('touchcancel', onTouchCancel);
    }, { passive: true });
  }

  /**
   * Store the block's final %-of-canvas dimensions, re-run collision resolution
   * (growing in place can newly overlap a neighbour), then sync both position
   * and dimensions to the paired device.
   */
  finalizeResize(blockEl, blockId) {
    const canvasWidth = this.canvasEl.clientWidth || window.innerWidth;
    // Stable viewport height (like width's clientWidth), not content height, so
    // the sent hPct maps to the same absolute size on the paired device.
    const canvasHeight = this.canvasEl.clientHeight || window.innerHeight;
    const wPct = parseFloat(((blockEl.offsetWidth / canvasWidth) * 100).toFixed(2));
    const hPct = parseFloat(((blockEl.offsetHeight / canvasHeight) * 100).toFixed(2));

    const stored = this.blocks.get(blockId);
    let xPct;
    let yPct;
    if (stored) {
      const resolved = this.resolveCollisionForElement(blockEl, blockId);
      if (resolved) {
        xPct = resolved.xPct;
        yPct = resolved.yPct;
      } else {
        xPct = stored.xPct;
        yPct = stored.yPct;
      }
      // Refresh the canvas-height bookkeeping (idempotent when not nudged).
      this.applyBlockPosition(blockEl, xPct, yPct, wPct, hPct);
      stored.wPct = wPct;
      stored.hPct = hPct;
      stored.xPct = xPct;
      stored.yPct = yPct;
      stored.homeXPct = xPct;
      stored.homeYPct = yPct;
    }

    if (this.onPositionChangeCallback) {
      this.onPositionChangeCallback(blockId, xPct, yPct, wPct, hPct);
    }
  }

  /**
   * Apply a synced position (and optional resized dimensions) from the paired
   * device. On the smaller/mismatched canvas the incoming spot can overlap an
   * existing local block, so nudge it to the nearest clear space for local
   * display. We deliberately do NOT echo the nudged position back — the peer
   * applies its own separation on its side, and echoing would chase an endless
   * ping-pong.
   */
  updateBlockPosition(blockId, xPct, yPct, wPct, hPct) {
    const stored = this.blocks.get(blockId);
    if (stored && stored.el) {
      // Remember the sender's coordinates as the block's home spot. The local
      // collision nudge below only changes how it is displayed on this screen,
      // so a later re-sync (refresh/reconnect) still hands back the original.
      stored.homeXPct = xPct;
      stored.homeYPct = yPct;
      this.applyBlockPosition(stored.el, xPct, yPct, wPct, hPct);

      const resolved = this.resolveCollisionForElement(stored.el, blockId);
      if (resolved) {
        xPct = resolved.xPct;
        yPct = resolved.yPct;
        this.applyBlockPosition(stored.el, xPct, yPct, wPct, hPct);
      }

      stored.xPct = xPct;
      stored.yPct = yPct;
      if (wPct !== undefined) {
        stored.wPct = wPct;
        stored.hPct = hPct;
      }
    }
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
      <textarea class="input-textarea" placeholder="Type or paste here..." autofocus></textarea>
      <div class="block-actions">
        <span class="text-input-hint mono">Ctrl+Enter to send</span>
        <button class="btn btn-primary btn-sm send-text-action">Send</button>
      </div>
    `;

    this.canvasEl.appendChild(block);
    this.applyBlockPosition(block, pos.xPct, pos.yPct);

    const textarea = block.querySelector('.input-textarea');
    const sendBtn = block.querySelector('.send-text-action');

    requestAnimationFrame(() => textarea.focus());

    const handleSend = () => {
      const content = textarea.value.trim();
      if (!content) return;
      block.remove();
      onSend(content, pos.xPct, pos.yPct);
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

  addTextCard(item) {
    // Idempotent: a block that already exists (e.g. re-sent during reconnect
    // sync) is updated in place rather than duplicated.
    if (this.blocks.has(item.id)) {
      if (typeof item.content === 'string') this.applyContentUpdate(item.id, item.content);
      if (item.xPct !== undefined && item.yPct !== undefined) {
        this.updateBlockPosition(item.id, item.xPct, item.yPct, item.wPct, item.hPct);
      }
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

    const pos = {
      xPct: item.xPct !== undefined ? item.xPct : this.getDefaultPosition().xPct,
      yPct: item.yPct !== undefined ? item.yPct : this.getDefaultPosition().yPct,
      wPct: item.wPct,   // resized dimensions may arrive from the paired device
      hPct: item.hPct
    };

    this.canvasEl.appendChild(block);
    this.applyBlockPosition(block, pos.xPct, pos.yPct, pos.wPct, pos.hPct);
    this.blocks.set(item.id, { el: block, xPct: pos.xPct, yPct: pos.yPct, wPct: pos.wPct, hPct: pos.hPct, homeXPct: pos.xPct, homeYPct: pos.yPct });
    this.setupDrag(block, item.id);
    this.setupResize(block, item.id);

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

    textarea.focus();

    // Scroll only if the block is not already fully visible, so editing a
    // block the user is looking at never jumps the page.
    requestAnimationFrame(() => {
      const r = block.getBoundingClientRect();
      const vh = window.innerHeight || document.documentElement.clientHeight;
      const vw = window.innerWidth || document.documentElement.clientWidth;
      const fullyVisible = r.top >= 0 && r.left >= 0 && r.bottom <= vh && r.right <= vw;
      if (!fullyVisible) block.scrollIntoView({ behavior: 'smooth', block: 'center', inline: 'nearest' });
    });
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
    const runCollisionRecheck = () => {
      const stored = this.blocks.get(blockId);
      if (!stored) return;
      const resolved = this.resolveCollisionForElement(block, blockId);
      if (resolved) {
        stored.xPct = resolved.xPct;
        stored.yPct = resolved.yPct;
        this.applyBlockPosition(block, resolved.xPct, resolved.yPct, stored.wPct, stored.hPct);
        if (this.onPositionChangeCallback) {
          // Sync the block's home spot, not this screen's nudged display spot.
          this.onPositionChangeCallback(blockId, stored.homeXPct ?? resolved.xPct, stored.homeYPct ?? resolved.yPct, stored.wPct, stored.hPct);
        }
      }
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

    const pos = {
      xPct: item.xPct !== undefined ? item.xPct : this.getDefaultPosition().xPct,
      yPct: item.yPct !== undefined ? item.yPct : this.getDefaultPosition().yPct
    };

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

    this.canvasEl.appendChild(block);
    this.applyBlockPosition(block, pos.xPct, pos.yPct);
    this.blocks.set(item.id, { el: block, xPct: pos.xPct, yPct: pos.yPct, homeXPct: pos.xPct, homeYPct: pos.yPct });
    this.setupDrag(block, item.id);
  }

  updateFileProgress(fileId, percent) {
    const fillEl = document.getElementById(`progress-${fileId}`);
    const textEl = document.getElementById(`progress-text-${fileId}`);
    if (fillEl) fillEl.style.width = `${percent}%`;
    if (textEl) textEl.textContent = `${percent}%`;
  }

  addFileCompleteCard(item) {
    let block = document.getElementById(`block-${item.id}`);
    const pos = {
      xPct: item.xPct !== undefined ? item.xPct : this.getDefaultPosition().xPct,
      yPct: item.yPct !== undefined ? item.yPct : this.getDefaultPosition().yPct
    };

    if (!block) {
      this.hideEmptyState();
      block = document.createElement('div');
      block.className = 'canvas-block';
      block.id = `block-${item.id}`;
      this.canvasEl.appendChild(block);
      this.applyBlockPosition(block, pos.xPct, pos.yPct);
      this.blocks.set(item.id, { el: block, xPct: pos.xPct, yPct: pos.yPct, homeXPct: pos.xPct, homeYPct: pos.yPct });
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

    // innerHTML (re)assignment swapped in a fresh .block-header, destroying any
    // drag listeners attached to the previous render (progress → complete) and
    // leaving a brand-new block with no header wired at all. Attach drag exactly
    // once per rendered header — never twice on the same element.
    const headerEl = block.querySelector('.block-header');
    if (headerEl && block._dragHeader !== headerEl) {
      this.setupDrag(block, item.id);
      block._dragHeader = headerEl;
    }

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

    this.canvasEl.appendChild(block);
    this.applyBlockPosition(block, pos.xPct, pos.yPct);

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
      onSendVoice(pendingAudio, pos.xPct, pos.yPct);
    });

    cancelBtn.addEventListener('click', () => {
      if (recorder.isRecording) recorder.stop();
      block.remove();
    });
  }

  /* ─── Sketch (Freehand Drawing) Block ─────────────────────────────────── */

  /**
   * A lightweight sketch pad: draw → Send. The result is exported as a PNG and
   * handed to onSend(blob, xPct, yPct), which sends it like any image file, so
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
    const pos = this.getDefaultPosition();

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

    this.canvasEl.appendChild(block);
    this.applyBlockPosition(block, pos.xPct, pos.yPct);
    // Bring the new sketch card on screen so blocks above it can't leave it
    // stranded off-screen (the canvas grows to fit it first).
    requestAnimationFrame(() => {
      block.scrollIntoView({ block: 'nearest', inline: 'nearest', behavior: 'smooth' });
    });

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
      const rect = canvas.getBoundingClientRect();
      if (!rect.width) return;
      cssW = rect.width;
      cssH = rect.height;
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
      const rect = canvas.getBoundingClientRect();
      // Pen pressure varies width; mouse/touch report 0.5 (or 0) — use 1x.
      const pressure = e.pointerType === 'pen' && e.pressure > 0 ? 0.4 + e.pressure * 1.2 : 1;
      const width = (erasing ? size * 3 : size) * pressure;
      return [e.clientX - rect.left, e.clientY - rect.top, width];
    };

    canvas.addEventListener('pointerdown', (e) => {
      if (e.button !== 0 && e.pointerType === 'mouse') return;
      e.preventDefault();
      if (!cssW) resizeCanvas();
      canvas.setPointerCapture(e.pointerId);
      current = { color: erasing ? PAPER : color, size, points: [pointFrom(e)] };
      strokes.push(current);
      drawSegment(ctx, current, 0);
      updateButtons();
    });

    canvas.addEventListener('pointermove', (e) => {
      if (!current) return;
      e.preventDefault();
      // Coalesced events recover the samples the browser merged between
      // frames, so fast strokes stay smooth instead of turning into polygons.
      const events = typeof e.getCoalescedEvents === 'function' ? e.getCoalescedEvents() : [];
      for (const ev of events.length ? events : [e]) {
        current.points.push(pointFrom(ev));
        drawSegment(ctx, current, current.points.length - 1);
      }
    });

    const endStroke = () => {
      if (!current) return;
      current = null;
      redraw(); // repaint with the stroke's tail closed
    };
    canvas.addEventListener('pointerup', endStroke);
    canvas.addEventListener('pointercancel', endStroke);
    canvas.addEventListener('lostpointercapture', endStroke);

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
        onSend(blob, pos.xPct, pos.yPct);
      }, 'image/png');
    });

    // Size the backing store now (getBoundingClientRect forces layout), not on
    // the next frame: a backgrounded tab may not run animation frames.
    resizeCanvas();
  }

  /* ─── Voice Note Playback Block ───────────────────────────────────────── */

  addVoiceNoteCard(item) {
    this.hideEmptyState();

    // If a progress block already exists (from addFileStartCard on the
    // receiving side), reuse it instead of creating a duplicate.
    let block = document.getElementById(`block-${item.id}`);
    const pos = {
      xPct: item.xPct !== undefined ? item.xPct : this.getDefaultPosition().xPct,
      yPct: item.yPct !== undefined ? item.yPct : this.getDefaultPosition().yPct
    };

    if (!block) {
      block = document.createElement('div');
      block.className = 'canvas-block';
      block.id = `block-${item.id}`;
      this.canvasEl.appendChild(block);
      this.applyBlockPosition(block, pos.xPct, pos.yPct);
      this.blocks.set(item.id, { el: block, xPct: pos.xPct, yPct: pos.yPct, homeXPct: pos.xPct, homeYPct: pos.yPct });
      this.setupDrag(block, item.id);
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

    // Update stored position (innerHTML replacement may have changed it)
    const stored = this.blocks.get(item.id);
    if (stored) {
      stored.xPct = pos.xPct;
      stored.yPct = pos.yPct;
    }

    // innerHTML replacement destroyed the previous .block-header and its drag
    // listeners.  Attach drag to the new header, guarded so repeated calls
    // (e.g. addFileStartCard → addVoiceNoteCard) never double-register.
    const headerEl = block.querySelector('.block-header');
    if (headerEl && block._dragHeader !== headerEl) {
      this.setupDrag(block, item.id);
      block._dragHeader = headerEl;
    }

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
    if (this.blocks.size === 0 && this.emptyStateEl) {
      this.emptyStateEl.classList.remove('hidden');
      this.canvasEl.appendChild(this.emptyStateEl);
    }
  }

  /* ─── Clear Canvas ────────────────────────────────────────────────────── */

  clearCanvas() {
    document.querySelectorAll('.block-actions-menu').forEach((m) => {
      m._noteLopettukoClose?.();
      m.remove();
    });
    this.blocks.clear();
    if (this.canvasEl) {
      this.canvasEl.innerHTML = '';
      this.canvasEl.style.minHeight = 'calc(100dvh - 64px)';
      if (this.emptyStateEl) {
        this.emptyStateEl.classList.remove('hidden');
        this.canvasEl.appendChild(this.emptyStateEl);
      }
    }
    this.showToast('Canvas wiped', 'info');
  }
}
