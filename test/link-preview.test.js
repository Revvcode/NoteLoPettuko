/**
 * NoteLoPettuko — Link Preview API tests (deterministic, fully offline)
 *
 * Everything here is mocked: DNS lookups and outbound fetches are stubbed via
 * the module's test-only injection seams, so this suite never touches the
 * network and never depends on real websites. It also never imports or runs
 * the signaling suite, so it can pass/fail independently of `wrangler dev`.
 */
import assert from 'assert';
import {
  fetchLinkPreview,
  isValidUrl,
  checkRateLimit,
  __setDnsLookup,
  __setFetch,
  __resetLinkPreviewState,
  MAX_REDIRECTS,
  RATE_LIMIT_MAX_REQUESTS,
  pinnedLookup,
  isAllowedOrigin,
  processLinkPreviewRequest
} from '../api/link-preview.mjs';
import { escapeHtml, safeHttpUrl, safeYouTubeId } from '../src/js/safeHtml.js';

const PUBLIC_IP = '93.184.216.34'; // a public, non-blocked IPv4 for fake DNS

/** DNS stub: resolves every host to PUBLIC_IP unless overridden per-host. */
function makeDnsStub(overrides = {}) {
  return async (host) => [{ address: overrides[host] || PUBLIC_IP }];
}

/** Build a Response that mimics the subset of fetch the module uses. */
function htmlResponse(body, status = 200, headers = {}) {
  return new Response(body, { status, headers: { 'content-type': 'text/html', ...headers } });
}

const tests = [];
function test(name, fn) { tests.push({ name, fn }); }

/* ─── Invalid URL rejection ────────────────────────────────────────────── */

test('rejects non-HTTP schemes', async () => {
  for (const bad of ['ftp://example.com/x', 'file:///etc/passwd', 'javascript:alert(1)', 'ws://example.com/']) {
    const r = await fetchLinkPreview(bad);
    assert.strictEqual(r.ok, false, `${bad} should be rejected`);
    assert.strictEqual(r.error, 'invalid url');
  }
});

test('rejects malformed URLs and oversize inputs', async () => {
  const r1 = await fetchLinkPreview('not a url at all');
  assert.strictEqual(r1.ok, false);
  assert.strictEqual(r1.error, 'invalid url');
  const r2 = await fetchLinkPreview('x'.repeat(3000));
  assert.strictEqual(r2.ok, false);
  assert.strictEqual(r2.error, 'invalid url');
});

test('rejects literal private/loopback IP addresses', async () => {
  for (const ip of ['http://127.0.0.1/', 'http://10.0.0.5/', 'http://192.168.1.1/', 'http://[::1]/']) {
    assert.strictEqual(await isValidUrl(ip), false, `${ip} should be blocked`);
  }
});

test('rejects obfuscated numeric-IP hostnames (fail closed)', async () => {
  for (const host of ['2130706433', '127.1', '0177.0.0.1', '0x7f000001']) {
    assert.strictEqual(await isValidUrl(`http://${host}/`), false, `${host} should be blocked`);
  }
});

test('rejects hostnames that resolve to private addresses', async () => {
  __setDnsLookup(makeDnsStub({ 'sneaky.test': '10.0.0.9', 'loop.test': '127.0.0.1' }));
  assert.strictEqual(await isValidUrl('https://sneaky.test/'), false);
  assert.strictEqual(await isValidUrl('https://loop.test/'), false);
});

test('allows a public hostname and public IPv4 literal', async () => {
  __setDnsLookup(makeDnsStub());
  assert.strictEqual(await isValidUrl('https://example.com/path'), true);
  assert.strictEqual(await isValidUrl('http://1.1.1.1/'), true);
});

/* ─── Redirect handling ────────────────────────────────────────────────── */

test('refuses a redirect to a private address and never fetches it', async () => {
  __resetLinkPreviewState();
  __setDnsLookup(makeDnsStub({ 'public.test': PUBLIC_IP }));
  let fetches = 0;
  __setFetch(async (url) => {
    fetches++;
    if (String(url) === 'http://public.test/start') {
      return htmlResponse('', 302, { location: 'http://10.0.0.1/admin' });
    }
    return htmlResponse('<html><head><title>fallthrough</title></head></html>');
  });

  const r = await fetchLinkPreview('http://public.test/start');
  assert.strictEqual(r.ok, false);
  assert.strictEqual(r.error, 'no preview available');
  assert.strictEqual(fetches, 1, 'the private redirect target must never be fetched');
});

test('enforces a hard redirect limit (no infinite redirect loops)', async () => {
  __resetLinkPreviewState();
  __setDnsLookup(makeDnsStub());
  let fetches = 0;
  __setFetch(async (url) => { fetches++; return htmlResponse('', 302, { location: url }); });

  const r = await fetchLinkPreview('https://loop.test/');
  assert.strictEqual(r.ok, false);
  assert.strictEqual(fetches, MAX_REDIRECTS + 1, `must cap at MAX_REDIRECTS+1 fetches (got ${fetches})`);
});

test('accepts a safe redirect chain and keeps the preview', async () => {
  __resetLinkPreviewState();
  __setDnsLookup(makeDnsStub());
  __setFetch(async (url) => {
    const u = String(url);
    if (u === 'https://old.test/start') return htmlResponse('', 302, { location: 'https://new.test/final' });
    return htmlResponse('<html><head><meta property="og:title" content="Redirected OG"/></head></html>');
  });

  const r = await fetchLinkPreview('https://old.test/start');
  assert.strictEqual(r.ok, true);
  assert.strictEqual(r.kind, 'link');
  assert.strictEqual(r.title, 'Redirected OG');
});

/* ─── Open Graph / YouTube preservation ────────────────────────────────── */

test('parses Open Graph and resolves relative og:image', async () => {
  __resetLinkPreviewState();
  __setDnsLookup(makeDnsStub());
  const html = '<html><head>'
    + '<meta property="og:title" content="Hello"/>'
    + '<meta property="og:image" content="/img.png"/>'
    + '<meta name="description" content="a description"/>'
    + '</head><body></body></html>';
  __setFetch(async () => htmlResponse(html));

  const r = await fetchLinkPreview('https://example.com/post');
  assert.strictEqual(r.ok, true);
  assert.strictEqual(r.kind, 'link');
  assert.strictEqual(r.title, 'Hello');
  assert.strictEqual(r.description, 'a description');
  assert.strictEqual(r.image, 'https://example.com/img.png');
});

test('preserves the YouTube oEmbed path', async () => {
  __resetLinkPreviewState();
  __setDnsLookup(makeDnsStub());
  __setFetch(async (url) => {
    if (String(url).includes('/oembed')) {
      return new Response(
        JSON.stringify({ title: 'A Video', author_name: 'Maker', thumbnail_url: 'http://img.youtube.com/vi/x/0.jpg' }),
        { status: 200, headers: { 'content-type': 'application/json' } }
      );
    }
    return htmlResponse('<html><head><title>fallback</title></head></html>');
  });

  const r = await fetchLinkPreview('https://www.youtube.com/watch?v=abc123def45');
  assert.strictEqual(r.ok, true);
  assert.strictEqual(r.kind, 'youtube');
  assert.strictEqual(r.videoId, 'abc123def45');
  assert.strictEqual(r.title, 'A Video');
  assert.strictEqual(r.author, 'Maker');
});

/* ─── Rate limiting (deterministic) ────────────────────────────────────── */

test('rate limits the Nth+1 request from the same client', () => {
  __resetLinkPreviewState();
  const fakeReq = (ip) => ({ headers: { 'x-forwarded-for': ip }, socket: { remoteAddress: ip } });
  const ip = '203.0.113.7';

  for (let i = 0; i < RATE_LIMIT_MAX_REQUESTS; i++) {
    assert.strictEqual(checkRateLimit(fakeReq(ip)), true, `request ${i + 1} should be allowed`);
  }
  assert.strictEqual(checkRateLimit(fakeReq(ip)), false, 'the next request must be refused');
});

test('different clients have independent rate-limit budgets', () => {
  __resetLinkPreviewState();
  const fakeReq = (ip) => ({ headers: { 'x-forwarded-for': ip }, socket: { remoteAddress: ip } });
  for (let i = 0; i < RATE_LIMIT_MAX_REQUESTS; i++) checkRateLimit(fakeReq('a.b.c.d'));
  assert.strictEqual(checkRateLimit(fakeReq('a.b.c.d')), false);
  assert.strictEqual(checkRateLimit(fakeReq('e.f.g.h')), true, 'an unused client is not throttled');
});

/* ─── XSS regressions (client escaping helpers) ───────────────────────── */

test('escapeHtml escapes quotes so attribute contexts cannot be broken out of', () => {
  assert.strictEqual(escapeHtml(`" onerror="alert(1)`), '&quot; onerror=&quot;alert(1)');
  assert.strictEqual(escapeHtml(`' onmouseover='x`), '&#39; onmouseover=&#39;x');
  assert.strictEqual(escapeHtml('<img src=x>&'), '&lt;img src=x&gt;&amp;');
  assert.strictEqual(escapeHtml(null), '');
  const payload = `x" autofocus onfocus="alert(1)`;
  const html = `<img alt="${escapeHtml(payload)}">`;
  assert.ok(!/alt="[^"]*"[^>]*onfocus/.test(html), 'payload must stay inside the attribute');
});

test('safeHttpUrl accepts only single http(s) URLs', () => {
  assert.strictEqual(safeHttpUrl('https://example.com/a?b=1'), 'https://example.com/a?b=1');
  for (const bad of ['javascript:alert(1)', 'data:text/html,x', 'https://a.com/ b', 'ftp://x.com', 'http://', '', null, 42]) {
    assert.strictEqual(safeHttpUrl(bad), null, `${bad} should not be a link`);
  }
  // Prefix-only check would have accepted this and let the quote escape the href.
  const href = safeHttpUrl('https://a.com/"onmouseover="alert(1)');
  assert.ok(href && !href.includes('"'), 'WHATWG URL percent-encodes the quote');
});

test('safeYouTubeId rejects attribute-breaking ids', () => {
  assert.strictEqual(safeYouTubeId('dQw4w9WgXcQ'), 'dQw4w9WgXcQ');
  assert.strictEqual(safeYouTubeId('x"onload="1'), null);
});

test('og:image must be http(s); javascript:/data: are dropped; quotes survive only as data', async () => {
  __resetLinkPreviewState();
  __setDnsLookup(makeDnsStub());
  for (const img of ['javascript:alert(1)', 'data:image/svg+xml,<svg onload=alert(1)>']) {
    __setFetch(async () => htmlResponse(`<meta property="og:title" content="T"><meta property="og:image" content="${img}">`));
    const r = await fetchLinkPreview('https://example.com/' + encodeURIComponent(img));
    assert.strictEqual(r.ok, true);
    assert.strictEqual(r.image, null, `${img} must be dropped`);
  }
  __setFetch(async () => htmlResponse('<meta property="og:title" content="T"><meta property="og:image" content="//cdn.example.com/a.png">'));
  const ok = await fetchLinkPreview('https://example.com/proto-relative');
  assert.strictEqual(ok.image, 'https://cdn.example.com/a.png');
});

/* ─── SSRF: extra ranges + connect-time pinning ───────────────────────── */

test('blocks 198.18/15, 192.0.0/24, NAT64, 6to4, mapped and other reserved addresses', async () => {
  __setDnsLookup(makeDnsStub());
  for (const host of ['198.18.0.1', '198.19.255.255', '192.0.0.8', '169.254.169.254', '[64:ff9b::7f00:1]',
    '[64:ff9b::a00:1]', '[2002:7f00:1::1]', '[::ffff:7f00:1]', '[fd00::1]', '[fe80::1]', '[::]']) {
    assert.strictEqual(await isValidUrl(`http://${host}/`), false, `${host} should be blocked`);
  }
  assert.strictEqual(await isValidUrl('http://198.20.0.1/'), true, 'just outside 198.18.0.0/15');
  assert.strictEqual(await isValidUrl('http://[2606:4700:4700::1111]/'), false, 'IPv6 literals stay refused');
});

test('hostnames resolving to the new blocked ranges are refused', async () => {
  __setDnsLookup(makeDnsStub({ 'bench.test': '198.18.5.5', 'ietf.test': '192.0.0.1' }));
  assert.strictEqual(await isValidUrl('https://bench.test/'), false);
  assert.strictEqual(await isValidUrl('https://ietf.test/'), false);
});

test('pinnedLookup refuses if ANY resolved address is blocked (DNS rebinding at connect time)', async () => {
  const run = (records, opts = {}) => new Promise((resolve) => {
    __setDnsLookup(async () => records);
    pinnedLookup('rebind.test', opts, (err, a, b) => resolve({ err, a, b }));
  });
  let r = await run([{ address: PUBLIC_IP, family: 4 }, { address: '127.0.0.1', family: 4 }]);
  assert.ok(r.err, 'mixed public+private answer must be rejected');
  r = await run([{ address: '10.1.2.3', family: 4 }]);
  assert.ok(r.err);
  r = await run([{ address: PUBLIC_IP, family: 4 }]);
  assert.ok(!r.err);
  assert.strictEqual(r.a, PUBLIC_IP);
  r = await run([{ address: PUBLIC_IP, family: 4 }], { all: true });
  assert.deepStrictEqual(r.a, [{ address: PUBLIC_IP, family: 4 }]);
  __setDnsLookup(async () => { throw new Error('ENOTFOUND'); });
  r = await new Promise((resolve) => pinnedLookup('nx.test', {}, (err) => resolve({ err })));
  assert.ok(r.err, 'DNS failure fails closed');
});

/* ─── Request gate: POST only, same-origin only ───────────────────────── */

test('isAllowedOrigin: same-origin only, localhost allowed in dev', () => {
  assert.strictEqual(isAllowedOrigin({ 'sec-fetch-site': 'same-origin' }), true);
  for (const site of ['cross-site', 'same-site', 'none']) {
    assert.strictEqual(isAllowedOrigin({ 'sec-fetch-site': site }), false, site);
  }
  assert.strictEqual(isAllowedOrigin({}), false, 'no browser metadata at all');
  assert.strictEqual(isAllowedOrigin({ origin: 'https://evil.example', host: 'app.example' }), false);
  assert.strictEqual(isAllowedOrigin({ origin: 'https://app.example', host: 'app.example' }), true);
  assert.strictEqual(isAllowedOrigin({ origin: 'http://localhost:5173', host: 'whatever' }), true);
  assert.strictEqual(isAllowedOrigin({ origin: 'null', host: 'app.example' }), false);
});

test('handler: GET -> 405, cross-site -> 403, bad body -> 400, valid POST -> 200', async () => {
  __resetLinkPreviewState();
  __setDnsLookup(makeDnsStub());
  __setFetch(async () => htmlResponse('<title>Hello</title>'));
  const h = { 'sec-fetch-site': 'same-origin', 'x-forwarded-for': '9.9.9.9' };
  const call = (over) => processLinkPreviewRequest({ method: 'POST', headers: h, body: { url: 'https://example.com/' }, ...over });
  const get = await call({ method: 'GET' });
  assert.strictEqual(get.status, 405);
  assert.strictEqual(get.headers.Allow, 'POST');
  assert.strictEqual((await call({ headers: { ...h, 'sec-fetch-site': 'cross-site' } })).status, 403);
  assert.strictEqual((await call({ body: {} })).status, 400);
  assert.strictEqual((await call({ body: 'not json' })).status, 400);
  const ok = await call({});
  assert.strictEqual(ok.status, 200);
  assert.strictEqual(ok.json.title, 'Hello');
  assert.strictEqual(ok.headers['Cache-Control'], 'no-store');
});

test('handler never logs the requested URL', async () => {
  __resetLinkPreviewState();
  __setDnsLookup(makeDnsStub());
  __setFetch(async () => { throw new Error('boom'); });
  const logged = [];
  const orig = [console.error, console.log, console.warn];
  console.error = console.log = console.warn = (...a) => logged.push(a.join(' '));
  try {
    await processLinkPreviewRequest({
      method: 'POST', headers: { 'sec-fetch-site': 'same-origin', 'x-forwarded-for': '8.8.4.4' },
      body: { url: 'https://secret-host.example/private/path?token=abc' }
    });
  } finally {
    [console.error, console.log, console.warn] = orig;
  }
  assert.ok(logged.length > 0, 'upstream failure should still be logged');
  assert.ok(!logged.join('\n').includes('secret-host') && !logged.join('\n').includes('token=abc'));
});

/* ─── Runner ───────────────────────────────────────────────────────────── */

let passed = 0;
let failed = 0;
for (const { name, fn } of tests) {
  try {
    await fn();
    passed++;
    console.log(`  ✓ ${name}`);
  } catch (err) {
    failed++;
    console.error(`  ✗ ${name}`);
    console.error(`    ${err.message}`);
  }
}

console.log(`\nLink-preview tests: ${passed} passed, ${failed} failed`);
if (failed > 0) process.exit(1);
