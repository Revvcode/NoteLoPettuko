/**
 * NoteLoPettuko — local pan/zoom camera (offline, deterministic)
 *
 * Drives src/js/camera.js: screen↔world transforms, anchored zoom, pinch,
 * fit-to-content (including the mobile 50% floor), visibility, edge-chip
 * placement and viewport-centred spawn.
 */
import assert from 'assert';
import {
  homeCamera, clampZoom, screenToWorld, worldToScreen, panBy, zoomTo, zoomAt, applyPinch,
  centerOn, centerOnRect, fitToRect, isRectVisible, edgeIndicatorPosition, spawnPosition, clampCamera,
  directionAngle, offscreenAngle, unwrapAngle, edgeChipCue,
  MIN_ZOOM, MAX_ZOOM, HOME_MARGIN, FIT_PADDING, EDGE_INSET, PLAYABLE_ARENA
} from '../src/js/camera.js';

const tests = [];
const test = (name, fn) => tests.push({ name, fn });
const near = (a, b, eps = 1e-9) => Math.abs(a - b) <= eps;
const assertNear = (actual, expected, eps = 1e-9) => {
  for (const k of Object.keys(expected)) {
    assert.ok(near(actual[k], expected[k], eps), `${k}: expected ${expected[k]}, got ${actual[k]}`);
  }
};
const DESKTOP = { width: 1280, height: 800 };
const PHONE = { width: 375, height: 700 };

// ── Transforms ───────────────────────────────────────────────────────────────

test('home camera: 100%, world (0,0) at the top-left plus the margin', () => {
  assert.deepStrictEqual(homeCamera(), { tx: HOME_MARGIN, ty: HOME_MARGIN, z: 1 });
  assert.deepStrictEqual(worldToScreen(homeCamera(), { x: 0, y: 0 }), { x: 24, y: 24 });
});

test('screen ↔ world round-trips at several zooms and offsets', () => {
  const cams = [{ tx: 0, ty: 0, z: 1 }, { tx: 24, ty: 24, z: 1 }, { tx: -310.5, ty: 77, z: 0.25 }, { tx: 900, ty: -4000, z: 2 }, { tx: 3, ty: 9, z: 0.6180339 }];
  const pts = [{ x: 0, y: 0 }, { x: 123.4, y: -56.7 }, { x: -50000, y: 50000 }];
  for (const cam of cams) {
    for (const p of pts) {
      assertNear(screenToWorld(cam, worldToScreen(cam, p)), p, 1e-6);
      assertNear(worldToScreen(cam, screenToWorld(cam, p)), p, 1e-6);
    }
  }
});

test('screen = world * z + t (transform-origin 0 0)', () => {
  assert.deepStrictEqual(worldToScreen({ tx: 10, ty: 20, z: 0.5 }, { x: 100, y: 200 }), { x: 60, y: 120 });
});

test('clampZoom bounds to 25%–200% and treats garbage as 100%', () => {
  assert.strictEqual(MIN_ZOOM, 0.25);
  assert.strictEqual(MAX_ZOOM, 2);
  assert.strictEqual(clampZoom(0.01), 0.25);
  assert.strictEqual(clampZoom(9), 2);
  assert.strictEqual(clampZoom(1.5), 1.5);
  assert.strictEqual(clampZoom(NaN), 1);
  assert.strictEqual(clampZoom(Infinity), 1);
  assert.strictEqual(clampZoom('2'), 1);
});

test('panBy moves the camera by the screen delta and keeps the zoom', () => {
  assert.deepStrictEqual(panBy({ tx: 1, ty: 2, z: 0.5 }, 10, -20), { tx: 11, ty: -18, z: 0.5 });
});

// ── Anchored zoom & pinch ────────────────────────────────────────────────────

test('zoomAt keeps the world point under the anchor fixed', () => {
  const cam = { tx: 37, ty: -12, z: 0.8 };
  for (const anchor of [{ x: 0, y: 0 }, { x: 640, y: 400 }, { x: 1279, y: 13 }]) {
    for (const factor of [0.5, 0.9, 1.1, 1.7]) {
      const before = screenToWorld(cam, anchor);
      const next = zoomAt(cam, anchor, factor);
      assertNear(screenToWorld(next, anchor), before, 1e-9);
    }
  }
});

test('zoomAt clamps the zoom and still keeps the anchor fixed at the clamp', () => {
  const cam = { tx: 0, ty: 0, z: 1.8 };
  const anchor = { x: 300, y: 200 };
  const next = zoomAt(cam, anchor, 10);
  assert.strictEqual(next.z, MAX_ZOOM);
  assertNear(screenToWorld(next, anchor), screenToWorld(cam, anchor));
  assert.strictEqual(zoomAt({ tx: 0, ty: 0, z: 0.3 }, anchor, 0.1).z, MIN_ZOOM);
});

test('zoomTo 100% about the viewport centre (the "%" reset)', () => {
  const cam = { tx: -200, ty: 50, z: 0.4 };
  const centre = { x: 640, y: 400 };
  const next = zoomTo(cam, centre, 1);
  assert.strictEqual(next.z, 1);
  assertNear(screenToWorld(next, centre), screenToWorld(cam, centre));
});

test('applyPinch keeps the world point from the old midpoint under the new midpoint', () => {
  const cam = { tx: 15, ty: 40, z: 0.7 };
  const prevMid = { x: 200, y: 300 };
  const step = { scale: 1.3, cx: 230, cy: 280, dx: 30, dy: -20 };
  const worldUnderFingers = screenToWorld(cam, prevMid);
  const next = applyPinch(cam, step);
  assertNear(next, { z: 0.7 * 1.3 });
  assertNear(worldToScreen(next, worldUnderFingers), { x: 230, y: 280 }, 1e-9);
});

// ── Centring & fit ───────────────────────────────────────────────────────────

test('centerOnRect puts the rect centre at the viewport centre', () => {
  const rect = { x: 1000, y: -500, w: 320, h: 140 };
  const cam = centerOnRect(rect, DESKTOP, 1);
  assertNear(worldToScreen(cam, { x: 1160, y: -430 }), { x: 640, y: 400 });
  assert.strictEqual(centerOn({ x: 0, y: 0 }, DESKTOP, 99).z, MAX_ZOOM);
});

test('fit: empty canvas falls back to the home framing', () => {
  assert.deepStrictEqual(fitToRect(null, DESKTOP), homeCamera());
  assert.deepStrictEqual(fitToRect(null, PHONE, { mobile: true }), homeCamera());
});

test('fit never zooms in past 100% and centres small content', () => {
  const bounds = { x: 100, y: 100, w: 320, h: 140 };
  const cam = fitToRect(bounds, DESKTOP);
  assert.strictEqual(cam.z, 1);
  assertNear(worldToScreen(cam, { x: 260, y: 170 }), { x: 640, y: 400 });
});

test('fit zooms out just enough to show everything within the padding', () => {
  const bounds = { x: -1000, y: 0, w: 2368, h: 704 }; // 2× the padded desktop area
  const cam = fitToRect(bounds, DESKTOP);
  assertNear(cam, { z: 0.5 });
  const tl = worldToScreen(cam, { x: bounds.x, y: bounds.y });
  const br = worldToScreen(cam, { x: bounds.x + bounds.w, y: bounds.y + bounds.h });
  assert.ok(tl.x >= FIT_PADDING - 1e-9 && tl.y >= FIT_PADDING - 1e-9);
  assert.ok(br.x <= DESKTOP.width - FIT_PADDING + 1e-9 && br.y <= DESKTOP.height - FIT_PADDING + 1e-9);
});

test('fit on desktop floors at 25% and frames the start of an axis that still does not fit', () => {
  const bounds = { x: 500, y: 300, w: 40000, h: 200 };
  const cam = fitToRect(bounds, DESKTOP);
  assert.strictEqual(cam.z, 0.25);
  assertNear(worldToScreen(cam, { x: 500, y: 0 }), { x: FIT_PADDING }); // left edge framed
  assertNear(worldToScreen(cam, { x: 0, y: 400 }), { y: 400 });         // y still centred
});

test('fit on mobile floors at 50% and frames the content top-left when it does not fit', () => {
  const bounds = { x: 200, y: 100, w: 3000, h: 3000 };
  const cam = fitToRect(bounds, PHONE, { mobile: true });
  assert.strictEqual(cam.z, 0.5);
  assertNear(worldToScreen(cam, { x: 200, y: 100 }), { x: FIT_PADDING, y: FIT_PADDING });
  // Same content on desktop goes all the way down to fit (below 50%).
  assert.ok(fitToRect(bounds, DESKTOP).z < 0.5);
});

test('fit on mobile still centres content that fits at or above the floor', () => {
  const bounds = { x: 0, y: 0, w: 320, h: 900 };
  const cam = fitToRect(bounds, PHONE, { mobile: true });
  assert.ok(cam.z >= 0.5 && cam.z <= 1);
  assertNear(worldToScreen(cam, { x: 160, y: 450 }), { x: PHONE.width / 2, y: PHONE.height / 2 });
});

// ── Visibility & edge chips ──────────────────────────────────────────────────

test('isRectVisible counts partial visibility and rejects fully off-screen rects', () => {
  const cam = { tx: 0, ty: 0, z: 1 };
  assert.strictEqual(isRectVisible(cam, { x: 10, y: 10, w: 50, h: 50 }, DESKTOP), true);
  assert.strictEqual(isRectVisible(cam, { x: -40, y: 10, w: 50, h: 50 }, DESKTOP), true);  // partly left
  assert.strictEqual(isRectVisible(cam, { x: -50, y: 10, w: 50, h: 50 }, DESKTOP), false); // touches edge only
  assert.strictEqual(isRectVisible(cam, { x: 1280, y: 10, w: 50, h: 50 }, DESKTOP), false);
  assert.strictEqual(isRectVisible({ tx: 0, ty: 0, z: 0.25 }, { x: 4000, y: 10, w: 50, h: 50 }, DESKTOP), true);
});

test('edge chip is null for a visible block', () => {
  assert.strictEqual(edgeIndicatorPosition({ tx: 0, ty: 0, z: 1 }, { x: 100, y: 100, w: 50, h: 50 }, DESKTOP), null);
});

test('edge chip lands on the correct edge along the centre→block ray', () => {
  const cam = { tx: 0, ty: 0, z: 1 };
  const right = edgeIndicatorPosition(cam, { x: 5000, y: 375, w: 50, h: 50 }, DESKTOP);
  assert.strictEqual(right.edge, 'right');
  assertNear(right, { x: DESKTOP.width - EDGE_INSET, y: 400, angle: 0 });
  const top = edgeIndicatorPosition(cam, { x: 615, y: -3000, w: 50, h: 50 }, DESKTOP);
  assert.strictEqual(top.edge, 'top');
  assertNear(top, { x: 640, y: EDGE_INSET });
  assert.strictEqual(edgeIndicatorPosition(cam, { x: -9000, y: 300, w: 50, h: 50 }, DESKTOP).edge, 'left');
  assert.strictEqual(edgeIndicatorPosition(cam, { x: 600, y: 9000, w: 50, h: 50 }, DESKTOP).edge, 'bottom');
});

test('edge chip for a diagonal block sits in the corner region and stays inside the viewport', () => {
  const cam = { tx: 0, ty: 0, z: 1 };
  // Exactly along the ray from the centre to the inset corner (616, 376 out).
  const corner = edgeIndicatorPosition(cam, { x: 640 + 616 * 10 - 25, y: 400 + 376 * 10 - 25, w: 50, h: 50 }, DESKTOP);
  assertNear(corner, { x: DESKTOP.width - EDGE_INSET, y: DESKTOP.height - EDGE_INSET }, 1e-6);
  for (const rect of [{ x: -7000, y: -9000, w: 10, h: 10 }, { x: 3000, y: -100000, w: 10, h: 10 }, { x: -40000, y: 2000, w: 900, h: 10 }]) {
    const chip = edgeIndicatorPosition(cam, rect, DESKTOP);
    assert.ok(chip.x >= EDGE_INSET - 1e-9 && chip.x <= DESKTOP.width - EDGE_INSET + 1e-9, `x ${chip.x}`);
    assert.ok(chip.y >= EDGE_INSET - 1e-9 && chip.y <= DESKTOP.height - EDGE_INSET + 1e-9, `y ${chip.y}`);
  }
});

test('edge chip is null (never NaN) for a zero, negative or NaN viewport', () => {
  const cam = { tx: 0, ty: 0, z: 1 };
  const far = { x: 5000, y: 5000, w: 50, h: 50 };
  for (const vp of [{ width: 0, height: 0 }, { width: -10, height: 800 }, { width: NaN, height: 800 }, { width: 1280, height: Infinity }, null]) {
    assert.strictEqual(edgeIndicatorPosition(cam, far, vp), null, JSON.stringify(vp));
  }
});

test('edge chip is null for a malformed rect', () => {
  assert.strictEqual(edgeIndicatorPosition({ tx: 0, ty: 0, z: 1 }, { x: NaN, y: 0, w: 1, h: 1 }, DESKTOP), null);
});

test('edge chip for a sub-inset viewport stays finite', () => {
  const chip = edgeIndicatorPosition({ tx: 0, ty: 0, z: 1 }, { x: 900, y: 10, w: 10, h: 10 }, { width: 30, height: 30 });
  assert.ok(Number.isFinite(chip.x) && Number.isFinite(chip.y), JSON.stringify(chip));
});

test('fit falls back to home (never NaN) for a zero, negative or NaN viewport or bounds', () => {
  const bounds = { x: 0, y: 0, w: 500, h: 500 };
  for (const vp of [{ width: 0, height: 0 }, { width: -1, height: 700 }, { width: NaN, height: 700 }, { width: 375, height: Infinity }, undefined]) {
    assert.deepStrictEqual(fitToRect(bounds, vp), homeCamera(), JSON.stringify(vp));
  }
  assert.deepStrictEqual(fitToRect({ x: 0, y: NaN, w: 10, h: 10 }, DESKTOP), homeCamera());
});

// ── Spawn ────────────────────────────────────────────────────────────────────

test('spawnPosition centres the card on the viewport centre in world px', () => {
  assert.deepStrictEqual(spawnPosition({ tx: 0, ty: 0, z: 1 }, DESKTOP, 320, 140), { x: 480, y: 330 });
  // Zoomed out and panned: centre of the viewport is world (1000, -200).
  const cam = { tx: 640 - 1000 * 0.5, ty: 400 + 200 * 0.5, z: 0.5 };
  assert.deepStrictEqual(spawnPosition(cam, DESKTOP, 320, 140), { x: 840, y: -270 });
  const odd = spawnPosition({ tx: 0.3, ty: 0.7, z: 0.37 }, PHONE, 321, 141);
  assert.ok(Number.isInteger(odd.x) && Number.isInteger(odd.y));
});

// ── Soft pan bounds (clampCamera) ────────────────────────────────────────────

// World rect the viewport shows under `cam`.
const viewRect = (cam, vp) => ({ x: -cam.tx / cam.z, y: -cam.ty / cam.z, w: vp.width / cam.z, h: vp.height / cam.z });
const ARENA_R = PLAYABLE_ARENA.x + PLAYABLE_ARENA.w;
const ARENA_B = PLAYABLE_ARENA.y + PLAYABLE_ARENA.h;

test('clampCamera: the home view and cameras inside the arena are untouched', () => {
  for (const vp of [DESKTOP, PHONE, { width: 3840, height: 2160 }]) {
    assert.deepStrictEqual(clampCamera(homeCamera(), null, vp), homeCamera(), JSON.stringify(vp));
  }
  const cam = { tx: -300, ty: -200, z: 1 };
  assert.deepStrictEqual(clampCamera(cam, null, DESKTOP), cam);
});

test('clampCamera: an empty board stops at the ~2400×1800 arena edges', () => {
  assert.ok(PLAYABLE_ARENA.w === 2400 && PLAYABLE_ARENA.h === 1800);
  const far = clampCamera(panBy(homeCamera(), -50000, -50000), null, DESKTOP);
  const v = viewRect(far, DESKTOP);
  assertNear(v, { x: ARENA_R - DESKTOP.width, y: ARENA_B - DESKTOP.height });
  const back = clampCamera(panBy(homeCamera(), 50000, 50000), null, DESKTOP);
  assertNear(viewRect(back, DESKTOP), { x: PLAYABLE_ARENA.x, y: PLAYABLE_ARENA.y });
});

test('clampCamera: content outside the arena widens the bounds by half a viewport per side', () => {
  const content = { x: 5000, y: -4000, w: 400, h: 300 };
  // Pan hard right/down: the viewport may go half a viewport past the content.
  const right = viewRect(clampCamera({ tx: -1e6, ty: 0, z: 1 }, content, DESKTOP), DESKTOP);
  assertNear(right, { x: content.x + content.w + DESKTOP.width / 2 - DESKTOP.width });
  // And up past the content's top.
  const up = viewRect(clampCamera({ tx: 0, ty: 1e6, z: 1 }, content, DESKTOP), DESKTOP);
  assertNear(up, { y: content.y - DESKTOP.height / 2 });
  // The content itself is always reachable: centring on it is not clamped.
  const centred = centerOnRect(content, DESKTOP, 1);
  assertNear(clampCamera(centred, content, DESKTOP), centred);
});

test('clampCamera: the content margin is measured in world px at the current zoom', () => {
  const content = { x: 6000, y: 0, w: 400, h: 300 };
  const z = 0.5;
  const v = viewRect(clampCamera({ tx: -1e6, ty: 0, z }, content, DESKTOP), DESKTOP);
  const margin = (DESKTOP.width / z) / 2;
  assertNear(v, { x: content.x + content.w + margin - DESKTOP.width / z }, 1e-6);
});

test('clampCamera: zoomed far out, the whole allowed area stays on screen', () => {
  const z = MIN_ZOOM; // 1280×800 at 25% shows 5120×3200 world px, wider than the arena
  const shoved = clampCamera({ tx: 1e6, ty: -1e6, z }, null, DESKTOP);
  const v = viewRect(shoved, DESKTOP);
  assert.ok(v.x <= PLAYABLE_ARENA.x + 1e-6 && v.x + v.w >= ARENA_R - 1e-6, JSON.stringify(v));
  assert.ok(v.y <= PLAYABLE_ARENA.y + 1e-6 && v.y + v.h >= ARENA_B - 1e-6, JSON.stringify(v));
  assert.strictEqual(shoved.z, z);
});

test('clampCamera: zoom-out followed by clamp never changes the zoom and is idempotent', () => {
  const cam = clampCamera(zoomAt({ tx: -2000, ty: -1500, z: 1 }, { x: 0, y: 0 }, 0.3), null, DESKTOP);
  assert.ok(near(cam.z, 0.3));
  assert.deepStrictEqual(clampCamera(cam, null, DESKTOP), cam);
});

test('clampCamera: malformed camera or viewport comes back untouched', () => {
  const cam = { tx: -1e6, ty: 5, z: 1 };
  for (const vp of [{ width: 0, height: 0 }, { width: NaN, height: 10 }, undefined]) {
    assert.strictEqual(clampCamera(cam, null, vp), cam);
  }
  const bad = { tx: NaN, ty: 0, z: 1 };
  assert.strictEqual(clampCamera(bad, null, DESKTOP), bad);
  // Malformed content bounds are ignored (arena only).
  assertNear(viewRect(clampCamera(cam, { x: NaN, y: 0, w: 1, h: 1 }, DESKTOP), DESKTOP), { x: ARENA_R - DESKTOP.width });
});

// ── Edge-chip bearing, unwrap and cue ──────────────────────────────────────────

const DEG = Math.PI / 180;

test('directionAngle is the exact atan2 bearing (screen y down), not a 4-way snap', () => {
  assertNear({ a: directionAngle(1, 0) }, { a: 0 });
  assertNear({ a: directionAngle(0, 1) }, { a: 90 * DEG });
  assertNear({ a: directionAngle(-1, 0) }, { a: 180 * DEG });
  assertNear({ a: directionAngle(0, -1) }, { a: -90 * DEG });
  assertNear({ a: directionAngle(3, -3) }, { a: -45 * DEG });
  assertNear({ a: directionAngle(Math.sqrt(3), 1) }, { a: 30 * DEG });
});

test('chip angle points from the viewport centre to the off-screen block centre', () => {
  const cam = { tx: 0, ty: 0, z: 1 };
  // Block centre at (640 + 2000, 400 - 1000): up-right, ~-26.57°, chip on the right edge.
  const rect = { x: 2640 - 25, y: -600 - 25, w: 50, h: 50 };
  const chip = edgeIndicatorPosition(cam, rect, DESKTOP);
  const expected = Math.atan2(-1000, 2000);
  assertNear({ a: chip.angle }, { a: expected });
  assertNear({ a: offscreenAngle(cam, rect, DESKTOP) }, { a: expected });
  assert.strictEqual(chip.edge, 'right');
  // The chip sits on the same ray as the arrow it shows.
  assertNear({ a: Math.atan2(chip.y - 400, chip.x - 640) }, { a: expected }, 1e-9);
  // Zoom and pan are applied: the same world block at 50% shifted left.
  const cam2 = { tx: -300, ty: 0, z: 0.5 };
  const s = { x: rect.x * 0.5 - 300 + 12.5, y: rect.y * 0.5 + 12.5 };
  assertNear({ a: offscreenAngle(cam2, rect, DESKTOP) }, { a: Math.atan2(s.y - 400, s.x - 640) });
});

test('offscreenAngle: null for a malformed rect / viewport or a block dead centre', () => {
  assert.strictEqual(offscreenAngle({ tx: 0, ty: 0, z: 1 }, { x: NaN, y: 0, w: 1, h: 1 }, DESKTOP), null);
  assert.strictEqual(offscreenAngle({ tx: 0, ty: 0, z: 1 }, { x: 0, y: 0, w: 1, h: 1 }, { width: 0, height: 10 }), null);
  assert.strictEqual(offscreenAngle({ tx: 0, ty: 0, z: 1 }, { x: 630, y: 390, w: 20, h: 20 }, DESKTOP), null);
});

test('unwrapAngle takes the short way round across ±180°', () => {
  assertNear({ a: unwrapAngle(170 * DEG, -170 * DEG) }, { a: 190 * DEG });
  assertNear({ a: unwrapAngle(-170 * DEG, 170 * DEG) }, { a: -190 * DEG });
  assertNear({ a: unwrapAngle(10 * DEG, 40 * DEG) }, { a: 40 * DEG });
  assertNear({ a: unwrapAngle(4 * Math.PI + 0.1, 0.2) }, { a: 4 * Math.PI + 0.2 });
  assert.strictEqual(unwrapAngle(undefined, 1.25), 1.25);
  for (let prev = -10; prev <= 10; prev += 0.7) {
    for (let next = -Math.PI; next <= Math.PI; next += 0.3) {
      const u = unwrapAngle(prev, next);
      assert.ok(Math.abs(u - prev) <= Math.PI + 1e-9, `|${u} - ${prev}| > π`);
      assertNear({ s: Math.sin(u), c: Math.cos(u) }, { s: Math.sin(next), c: Math.cos(next) }, 1e-9);
    }
  }
});

test('edgeChipCue: the type for one item, +N for a group', () => {
  assert.strictEqual(edgeChipCue(['Photo']), 'Photo');
  assert.strictEqual(edgeChipCue(['Note', 'Sketch', 'Voice']), '+3');
  assert.strictEqual(edgeChipCue([]), '');
  assert.strictEqual(edgeChipCue(undefined), '');
  assert.strictEqual(edgeChipCue(['']), 'Item');
});

let passed = 0; let failed = 0;
for (const { name, fn } of tests) {
  try { await fn(); passed++; console.log(`  ✓ ${name}`); }
  catch (err) { failed++; console.error(`  ✗ ${name}`); console.error(`    ${err.message}`); }
}
console.log(`\nCamera tests: ${passed} passed, ${failed} failed`);
if (failed > 0) process.exit(1);
