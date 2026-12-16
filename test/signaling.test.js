/**
 * NoteLoPettuko — Signaling integration tests (against a running `wrangler dev`)
 *
 * These exercise the Cloudflare partyserver room relay end-to-end over real
 * WebSockets (Node 22+ global WebSocket — no `ws` dependency). They must be
 * run with the party dev server up:
 *
 *   npm run party:dev:test
 *   (= wrangler dev --var HEARTBEAT_TIMEOUT_MS:3000 --var ROOM_TTL_MS:8000
 *      --var TEST_HOOKS:1 — a 3s stale-peer timeout, an 8s room TTL and the
 *      test-only hooks, so the sweep and TTL paths run in seconds)
 *
 * Every socket sends `Origin: http://localhost` (the relay refuses other
 * origins). Sockets opened without a protocolVersion behave like legacy
 * (pre-v2) clients.
 *
 * Uses Node's global fetch where we talk HTTP; rooms are isolated per test so
 * parallel/large rooms never collide. The DO routing path (`/parties/party-server/<room>`)
 * and query shapes are the production contract and must NOT be changed here.
 */
import assert from 'assert';
import http from 'node:http';

const HOST = process.env.SIGNALING_HOST || process.env.PARTYKIT_HOST || '127.0.0.1:8787';

function genRoomCode() {
  const chars = '23456789ABCDEFGHJKLMNPQRSTUVWXYZ';
  let code = '';
  for (let i = 0; i < 6; i++) code += chars.charAt(Math.floor(Math.random() * chars.length));
  return code;
}

// SIGNALING_TEST_ORIGIN lets CI point the suite at a different allowed origin.
const ORIGIN = process.env.SIGNALING_TEST_ORIGIN || 'http://localhost';
const TEST_TTL_MS = 8000; // must match ROOM_TTL_MS in `npm run party:dev:test`

function wsUrl(roomId, deviceType, deviceId = null, protocolVersion = null) {
  let url = `ws://${HOST}/parties/party-server/${roomId}?deviceType=${deviceType}`;
  if (deviceId) url += `&deviceId=${deviceId}`;
  if (protocolVersion) url += `&protocolVersion=${protocolVersion}`;
  return url;
}

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

// Raw WebSocket upgrade handshake → HTTP status (101 when accepted), so the
// edge-router rejects (403/400) can be asserted directly.
function upgradeStatus(path, headers = { Origin: ORIGIN }) {
  return new Promise((resolve, reject) => {
    const [hostname, port] = HOST.split(':');
    const req = http.request({
      hostname, port: Number(port || 80), path, method: 'GET',
      headers: {
        Connection: 'Upgrade', Upgrade: 'websocket',
        'Sec-WebSocket-Version': '13', 'Sec-WebSocket-Key': 'dGhlIHNhbXBsZSBub25jZQ==',
        ...headers
      }
    });
    req.on('upgrade', (res, socket) => { socket.destroy(); resolve(101); });
    req.on('response', (res) => { res.resume(); resolve(res.statusCode); });
    req.on('error', reject);
    req.end();
  });
}

/**
 * Open a WebSocket and return a small harness:
 *   - msg(pred, timeoutMs): resolve with the next message matching `pred`
 *   - send(obj): JSON-encode and send
 *   - close(): cleanly close
 * Received messages that don't match a pending wait are queued; waiting
 * consumes from the queue first (FIFO), so no event is dropped.
 */
function openSocket(url, origin = ORIGIN) {
  return new Promise((resolve, reject) => {
    const ws = new WebSocket(url, { headers: origin ? { Origin: origin } : {} });
    let closeInfo = null;
    const closeWaiters = [];
    const queue = []; // parsed messages waiting for a consumer (FIFO)
    const waiters = []; // pending waitFor promises: { pred, resolve, reject, timer }
    let opened = false;

    // Deliver a message to the first matching pending waiter, else queue it so
    // a later waitFor can consume it — no event is dropped or double-delivered.
    function deliver(data) {
      for (let i = 0; i < waiters.length; i++) {
        const w = waiters[i];
        if (w.pred(data)) {
          waiters.splice(i, 1);
          clearTimeout(w.timer);
          w.resolve(data);
          return;
        }
      }
      queue.push(data);
    }

    ws.addEventListener('message', (ev) => {
      let data;
      try { data = JSON.parse(ev.data); } catch { data = { _raw: String(ev.data) }; }
      deliver(data);
    });
    ws.addEventListener('error', () => { if (!opened) reject(new Error(`WebSocket error: ${url}`)); });
    ws.addEventListener('close', (ev) => {
      closeInfo = { code: ev.code, reason: ev.reason };
      for (const r of closeWaiters) r(closeInfo);
      for (const w of waiters) { clearTimeout(w.timer); w.reject(new Error(`socket closed while waiting: ${url}`)); }
      waiters.length = 0;
    });
    ws.addEventListener('open', () => {
      opened = true;
      resolve({
        waitFor(pred, timeoutMs = 10000) {
          const idx = queue.findIndex(pred);
          if (idx >= 0) return Promise.resolve(queue.splice(idx, 1)[0]);
          return new Promise((res, rej) => {
            const w = { pred, resolve: res, reject: rej, timer: null };
            w.timer = setTimeout(() => {
              const i = waiters.indexOf(w);
              if (i >= 0) waiters.splice(i, 1);
              rej(new Error(`timeout waiting for message: ${url}`));
            }, timeoutMs);
            waiters.push(w);
          });
        },
        // Resolves with { code, reason } once the socket is closed (or null on timeout).
        closed(timeoutMs = 10000) {
          if (closeInfo) return Promise.resolve(closeInfo);
          return new Promise((res) => {
            const t = setTimeout(() => res(null), timeoutMs);
            closeWaiters.push((info) => { clearTimeout(t); res(info); });
          });
        },
        send(obj) { if (ws.readyState === 1) ws.send(typeof obj === 'string' ? obj : JSON.stringify(obj)); },
        get readyState() { return ws.readyState; },
        close() { try { ws.close(); } catch {} }
      });
    });
  });
}

const tests = [];
const test = (name, fn) => tests.push({ name, fn });

// Assert a message matching `pred` is NOT delivered within the timeout.
// waitFor rejects on timeout (or socket close), which is the pass condition
// here; resolving means a matching message arrived and the assertion fails.
async function assertNoMessage(sock, pred, timeoutMs) {
  try {
    await sock.waitFor(pred, timeoutMs);
  } catch {
    return;
  }
  throw new Error('unexpectedly received a message that should not have arrived');
}

test('room creation assigns a room_created payload', async () => {
  const roomId = genRoomCode();
  const a = await openSocket(wsUrl(roomId, 'desktop'));
  try {
    const created = await a.waitFor((d) => d.type === 'room_created');
    assert.strictEqual(created.roomId, roomId);
    assert.strictEqual(created.isInitiator, true);
    assert.ok(created.peerId.startsWith('peer_'));
  } finally { a.close(); }
});

test('second peer joining notifies both peers', async () => {
  const roomId = genRoomCode();
  const a = await openSocket(wsUrl(roomId, 'desktop'));
  const created = await a.waitFor((d) => d.type === 'room_created');

  const b = await openSocket(wsUrl(roomId, 'mobile'));
  try {
    const joined = await b.waitFor((d) => d.type === 'room_joined');
    assert.strictEqual(joined.roomId, roomId);
    assert.strictEqual(joined.isInitiator, false);
    assert.ok(joined.peerId.startsWith('peer_'));
    assert.strictEqual(joined.existingPeerId, created.peerId);

    const peerJoined = await a.waitFor(
      (d) => d.type === 'peer_joined' && d.peerId === joined.peerId
    );
    assert.strictEqual(peerJoined.deviceType, 'mobile');
  } finally { b.close(); a.close(); }
});

test('WebRTC signal relay reaches the target peer', async () => {
  const roomId = genRoomCode();
  const a = await openSocket(wsUrl(roomId, 'desktop'));
  const created = await a.waitFor((d) => d.type === 'room_created');
  const b = await openSocket(wsUrl(roomId, 'mobile'));
  const joined = await b.waitFor((d) => d.type === 'room_joined');
  try {
    const offer = { sdp: 'dummy-offer', type: 'offer' };
    a.send({ type: 'signal', targetPeerId: joined.peerId, signalData: offer });
    const relayed = await b.waitFor((d) => d.type === 'signal', 3000);
    assert.strictEqual(relayed.fromPeerId, created.peerId);
    assert.deepStrictEqual(relayed.signalData, offer);
  } finally { b.close(); a.close(); }
});

test('peer disconnect emits peer_left to the remaining peer', async () => {
  const roomId = genRoomCode();
  const a = await openSocket(wsUrl(roomId, 'desktop'));
  await a.waitFor((d) => d.type === 'room_created');
  const b = await openSocket(wsUrl(roomId, 'mobile'));
  const joined = await b.waitFor((d) => d.type === 'room_joined');
  const peerLeft = a.waitFor((d) => d.type === 'peer_left', 5000);
  b.close();
  const ev = await peerLeft;
  assert.strictEqual(ev.peerId, joined.peerId);
  a.close();
});

test('a refreshed device reclaims its slot instead of being refused (room-full race)', async () => {
  // Reproduces the refresh race: the device's OLD socket is still registered
  // on the relay when its NEW socket (same deviceId, persisted across the
  // reload) lands. The relay must reclaim the stale slot rather than treat
  // the newcomer as a 3rd device and reject it with ROOM_FULL — and the
  // superseded socket's close must NOT surface a peer_left to the survivor
  // (that would flash its UI into "disconnected" right after peer_joined).
  const roomId = genRoomCode();
  const a = await openSocket(wsUrl(roomId, 'desktop', 'devA'));
  const created = await a.waitFor((d) => d.type === 'room_created');

  const b = await openSocket(wsUrl(roomId, 'mobile', 'devB'));
  const joined = await b.waitFor((d) => d.type === 'room_joined');
  assert.strictEqual(joined.isInitiator, false);

  // B "refreshes": connect a second socket with the SAME deviceId while B's
  // original socket is still open. This must reclaim B's slot, not ROOM_FULL.
  const b2 = await openSocket(wsUrl(roomId, 'mobile', 'devB'));
  // Real clients heartbeat; keep the survivors fresh past the 3s test sweep.
  const stopA = keepPinging(a);
  const stopB2 = keepPinging(b2);
  try {
    const rejoined = await b2.waitFor((d) => d.type === 'room_joined', 5000);
    assert.strictEqual(rejoined.isInitiator, false);
    assert.strictEqual(rejoined.existingPeerId, created.peerId);

    // The survivor (A) is told about the replacement connection.
    await a.waitFor(
      (d) => d.type === 'peer_joined' && d.peerId === rejoined.peerId, 5000
    );

    // The superseded B socket is closed server-side (with hibernatable
    // sockets the client may sit in CLOSING for a while; a refreshed page's
    // old socket is gone anyway). A must never hear a peer_left for B —
    // peer_joined must not be followed by a spurious left.
    await b.closed(1500);
    await assertNoMessage(
      a, (d) => d.type === 'peer_left' && d.peerId === joined.peerId, 1500
    );

    // The survivor stays connected to the replacement.
    assert.strictEqual(a.readyState, 1);
    assert.strictEqual(b2.readyState, 1);
  } finally { stopA(); stopB2(); b2.close(); b.close(); a.close(); }
});

test('a distinct third device is still refused with ROOM_FULL despite deviceIds', async () => {
  // The reclaim path must not weaken the 2-peer cap: a genuinely different
  // third device (different deviceId) is still rejected.
  const roomId = genRoomCode();
  const a = await openSocket(wsUrl(roomId, 'desktop', 'devA'));
  await a.waitFor((d) => d.type === 'room_created');
  const b = await openSocket(wsUrl(roomId, 'mobile', 'devB'));
  await b.waitFor((d) => d.type === 'room_joined');
  try {
    const c = await openSocket(wsUrl(roomId, 'mobile', 'devC'));
    const err = await c.waitFor((d) => d.type === 'error', 5000);
    assert.strictEqual(err.code, 'ROOM_FULL');
    c.close();
  } finally { b.close(); a.close(); }
});

test('a third peer is refused with ROOM_FULL', async () => {
  const roomId = genRoomCode();
  const a = await openSocket(wsUrl(roomId, 'desktop'));
  await a.waitFor((d) => d.type === 'room_created');
  const b = await openSocket(wsUrl(roomId, 'mobile'));
  await b.waitFor((d) => d.type === 'room_joined');
  try {
    const c = await openSocket(wsUrl(roomId, 'mobile'));
    const err = await c.waitFor((d) => d.type === 'error', 5000);
    assert.strictEqual(err.code, 'ROOM_FULL');
    c.close();
  } finally { b.close(); a.close(); }
});

test('malformed and hostile messages do not crash the relay', async () => {
  const roomId = genRoomCode();
  const a = await openSocket(wsUrl(roomId, 'desktop'));
  const created = await a.waitFor((d) => d.type === 'room_created');
  const b = await openSocket(wsUrl(roomId, 'mobile'));
  const joined = await b.waitFor((d) => d.type === 'room_joined');
  try {
    // Malformed / hostile frames that must be tolerated without killing the room.
    a.send('this is not json');
    a.send('[]');
    a.send('null');
    a.send('{"type":99}');
    a.send('{"type":"signal","targetPeerId":"peer_nonexistent","signalData":{}}');
    a.send(JSON.stringify({ type: 'signal', targetPeerId: joined.peerId, signalData: { a: 1 } }));

    // The relay must still be functional afterwards (and note: no error close).
    const relayed = await b.waitFor(
      (d) => d.type === 'signal' && d.signalData && d.signalData.a === 1, 5000
    );
    assert.deepStrictEqual(relayed.signalData, { a: 1 });
    assert.strictEqual(a.readyState, 1, 'sender should still be open');
    assert.strictEqual(b.readyState, 1, 'receiver should still be open');
  } finally { b.close(); a.close(); }
});

test('a silent peer is swept as stale (heartbeat cleanup)', async () => {
  // Driven by HEARTBEAT_TIMEOUT_MS=3000 on the dev server. Peer B connects and
  // goes silent; peer A keeps pinging. A must observe B being swept as stale.
  const roomId = genRoomCode();
  const a = await openSocket(wsUrl(roomId, 'desktop'));
  await a.waitFor((d) => d.type === 'room_created');
  const b = await openSocket(wsUrl(roomId, 'mobile'));
  const joined = await b.waitFor((d) => d.type === 'room_joined');

  // Keep a alive with heartbeats (matches src/js/signaling.js ping shape).
  const pingTimer = setInterval(() => a.send({ type: 'ping' }), 400);

  const peerLeft = a.waitFor((d) => d.type === 'peer_left', 15000).finally(() => {
    clearInterval(pingTimer);
  });

  // B goes fully silent (no ping) -> should be swept within the short timeout.
  const ev = await peerLeft;
  assert.strictEqual(ev.peerId, joined.peerId);

  // A survived the sweep and stays connected.
  assert.strictEqual(a.readyState, 1);
  a.close();
  b.close();
});

/* ── Heartbeat auto-response & ICE servers ───────────────────────────── */

test('an exact ping is auto-answered with pong (runtime auto-response)', async () => {
  const roomId = genRoomCode();
  const a = await openSocket(wsUrl(roomId, 'desktop', null, 2));
  try {
    await a.waitFor((d) => d.type === 'room_created');
    a.send('{"type":"ping"}');
    await a.waitFor((d) => d.type === 'pong', 3000);
  } finally { a.close(); }
});

test('pairing hands ice_servers to both peers, and ice_refresh re-sends to the asker', async () => {
  const roomId = genRoomCode();
  const a = await openSocket(wsUrl(roomId, 'desktop', null, 2));
  await a.waitFor((d) => d.type === 'room_created');
  const b = await openSocket(wsUrl(roomId, 'mobile', null, 2));
  try {
    await b.waitFor((d) => d.type === 'room_joined');
    const ia = await a.waitFor((d) => d.type === 'ice_servers', 8000);
    const ib = await b.waitFor((d) => d.type === 'ice_servers', 8000);
    assert.ok(Array.isArray(ia.iceServers) && Array.isArray(ib.iceServers));
    for (const srv of [...ia.iceServers, ...ib.iceServers]) {
      for (const u of [].concat(srv.urls)) assert.ok(!/:53(?:[/?]|$)/.test(u), 'port-53 URLs are filtered');
    }
    b.send({ type: 'ice_refresh' });
    const refreshed = await b.waitFor((d) => d.type === 'ice_servers', 8000);
    assert.ok(Array.isArray(refreshed.iceServers));
    await assertNoMessage(a, (d) => d.type === 'ice_servers', 800);
  } finally { b.close(); a.close(); }
});

/* ── Hibernation: peer state lives in connection attachments ───────────── */

test('peer state survives the instance dropping its memory (hibernation wake)', async () => {
  const roomId = genRoomCode();
  const a = await openSocket(wsUrl(roomId, 'desktop', 'devA', 2));
  const created = await a.waitFor((d) => d.type === 'room_created');
  const b = await openSocket(wsUrl(roomId, 'mobile', 'devB', 2));
  const joined = await b.waitFor((d) => d.type === 'room_joined');
  try {
    // Simulate a hibernation wake: the object keeps no in-memory peer map,
    // so everything below must be rebuilt from conn.state attachments.
    a.send({ type: '__test_drop_memory' });
    await a.waitFor((d) => d.type === '__test_memory_dropped', 3000);

    a.send({ type: 'signal', targetPeerId: joined.peerId, signalData: { n: 1 } });
    const relayed = await b.waitFor((d) => d.type === 'signal', 3000);
    assert.strictEqual(relayed.fromPeerId, created.peerId);

    const c = await openSocket(wsUrl(roomId, 'mobile', 'devC', 2));
    const err = await c.waitFor((d) => d.type === 'error', 5000);
    assert.strictEqual(err.code, 'ROOM_FULL');
    c.close();

    const left = a.waitFor((d) => d.type === 'peer_left', 5000);
    b.close();
    assert.strictEqual((await left).peerId, joined.peerId);
  } finally { b.close(); a.close(); }
});

/* ── Room TTL: only join / signal / activity reset it ─────────────────── */

function keepPinging(sock) {
  const t = setInterval(() => sock.send('{"type":"ping"}'), 400);
  return () => clearInterval(t);
}

test('heartbeats alone do not keep a v2 room alive: it expires after the TTL', async () => {
  const roomId = genRoomCode();
  const a = await openSocket(wsUrl(roomId, 'desktop', null, 2));
  const stop = keepPinging(a);
  try {
    await a.waitFor((d) => d.type === 'room_created');
    const start = Date.now();
    const closed = await a.waitFor((d) => d.type === 'room_closed', TEST_TTL_MS + 6000);
    const elapsed = Date.now() - start;
    assert.strictEqual(closed.reason, 'room_expired');
    assert.ok(elapsed >= TEST_TTL_MS - 500, `expired too early (${elapsed}ms)`);
  } finally { stop(); a.close(); }
});

test('an activity message resets the TTL', async () => {
  const roomId = genRoomCode();
  const a = await openSocket(wsUrl(roomId, 'desktop', null, 2));
  const stop = keepPinging(a);
  try {
    await a.waitFor((d) => d.type === 'room_created');
    await sleep(TEST_TTL_MS - 3000);
    a.send({ type: 'activity' });
    const activityAt = Date.now();
    const closed = await a.waitFor((d) => d.type === 'room_closed', TEST_TTL_MS + 6000);
    const sinceActivity = Date.now() - activityAt;
    assert.strictEqual(closed.reason, 'room_expired');
    assert.ok(sinceActivity >= TEST_TTL_MS - 500, `activity did not reset the TTL (${sinceActivity}ms)`);
  } finally { stop(); a.close(); }
});

test('unknown types and non-exact pings reset nothing', async () => {
  const roomId = genRoomCode();
  const a = await openSocket(wsUrl(roomId, 'desktop', null, 2));
  try {
    await a.waitFor((d) => d.type === 'room_created');
    const start = Date.now();
    // A ping with extra whitespace misses the auto-response and reaches the
    // object (keeping the peer fresh) — but must still not touch the TTL.
    const t = setInterval(() => { a.send('{"type": "ping"}'); a.send({ type: 'bogus' }); }, 500);
    try {
      const closed = await a.waitFor((d) => d.type === 'room_closed', TEST_TTL_MS + 6000);
      assert.strictEqual(closed.reason, 'room_expired');
      const elapsed = Date.now() - start;
      assert.ok(elapsed < TEST_TTL_MS + 4500, `unknown messages extended the TTL (${elapsed}ms)`);
    } finally { clearInterval(t); }
  } finally { a.close(); }
});

test('a legacy client (no protocolVersion, never sends activity) is kept alive by its pings', async () => {
  const roomId = genRoomCode();
  const a = await openSocket(wsUrl(roomId, 'desktop')); // legacy: no protocolVersion
  const stop = keepPinging(a);
  try {
    await a.waitFor((d) => d.type === 'room_created');
    await assertNoMessage(a, (d) => d.type === 'room_closed', TEST_TTL_MS + 4000);
    assert.strictEqual(a.readyState, 1);
  } finally { stop(); a.close(); }
});

/* ── Abuse caps ─────────────────────────────────────────────────────────── */

test('a message over 64 KB closes the connection', async () => {
  const roomId = genRoomCode();
  const a = await openSocket(wsUrl(roomId, 'desktop', null, 2));
  await a.waitFor((d) => d.type === 'room_created');
  a.send({ type: 'signal', targetPeerId: 'peer_x', signalData: 'x'.repeat(70 * 1024) });
  const info = await a.closed(5000);
  assert.ok(info, 'socket should be closed by the relay');
  assert.strictEqual(info.code, 1009);
});

test('more than 60 messages in 10 s closes the connection; normal traffic does not', async () => {
  const roomId = genRoomCode();
  const ok = await openSocket(wsUrl(roomId, 'desktop', null, 2));
  await ok.waitFor((d) => d.type === 'room_created');
  for (let i = 0; i < 50; i++) ok.send({ type: 'noop' });
  ok.send('{"type": "ping"}');
  await ok.waitFor((d) => d.type === 'pong', 3000);
  assert.strictEqual(ok.readyState, 1, '50 messages stay under the cap');
  ok.close();

  const room2 = genRoomCode();
  const spam = await openSocket(wsUrl(room2, 'desktop', null, 2));
  await spam.waitFor((d) => d.type === 'room_created');
  for (let i = 0; i < 70; i++) spam.send({ type: 'noop' });
  const info = await spam.closed(5000);
  assert.ok(info, 'spamming socket should be closed');
  assert.strictEqual(info.code, 1008);
});

/* ── Edge router (onBeforeConnect) rejects ─────────────────────────────── */

test('onBeforeConnect refuses bad origins, room codes and query params', async () => {
  const room = genRoomCode();
  const p = (r, q) => `/parties/party-server/${r}?${q}`;
  assert.strictEqual(await upgradeStatus(p(room, 'deviceType=desktop')), 101, 'valid request is accepted');
  assert.strictEqual(await upgradeStatus(p(room, 'deviceType=desktop&deviceId=0b3c9a52-2d0e-4f0a-9c55-1f2e3d4c5b6a&protocolVersion=2')), 101);
  assert.strictEqual(await upgradeStatus(p(room, 'deviceType=desktop'), { Origin: 'https://evil.example' }), 403);
  assert.strictEqual(await upgradeStatus(p(room, 'deviceType=desktop'), { Origin: 'http://localhost.evil.example' }), 403);
  assert.strictEqual(await upgradeStatus(p(room, 'deviceType=desktop'), {}), 403, 'missing Origin');
  assert.strictEqual(await upgradeStatus(p('abcdef', 'deviceType=desktop')), 400, 'lowercase room');
  assert.strictEqual(await upgradeStatus(p('ABCDEO', 'deviceType=desktop')), 400, 'ambiguous O');
  assert.strictEqual(await upgradeStatus(p('ABCDEFG', 'deviceType=desktop')), 400, '7 chars');
  assert.strictEqual(await upgradeStatus(p(room, 'deviceType=tablet')), 400);
  assert.strictEqual(await upgradeStatus(p(room, '')), 400, 'missing deviceType');
  assert.strictEqual(await upgradeStatus(p(room, 'deviceType=mobile&deviceId=%3Cscript%3E')), 400);
  assert.strictEqual(await upgradeStatus(p(room, 'deviceType=mobile&protocolVersion=abc')), 400);

  // Plain HTTP to the relay is not served.
  const res = await fetch(`http://${HOST}/parties/party-server/${room}`);
  assert.strictEqual(res.status, 404);
});

/* ── Runner ────────────────────────────────────────────────────────────── */

let passed = 0; let failed = 0;
for (const { name, fn } of tests) {
  try { await fn(); passed++; console.log(`  ✓ ${name}`); }
  catch (err) { failed++; console.error(`  ✗ ${name}`); console.error(`    ${err.message}`); }
}
console.log(`\nSignaling tests: ${passed} passed, ${failed} failed`);
// Exit explicitly: even closed WebSocket handles keep Node's event loop alive,
// so this suite would otherwise hang after a green run.
process.exit(failed > 0 ? 1 : 0);