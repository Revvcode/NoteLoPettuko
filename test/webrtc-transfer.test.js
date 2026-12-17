/**
 * NoteLoPettuko — WebRTC file-transfer protocol bounds (offline, deterministic)
 *
 * Drives WebRTCManager.handleIncomingData / sendFile directly in Node with
 * crafted packets. No RTCPeerConnection, no network, no globals beyond what
 * Node 22+ provides (Blob, URL.createObjectURL, ArrayBuffer). This validates
 * the incoming-transfer protocol guards without a browser.
 */
import assert from 'assert';
import { WebRTCManager, CHUNK_SIZE as CHUNK } from '../src/js/webrtc.js';

function makeManager() {
  const m = new WebRTCManager({ sendSignal() {} });
  m.rejections = [];
  m.completions = [];
  m.starts = [];
  m.on('onFileTransferRejected', (id, reason) => m.rejections.push({ id, reason }));
  m.on('onFileComplete', (item) => m.completions.push(item));
  m.on('onFileStart', (pkt) => m.starts.push(pkt));
  return m;
}

const text = (m, obj) => m.handleIncomingData(JSON.stringify(obj));
// Build a self-describing chunk frame: [u8 idLen][id][u32 index][payload].
const frame = (id, index, bytes) => {
  const idBytes = new TextEncoder().encode(id);
  const buf = new ArrayBuffer(1 + idBytes.length + 4 + bytes);
  const u8 = new Uint8Array(buf);
  u8[0] = idBytes.length;
  u8.set(idBytes, 1);
  new DataView(buf).setUint32(1 + idBytes.length, index);
  return buf;
};
const chunk = (m, index, bytes, id = 'f1') => m.handleIncomingData(frame(id, index, bytes));

const validStart = (size, extra = {}) => ({
  type: 'file_start', id: 'f1', name: 'a.bin', fileType: 'file',
  size, totalChunks: Math.ceil(size / CHUNK), mimeType: '', xPct: 50, yPct: 20, ...extra
});

/* ─── Incoming bounds ──────────────────────────────────────────────────── */

const tests = [];
const test = (name, fn) => tests.push({ name, fn });

test('rejects a file_start with an oversized declared size', () => {
  const m = makeManager();
  text(m, validStart(100 * 1024 * 1024 + 1));
  assert.strictEqual(m.rejections.length, 1);
  assert.strictEqual(m.rejections[0].reason, 'invalid file size');
  assert.strictEqual(m.incomingFiles.size, 0);
});

test('rejects a file_start with a non-integer/negative/bad size', () => {
  for (const bad of [{ size: -5 }, { size: NaN }, { size: 1.5 }]) {
    const m = makeManager();
    text(m, validStart(bad.size));
    assert.strictEqual(m.rejections[0].reason, 'invalid file size');
  }
});

test('rejects a file_start with an impossible chunk count', () => {
  const m = makeManager();
  text(m, validStart(2 * CHUNK, { totalChunks: 999999 }));
  assert.strictEqual(m.rejections[0].reason, 'invalid chunk count');
});

test('rejects chunk metadata inconsistent with declared size', () => {
  const m = makeManager();
  text(m, validStart(2 * CHUNK, { totalChunks: 1 }));
  assert.strictEqual(m.rejections[0].reason, 'inconsistent chunk metadata');
});

test('accepts a complete well-formed transfer', () => {
  const m = makeManager();
  const size = 2 * CHUNK;
  text(m, validStart(size));
  assert.strictEqual(m.incomingFiles.size, 1);
  for (let i = 0; i < 2; i++) chunk(m, i, CHUNK);
  text(m, { type: 'file_complete', id: 'f1' });
  assert.strictEqual(m.completions.length, 1);
  assert.strictEqual(m.completions[0].size, size);
  assert.strictEqual(m.completions[0].name, 'a.bin');
  assert.strictEqual(m.incomingFiles.size, 0);
});

const completeSmall = (startExtra) => {
  const m = makeManager();
  text(m, { ...validStart(CHUNK), xPct: undefined, yPct: undefined, ...startExtra });
  chunk(m, 0, CHUNK);
  text(m, { type: 'file_complete', id: 'f1' });
  return m.completions[0];
};

test('a v3 file_start places the file at its world x/y (preferred over %)', () => {
  const item = completeSmall({ x: -300.4, y: 1200, xPct: 99, yPct: 99 });
  assert.deepStrictEqual({ x: item.x, y: item.y }, { x: -300, y: 1200 });
});

test('a v2 file_start (% only) converts through the fixed 1280x800 frame', () => {
  const item = completeSmall({ xPct: 50, yPct: 20 });
  assert.deepStrictEqual({ x: item.x, y: item.y }, { x: 640, y: 160 });
});

test('a file_start with no usable geometry carries no position (UI spawns it)', () => {
  const item = completeSmall({ x: 'evil', y: null });
  assert.strictEqual('x' in item, false);
  assert.strictEqual('xPct' in item, false);
});

test('rejects an oversized binary chunk', () => {
  const m = makeManager();
  text(m, validStart(CHUNK));
  chunk(m, 0, CHUNK + 1);
  assert.strictEqual(m.rejections[0].reason, 'invalid chunk size');
});

test('rejects a zero-length binary chunk', () => {
  const m = makeManager();
  text(m, validStart(CHUNK));
  chunk(m, 0, 0);
  assert.strictEqual(m.rejections[0].reason, 'invalid chunk size');
});

test('rejects chunk bytes that would exceed the declared size', () => {
  const m = makeManager();
  // Declared size is not a multiple of CHUNK -> the final chunk is short.
  text(m, validStart(CHUNK + 10));
  chunk(m, 0, CHUNK);
  // A hostile peer fills the final slot with a full-size chunk: receivedBytes +
  // this chunk > declared size -> overflow guard must refuse it.
  chunk(m, 1, CHUNK);
  assert.strictEqual(m.rejections.at(-1).reason, 'invalid chunk size');
  // And the transfer is torn down so no partial file lingers.
  assert.strictEqual(m.incomingFiles.size, 0);
});

test('rejects out-of-order chunks', () => {
  const m = makeManager();
  text(m, validStart(2 * CHUNK));
  chunk(m, 1, CHUNK);
  assert.strictEqual(m.rejections[0].reason, 'out-of-order chunk');
});

test('rejects a duplicated chunk', () => {
  const m = makeManager();
  text(m, validStart(2 * CHUNK));
  chunk(m, 0, CHUNK);
  chunk(m, 0, CHUNK);
  assert.strictEqual(m.rejections[0].reason, 'out-of-order chunk');
});

test('drops malformed frames and frames for unknown transfers without buffering', () => {
  const m = makeManager();
  text(m, validStart(CHUNK));
  m.handleIncomingData(new ArrayBuffer(3));          // too short for a header
  m.handleIncomingData(new ArrayBuffer(CHUNK));      // idLen byte 0 -> no id
  chunk(m, 0, 100, 'nope');                          // unknown transfer id
  assert.strictEqual(m.rejections.length, 0);
  assert.strictEqual(m.incomingFiles.get('f1').receivedChunks, 0);
});

test('routes interleaved frames of two concurrent transfers correctly', () => {
  const m = makeManager();
  text(m, validStart(CHUNK + 5, { id: 'a' }));
  text(m, validStart(CHUNK + 9, { id: 'b' }));
  chunk(m, 0, CHUNK, 'a');
  chunk(m, 0, CHUNK, 'b');
  chunk(m, 1, 9, 'b');
  chunk(m, 1, 5, 'a');
  text(m, { type: 'file_complete', id: 'b' });
  text(m, { type: 'file_complete', id: 'a' });
  assert.strictEqual(m.rejections.length, 0);
  assert.deepStrictEqual(m.completions.map((c) => [c.id, c.size]), [['b', CHUNK + 9], ['a', CHUNK + 5]]);
});

test('accepts a zero-byte file', () => {
  const m = makeManager();
  text(m, validStart(0, { totalChunks: 1 }));
  text(m, { type: 'file_complete', id: 'f1' });
  assert.strictEqual(m.rejections.length, 0);
  assert.strictEqual(m.completions[0].size, 0);
});

test('rejects a file_start with an unsafe id', () => {
  const m = makeManager();
  text(m, validStart(CHUNK, { id: '../evil id' }));
  assert.strictEqual(m.rejections[0].reason, 'invalid file id');
  assert.strictEqual(m.incomingFiles.size, 0);
});

test('rejects an incomplete transfer (fewer chunks than declared)', () => {
  const m = makeManager();
  text(m, validStart(2 * CHUNK));
  chunk(m, 0, CHUNK);
  text(m, { type: 'file_complete', id: 'f1' });
  assert.strictEqual(m.rejections[0].reason, 'incomplete file transfer');
});

test('rejects a complete where received size does not match declared size', () => {
  const m = makeManager();
  text(m, validStart(2 * CHUNK));
  // chunk 0 full, chunk 1 only half as large
  chunk(m, 0, CHUNK);
  chunk(m, 1, CHUNK / 2);
  text(m, { type: 'file_complete', id: 'f1' });
  assert.strictEqual(m.rejections[0].reason, 'incomplete file transfer');
});

test('caps the number of simultaneous incoming transfers', () => {
  const m = makeManager();
  for (let i = 0; i < 3; i++) text(m, validStart(CHUNK, { id: `f${i}` }));
  assert.strictEqual(m.incomingFiles.size, 3);
  text(m, validStart(CHUNK, { id: 'f4th' }));
  assert.strictEqual(m.rejections[0].reason, 'too many concurrent transfers');
  assert.strictEqual(m.incomingFiles.size, 3);
});

test('rejects file_start with no id', () => {
  const m = makeManager();
  text(m, { type: 'file_start', name: 'x', size: CHUNK, totalChunks: 1 });
  assert.strictEqual(m.rejections[0].reason, 'invalid file id');
});

test('a stunted transfer never accumulates chunk memory', () => {
  const m = makeManager();
  text(m, validStart(2 * CHUNK));
  // A stray frame for a different transfer id is dropped rather than buffered.
  chunk(m, 0, CHUNK, 'other');
  // On complete, the partially-filled transfer is rejected and freed.
  text(m, { type: 'file_complete', id: 'f1' });
  assert.strictEqual(m.rejections[0].reason, 'incomplete file transfer');
  assert.strictEqual(m.incomingFiles.size, 0);
  assert.strictEqual(m.completions.length, 0);
});

/* ── sendFile guards ───────────────────────────────────────────────────── */

test('sendFile refuses an oversized file before sending a header', async () => {
  const m = makeManager();
  m.dataChannel = { readyState: 'open', bufferedAmount: 0, send() {}, close() {} };
  const big = new ArrayBuffer(100 * 1024 * 1024 + 1);
  const ok = await m.sendFile('id', 'big.bin', 'file', big);
  assert.strictEqual(ok, false);
  assert.strictEqual(m.rejections[0].reason, 'file too large');
});

test('sendFile chunks a small file with ordered headers and a complete signal', async () => {
  const m = makeManager();
  const sent = [];
  const dc = {
    readyState: 'open',
    bufferedAmount: 0,
    send(d) { sent.push(d); },
    close() { this.readyState = 'closed'; }
  };
  m.dataChannel = dc;
  const payload = new Uint8Array(2 * CHUNK + 100).fill(7).buffer;
  const ok = await m.sendFile('id9', 'small.bin', 'file', payload, '', { x: 128, y: -80 });
  assert.strictEqual(ok, true);
  // 1 file_start + 3 self-describing binary frames + 1 file_complete
  const binaryFrames = sent.filter((d) => typeof d !== 'string');
  const start = sent.find((d) => typeof d === 'string' && d.includes('"file_start"'));
  const complete = sent.find((d) => typeof d === 'string' && d.includes('"file_complete"'));
  assert.strictEqual(binaryFrames.length, 3);
  assert.strictEqual(sent.length, 5);
  assert.ok(start && JSON.parse(start).size === 2 * CHUNK + 100);
  assert.ok(complete);
  assert.strictEqual(JSON.parse(start).totalChunks, 3);
  // v3 dual-write: world x/y plus the derived legacy % for v2 peers.
  const s = JSON.parse(start);
  assert.deepStrictEqual({ x: s.x, y: s.y, xPct: s.xPct, yPct: s.yPct }, { x: 128, y: -80, xPct: 10, yPct: -10 });
});

test('sendFile output round-trips through a receiver byte-for-byte', async () => {
  const sender = makeManager();
  const receiver = makeManager();
  sender.dataChannel = {
    readyState: 'open', bufferedAmount: 0, close() {},
    send(d) { receiver.handleIncomingData(d); }
  };
  const bytes = new Uint8Array(3 * CHUNK + 1234);
  for (let i = 0; i < bytes.length; i++) bytes[i] = (i * 31) & 0xff;
  // A Blob input exercises the windowed disk-read path.
  const ok = await sender.sendFile('rt_1', 'r.bin', 'file', new Blob([bytes]), 'application/x-test');
  assert.strictEqual(ok, true);
  assert.strictEqual(receiver.rejections.length, 0);
  const got = new Uint8Array(await receiver.completions[0].blob.arrayBuffer());
  assert.strictEqual(got.length, bytes.length);
  assert.ok(got.every((b, i) => b === bytes[i]));
});

test('sendFile waits for the buffer to drain instead of overfilling it', async () => {
  const m = makeManager();
  let maxBuffered = 0;
  const listeners = {};
  const dc = {
    readyState: 'open', bufferedAmount: 0, close() {},
    addEventListener(t, f) { listeners[t] = f; },
    removeEventListener(t) { delete listeners[t]; },
    send(d) {
      this.bufferedAmount += d.byteLength || d.length;
      maxBuffered = Math.max(maxBuffered, this.bufferedAmount);
      // Simulate the network draining the buffer asynchronously.
      setTimeout(() => {
        this.bufferedAmount = 0;
        if (listeners.bufferedamountlow) listeners.bufferedamountlow();
      }, 1);
    }
  };
  m.dataChannel = dc;
  const ok = await m.sendFile('bp_1', 'big.bin', 'file', new ArrayBuffer(80 * CHUNK));
  assert.strictEqual(ok, true);
  assert.ok(maxBuffered <= 2 * 1024 * 1024 + 64 * 1024, `buffer peaked at ${maxBuffered}`);
});

/* ── Runner ────────────────────────────────────────────────────────────── */

let passed = 0; let failed = 0;
for (const { name, fn } of tests) {
  try { await fn(); passed++; console.log(`  ✓ ${name}`); }
  catch (err) { failed++; console.error(`  ✗ ${name}`); console.error(`    ${err.message}`); }
}
console.log(`\nWebRTC transfer tests: ${passed} passed, ${failed} failed`);
if (failed > 0) process.exit(1);