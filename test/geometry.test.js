/**
 * NoteLoPettuko — world-space geometry (offline, deterministic)
 *
 * Drives src/js/geometry.js: collision threshold and ring search (parity with
 * the v1.0 viewport-px algorithm), content bounds, the fixed-frame legacy
 * %↔world conversion, and the incoming-geometry sanitizer.
 */
import assert from 'assert';
import {
  overlapsSignificantly, anyOverlap, findClearSpot, resolveCollision, contentBounds,
  legacyPctToWorld, worldToLegacyPct, sanitizeGeometry, clampResize, geometryFields,
  COLLISION_SEARCH_RINGS, WORLD_POS_LIMIT, WORLD_SIZE_MIN, WORLD_SIZE_MAX,
  LEGACY_REF_WIDTH, LEGACY_REF_HEIGHT,
  RESIZE_MIN_WIDTH, RESIZE_MIN_HEIGHT, RESIZE_MAX_WIDTH, RESIZE_MAX_HEIGHT
} from '../src/js/geometry.js';

const tests = [];
const test = (name, fn) => tests.push({ name, fn });
const R = (x, y, w, h) => ({ x, y, w, h });

// ── v1.0 reference: the ring search from ui.js (clearRectFromSearch), in
// left/top/width/height form and without the canvas-edge clamp v1.1 drops.
function v1ClearSpot(rect, others) {
  const toV1 = (r) => ({ left: r.x, top: r.y, width: r.w, height: r.h, right: r.x + r.w, bottom: r.y + r.h });
  const overlaps = (a, b) => {
    const iw = Math.max(0, Math.min(a.right, b.right) - Math.max(a.left, b.left));
    const ih = Math.max(0, Math.min(a.bottom, b.bottom) - Math.max(a.top, b.top));
    if (!iw || !ih) return false;
    const minArea = Math.min(a.width * a.height, b.width * b.height);
    return minArea > 0 && (iw * ih) / minArea > 0.4;
  };
  const r = toV1(rect);
  const os = others.map(toV1);
  const stepX = Math.max(14, Math.round(r.width * 0.5));
  const stepY = Math.max(14, Math.round(r.height * 0.45));
  const dirs = [[0, 1], [1, 0], [-1, 0], [0, -1], [1, 1], [1, -1], [-1, 1], [-1, -1]];
  const cands = [];
  for (let ring = 1; ring <= 16; ring++) {
    for (const [dx, dy] of dirs) {
      cands.push({ left: r.left + dx * stepX * ring, top: r.top + dy * stepY * ring, dist: Math.round(Math.hypot(dx * stepX * ring, dy * stepY * ring)) });
    }
  }
  cands.sort((p, q) => p.dist - q.dist);
  for (const c of cands) {
    const cr = { left: c.left, top: c.top, width: r.width, height: r.height, right: c.left + r.width, bottom: c.top + r.height };
    if (!os.some((o) => overlaps(cr, o))) return { x: c.left, y: c.top };
  }
  return null;
}

// ── Collision ────────────────────────────────────────────────────────────────

test('overlap threshold: just under 40% of the smaller rect stays put, just over nudges', () => {
  const a = R(0, 0, 100, 100);
  assert.strictEqual(overlapsSignificantly(a, R(61, 0, 100, 100)), false); // 39% covered
  assert.strictEqual(overlapsSignificantly(a, R(60, 0, 100, 100)), false); // exactly 40%: not "more than"
  assert.strictEqual(overlapsSignificantly(a, R(59, 0, 100, 100)), true);  // 41% covered
});

test('overlap is measured against the smaller rect, in either direction', () => {
  const big = R(0, 0, 1000, 1000);
  const small = R(10, 10, 50, 50); // fully inside: 100% of the small one
  assert.strictEqual(overlapsSignificantly(big, small), true);
  assert.strictEqual(overlapsSignificantly(small, big), true);
});

test('edge-touching and zero-size rects never count as overlapping', () => {
  assert.strictEqual(overlapsSignificantly(R(0, 0, 100, 100), R(100, 0, 100, 100)), false);
  assert.strictEqual(overlapsSignificantly(R(0, 0, 0, 100), R(0, 0, 100, 100)), false);
});

test('findClearSpot matches the v1.0 ring search on a range of layouts', () => {
  const layouts = [
    { rect: R(100, 100, 320, 140), others: [R(100, 100, 320, 140)] },
    { rect: R(100, 100, 320, 140), others: [R(100, 100, 320, 140), R(100, 163, 320, 140)] },
    { rect: R(0, 0, 320, 200), others: [R(0, 0, 320, 200), R(160, 0, 320, 200), R(0, 90, 320, 200)] },
    { rect: R(-500, -300, 200, 80), others: [R(-480, -290, 260, 120), R(-500, -260, 200, 80)] },
    { rect: R(40, 40, 10, 10), others: [R(40, 40, 10, 10)] } // tiny block: 14 px minimum step
  ];
  for (const { rect, others } of layouts) {
    assert.deepStrictEqual(findClearSpot(rect, others), v1ClearSpot(rect, others));
  }
});

test('findClearSpot picks the nearest clear candidate by distance', () => {
  // Blocker exactly on top of a 320×140 card: ring 1 down (+63) still leaves
  // 55% covered, so ring 2 down (+126, dist 126) beats ring 1 right (+160).
  assert.deepStrictEqual(findClearSpot(R(0, 0, 320, 140), [R(0, 0, 320, 140)]), { x: 0, y: 126 });
});

test('findClearSpot has no canvas-edge clamp: it may go negative', () => {
  // Block everything down and to the right; the nearest clear spot is up/left.
  const rect = R(0, 0, 100, 100);
  const others = [R(0, 0, 100, 100), R(0, 45, 100, 100), R(50, 0, 100, 100)];
  const spot = findClearSpot(rect, others);
  assert.ok(spot.x < 0 || spot.y < 0, `expected a negative coordinate, got ${JSON.stringify(spot)}`);
  assert.strictEqual(anyOverlap({ ...rect, ...spot }, others), false);
});

test('findClearSpot returns null when nothing in range is clear', () => {
  const wall = R(-100000, -100000, 200000, 200000);
  assert.strictEqual(findClearSpot(R(0, 0, 100, 100), [wall], COLLISION_SEARCH_RINGS), null);
});

test('resolveCollision reports "clear" with the block\'s own position', () => {
  assert.deepStrictEqual(resolveCollision(R(7, 9, 100, 100), [R(500, 500, 100, 100)]), { status: 'clear', x: 7, y: 9 });
  assert.deepStrictEqual(resolveCollision(R(7, 9, 100, 100), []), { status: 'clear', x: 7, y: 9 });
});

test('resolveCollision reports "nudged" with the nearest clear spot', () => {
  // 100×100 on 100×100: every ring-1 cardinal still covers ≥50%; the first
  // diagonal (dist 67) covers 27.5% and wins over ring 2 down (dist 90).
  assert.deepStrictEqual(resolveCollision(R(0, 0, 100, 100), [R(0, 0, 100, 100)]), { status: 'nudged', x: 50, y: 45 });
});

test('resolveCollision reports "failed" (and keeps the drop spot) when nothing is clear', () => {
  const wall = R(-100000, -100000, 200000, 200000);
  assert.deepStrictEqual(resolveCollision(R(3, 4, 100, 100), [wall]), { status: 'failed', x: 3, y: 4 });
});

test('findClearSpot returns integers for fractional input', () => {
  const spot = findClearSpot(R(0.4, 0.6, 101, 99), [R(0, 0, 101, 99)]);
  assert.ok(Number.isInteger(spot.x) && Number.isInteger(spot.y));
});

// ── Content bounds ───────────────────────────────────────────────────────────

test('contentBounds spans every rect, including negative coordinates', () => {
  assert.deepStrictEqual(contentBounds([R(10, 20, 100, 50), R(-40, 300, 20, 20)]), R(-40, 20, 150, 300));
});

test('contentBounds is null for no rects and skips malformed ones', () => {
  assert.strictEqual(contentBounds([]), null);
  assert.strictEqual(contentBounds([null, { x: NaN, y: 0, w: 1, h: 1 }]), null);
  assert.deepStrictEqual(contentBounds([null, R(5, 5, 10, 10)]), R(5, 5, 10, 10));
});

// ── Legacy conversion ────────────────────────────────────────────────────────

test('legacy % converts through the fixed 1280×800 frame', () => {
  assert.strictEqual(LEGACY_REF_WIDTH, 1280);
  assert.strictEqual(LEGACY_REF_HEIGHT, 800);
  assert.deepStrictEqual(legacyPctToWorld({ xPct: 50, yPct: 20 }), { x: 640, y: 160 });
  assert.deepStrictEqual(legacyPctToWorld({ xPct: 25, yPct: 10, wPct: 25, hPct: 17.5 }), { x: 320, y: 80, w: 320, h: 140 });
});

test('legacy conversion is deterministic (same input, same output, integers)', () => {
  const a = legacyPctToWorld({ xPct: 33.3, yPct: 66.7, wPct: 12.34, hPct: 9.87 });
  const b = legacyPctToWorld({ xPct: 33.3, yPct: 66.7, wPct: 12.34, hPct: 9.87 });
  assert.deepStrictEqual(a, b);
  for (const v of Object.values(a)) assert.ok(Number.isInteger(v));
});

test('world → legacy % → world round-trips exactly for integer world values', () => {
  for (const g of [R(0, 0, 320, 140), R(17, 911, 181, 73), R(-1234, -567, 1600, 1600), R(49999, -49999, 120, 2000)]) {
    assert.deepStrictEqual(legacyPctToWorld(worldToLegacyPct(g)), g);
  }
});

test('worldToLegacyPct omits size when none was given', () => {
  assert.deepStrictEqual(worldToLegacyPct({ x: 640, y: 400 }), { xPct: 50, yPct: 50 });
});

// ── Sanitizer ────────────────────────────────────────────────────────────────

test('sanitizeGeometry prefers v3 world fields and rounds to integers', () => {
  assert.deepStrictEqual(
    sanitizeGeometry({ x: 10.4, y: -20.6, w: 320.5, h: 140.2, xPct: 99, yPct: 99 }),
    { x: 10, y: -21, w: 321, h: 140, source: 'world' }
  );
});

test('sanitizeGeometry falls back to legacy % when world fields are unusable', () => {
  assert.deepStrictEqual(sanitizeGeometry({ xPct: 50, yPct: 20 }), { x: 640, y: 160, source: 'legacy' });
  assert.deepStrictEqual(sanitizeGeometry({ x: NaN, y: 5, xPct: 50, yPct: 20 }), { x: 640, y: 160, source: 'legacy' });
  assert.deepStrictEqual(
    sanitizeGeometry({ xPct: 25, yPct: 10, wPct: 25, hPct: 17.5 }),
    { x: 320, y: 80, w: 320, h: 140, source: 'legacy' }
  );
});

test('sanitizeGeometry clamps hostile values', () => {
  assert.deepStrictEqual(
    sanitizeGeometry({ x: 1e12, y: -1e12, w: 1e9, h: -5 }),
    { x: WORLD_POS_LIMIT, y: -WORLD_POS_LIMIT, w: WORLD_SIZE_MAX, h: WORLD_SIZE_MIN, source: 'world' }
  );
  const legacy = sanitizeGeometry({ xPct: 1e9, yPct: -1e9 });
  assert.ok(Math.abs(legacy.x) <= WORLD_POS_LIMIT && Math.abs(legacy.y) <= WORLD_POS_LIMIT);
});

test('sanitizeGeometry treats strings, Infinity and half a size as missing', () => {
  assert.strictEqual(sanitizeGeometry({ x: '10', y: '20' }), null);
  assert.strictEqual(sanitizeGeometry({ x: Infinity, y: 0 }), null);
  assert.deepStrictEqual(sanitizeGeometry({ x: 1, y: 2, w: 300 }), { x: 1, y: 2, source: 'world' });
  assert.deepStrictEqual(sanitizeGeometry({ x: 1, y: 2, w: 300, h: '9' }), { x: 1, y: 2, source: 'world' });
});

test('sanitizeGeometry returns null when there is no usable position', () => {
  for (const bad of [null, undefined, 5, 'x', {}, { w: 10, h: 10 }, { xPct: null, yPct: 1 }]) {
    assert.strictEqual(sanitizeGeometry(bad), null);
  }
});

test('geometryFields dual-writes integer world fields plus legacy %', () => {
  assert.deepStrictEqual(geometryFields({ x: 640.4, y: 160 }), { x: 640, y: 160, xPct: 50, yPct: 20 });
  assert.deepStrictEqual(
    geometryFields({ x: 320, y: 80, w: 320, h: 140 }),
    { x: 320, y: 80, w: 320, h: 140, xPct: 25, yPct: 10, wPct: 25, hPct: 17.5 }
  );
});

test('geometryFields omits size unless both dimensions are present, and is {} without a position', () => {
  assert.deepStrictEqual(geometryFields({ x: 0, y: 0, w: 300 }), { x: 0, y: 0, xPct: 0, yPct: 0 });
  for (const bad of [null, undefined, {}, { x: NaN, y: 1 }, { x: '1', y: 2 }]) assert.deepStrictEqual(geometryFields(bad), {});
});

test('clampResize enforces the 180×72 – 1600×1600 world-px limits', () => {
  assert.deepStrictEqual(clampResize(10, 10), { w: RESIZE_MIN_WIDTH, h: RESIZE_MIN_HEIGHT });
  assert.deepStrictEqual(clampResize(1e6, 1e6), { w: RESIZE_MAX_WIDTH, h: RESIZE_MAX_HEIGHT });
  assert.deepStrictEqual(clampResize(400.6, 200.2), { w: 401, h: 200 });
  assert.deepStrictEqual(clampResize(NaN, undefined), { w: RESIZE_MIN_WIDTH, h: RESIZE_MIN_HEIGHT });
});

let passed = 0; let failed = 0;
for (const { name, fn } of tests) {
  try { await fn(); passed++; console.log(`  ✓ ${name}`); }
  catch (err) { failed++; console.error(`  ✗ ${name}`); console.error(`    ${err.message}`); }
}
console.log(`\nGeometry tests: ${passed} passed, ${failed} failed`);
if (failed > 0) process.exit(1);
