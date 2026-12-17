/**
 * NoteLoPettuko — world-space block geometry (v1.1 open canvas)
 *
 * Pure, DOM-free math for block rects in world px (1 unit = 1 CSS px at 100%
 * zoom): collision detection and the outward ring search for a clear spot,
 * content bounds, the deterministic legacy %↔world conversion used for v2
 * peers, and the sanitizer every incoming geometry field passes through.
 *
 * A rect is { x, y, w, h } with x/y the block's top-left in world px.
 * Unit-tested in test/geometry.test.js. Spec: docs/CANVAS-V1.1-SPEC.md.
 */

// ── Collision (same tuning as v1.0, now in world px with no edge clamp) ──────
export const COLLISION_OVERLAP_THRESHOLD = 0.4; // fraction of the smaller rect covered → nudge
export const COLLISION_SEARCH_RINGS = 16;       // max outward rings before giving up
const MIN_SEARCH_STEP = 14;

// ── Receiver sanity clamp (spec Q2) ──────────────────────────────────────────
export const WORLD_POS_LIMIT = 50000;
export const WORLD_SIZE_MIN = 120;
export const WORLD_SIZE_MAX = 2000;

// ── Resize UI limits in world px (spec Q22) ──────────────────────────────────
export const RESIZE_MIN_WIDTH = 180;
export const RESIZE_MIN_HEIGHT = 72;
export const RESIZE_MAX_WIDTH = 1600;
export const RESIZE_MAX_HEIGHT = 1600;

// ── Legacy v2 percentage frame (spec Q5) ─────────────────────────────────────
// v2 packets carry % of the sender's canvas, whose size we never learn. A fixed
// reference frame makes the conversion identical on every receiver.
export const LEGACY_REF_WIDTH = 1280;
export const LEGACY_REF_HEIGHT = 800;
// Bound on a legacy % before conversion; maps to well inside WORLD_POS_LIMIT.
const LEGACY_PCT_LIMIT = 1000;

const clamp = (v, lo, hi) => Math.min(Math.max(v, lo), hi);
const isNum = (v) => typeof v === 'number' && Number.isFinite(v);
const round2 = (v) => Math.round(v * 100) / 100;

/**
 * True when two rects overlap by more than `threshold` of the smaller rect's
 * area, so either block hiding the other trips the check regardless of which
 * one moved.
 */
export function overlapsSignificantly(a, b, threshold = COLLISION_OVERLAP_THRESHOLD) {
  const interW = Math.max(0, Math.min(a.x + a.w, b.x + b.w) - Math.max(a.x, b.x));
  const interH = Math.max(0, Math.min(a.y + a.h, b.y + b.h) - Math.max(a.y, b.y));
  if (!interW || !interH) return false;
  const minArea = Math.min(a.w * a.h, b.w * b.h);
  if (minArea <= 0) return false;
  return (interW * interH) / minArea > threshold;
}

export function anyOverlap(rect, others, threshold = COLLISION_OVERLAP_THRESHOLD) {
  for (const o of others) {
    if (overlapsSignificantly(rect, o, threshold)) return true;
  }
  return false;
}

/**
 * Search outward from `rect` in expanding rings (cardinal + diagonal) for the
 * nearest position that doesn't significantly overlap any of `others`.
 * Nearest is by true Euclidean distance; ties keep the v1.0 direction order
 * (down, right, left, up, then diagonals). The world is unbounded, so there is
 * no edge clamp. Returns integer { x, y }, or null if nothing within the
 * search radius is clear.
 */
export function findClearSpot(rect, others, rings = COLLISION_SEARCH_RINGS) {
  const stepX = Math.max(MIN_SEARCH_STEP, Math.round(rect.w * 0.5));
  const stepY = Math.max(MIN_SEARCH_STEP, Math.round(rect.h * 0.45));
  const dirs = [
    [0, 1], [1, 0], [-1, 0], [0, -1],
    [1, 1], [1, -1], [-1, 1], [-1, -1]
  ];
  const candidates = [];
  for (let ring = 1; ring <= rings; ring++) {
    for (const [dx, dy] of dirs) {
      const ox = dx * stepX * ring;
      const oy = dy * stepY * ring;
      candidates.push({ x: Math.round(rect.x + ox), y: Math.round(rect.y + oy), dist: Math.round(Math.hypot(ox, oy)) });
    }
  }
  candidates.sort((p, q) => p.dist - q.dist); // stable: ties keep dir order
  for (const c of candidates) {
    if (!anyOverlap({ x: c.x, y: c.y, w: rect.w, h: rect.h }, others)) return { x: c.x, y: c.y };
  }
  return null;
}

/**
 * The nudge a drop/create/resize needs.
 * @returns {{ status: 'clear'|'nudged'|'failed', x:number, y:number }}
 *   clear  — `rect` overlaps nothing significantly; x/y are its own position.
 *   nudged — x/y are the nearest clear spot.
 *   failed — nothing clear within the search radius; x/y are its own position
 *            (the block stays where it was dropped, overlapping).
 */
export function resolveCollision(rect, others) {
  if (!anyOverlap(rect, others)) return { status: 'clear', x: rect.x, y: rect.y };
  const spot = findClearSpot(rect, others);
  return spot ? { status: 'nudged', ...spot } : { status: 'failed', x: rect.x, y: rect.y };
}

/** Bounding rect of all `rects`, or null when there are none. */
export function contentBounds(rects) {
  let minX = Infinity, minY = Infinity, maxX = -Infinity, maxY = -Infinity;
  for (const r of rects) {
    if (!r || !isNum(r.x) || !isNum(r.y) || !isNum(r.w) || !isNum(r.h)) continue;
    minX = Math.min(minX, r.x);
    minY = Math.min(minY, r.y);
    maxX = Math.max(maxX, r.x + r.w);
    maxY = Math.max(maxY, r.y + r.h);
  }
  if (minX === Infinity) return null;
  return { x: minX, y: minY, w: maxX - minX, h: maxY - minY };
}

/** Convert v2 % geometry to integer world px via the fixed reference frame. */
export function legacyPctToWorld({ xPct, yPct, wPct, hPct } = {}) {
  const out = {
    x: Math.round((xPct / 100) * LEGACY_REF_WIDTH),
    y: Math.round((yPct / 100) * LEGACY_REF_HEIGHT)
  };
  if (wPct !== undefined && hPct !== undefined) {
    out.w = Math.round((wPct / 100) * LEGACY_REF_WIDTH);
    out.h = Math.round((hPct / 100) * LEGACY_REF_HEIGHT);
  }
  return out;
}

/** Derive the legacy % fields v3 dual-writes for v2 peers (2 decimals). */
export function worldToLegacyPct({ x, y, w, h } = {}) {
  const out = {
    xPct: round2((x / LEGACY_REF_WIDTH) * 100),
    yPct: round2((y / LEGACY_REF_HEIGHT) * 100)
  };
  if (w !== undefined && h !== undefined) {
    out.wPct = round2((w / LEGACY_REF_WIDTH) * 100);
    out.hPct = round2((h / LEGACY_REF_HEIGHT) * 100);
  }
  return out;
}

const cleanPos = (v) => Math.round(clamp(v, -WORLD_POS_LIMIT, WORLD_POS_LIMIT));
const cleanSize = (v) => Math.round(clamp(v, WORLD_SIZE_MIN, WORLD_SIZE_MAX));

/**
 * Turn an incoming packet's geometry into trusted integer world values.
 * Prefers v3 `x, y` (+ `w, h`); falls back to v2 `xPct, yPct` (+ `wPct, hPct`)
 * through the fixed reference frame. Non-numbers and non-finite values count
 * as missing; everything else is clamped (position ±WORLD_POS_LIMIT, size
 * WORLD_SIZE_MIN..MAX). A size is kept only when both dimensions are usable.
 *
 * @returns {{ x:number, y:number, w?:number, h?:number, source:'world'|'legacy' } | null}
 *   null when the packet has no usable position at all (caller spawns locally).
 */
export function sanitizeGeometry(packet) {
  if (!packet || typeof packet !== 'object') return null;
  let out = null;
  if (isNum(packet.x) && isNum(packet.y)) {
    out = { x: cleanPos(packet.x), y: cleanPos(packet.y), source: 'world' };
    if (isNum(packet.w) && isNum(packet.h)) {
      out.w = cleanSize(packet.w);
      out.h = cleanSize(packet.h);
    }
  } else if (isNum(packet.xPct) && isNum(packet.yPct)) {
    const pct = {
      xPct: clamp(packet.xPct, -LEGACY_PCT_LIMIT, LEGACY_PCT_LIMIT),
      yPct: clamp(packet.yPct, -LEGACY_PCT_LIMIT, LEGACY_PCT_LIMIT)
    };
    if (isNum(packet.wPct) && isNum(packet.hPct)) {
      pct.wPct = clamp(packet.wPct, 0, LEGACY_PCT_LIMIT);
      pct.hPct = clamp(packet.hPct, 0, LEGACY_PCT_LIMIT);
    }
    const world = legacyPctToWorld(pct);
    out = { x: cleanPos(world.x), y: cleanPos(world.y), source: 'legacy' };
    if (world.w !== undefined) {
      out.w = cleanSize(world.w);
      out.h = cleanSize(world.h);
    }
  }
  return out;
}

/**
 * The geometry fields a v3 packet carries: integer world `x, y` (+ `w, h`
 * when the block was explicitly resized) plus the legacy `%` fields derived
 * from them, so a v2 peer can still place the block (spec Q5 dual-write).
 * Returns {} for missing/non-finite geometry, so it can be spread safely.
 */
export function geometryFields(geo) {
  if (!geo || !isNum(geo.x) || !isNum(geo.y)) return {};
  const world = { x: Math.round(geo.x), y: Math.round(geo.y) };
  if (isNum(geo.w) && isNum(geo.h)) {
    world.w = Math.round(geo.w);
    world.h = Math.round(geo.h);
  }
  return { ...world, ...worldToLegacyPct(world) };
}

/** Clamp a resize to the UI limits and round to integer world px. */
export function clampResize(w, h) {
  return {
    w: Math.round(clamp(isNum(w) ? w : RESIZE_MIN_WIDTH, RESIZE_MIN_WIDTH, RESIZE_MAX_WIDTH)),
    h: Math.round(clamp(isNum(h) ? h : RESIZE_MIN_HEIGHT, RESIZE_MIN_HEIGHT, RESIZE_MAX_HEIGHT))
  };
}
