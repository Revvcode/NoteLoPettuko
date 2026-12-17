/**
 * NoteLoPettuko — local pan/zoom camera (v1.1 open canvas)
 *
 * Pure, DOM-free camera math. The camera { tx, ty, z } is applied to the
 * `#world` layer as `translate(tx px, ty px) scale(z)` with
 * `transform-origin: 0 0`, so:
 *
 *     screen = world * z + t        world = (screen - t) / z
 *
 * "Screen" here means px relative to the canvas surface's top-left. The camera
 * is strictly local: never synced, never persisted (spec Q6).
 *
 * Unit-tested in test/camera.test.js. Spec: docs/CANVAS-V1.1-SPEC.md.
 */

export const MIN_ZOOM = 0.25;           // spec Q7
export const MAX_ZOOM = 2;
export const FIT_MAX_ZOOM = 1;          // fit never zooms in past 100% (Q14)
export const MOBILE_FIT_MIN_ZOOM = 0.5; // mobile fit floor (Q14)
export const HOME_MARGIN = 24;          // world (0,0) sits this far in from the top-left
export const FIT_PADDING = 48;
export const EDGE_INSET = 24;           // edge chips sit this far inside the viewport
/** Soft pan bounds for an empty / small board: ~2400×1800 world px around the home view. */
export const PLAYABLE_ARENA = Object.freeze({ x: -600, y: -500, w: 2400, h: 1800 });
export const CONTENT_PAN_MARGIN = 0.5;  // beyond content: this fraction of the viewport (world px) per side

const clamp = (v, lo, hi) => Math.min(Math.max(v, lo), hi);
const isNum = (v) => typeof v === 'number' && Number.isFinite(v);
const validViewport = (vp) => !!vp && isNum(vp.width) && isNum(vp.height) && vp.width > 0 && vp.height > 0;
const validRect = (r) => !!r && isNum(r.x) && isNum(r.y) && isNum(r.w) && isNum(r.h);

/** Default framing for an empty canvas: 100%, world (0,0) at the top-left + margin. */
export function homeCamera() {
  return { tx: HOME_MARGIN, ty: HOME_MARGIN, z: 1 };
}

/** Clamp a zoom level to [min, max]; non-finite input falls back to 100%. */
export function clampZoom(z, min = MIN_ZOOM, max = MAX_ZOOM) {
  if (typeof z !== 'number' || !Number.isFinite(z)) return clamp(1, min, max);
  return clamp(z, min, max);
}

export function screenToWorld(cam, p) {
  return { x: (p.x - cam.tx) / cam.z, y: (p.y - cam.ty) / cam.z };
}

export function worldToScreen(cam, p) {
  return { x: p.x * cam.z + cam.tx, y: p.y * cam.z + cam.ty };
}

/** Move the camera by a screen-px delta (content follows the finger). */
export function panBy(cam, dx, dy) {
  return { tx: cam.tx + dx, ty: cam.ty + dy, z: cam.z };
}

/**
 * Set the zoom to `z` (clamped) keeping the world point under the screen
 * point `anchor` fixed on screen.
 */
export function zoomTo(cam, anchor, z) {
  const nz = clampZoom(z);
  const w = screenToWorld(cam, anchor);
  return { tx: anchor.x - w.x * nz, ty: anchor.y - w.y * nz, z: nz };
}

/** Multiply the zoom by `factor` around `anchor` (cursor, pinch midpoint, …). */
export function zoomAt(cam, anchor, factor) {
  return zoomTo(cam, anchor, cam.z * factor);
}

/**
 * Apply one pinch step from gestures.js: pan by the midpoint's movement, then
 * zoom by `scale` about the new midpoint. The world point that was under the
 * previous midpoint ends up under the new one (until a zoom clamp kicks in).
 */
export function applyPinch(cam, { scale, cx, cy, dx, dy }) {
  return zoomAt(panBy(cam, dx, dy), { x: cx, y: cy }, scale);
}

/** Camera that shows world point `p` at the viewport centre at zoom `z`. */
export function centerOn(p, viewport, z = 1) {
  const nz = clampZoom(z);
  return { tx: viewport.width / 2 - p.x * nz, ty: viewport.height / 2 - p.y * nz, z: nz };
}

/** Camera that centres a world rect in the viewport at zoom `z` (edge chips, edit mode). */
export function centerOnRect(rect, viewport, z = 1) {
  return centerOn({ x: rect.x + rect.w / 2, y: rect.y + rect.h / 2 }, viewport, z);
}

/**
 * Camera that frames `bounds` (a world rect, or null for an empty canvas).
 *
 * - Zoom is the largest that fits within `padding`, capped at `maxZoom`
 *   (100%: fit never zooms in) and floored at `minZoom` — raised to 50% when
 *   `mobile`.
 * - Each axis that fits at that zoom is centred. An axis that doesn't fit
 *   (content too big even at the floor) frames the content's start
 *   (top / left) instead.
 * - Empty bounds, a malformed rect, or a 0 / NaN viewport → the home framing.
 */
export function fitToRect(bounds, viewport, {
  padding = FIT_PADDING, minZoom = MIN_ZOOM, maxZoom = FIT_MAX_ZOOM, mobile = false
} = {}) {
  // Empty canvas, a malformed rect, or a viewport not laid out yet (0 / NaN).
  if (!validRect(bounds) || !validViewport(viewport)) return homeCamera();
  const floor = mobile ? Math.max(minZoom, MOBILE_FIT_MIN_ZOOM) : minZoom;
  const availW = Math.max(1, viewport.width - 2 * padding);
  const availH = Math.max(1, viewport.height - 2 * padding);
  const fitZ = Math.min(availW / Math.max(1, bounds.w), availH / Math.max(1, bounds.h));
  const z = clamp(fitZ, floor, maxZoom);
  const axis = (start, size, avail, view) => (size * z <= avail
    ? view / 2 - (start + size / 2) * z
    : padding - start * z);
  return {
    tx: axis(bounds.x, bounds.w, availW, viewport.width),
    ty: axis(bounds.y, bounds.h, availH, viewport.height),
    z
  };
}

/** A world rect's on-screen rect under `cam`. */
export function rectToScreen(cam, rect) {
  return { x: rect.x * cam.z + cam.tx, y: rect.y * cam.z + cam.ty, w: rect.w * cam.z, h: rect.h * cam.z };
}

/** True when any part of world `rect` is on screen (an edge chip clears then). */
export function isRectVisible(cam, rect, viewport) {
  const s = rectToScreen(cam, rect);
  return s.x < viewport.width && s.x + s.w > 0 && s.y < viewport.height && s.y + s.h > 0;
}

/**
 * Where an edge chip for an off-screen world `rect` goes: on the ray from the
 * viewport centre to the rect's centre, clamped to a box `inset` px inside the
 * viewport. Returns null when the rect is visible.
 *
 * @returns {{ x:number, y:number, edge:'top'|'right'|'bottom'|'left', angle:number } | null}
 *   angle is the ray direction in radians (atan2, screen y down) for the arrow.
 *   Also null for a zero / non-finite viewport or rect.
 */
export function edgeIndicatorPosition(cam, rect, viewport, inset = EDGE_INSET) {
  if (!validViewport(viewport) || !validRect(rect)) return null; // nothing to point from / at
  if (isRectVisible(cam, rect, viewport)) return null;
  const s = rectToScreen(cam, rect);
  const cx = viewport.width / 2;
  const cy = viewport.height / 2;
  const dx = s.x + s.w / 2 - cx;
  const dy = s.y + s.h / 2 - cy;
  const halfW = Math.max(0, cx - inset);
  const halfH = Math.max(0, cy - inset);
  const tx = dx === 0 ? Infinity : halfW / Math.abs(dx);
  const ty = dy === 0 ? Infinity : halfH / Math.abs(dy);
  const t = Math.min(tx, ty);
  if (!Number.isFinite(t)) return null; // centre on centre: no direction to point
  const edge = tx <= ty ? (dx > 0 ? 'right' : 'left') : (dy > 0 ? 'bottom' : 'top');
  return { x: cx + dx * t, y: cy + dy * t, edge, angle: directionAngle(dx, dy) };
}

/**
 * Exact bearing (radians, screen y down, 0 = right, π/2 = down) from the
 * viewport centre to a point offset by (dx, dy). Not snapped to the edge: a
 * chip on the right edge can point up-right or down-right.
 */
export function directionAngle(dx, dy) {
  return Math.atan2(dy, dx);
}

/** Bearing from the viewport centre to the centre of world `rect`, or null. */
export function offscreenAngle(cam, rect, viewport) {
  if (!validViewport(viewport) || !validRect(rect)) return null;
  const s = rectToScreen(cam, rect);
  const dx = s.x + s.w / 2 - viewport.width / 2;
  const dy = s.y + s.h / 2 - viewport.height / 2;
  return dx === 0 && dy === 0 ? null : directionAngle(dx, dy);
}

/**
 * `next` shifted by whole turns to be within π of `prev`, so a CSS rotate
 * transition takes the short way round (e.g. 170° → -170° turns 20°, not 340°).
 */
export function unwrapAngle(prev, next) {
  if (!isNum(prev) || !isNum(next)) return next;
  const TAU = Math.PI * 2;
  return next + TAU * Math.round((prev - next) / TAU);
}

/** Chip text: the item type for one item (e.g. "Photo"), "+N" for several. */
export function edgeChipCue(kinds) {
  if (!Array.isArray(kinds) || !kinds.length) return '';
  return kinds.length === 1 ? String(kinds[0] || 'Item') : `+${kinds.length}`;
}

/**
 * Integer world top-left for a new w×h card centred on the viewport centre
 * (spec Q15). The caller runs the collision nudge afterwards.
 */
export function spawnPosition(cam, viewport, w, h) {
  const c = screenToWorld(cam, { x: viewport.width / 2, y: viewport.height / 2 });
  return { x: Math.round(c.x - w / 2), y: Math.round(c.y - h / 2) };
}

/**
 * Keep the camera inside soft pan bounds so the board can't drift infinitely
 * into empty space (spec Q2a).
 *
 * The allowed world rect is the union of:
 * - PLAYABLE_ARENA (the default playground for an empty / small board),
 * - the home view (what homeCamera() shows at this viewport, so "home" is
 *   always reachable even on very large screens),
 * - `contentBounds` grown by CONTENT_PAN_MARGIN of the current viewport
 *   (in world px, so it widens as you zoom out) on each side.
 *
 * Per axis: when the viewport (in world px) is smaller than the allowed span,
 * it must stay inside it; when it is larger (zoomed far out), the whole span
 * must stay on screen. Zoom is never changed. A malformed camera or viewport
 * comes back untouched.
 */
export function clampCamera(cam, contentBounds, viewport) {
  if (!cam || !isNum(cam.tx) || !isNum(cam.ty) || !isNum(cam.z) || cam.z <= 0) return cam;
  if (!validViewport(viewport)) return cam;
  const { z } = cam;
  const vw = viewport.width / z;
  const vh = viewport.height / z;
  const A = PLAYABLE_ARENA;
  let minX = Math.min(A.x, -HOME_MARGIN);
  let minY = Math.min(A.y, -HOME_MARGIN);
  let maxX = Math.max(A.x + A.w, viewport.width - HOME_MARGIN);
  let maxY = Math.max(A.y + A.h, viewport.height - HOME_MARGIN);
  if (validRect(contentBounds)) {
    const mx = vw * CONTENT_PAN_MARGIN;
    const my = vh * CONTENT_PAN_MARGIN;
    minX = Math.min(minX, contentBounds.x - mx);
    minY = Math.min(minY, contentBounds.y - my);
    maxX = Math.max(maxX, contentBounds.x + contentBounds.w + mx);
    maxY = Math.max(maxY, contentBounds.y + contentBounds.h + my);
  }
  // left edge of the viewport in world px → clamped → back to a translate.
  const axis = (t, view, lo, hi) => {
    const left = -t / z;
    const clamped = view <= hi - lo ? clamp(left, lo, hi - view) : clamp(left, hi - view, lo);
    return clamped === left ? t : -clamped * z;
  };
  return { tx: axis(cam.tx, vw, minX, maxX), ty: axis(cam.ty, vh, minY, maxY), z };
}
