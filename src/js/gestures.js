/**
 * NoteLoPettuko — gesture arbiter logic (v1.1 open canvas)
 *
 * Pure, DOM-free decisions for the single Pointer Events arbiter on
 * `.canvas-surface`. The DOM layer classifies each pointerdown target, feeds
 * normalised events into `reduceGesture`, and carries out the intents it
 * returns (setPointerCapture, camera pan/zoom, block drag, sketch strokes…).
 *
 * Event shapes (screen px relative to the surface, `t` in ms):
 *   { type: 'down',   id, x, y, t, pointerType: 'mouse'|'touch'|'pen', button, target: { kind, blockId? } }
 *   { type: 'move',   id, x, y, t }
 *   { type: 'up',     id, x, y, t }
 *   { type: 'cancel', id }
 *   { type: 'key',    key: ' ', down: boolean }   // Space for space-pan
 *   { type: 'focus',  textFocus: boolean }        // a text field gained/lost focus
 *
 * Target kinds, decided by the DOM from `closest()`:
 *   'empty'   bare canvas            'header'  a card's drag header
 *   'body'    a card body            'resize'  a resize handle
 *   'sketch'  a sketch <canvas>      'control' button, a, audio, video, input, select…
 *   'text'    textarea / contenteditable / editing card
 *   'iframe'  an embed (events rarely reach us; treated as native)
 *
 * Intents (all plain objects, `type` first):
 *   capture {id}            — call setPointerCapture now (deferred until needed)
 *   tap {x, y, kind, blockId}
 *   panStart / pan {dx, dy} / panEnd             — dx/dy: screen delta since last pan
 *   dragStart {blockId} / dragMove {blockId, dx, dy} / dragEnd / dragCancel
 *   resizeStart / resizeMove {blockId, dx, dy} / resizeEnd / resizeCancel
 *       — drag/resize dx/dy: screen delta from the start (divide by zoom)
 *   strokeStart {x, y} / strokeMove {x, y} / strokeEnd / strokeCancel
 *   pinchStart / pinch {scale, cx, cy, dx, dy} / pinchEnd — feed to camera.applyPinch
 *   cursor {value: 'grab'|'grabbing'|null}
 *
 * Unit-tested in test/gestures.test.js. Spec: docs/CANVAS-V1.1-SPEC.md §5.
 */

export const PAN_THRESHOLD_PX = 8;          // spec Q10: movement before a body/empty press pans
export const SKETCH_PINCH_WINDOW_MS = 150;  // spec Q12: 2nd finger this soon turns a stroke into a pinch
export const KEY_PAN_STEP = 80;             // spec Q13
export const KEY_PAN_STEP_LARGE = 400;
export const WHEEL_ZOOM_SPEED = 0.01;
export const WHEEL_ZOOM_MAX_STEP = 1.25;    // per-event zoom factor cap (a mouse-wheel notch)

const NATIVE_KINDS = new Set(['control', 'text', 'iframe']);

export function initialGestureState() {
  return {
    mode: 'idle',       // idle | pending | pan | drag | resize | draw | pinch
    pointers: [],       // tracked pointers only: [{ id, x, y, type }]
    primary: null,      // id of the pointer driving pending/pan/drag/resize/draw
    start: null,        // { x, y } where the primary went down
    last: null,         // last pan position, or last pinch { mid, dist }
    kind: null,         // target kind of the primary press
    blockId: null,
    strokeAt: 0,        // t of strokeStart
    strokeType: null,   // pointerType that is drawing
    spaceDown: false,
    spacePan: false,    // current pan was started with Space held
    textFocus: false
  };
}

const dist = (a, b) => Math.hypot(a.x - b.x, a.y - b.y);
const mid = (a, b) => ({ x: (a.x + b.x) / 2, y: (a.y + b.y) / 2 });

const findPointer = (s, id) => s.pointers.find((q) => q.id === id);

function withPointer(s, id, p) {
  return { ...s, pointers: [...s.pointers.filter((q) => q.id !== id), { ...p, id }] };
}

function withoutPointer(s, id) {
  return { ...s, pointers: s.pointers.filter((q) => q.id !== id) };
}

const idle = (s) => ({
  ...s, mode: 'idle', primary: null, start: null, last: null, kind: null,
  blockId: null, strokeAt: 0, strokeType: null, spacePan: false
});

function pinchSnapshot(s) {
  const [a, b] = s.pointers;
  return { mid: mid(a, b), dist: dist(a, b) };
}

// What ending the current single-pointer gesture emits (on a cancel, or when a
// second finger turns it into a pinch).
function abortIntents(s) {
  switch (s.mode) {
    case 'pan': return [{ type: 'panEnd' }];
    case 'drag': return [{ type: 'dragCancel', blockId: s.blockId }];
    case 'resize': return [{ type: 'resizeCancel', blockId: s.blockId }];
    case 'draw': return [{ type: 'strokeCancel' }];
    default: return [];
  }
}

function startPrimary(s, ev, mode) {
  const next = {
    ...withPointer(s, ev.id, { x: ev.x, y: ev.y, type: ev.pointerType }),
    mode,
    primary: ev.id,
    start: { x: ev.x, y: ev.y },
    last: { x: ev.x, y: ev.y },
    kind: ev.target?.kind ?? null,
    blockId: ev.target?.blockId ?? null
  };
  const intents = [];
  if (mode === 'pan') intents.push({ type: 'capture', id: ev.id }, { type: 'panStart' });
  if (mode === 'drag') intents.push({ type: 'capture', id: ev.id }, { type: 'dragStart', blockId: next.blockId });
  if (mode === 'resize') intents.push({ type: 'capture', id: ev.id }, { type: 'resizeStart', blockId: next.blockId });
  if (mode === 'draw') {
    next.strokeAt = ev.t ?? 0;
    next.strokeType = ev.pointerType;
    intents.push({ type: 'capture', id: ev.id }, { type: 'strokeStart', x: ev.x, y: ev.y });
  }
  return { state: next, intents };
}

const modeForKind = (kind) => ({ header: 'drag', resize: 'resize', sketch: 'draw', empty: 'pending', body: 'pending' })[kind] ?? null;

function onDown(s, ev) {
  const kind = ev.target?.kind ?? 'empty';
  const tracked = s.pointers.length;
  const none = { state: s, intents: [] };

  if (ev.pointerType === 'mouse') {
    if (tracked > 0) return none;
    if (ev.button === 1) return startPrimary(s, ev, 'pan'); // middle-drag pans
    if (ev.button !== 0) return none;
    if (s.spaceDown) {
      const r = startPrimary({ ...s, spacePan: true }, ev, 'pan');
      r.intents.push({ type: 'cursor', value: 'grabbing' });
      return r;
    }
    if (NATIVE_KINDS.has(kind) || kind === 'body') return none; // body: native text selection
    return startPrimary(s, ev, modeForKind(kind) ?? 'pending');
  }

  // touch / pen
  if (tracked === 0) {
    if (NATIVE_KINDS.has(kind)) return none;
    const mode = modeForKind(kind);
    return mode ? startPrimary(s, ev, mode) : none;
  }

  // Only two touches make a pinch: a pen or mouse already down is never
  // paired with a finger.
  if (tracked === 1 && ev.pointerType === 'touch' && s.pointers[0].type === 'touch') {
    // (A pen stroke never gets here: the type check above keeps it drawing.)
    if (s.mode === 'draw' && (ev.t ?? 0) - s.strokeAt > SKETCH_PINCH_WINDOW_MS) return none;
    const intents = abortIntents(s);
    let next = withPointer(s, ev.id, { x: ev.x, y: ev.y, type: ev.pointerType });
    next = { ...next, mode: 'pinch', primary: null, blockId: null, strokeAt: 0, strokeType: null };
    next.last = pinchSnapshot(next);
    // The first finger may not have been captured yet (pending press).
    for (const q of next.pointers) intents.push({ type: 'capture', id: q.id });
    intents.push({ type: 'pinchStart' });
    return { state: next, intents };
  }

  return none; // third finger, extra pens/mice
}

function onMove(s, ev) {
  const p = findPointer(s, ev.id);
  if (!p) return { state: s, intents: [] };
  let next = withPointer(s, ev.id, { ...p, x: ev.x, y: ev.y });
  const intents = [];

  switch (s.mode) {
    case 'pending': {
      if (dist(next.start, ev) <= PAN_THRESHOLD_PX) break;
      intents.push(
        { type: 'capture', id: ev.id },
        { type: 'panStart' },
        { type: 'pan', dx: ev.x - next.start.x, dy: ev.y - next.start.y }
      );
      next = { ...next, mode: 'pan', last: { x: ev.x, y: ev.y } };
      break;
    }
    case 'pan':
      intents.push({ type: 'pan', dx: ev.x - next.last.x, dy: ev.y - next.last.y });
      next = { ...next, last: { x: ev.x, y: ev.y } };
      break;
    case 'drag':
      intents.push({ type: 'dragMove', blockId: s.blockId, dx: ev.x - s.start.x, dy: ev.y - s.start.y });
      break;
    case 'resize':
      intents.push({ type: 'resizeMove', blockId: s.blockId, dx: ev.x - s.start.x, dy: ev.y - s.start.y });
      break;
    case 'draw':
      if (ev.id === s.primary) intents.push({ type: 'strokeMove', x: ev.x, y: ev.y });
      break;
    case 'pinch': {
      const snap = pinchSnapshot(next);
      const scale = s.last.dist > 0 && snap.dist > 0 ? snap.dist / s.last.dist : 1;
      intents.push({
        type: 'pinch', scale, cx: snap.mid.x, cy: snap.mid.y,
        dx: snap.mid.x - s.last.mid.x, dy: snap.mid.y - s.last.mid.y
      });
      next = { ...next, last: snap };
      break;
    }
    default:
      break;
  }
  return { state: next, intents };
}

function onEnd(s, ev, cancelled) {
  if (!findPointer(s, ev.id)) return { state: s, intents: [] };
  const intents = [];

  if (s.mode === 'pinch') {
    intents.push({ type: 'pinchEnd' });
    const rest = withoutPointer(s, ev.id);
    const [p] = rest.pointers;
    if (!p) return { state: idle(rest), intents };
    // The finger still down keeps panning from where it is, with no jump —
    // also when the other one was cancelled rather than lifted.
    intents.push({ type: 'panStart' });
    return {
      state: { ...idle(rest), mode: 'pan', primary: p.id, start: { x: p.x, y: p.y }, last: { x: p.x, y: p.y } },
      intents
    };
  }

  if (ev.id !== s.primary) return { state: withoutPointer(s, ev.id), intents };

  if (cancelled) {
    // An OS / browser pointercancel (palm rejection, a system gesture) keeps
    // the partial stroke: only the quick second finger, which is a pinch
    // handoff (onDown), erases it.
    if (s.mode === 'draw') intents.push({ type: 'strokeEnd' });
    else intents.push(...abortIntents(s));
  } else {
    switch (s.mode) {
      case 'pending': intents.push({ type: 'tap', x: s.start.x, y: s.start.y, kind: s.kind, blockId: s.blockId }); break;
      case 'pan': intents.push({ type: 'panEnd' }); break;
      case 'drag': intents.push({ type: 'dragEnd', blockId: s.blockId }); break;
      case 'resize': intents.push({ type: 'resizeEnd', blockId: s.blockId }); break;
      case 'draw': intents.push({ type: 'strokeEnd' }); break;
      default: break;
    }
  }
  if (s.spacePan) intents.push({ type: 'cursor', value: s.spaceDown ? 'grab' : null });
  return { state: idle(withoutPointer(s, ev.id)), intents };
}

function onKey(s, ev) {
  if (ev.key !== ' ') return { state: s, intents: [] };
  if (ev.down) {
    if (s.spaceDown || s.textFocus) return { state: s, intents: [] };
    return { state: { ...s, spaceDown: true }, intents: s.spacePan ? [] : [{ type: 'cursor', value: 'grab' }] };
  }
  if (!s.spaceDown) return { state: s, intents: [] };
  // Releasing Space mid-pan keeps the pan going; the cursor resets on pointer up.
  return { state: { ...s, spaceDown: false }, intents: s.spacePan ? [] : [{ type: 'cursor', value: null }] };
}

function onFocus(s, ev) {
  const textFocus = !!ev.textFocus;
  if (textFocus && s.spaceDown && !s.spacePan) {
    return { state: { ...s, textFocus, spaceDown: false }, intents: [{ type: 'cursor', value: null }] };
  }
  return { state: { ...s, textFocus }, intents: [] };
}

/**
 * Advance the arbiter by one event.
 * @returns {{ state: object, intents: object[] }}
 */
export function reduceGesture(state, ev) {
  const s = state || initialGestureState();
  if (!ev || typeof ev !== 'object') return { state: s, intents: [] };
  switch (ev.type) {
    case 'down': return onDown(s, ev);
    case 'move': return onMove(s, ev);
    case 'up': return onEnd(s, ev, false);
    case 'cancel': return onEnd(s, ev, true);
    case 'key': return onKey(s, ev);
    case 'focus': return onFocus(s, ev);
    default: return { state: s, intents: [] };
  }
}

/**
 * Decide what a wheel event does (spec Q11).
 * `contentCanScroll`: the DOM's answer to "can the card under the cursor still
 * scroll in this wheel's direction?" (false over empty canvas).
 *
 * @returns {{ type:'zoom', factor:number } | { type:'pan', dx:number, dy:number } | { type:'native' }}
 *   pan dx/dy are camera deltas (feed to camera.panBy); zoom factor goes to camera.zoomAt at the cursor.
 */
export function wheelIntent({ deltaX = 0, deltaY = 0, deltaMode = 0, ctrlKey = false, metaKey = false, shiftKey = false, contentCanScroll = false } = {}) {
  const unit = deltaMode === 1 ? 16 : deltaMode === 2 ? 800 : 1;
  let dx = (Number.isFinite(deltaX) ? deltaX : 0) * unit;
  let dy = (Number.isFinite(deltaY) ? deltaY : 0) * unit;
  if (ctrlKey || metaKey) {
    const factor = Math.exp(-dy * WHEEL_ZOOM_SPEED);
    return { type: 'zoom', factor: Math.min(Math.max(factor, 1 / WHEEL_ZOOM_MAX_STEP), WHEEL_ZOOM_MAX_STEP) };
  }
  if (contentCanScroll) return { type: 'native' };
  if (shiftKey && dx === 0) { dx = dy; dy = 0; }
  return { type: 'pan', dx: -dx || 0, dy: -dy || 0 }; // `|| 0` avoids -0
}

/**
 * Decide what a keydown does (spec Q13). Returns null for keys we leave alone.
 * `textFocus`: focus is in a text field. `surfaceFocused`: the canvas surface
 * itself has focus (arrow keys only pan then).
 *
 * @returns {{ type:'zoomIn'|'zoomOut'|'zoomReset'|'fit' } | { type:'pan', dx:number, dy:number } | null}
 *   pan dx/dy are camera deltas: ArrowRight shows what's to the right (dx < 0).
 */
export function keyIntent({ key, code, ctrlKey = false, metaKey = false, shiftKey = false, altKey = false, textFocus = false, surfaceFocused = false } = {}) {
  if (textFocus || altKey) return null;
  const mod = ctrlKey || metaKey;
  if (mod) {
    if (key === '=' || key === '+') return { type: 'zoomIn' };
    if (key === '-' || key === '_') return { type: 'zoomOut' };
    if (key === '0') return { type: 'zoomReset' };
    return null;
  }
  if (shiftKey && code === 'Digit1') return { type: 'fit' };
  if (!surfaceFocused) return null;
  const step = shiftKey ? KEY_PAN_STEP_LARGE : KEY_PAN_STEP;
  switch (key) {
    case 'ArrowLeft': return { type: 'pan', dx: step, dy: 0 };
    case 'ArrowRight': return { type: 'pan', dx: -step, dy: 0 };
    case 'ArrowUp': return { type: 'pan', dx: 0, dy: step };
    case 'ArrowDown': return { type: 'pan', dx: 0, dy: -step };
    default: return null;
  }
}
