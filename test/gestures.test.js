/**
 * NoteLoPettuko — gesture arbiter reducer (offline, deterministic)
 *
 * Drives src/js/gestures.js with scripted pointer / key / wheel sequences and
 * checks the intents the DOM layer would act on: tap vs pan threshold with
 * deferred capture, header drag, two-finger pinch (cancelling a drag), the
 * sketch 150 ms second-finger rule, pen palm rejection, native controls and
 * text fields, and Space-pan.
 */
import assert from 'assert';
import {
  initialGestureState, reduceGesture, wheelIntent, keyIntent,
  PAN_THRESHOLD_PX, SKETCH_PINCH_WINDOW_MS, KEY_PAN_STEP, KEY_PAN_STEP_LARGE
} from '../src/js/gestures.js';

const tests = [];
const test = (name, fn) => tests.push({ name, fn });

// Run events through the reducer; return every intent (with the event index)
// and the final state.
function run(events, state = initialGestureState()) {
  const all = [];
  events.forEach((ev, i) => {
    const r = reduceGesture(state, ev);
    state = r.state;
    for (const it of r.intents) all.push({ ...it, at: i });
  });
  return { state, intents: all, types: all.map((i) => i.type) };
}
const down = (id, x, y, kind = 'empty', extra = {}) => ({ type: 'down', id, x, y, t: extra.t ?? 0, pointerType: extra.pointerType ?? 'touch', button: extra.button ?? 0, target: { kind, blockId: extra.blockId } });
const move = (id, x, y, t = 0) => ({ type: 'move', id, x, y, t });
const up = (id, x, y, t = 0) => ({ type: 'up', id, x, y, t });
const mouse = (extra = {}) => ({ pointerType: 'mouse', ...extra });

// ── Tap vs pan, deferred capture ─────────────────────────────────────────────

test('a touch that moves no more than 8 px is a tap: no capture, no pan', () => {
  const { types, intents, state } = run([down(1, 100, 100, 'body', { blockId: 'b1' }), move(1, 105, 106), up(1, 105, 106)]);
  assert.ok(Math.hypot(5, 6) <= PAN_THRESHOLD_PX);
  assert.deepStrictEqual(types, ['tap']);
  assert.deepStrictEqual(intents[0], { type: 'tap', x: 100, y: 100, kind: 'body', blockId: 'b1', at: 2 });
  assert.strictEqual(state.mode, 'idle');
  assert.strictEqual(state.pointers.length, 0);
});

test('dragging a card body pans, capturing only once the threshold is crossed', () => {
  const { intents, types } = run([down(1, 100, 100, 'body'), move(1, 104, 100), move(1, 110, 100), move(1, 130, 90), up(1, 130, 90)]);
  assert.deepStrictEqual(types, ['capture', 'panStart', 'pan', 'pan', 'panEnd']);
  assert.strictEqual(intents[0].at, 2, 'capture happens on the move that crosses 8 px, not on down');
  // No movement is lost: the first pan carries the whole distance so far.
  assert.deepStrictEqual(intents.filter((i) => i.type === 'pan').map(({ dx, dy }) => ({ dx, dy })), [{ dx: 10, dy: 0 }, { dx: 20, dy: -10 }]);
});

test('one finger on empty canvas pans the same way', () => {
  const { types } = run([down(1, 0, 0, 'empty'), move(1, 0, 9), up(1, 0, 9)]);
  assert.deepStrictEqual(types, ['capture', 'panStart', 'pan', 'panEnd']);
});

test('mouse left-drag on empty canvas pans; on a card body it stays native (text selection)', () => {
  assert.deepStrictEqual(run([down(1, 0, 0, 'empty', mouse()), move(1, 20, 0), up(1, 20, 0)]).types, ['capture', 'panStart', 'pan', 'panEnd']);
  assert.deepStrictEqual(run([down(1, 0, 0, 'body', mouse()), move(1, 50, 0), up(1, 50, 0)]).types, []);
});

test('middle-drag pans immediately; right-click is ignored', () => {
  assert.deepStrictEqual(run([down(1, 0, 0, 'body', mouse({ button: 1 })), move(1, 3, 0), up(1, 3, 0)]).types, ['capture', 'panStart', 'pan', 'panEnd']);
  assert.deepStrictEqual(run([down(1, 0, 0, 'empty', mouse({ button: 2 })), move(1, 30, 0), up(1, 30, 0)]).types, []);
});

// ── Header drag & resize ─────────────────────────────────────────────────────

test('header press drags the block with immediate capture and deltas from the start', () => {
  const { intents, types } = run([down(1, 50, 50, 'header', { blockId: 'b7' }), move(1, 52, 50), move(1, 80, 20), up(1, 80, 20)]);
  assert.deepStrictEqual(types, ['capture', 'dragStart', 'dragMove', 'dragMove', 'dragEnd']);
  assert.strictEqual(intents[0].at, 0);
  assert.deepStrictEqual(intents.filter((i) => i.type === 'dragMove').map(({ blockId, dx, dy }) => ({ blockId, dx, dy })), [
    { blockId: 'b7', dx: 2, dy: 0 }, { blockId: 'b7', dx: 30, dy: -30 }
  ]);
});

test('resize handle resizes with immediate capture, by mouse or touch', () => {
  for (const extra of [mouse({ blockId: 'r1' }), { blockId: 'r1' }]) {
    const { types } = run([down(1, 0, 0, 'resize', extra), move(1, 40, 25), up(1, 40, 25)]);
    assert.deepStrictEqual(types, ['capture', 'resizeStart', 'resizeMove', 'resizeEnd']);
  }
});

test('pointercancel during a drag cancels it (block snaps back)', () => {
  const { types } = run([down(1, 0, 0, 'header', { blockId: 'b' }), move(1, 40, 0), { type: 'cancel', id: 1 }]);
  assert.deepStrictEqual(types, ['capture', 'dragStart', 'dragMove', 'dragCancel']);
});

// ── Pinch ────────────────────────────────────────────────────────────────────

test('second finger during a header drag cancels the drag and starts a pinch', () => {
  const { types, state } = run([
    down(1, 100, 100, 'header', { blockId: 'b1' }), move(1, 120, 100),
    down(2, 300, 100, 'body')
  ]);
  assert.deepStrictEqual(types, ['capture', 'dragStart', 'dragMove', 'dragCancel', 'capture', 'capture', 'pinchStart']);
  assert.strictEqual(state.mode, 'pinch');
});

test('second finger on a pending press captures both and pinches', () => {
  const { intents } = run([down(1, 100, 100, 'body'), down(2, 200, 100, 'empty')]);
  assert.deepStrictEqual(intents.map((i) => i.type), ['capture', 'capture', 'pinchStart']);
  assert.deepStrictEqual(intents.filter((i) => i.type === 'capture').map((i) => i.id).sort(), [1, 2]);
});

test('pinch reports scale and midpoint movement for camera.applyPinch', () => {
  const { intents } = run([down(1, 100, 100), down(2, 300, 100), move(2, 500, 100)]);
  const p = intents.find((i) => i.type === 'pinch');
  assert.strictEqual(p.scale, 2);                     // 200 px apart → 400 px
  assert.deepStrictEqual({ cx: p.cx, cy: p.cy }, { cx: 300, cy: 100 });
  assert.deepStrictEqual({ dx: p.dx, dy: p.dy }, { dx: 100, dy: 0 }); // midpoint 200 → 300
});

test('lifting one pinch finger ends the pinch and the other keeps panning without a jump', () => {
  const { types, intents, state } = run([
    down(1, 100, 100), down(2, 300, 100), up(2, 300, 100), move(1, 130, 100), up(1, 130, 100)
  ]);
  assert.deepStrictEqual(types, ['capture', 'capture', 'pinchStart', 'pinchEnd', 'panStart', 'pan', 'panEnd']);
  assert.deepStrictEqual(intents.filter((i) => i.type === 'pan').map(({ dx, dy }) => ({ dx, dy })), [{ dx: 30, dy: 0 }]);
  assert.strictEqual(state.mode, 'idle');
});

test('a pinch cancel keeps the still-down finger and lets it pan', () => {
  const { types, state } = run([
    down(1, 100, 100), down(2, 300, 100), { type: 'cancel', id: 2 }, move(1, 140, 100)
  ]);
  assert.deepStrictEqual(types, ['capture', 'capture', 'pinchStart', 'pinchEnd', 'panStart', 'pan']);
  assert.deepStrictEqual(state.pointers.map((p) => p.id), [1]);
  assert.strictEqual(state.mode, 'pan');
});

test('a pen is never paired with a finger into a pinch', () => {
  // Pen pending on a card body, then a finger lands: no pinch, pen keeps going.
  const pending = run([down(1, 0, 0, 'body', { pointerType: 'pen' }), down(2, 200, 0, 'body'), move(1, 20, 0), up(1, 20, 0)]);
  assert.deepStrictEqual(pending.types, ['capture', 'panStart', 'pan', 'panEnd']);
  // Pen dragging a block header, then a finger lands: the drag is not cancelled.
  const drag = run([down(1, 0, 0, 'header', { pointerType: 'pen', blockId: 'b' }), down(2, 200, 0, 'empty'), move(1, 5, 0)]);
  assert.deepStrictEqual(drag.types, ['capture', 'dragStart', 'dragMove']);
  // And the other way round: a pen landing during a one-finger pan is ignored.
  const finger = run([down(1, 0, 0, 'empty'), move(1, 20, 0), down(2, 100, 0, 'empty', { pointerType: 'pen' })]);
  assert.deepStrictEqual(finger.types, ['capture', 'panStart', 'pan']);
});

test('a third finger is ignored', () => {
  const { types } = run([down(1, 0, 0), down(2, 100, 0), down(3, 50, 50), move(3, 90, 90)]);
  assert.deepStrictEqual(types, ['capture', 'capture', 'pinchStart']);
});

// ── Sketch ───────────────────────────────────────────────────────────────────

test('one finger on a sketch canvas draws', () => {
  const { types } = run([down(1, 10, 10, 'sketch'), move(1, 20, 20), up(1, 20, 20)]);
  assert.deepStrictEqual(types, ['capture', 'strokeStart', 'strokeMove', 'strokeEnd']);
});

test(`sketch: a second finger within ${SKETCH_PINCH_WINDOW_MS} ms cancels the stroke and pinches`, () => {
  const { types } = run([
    down(1, 10, 10, 'sketch', { t: 1000 }), move(1, 12, 12, 1050),
    down(2, 200, 10, 'sketch', { t: 1000 + SKETCH_PINCH_WINDOW_MS })
  ]);
  assert.deepStrictEqual(types, ['capture', 'strokeStart', 'strokeMove', 'strokeCancel', 'capture', 'capture', 'pinchStart']);
});

test('sketch: an OS pointercancel commits the partial stroke; the quick-second-finger handoff erases it', () => {
  // OS-level cancel mid-stroke (palm rejection etc.): keep what was drawn.
  const os = run([down(1, 10, 10, 'sketch', { t: 1000 }), move(1, 40, 40, 1400), { type: 'cancel', id: 1 }]);
  assert.deepStrictEqual(os.types, ['capture', 'strokeStart', 'strokeMove', 'strokeEnd']);
  assert.strictEqual(os.state.mode, 'idle');
  // Second finger inside the window: the accidental stroke is erased.
  const handoff = run([down(1, 10, 10, 'sketch', { t: 1000 }), down(2, 200, 10, 'sketch', { t: 1050 })]);
  assert.ok(handoff.types.includes('strokeCancel') && !handoff.types.includes('strokeEnd'));
});

test('sketch: a second finger after the window is ignored and the stroke continues', () => {
  const { types } = run([
    down(1, 10, 10, 'sketch', { t: 1000 }),
    down(2, 200, 10, 'sketch', { t: 1000 + SKETCH_PINCH_WINDOW_MS + 1 }),
    move(2, 260, 10), move(1, 30, 30), up(2, 260, 10), up(1, 30, 30)
  ]);
  assert.deepStrictEqual(types, ['capture', 'strokeStart', 'strokeMove', 'strokeEnd']);
});

test('sketch: pen always draws, even with a finger landing immediately after', () => {
  const { types } = run([
    down(1, 10, 10, 'sketch', { t: 0, pointerType: 'pen' }),
    down(2, 300, 300, 'sketch', { t: 10 }),
    move(1, 40, 40), up(1, 40, 40)
  ]);
  assert.deepStrictEqual(types, ['capture', 'strokeStart', 'strokeMove', 'strokeEnd']);
});

test('mouse on a sketch canvas draws', () => {
  assert.deepStrictEqual(run([down(1, 0, 0, 'sketch', mouse()), move(1, 5, 5), up(1, 5, 5)]).types, ['capture', 'strokeStart', 'strokeMove', 'strokeEnd']);
});

// ── Native controls & text ───────────────────────────────────────────────────

test('buttons, links, audio scrubbers, text fields and iframes never start a pan', () => {
  for (const kind of ['control', 'text', 'iframe']) {
    for (const extra of [{}, mouse()]) {
      const { types, state } = run([down(1, 0, 0, kind, extra), move(1, 80, 0), up(1, 80, 0)]);
      assert.deepStrictEqual(types, [], `${kind} / ${extra.pointerType ?? 'touch'}`);
      assert.strictEqual(state.pointers.length, 0);
    }
  }
});

// ── Space-pan ────────────────────────────────────────────────────────────────

test('Space + mouse drag pans anywhere, even over a card, with grab/grabbing cursors', () => {
  const { types, intents } = run([
    { type: 'key', key: ' ', down: true },
    down(1, 0, 0, 'header', mouse({ blockId: 'b' })), move(1, 2, 0), up(1, 2, 0),
    { type: 'key', key: ' ', down: false }
  ]);
  assert.deepStrictEqual(types, ['cursor', 'capture', 'panStart', 'cursor', 'pan', 'panEnd', 'cursor', 'cursor']);
  assert.deepStrictEqual(intents.filter((i) => i.type === 'cursor').map((i) => i.value), ['grab', 'grabbing', 'grab', null]);
});

test('releasing Space mid-pan keeps panning and clears the cursor on pointer up', () => {
  const { intents } = run([
    { type: 'key', key: ' ', down: true },
    down(1, 0, 0, 'empty', mouse()),
    { type: 'key', key: ' ', down: false },
    move(1, 30, 0), up(1, 30, 0)
  ]);
  assert.deepStrictEqual(intents.map((i) => i.type), ['cursor', 'capture', 'panStart', 'cursor', 'pan', 'panEnd', 'cursor']);
  assert.strictEqual(intents.at(-1).value, null);
});

test('Space is ignored while a text field has focus', () => {
  const { types, state } = run([
    { type: 'focus', textFocus: true },
    { type: 'key', key: ' ', down: true },
    down(1, 0, 0, 'body', mouse()), move(1, 50, 0), up(1, 50, 0)
  ]);
  assert.deepStrictEqual(types, []);
  assert.strictEqual(state.spaceDown, false);
});

test('focusing a text field while Space is held drops space-pan', () => {
  const { types, state } = run([{ type: 'key', key: ' ', down: true }, { type: 'focus', textFocus: true }]);
  assert.deepStrictEqual(types, ['cursor', 'cursor']);
  assert.strictEqual(state.spaceDown, false);
});

test('key repeat while Space is held emits nothing new', () => {
  const { types } = run([{ type: 'key', key: ' ', down: true }, { type: 'key', key: ' ', down: true }]);
  assert.deepStrictEqual(types, ['cursor']);
});

// ── Robustness ───────────────────────────────────────────────────────────────

test('events for unknown pointers and malformed events are ignored', () => {
  const { types, state } = run([move(9, 1, 1), up(9, 1, 1), { type: 'cancel', id: 9 }, null, { type: 'wat' }]);
  assert.deepStrictEqual(types, []);
  assert.strictEqual(state.mode, 'idle');
  assert.deepStrictEqual(reduceGesture(undefined, null).intents, []);
});

test('the reducer does not mutate the state it is given', () => {
  const s0 = initialGestureState();
  const frozen = JSON.stringify(s0);
  const { state: s1 } = reduceGesture(s0, down(1, 0, 0, 'body'));
  reduceGesture(s1, move(1, 50, 0));
  assert.strictEqual(JSON.stringify(s0), frozen);
  assert.strictEqual(s1.mode, 'pending');
});

// ── Wheel ────────────────────────────────────────────────────────────────────

test('wheel pans the camera opposite to the scroll delta, both axes', () => {
  assert.deepStrictEqual(wheelIntent({ deltaX: 10, deltaY: 30 }), { type: 'pan', dx: -10, dy: -30 });
});

test('shift+wheel pans horizontally; line/page delta modes are normalised', () => {
  assert.deepStrictEqual(wheelIntent({ deltaY: 40, shiftKey: true }), { type: 'pan', dx: -40, dy: 0 });
  assert.deepStrictEqual(wheelIntent({ deltaY: 3, deltaMode: 1 }), { type: 'pan', dx: 0, dy: -48 });
  assert.deepStrictEqual(wheelIntent({ deltaY: 1, deltaMode: 2 }), { type: 'pan', dx: 0, dy: -800 });
});

test('ctrl/cmd+wheel (and trackpad pinch) zooms, capped per event', () => {
  const zIn = wheelIntent({ deltaY: -4, ctrlKey: true });
  assert.strictEqual(zIn.type, 'zoom');
  assert.ok(zIn.factor > 1 && zIn.factor < 1.05, `small pinch step, got ${zIn.factor}`);
  assert.strictEqual(wheelIntent({ deltaY: 100, metaKey: true }).factor, 1 / 1.25);
  assert.strictEqual(wheelIntent({ deltaY: -100, ctrlKey: true }).factor, 1.25);
});

test('wheel over scrollable card content stays native unless ctrl zooms', () => {
  assert.deepStrictEqual(wheelIntent({ deltaY: 30, contentCanScroll: true }), { type: 'native' });
  assert.strictEqual(wheelIntent({ deltaY: 30, contentCanScroll: true, ctrlKey: true }).type, 'zoom');
});

test('non-finite wheel deltas are treated as zero', () => {
  assert.deepStrictEqual(wheelIntent({ deltaX: NaN, deltaY: Infinity }), { type: 'pan', dx: 0, dy: 0 });
});

// ── Keyboard ─────────────────────────────────────────────────────────────────

test('ctrl/cmd + = / - / 0 zoom in, out and reset', () => {
  assert.deepStrictEqual(keyIntent({ key: '=', ctrlKey: true }), { type: 'zoomIn' });
  assert.deepStrictEqual(keyIntent({ key: '+', metaKey: true, shiftKey: true }), { type: 'zoomIn' });
  assert.deepStrictEqual(keyIntent({ key: '-', ctrlKey: true }), { type: 'zoomOut' });
  assert.deepStrictEqual(keyIntent({ key: '0', metaKey: true }), { type: 'zoomReset' });
});

test('Shift+1 fits to content (by physical key, so it works on any layout)', () => {
  assert.deepStrictEqual(keyIntent({ key: '!', code: 'Digit1', shiftKey: true }), { type: 'fit' });
  assert.strictEqual(keyIntent({ key: '1', code: 'Digit1' }), null);
});

test('arrow keys pan 80 px (Shift 400 px) only when the surface is focused', () => {
  assert.deepStrictEqual(keyIntent({ key: 'ArrowRight', surfaceFocused: true }), { type: 'pan', dx: -KEY_PAN_STEP, dy: 0 });
  assert.deepStrictEqual(keyIntent({ key: 'ArrowUp', shiftKey: true, surfaceFocused: true }), { type: 'pan', dx: 0, dy: KEY_PAN_STEP_LARGE });
  assert.strictEqual(keyIntent({ key: 'ArrowRight' }), null);
});

test('no shortcuts fire while a text field has focus or Alt is held', () => {
  assert.strictEqual(keyIntent({ key: '=', ctrlKey: true, textFocus: true }), null);
  assert.strictEqual(keyIntent({ key: '!', code: 'Digit1', shiftKey: true, textFocus: true }), null);
  assert.strictEqual(keyIntent({ key: 'ArrowLeft', surfaceFocused: true, altKey: true }), null);
});

let passed = 0; let failed = 0;
for (const { name, fn } of tests) {
  try { await fn(); passed++; console.log(`  ✓ ${name}`); }
  catch (err) { failed++; console.error(`  ✗ ${name}`); console.error(`    ${err.message}`); }
}
console.log(`\nGesture tests: ${passed} passed, ${failed} failed`);
if (failed > 0) process.exit(1);
