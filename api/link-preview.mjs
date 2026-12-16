/**
 * NoteLoPettuko — Link Preview API
 * Serverless endpoint used by text/link blocks to render a rich preview card.
 *
 * Security properties:
 *  - HTTP(S) URLs only, with private/reserved IP + DNS validation
 *  - DNS is re-checked and PINNED at connect time (undici Agent connect.lookup),
 *    closing the DNS-rebinding gap between validation and fetch
 *  - POST-only JSON body so shared URLs never appear in request logs;
 *    same-origin requests only (Sec-Fetch-Site / Origin)
 *  - Redirects are followed manually and every redirect target is revalidated
 *  - Maximum redirect depth prevents redirect loops/chains
 *  - Per-process IP rate limiting protects the public endpoint from trivial abuse
 *  - 5s outbound timeout + bounded response body
 *  - Tiny 10-minute in-memory cache keyed by URL
 */

import { lookup as dnsLookup } from 'node:dns/promises';
import { Agent, fetch as undiciFetch } from 'undici';

// Test-only injection seams. Production code never calls these; they let the
// deterministic unit tests stub DNS/fetch so they never touch the network.
let dnsLookupImpl = dnsLookup;
let fetchImpl = undefined; // undefined => pinned undici fetch (see pinnedFetch)

const TIMEOUT_MS = 5000;
export const MAX_BODY_BYTES = 400 * 1024;
const CACHE_TTL_MS = 10 * 60 * 1000;
export const MAX_URL_LENGTH = 2048;
export const MAX_REDIRECTS = 3;
const RATE_LIMIT_WINDOW_MS = 60 * 1000;
export const RATE_LIMIT_MAX_REQUESTS = 30;
const RATE_LIMIT_MAX_ENTRIES = 5000;

const USER_AGENT =
  'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/126.0 Safari/537.36';

// url -> { data, expiresAt } (resets per cold start)
const cache = new Map();
// client key -> { count, windowStartedAt } (resets per cold start)
const rateLimit = new Map();

// Test-only seams: let the deterministic unit tests stub DNS/fetch and reset
// module state so they never depend on the network or on cross-test leakage.
export function __setDnsLookup(fn) { dnsLookupImpl = fn || dnsLookup; }
export function __setFetch(fn) { fetchImpl = fn || undefined; }
export function __getDnsLookup() { return dnsLookupImpl; }
export function __resetLinkPreviewState() { cache.clear(); rateLimit.clear(); }

/* ─── URL validation (incl. DNS-resolution-based SSRF guard) ────────────── */

function isBlockedHostname(hostname) {
  const host = hostname.toLowerCase().replace(/\.$/, '').replace(/^\[|\]$/g, '');
  return host === 'localhost' || host.endsWith('.localhost') || host.endsWith('.local');
}

/** Parse an IPv6 literal into 8 16-bit groups, or null if malformed. */
function parseIPv6(value) {
  let v = value.split('%')[0];
  let tail = [];
  const dotted = v.match(/(\d{1,3}\.\d{1,3}\.\d{1,3}\.\d{1,3})$/);
  if (dotted) {
    const o = dotted[1].split('.').map(Number);
    if (o.some((n) => n > 255)) return null;
    tail = [(o[0] << 8) | o[1], (o[2] << 8) | o[3]];
    v = v.slice(0, -dotted[1].length) + '0:0';
  }
  const halves = v.split('::');
  if (halves.length > 2) return null;
  const toGroups = (str) => (str === '' ? [] : str.split(':'));
  const head = toGroups(halves[0]);
  const rest = halves.length === 2 ? toGroups(halves[1]) : [];
  const fill = 8 - head.length - rest.length;
  if (halves.length === 2 ? fill < 1 : fill !== 0) return null;
  const all = [...head, ...(halves.length === 2 ? Array(fill).fill('0') : []), ...rest];
  if (all.some((g) => !/^[0-9a-f]{1,4}$/.test(g))) return null;
  const groups = all.map((g) => parseInt(g, 16));
  if (tail.length) { groups[6] = tail[0]; groups[7] = tail[1]; }
  return groups;
}

function isBlockedIPv4(a, b, c) {
  if (a === 0) return true; // 0.0.0.0/8
  if (a === 127) return true; // loopback
  if (a === 10) return true;
  if (a === 169 && b === 254) return true; // link-local / cloud metadata
  if (a === 172 && b >= 16 && b <= 31) return true;
  if (a === 192 && b === 168) return true;
  if (a === 192 && b === 0 && c === 0) return true; // 192.0.0.0/24 IETF protocol assignments
  if (a === 198 && (b === 18 || b === 19)) return true; // 198.18.0.0/15 benchmarking
  if (a === 100 && b >= 64 && b <= 127) return true; // CGNAT
  if (a >= 224) return true; // multicast + reserved
  return false;
}

function isBlockedIp(ip) {
  const value = (ip || '').toLowerCase().replace(/^\[|\]$/g, '');
  if (!value) return true;

  if (/^(\d{1,3})\.(\d{1,3})\.(\d{1,3})\.(\d{1,3})$/.test(value)) {
    const [a, b, c, d] = value.split('.').map(Number);
    if ([a, b, c, d].some((n) => n > 255)) return true;
    return isBlockedIPv4(a, b, c);
  }

  if (value.includes(':')) {
    const g = parseIPv6(value);
    if (!g) return true; // unparseable => fail closed
    // ::/96 (unspecified, loopback, IPv4-compatible)
    if (g.slice(0, 6).every((x) => x === 0)) return true;
    // ::ffff:a.b.c.d (IPv4-mapped) — judge by the embedded IPv4
    if (g.slice(0, 5).every((x) => x === 0) && g[5] === 0xffff) {
      return isBlockedIPv4(g[6] >> 8, g[6] & 255, g[7] >> 8);
    }
    // 64:ff9b::/96 NAT64 — can reach internal IPv4 via a translator
    if (g[0] === 0x64 && g[1] === 0xff9b && g.slice(2, 6).every((x) => x === 0)) return true;
    if (g[0] === 0x2002) return true; // 2002::/16 6to4
    if ((g[0] & 0xfe00) === 0xfc00) return true; // fc00::/7 ULA
    if ((g[0] & 0xffc0) === 0xfe80) return true; // fe80::/10 link-local
    if ((g[0] & 0xff00) === 0xff00) return true; // multicast
    return false;
  }

  return false;
}

function normalizeHost(hostname) {
  return String(hostname || '').toLowerCase().replace(/\.$/, '').replace(/^\[|\]$/g, '');
}

// Canonical dotted-quad IPv4 with every octet in 0..255. ONLY this form is
// treated as a true literal IPv4; any other numeric-looking host is treated as
// hostile shorthand (integer / hex / short-form IPv4) and refused outright
// rather than handed to a resolver that might reinterpret it as an internal
// address (e.g. "2130706433", "127.1", "0177.0.0.1").
function isCanonicalIPv4(value) {
  const parts = String(value).split('.');
  if (parts.length !== 4) return false;
  if (parts.some((p) => !/^\d{1,3}$/.test(p))) return false;
  return parts.every((p) => Number(p) <= 255);
}

// A host that is only digits and dots (or an IPv6 literal) is an IP address or
// an obfuscated IP form — never a legitimate public website. Used to fail
// closed instead of allowing DNS/fetch ambiguity.
function isNumericHost(value) {
  const v = normalizeHost(value);
  if (!v) return true;
  if (v.includes(':')) return true; // IPv6 literal — checked by isBlockedIp
  return /^\d[\d.]*$/.test(v);
}

async function resolveAndCheck(hostname) {
  try {
    const records = await dnsLookupImpl(hostname, { all: true });
    if (!records || records.length === 0) return true;
    return records.some((r) => isBlockedIp(r.address));
  } catch {
    return true; // failed/no DNS = blocked (fail closed)
  }
}

/**
 * undici Agent whose connect step re-resolves the hostname, rejects the
 * connection if ANY resolved address is blocked, and connects to the vetted
 * addresses directly. The address that was checked is the address used, so a
 * DNS-rebinding server cannot swap in an internal IP between validation and
 * connect.
 */
export function pinnedLookup(hostname, options, callback) {
  if (typeof options === 'function') { callback = options; options = {}; }
  Promise.resolve(dnsLookupImpl(hostname, { all: true }))
    .then((records) => {
      if (!records || records.length === 0 || records.some((r) => isBlockedIp(r.address))) {
        throw new Error('blocked address');
      }
      if (options && options.all) callback(null, records);
      else callback(null, records[0].address, records[0].family || (records[0].address.includes(':') ? 6 : 4));
    })
    .catch((err) => callback(err));
}

let pinnedAgent;
function pinnedFetch(url, init) {
  pinnedAgent ||= new Agent({ connect: { lookup: pinnedLookup } });
  return undiciFetch(url, { ...init, dispatcher: pinnedAgent });
}

export async function isValidUrl(raw) {
  if (typeof raw !== 'string' || raw.length === 0 || raw.length > MAX_URL_LENGTH) return false;

  let u;
  try {
    u = new URL(raw);
  } catch {
    return false;
  }

  if (u.protocol !== 'http:' && u.protocol !== 'https:') return false;
  const hostname = normalizeHost(u.hostname);
  if (isBlockedHostname(hostname)) return false;

  // Canonical IPv4 literals are checked against the blocked-address table;
  // every other numeric form is refused (fail closed) so a browser/resolver
  // can never reinterpret it as an internal address.
  if (isNumericHost(hostname)) {
    return isCanonicalIPv4(hostname) ? !isBlockedIp(hostname) : false;
  }
  return !(await resolveAndCheck(hostname));
}

/* ─── Request rate limiting ─────────────────────────────────────────────── */

function getClientKey(req) {
  // Vercel supplies x-forwarded-for. The first address is the original client.
  // This is intentionally only an abuse-control signal, not an identity claim.
  const forwarded = req?.headers?.['x-forwarded-for'];
  if (typeof forwarded === 'string' && forwarded.trim()) {
    return forwarded.split(',')[0].trim();
  }
  return req?.socket?.remoteAddress || 'unknown';
}

export function checkRateLimit(req) {
  const now = Date.now();
  const key = getClientKey(req);
  const current = rateLimit.get(key);

  if (!current || now - current.windowStartedAt >= RATE_LIMIT_WINDOW_MS) {
    // Prevent a single warm serverless instance from accumulating unbounded keys.
    if (rateLimit.size >= RATE_LIMIT_MAX_ENTRIES) {
      for (const [entryKey, entry] of rateLimit) {
        if (now - entry.windowStartedAt >= RATE_LIMIT_WINDOW_MS) rateLimit.delete(entryKey);
      }
      if (rateLimit.size >= RATE_LIMIT_MAX_ENTRIES) return false;
    }
    rateLimit.set(key, { count: 1, windowStartedAt: now });
    return true;
  }

  if (current.count >= RATE_LIMIT_MAX_REQUESTS) return false;
  current.count += 1;
  return true;
}

/* ─── YouTube handling ──────────────────────────────────────────────────── */

function extractYouTubeId(url) {
  let u;
  try {
    u = new URL(url);
  } catch {
    return null;
  }
  const host = u.hostname.replace(/^www\./, '');
  if (/(^|\.)youtube\.com$/.test(host)) {
    if (u.pathname === '/watch') return u.searchParams.get('v') || null;
    const m = u.pathname.match(/^\/(?:shorts|embed|v)\/([A-Za-z0-9_-]{5,})/);
    if (m) return m[1];
  } else if (/(^|\.)youtu\.be$/.test(host)) {
    const m = u.pathname.match(/^\/([A-Za-z0-9_-]{5,})/);
    if (m) return m[1];
  }
  return null;
}

/* ─── Generic Open Graph extraction ─────────────────────────────────────── */

function metaTagContent(html, attr, name) {
  const re = new RegExp(`<meta\\b[^>]*\\b${attr}\\s*=\\s*["']${name}["'][^>]*>`, 'i');
  const tag = html.match(re);
  if (!tag) return null;
  const content = tag[0].match(/\bcontent\s*=\s*["']([^"']*)["']/i);
  return content ? decodeHtml(content[1]) : null;
}

function parseTitle(html) {
  const og = metaTagContent(html, 'property', 'og:title') || metaTagContent(html, 'name', 'og:title');
  if (og) return og;
  const m = html.match(/<title[^>]*>([\s\S]*?)<\/title>/i);
  if (!m) return null;
  return decodeHtml(m[1].replace(/<[^>]*>/g, '').trim());
}

function parseOpenGraph(html, baseUrl) {
  const title =
    metaTagContent(html, 'property', 'og:title') || metaTagContent(html, 'name', 'og:title') || parseTitle(html);
  const description =
    metaTagContent(html, 'property', 'og:description') ||
    metaTagContent(html, 'name', 'og:description') ||
    metaTagContent(html, 'name', 'description');
  let image = metaTagContent(html, 'property', 'og:image') || metaTagContent(html, 'name', 'og:image');
  if (image) {
    try {
      const u = new URL(image.trim(), baseUrl);
      image = u.protocol === 'http:' || u.protocol === 'https:' ? u.href : null;
    } catch {
      image = null;
    }
  }
  return {
    title: title && title.trim() ? title.trim() : null,
    description: description && description.trim() ? description.trim() : null,
    image: image && image.trim() ? image.trim() : null
  };
}

function decodeHtml(str) {
  return str
    .replace(/&amp;/g, '&')
    .replace(/&lt;/g, '<')
    .replace(/&gt;/g, '>')
    .replace(/&quot;/g, '"')
    .replace(/&#39;|&apos;/g, "'")
    .replace(/&#x27;/gi, "'")
    .replace(/&nbsp;/g, ' ')
    .replace(/&#(\d+);/g, (_, n) => String.fromCharCode(Number(n)))
    .replace(/&#x([0-9a-f]+);/gi, (_, n) => String.fromCharCode(parseInt(n, 16)));
}

/* ─── Outbound fetch helpers ────────────────────────────────────────────── */

function withTimeout(url, init = {}) {
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), TIMEOUT_MS);
  return {
    promise: (fetchImpl || pinnedFetch)(url, { ...init, signal: controller.signal }),
    timer
  };
}

async function fetchText(initialUrl) {
  let currentUrl = initialUrl;

  for (let redirectCount = 0; redirectCount <= MAX_REDIRECTS; redirectCount++) {
    // Validate the URL immediately before every outbound request. This closes
    // the common redirect-to-private-network SSRF bypass.
    if (!(await isValidUrl(currentUrl))) throw new Error('unsafe redirect target');

    const { promise, timer } = withTimeout(currentUrl, {
      headers: {
        'User-Agent': USER_AGENT,
        Accept: 'text/html,application/xhtml+xml',
        'Accept-Encoding': 'identity'
      },
      redirect: 'manual'
    });

    let res;
    try {
      res = await promise;
    } finally {
      clearTimeout(timer);
    }

    if (res.status >= 300 && res.status < 400) {
      const location = res.headers.get('location');
      if (!location || redirectCount === MAX_REDIRECTS) throw new Error('too many redirects');
      currentUrl = new URL(location, currentUrl).href;
      continue;
    }

    if (!res.ok || !res.body) throw new Error(`HTTP ${res.status}`);

    const reader = res.body.getReader();
    const decoder = new TextDecoder();
    let out = '';
    let total = 0;
    while (true) {
      const { done, value } = await reader.read();
      if (done) break;
      out += decoder.decode(value, { stream: true });
      total += value.length;
      if (total > MAX_BODY_BYTES) {
        await reader.cancel();
        break;
      }
    }
    return { html: out, finalUrl: currentUrl };
  }

  throw new Error('redirect limit exceeded');
}

async function fetchOEmbed(url) {
  const oembedUrl = `https://www.youtube.com/oembed?url=${encodeURIComponent(url)}&format=json`;
  const { promise, timer } = withTimeout(oembedUrl, {
    headers: { 'User-Agent': USER_AGENT },
    // The oEmbed host is fixed and trusted; never follow redirects from it.
    // Following one would let an arbitrary Location target reopen the SSRF
    // surface for no business purpose.
    redirect: 'manual'
  });
  let res;
  try {
    res = await promise;
  } finally {
    clearTimeout(timer);
  }
  if (res.status >= 300 && res.status < 400) throw new Error(`oEmbed redirect ${res.status}`);
  if (!res.ok) throw new Error(`oEmbed HTTP ${res.status}`);
  return res.json();
}

/* ─── Main logic ────────────────────────────────────────────────────────── */

async function generatePreview(url) {
  const videoId = extractYouTubeId(url);
  if (videoId) {
    try {
      const oembed = await fetchOEmbed(url);
      return {
        ok: true,
        kind: 'youtube',
        videoId,
        title: oembed.title || null,
        author: oembed.author_name || null,
        thumbnailUrl: oembed.thumbnail_url || null
      };
    } catch {
      // fall through to a generic scrape
    }
  }

  try {
    const { html, finalUrl } = await fetchText(url);
    const og = parseOpenGraph(html, finalUrl);
    if (!og.title && !og.description && !og.image) {
      return { ok: false, error: 'no preview available' };
    }
    return { ok: true, kind: 'link', title: og.title, description: og.description, image: og.image };
  } catch {
    return { ok: false, error: 'no preview available' };
  }
}

export async function fetchLinkPreview(rawUrl) {
  const trimmed = typeof rawUrl === 'string' ? rawUrl.trim() : '';
  if (!/^https?:\/\//i.test(trimmed) || !(await isValidUrl(trimmed))) {
    return { ok: false, error: 'invalid url' };
  }

  const hit = cache.get(trimmed);
  if (hit && hit.expiresAt > Date.now()) return hit.data;

  const data = await generatePreview(trimmed);
  if (data.ok) cache.set(trimmed, { data, expiresAt: Date.now() + CACHE_TTL_MS });
  return data;
}

/* ─── Request gate (shared by the Vercel handler and the Vite dev server) ── */

const LOCAL_HOSTS = new Set(['localhost', '127.0.0.1', '[::1]', '::1']);

/**
 * Only the app's own pages may call this endpoint. Browsers always send
 * Sec-Fetch-Site; older ones send Origin on POST. Anything else (curl, other
 * sites' fetches) is refused. Local dev origins are allowed.
 */
export function isAllowedOrigin(headers = {}) {
  const site = headers['sec-fetch-site'];
  if (typeof site === 'string' && site) return site === 'same-origin';
  const origin = headers.origin;
  if (typeof origin !== 'string' || !origin) return false;
  let o;
  try { o = new URL(origin); } catch { return false; }
  if (LOCAL_HOSTS.has(o.hostname)) return true;
  const host = headers['x-forwarded-host'] || headers.host;
  return typeof host === 'string' && o.host === host.split(',')[0].trim();
}

export const MAX_BODY_JSON_BYTES = 4 * 1024;

/**
 * Pure request processor. `body` is the parsed JSON (or raw string) body.
 * Returns { status, headers, json }. Never logs the URL.
 */
export async function processLinkPreviewRequest({ method, headers, remoteAddress, body }) {
  const req = { headers: headers || {}, socket: { remoteAddress } };
  if (method !== 'POST') {
    return { status: 405, headers: { Allow: 'POST' }, json: { ok: false, error: 'method not allowed' } };
  }
  if (!isAllowedOrigin(req.headers)) {
    return { status: 403, headers: {}, json: { ok: false, error: 'forbidden' } };
  }
  if (!checkRateLimit(req)) {
    console.error('[link-preview] 429 rate limit exceeded');
    return { status: 429, headers: { 'Retry-After': '60' }, json: { ok: false, error: 'too many requests' } };
  }
  let parsed = body;
  if (typeof parsed === 'string') {
    try { parsed = JSON.parse(parsed); } catch { parsed = null; }
  }
  const target = parsed && typeof parsed === 'object' ? parsed.url : null;
  if (typeof target !== 'string' || !target) {
    return { status: 400, headers: {}, json: { ok: false, error: 'missing url' } };
  }
  const result = await fetchLinkPreview(target);
  if (!result.ok && result.error !== 'invalid url') {
    console.error(`[link-preview] upstream failure: ${result.error}`);
  }
  return { status: 200, headers: { 'Cache-Control': 'no-store' }, json: result };
}

/* ─── Vercel serverless handler ─────────────────────────────────────────── */

export default async function handler(req, res) {
  const out = await processLinkPreviewRequest({
    method: req.method,
    headers: req.headers,
    remoteAddress: req.socket?.remoteAddress,
    body: req.body
  });
  for (const [k, v] of Object.entries(out.headers)) res.setHeader(k, v);
  res.status(out.status).json(out.json);
}
