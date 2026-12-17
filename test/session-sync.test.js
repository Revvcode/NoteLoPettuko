/**
 * NoteLoPettuko — reconnect sync planning (offline, deterministic)
 *
 * Drives buildHello / planSync from src/js/sessionSync.js, which decide what
 * each side sends or removes when the data channel (re)opens.
 */
import assert from 'assert';
import { buildHello, planSync, peerIsNewer, MAX_SYNC_IDS } from '../src/js/sessionSync.js';
import { geometryFields, sanitizeGeometry } from '../src/js/geometry.js';

const tests = [];
const test = (name, fn) => tests.push({ name, fn });

test('a peer with an empty canvas (just refreshed) is sent everything', () => {
  const { toSend, toDelete } = planSync(['a', 'b', 'c'], buildHello([], []));
  assert.deepStrictEqual(toSend, ['a', 'b', 'c']);
  assert.deepStrictEqual(toDelete, []);
});

test('a peer that already has every block is sent nothing', () => {
  const { toSend, toDelete } = planSync(['a', 'b'], buildHello(['b', 'a'], []));
  assert.deepStrictEqual(toSend, []);
  assert.deepStrictEqual(toDelete, []);
});

test('blocks the peer deleted while apart are removed, not re-sent', () => {
  const { toSend, toDelete } = planSync(['a', 'b', 'c'], buildHello(['a'], ['b']));
  assert.deepStrictEqual(toDelete, ['b']);
  assert.deepStrictEqual(toSend, ['c']);
});

test('both sides converge on the union after independent changes', () => {
  const sideA = ['shared', 'onlyA'];
  const sideB = ['shared', 'onlyB'];
  const planA = planSync(sideA, buildHello(sideB, []));
  const planB = planSync(sideB, buildHello(sideA, []));
  assert.deepStrictEqual(planA.toSend, ['onlyA']);
  assert.deepStrictEqual(planB.toSend, ['onlyB']);
  const finalA = new Set([...sideA, ...planB.toSend]);
  const finalB = new Set([...sideB, ...planA.toSend]);
  assert.deepStrictEqual([...finalA].sort(), [...finalB].sort());
});

test('a wipe made while the peer was offline propagates via tombstones', () => {
  // Side A wiped a and b (now tombstones) and then added c.
  const helloFromA = buildHello(['c'], ['a', 'b']);
  const planB = planSync(['a', 'b'], helloFromA);
  assert.deepStrictEqual(planB.toDelete, ['a', 'b']);
  assert.deepStrictEqual(planB.toSend, []);
});

test('malformed or hostile hello fields are ignored', () => {
  for (const bad of [null, {}, { ids: 'a', deleted: 5 }, { ids: [1, {}, '../x', 'a b'] }]) {
    const { toSend, toDelete } = planSync(['a'], bad);
    assert.deepStrictEqual(toSend, ['a']);
    assert.deepStrictEqual(toDelete, []);
  }
});

test('hello size is bounded', () => {
  const many = Array.from({ length: MAX_SYNC_IDS + 50 }, (_, i) => `id_${i}`);
  const hello = buildHello(many, many);
  assert.strictEqual(hello.ids.length, MAX_SYNC_IDS);
  assert.strictEqual(hello.deleted.length, MAX_SYNC_IDS);
  assert.strictEqual(hello.type, 'sync_hello');
});

test('hello carries protocolVersion and a newer peer is detected', () => {
  const hello = buildHello(['a'], [], 3);
  assert.strictEqual(hello.protocolVersion, 3);
  assert.strictEqual(peerIsNewer(hello, 2), true);
  assert.strictEqual(peerIsNewer(hello, 3), false);
  // Hellos from older builds have no version: never "newer".
  assert.strictEqual('protocolVersion' in buildHello([], []), false);
  assert.strictEqual(peerIsNewer(buildHello([], []), 2), false);
  assert.strictEqual(peerIsNewer({ protocolVersion: '9' }, 2), false);
});

test('a v2 %-only packet and a v3 packet for the same block resolve to the same world spot', () => {
  // What a v3 sender writes for a re-sent block, and what a v2 receiver of
  // that same packet would have read (the % fields alone).
  for (const geo of [{ x: 480, y: 330 }, { x: -1234, y: 5678, w: 400, h: 220 }, { x: 17, y: 911 }]) {
    const v3 = { type: 'text', id: 'a', content: 'hi', ...geometryFields(geo) };
    const { x, y, w, h, ...v2 } = v3;
    const fromV3 = sanitizeGeometry(v3);
    const fromV2 = sanitizeGeometry(v2);
    assert.strictEqual(fromV3.source, 'world');
    assert.strictEqual(fromV2.source, 'legacy');
    assert.deepStrictEqual({ ...fromV2, source: 'world' }, fromV3);
  }
});

let passed = 0; let failed = 0;
for (const { name, fn } of tests) {
  try { await fn(); passed++; console.log(`  ✓ ${name}`); }
  catch (err) { failed++; console.error(`  ✗ ${name}`); console.error(`    ${err.message}`); }
}
console.log(`\nSession sync tests: ${passed} passed, ${failed} failed`);
if (failed > 0) process.exit(1);
