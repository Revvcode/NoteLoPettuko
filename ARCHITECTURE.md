# ARCHITECTURE.md

## High-level system
Two devices pair via a signaling handshake (Cloudflare Worker relay), then communicate directly peer-to-peer over a WebRTC data channel. The signaling server never sees session content — only SDP/ICE handshake messages. All actual text/file/media content flows device-to-device.

```
Device A (PC)  <---- signaling (SDP/ICE only) ---->  Cloudflare Worker (partyserver, Durable Object per room)
     |                                                              |
     '---------------- WebRTC data channel (P2P) -------------------'
                              |
Device B (phone) -------------
```

## Components

### Frontend (Vercel)
- **Stack:** Vite-built static site, vanilla JS/TS (no framework like React), hand-rolled CSS (`src/css/main.css`, `layout.css`, `components.css`, `block-actions.css`, `canvas-polish.css`) — NOT Tailwind (explicitly rejected when a design codelab example suggested it).
- **Key files:**
  - `src/index.html` — entry point; contains SEO/social meta tags, PWA manifest link, theme initialization script, and SPA page sections for /about, /how-it-works, /privacy, /help.
  - `src/js/app.js` — app initialization/state machine, theme toggle, client-side page switcher (shows/hides sub-page sections via CSS classes), GitHub URL centralization.
  - `src/js/ui.js` — the largest file; handles all canvas/block rendering, drag (with live position streaming), resize, collision detection, the `...` block action menu (portaled to `<body>`), media previews, PDF rendering, text editing, link preview rendering, the Sketch block, media viewer overlay, showApp/showLanding with pushState for history. Positions are % of the canvas's stable `clientHeight`/`clientWidth`, applied as px.
  - `src/js/signaling.js` — `SignalingClient` class; wraps a `PartySocket` connection to the Cloudflare Worker.
  - `src/js/webrtc.js` — `WebRTCManager` class; wraps `RTCPeerConnection`/`RTCDataChannel`; handles offer/answer creation, trickle ICE, relay-delivered TURN servers and ICE restart on `failed`/`disconnected`, the message-type switch for all data channel traffic, and the binary file-transfer protocol (self-describing ~64 KB frames, `bufferedamountlow` backpressure).
  - `src/js/sessionSync.js` — pure reconnect-sync planning (`sync_hello` id/tombstone exchange); `app.js` keeps the in-memory item registry it works from.
  - `src/js/fileManager.js`, `voiceRecorder.js`, `qrScanner.js` — supporting utilities.
- **Routing:** Vite multi-page app. `src/index.html` is the landing page + canvas app shell; `privacy.html`, `help.html` and `changelog.html` are standalone static pages (shared `css/site.css` + a tiny `js/site.js` for the theme toggle; no WebRTC/pdf.js). Vercel `cleanUrls` serves them at `/privacy`, `/help`, `/changelog`; `/about` and `/how-it-works` redirect to `/` and `/#how-it-works`. `/#start` auto-starts a session (used by the CTA on the static pages). Canvas session uses `pushState` for history (browser Back returns to landing).
- **Build:** `npm run build` (Vite), output to `dist/`. PDF.js is lazy-loaded as separate async chunks.

### Signaling server (Cloudflare Workers, your own domain or workers.dev host)
- **Package:** `partyserver` (NOT the older `partykit` CLI/package.. Extends Cloudflare's `DurableObject` directly.
- **Key file:** `party/signaling.ts` — exports a `PartyServer` class (extends `Server` from `partyserver`) plus a default `fetch` handler using `routePartykitRequest`.
- **Deploy config:** `wrangler.json` — declares the Durable Object binding (`name: "PartyServer"`, `class_name: "PartyServer"`), the required migration (`new_sqlite_classes: ["PartyServer"]` — mandatory even on Cloudflare's free plan), the custom domain route (`<your-signaling-host>`), a pinned `compatibility_date`, and `observability` (structured console events only; invocation logs off). **Never rename `PartyServer` and never edit migration `v1`** — new schema changes get a new migration tag.
- **Secrets (`wrangler secret put`):** `TURN_KEY_ID`, `TURN_KEY_API_TOKEN` (Cloudflare Realtime TURN key); `TURN_DISABLED=1` is the TURN kill switch (clients fall back to STUN); optional `ALLOWED_ORIGINS` adds comma-separated WebSocket origins (e.g. a LAN dev origin). Local dev reads the same names from `.dev.vars`.
- **Deploy command:** `npm run party:deploy` → `wrangler deploy` (plain Wrangler, NOT `partykit deploy` — that was the old, now-abandoned tool).
- **Hibernation:** `static options = { hibernate: true }`. The object is evicted between events, so it holds no peer state in memory: each peer's metadata (peer id, device id, protocol version, rate-limit counters, activity flag) lives in its connection attachment (`conn.setState`/`conn.state`), and the room's last-activity time lives in DO storage. Heartbeats (`{"type":"ping"}`, byte-exact) are answered by the runtime via `setWebSocketAutoResponse` with `{"type":"pong"}` and never wake the object.
- **Room logic:** 2-peer max per room; `onClose` sends `peer_left` to the remaining peer; a same-`deviceId` rejoin reclaims its own slot. Stale peers (no message and no auto-answered ping for `HEARTBEAT_TIMEOUT_MS = 45000`; clients ping every `PING_INTERVAL_MS = 18000`) are evicted by the alarm, which reads `getWebSocketAutoResponseTimestamp` — this handles mobile browsers (especially iOS Safari) that don't promptly close sockets. A single alarm (`armAlarm`) covers both the room TTL and the stale-peer check (one alarm per object).
- **Room TTL (60 min of inactivity):** reset only by a join, a `signal`, or the content-free `{type:"activity"}` the client sends at most once per 5 minutes on real user actions. Pings never reset it and never call `setAlarm`. Legacy rule: a connection that sent no `protocolVersion` and has never sent `activity` is an old client, so its pings still count as activity.
- **TURN:** when a room reaches 2 peers the DO mints Cloudflare `generate-ice-servers` credentials (ttl 3600) once and sends `{type:"ice_servers", iceServers}` to both peers (port-53 URLs filtered; empty list when disabled/unavailable — clients then use `stun:stun.cloudflare.com:3478` only). A client can ask for a fresh set with `{type:"ice_refresh"}` (it does on ICE `failed`/`disconnected`, then `setConfiguration()` + `restartIce()`).
- **Abuse limits:** the edge router's `onBeforeConnect` refuses origins other than production and `http://localhost*` (403), room names not matching `^[23456789A-HJ-NP-Z]{6}$`, and malformed `deviceType`/`deviceId`/`protocolVersion` (400). In the DO: 64 KB message cap and 60 messages / 10 s per connection, both closing the socket; unknown message types are ignored and reset nothing.
- **Logging:** only structured events — `connect_rejected{reason}`, `room_full`, `paired`, `turn_mint{ok,status}`, `rate_capped{reason}`, `ttl_expired`. Never room ids, device ids, IPs, payloads or user agents. Client diagnostics (selected ICE candidate types/transport, never addresses) only behind `#debug` / `?debug=1`.
- **Client library:** `partysocket` (npm package) on the frontend connects via `PartySocket` with `party: 'party-server'` (kebab-case of the `PartyServer` binding name — this exact matching is required for `routePartykitRequest` to route correctly).

### Backend API endpoints (Vercel serverless functions, `api/` directory)
- **`api/link-preview.mjs`** — fetches URL preview metadata server-side.
  - YouTube URLs → YouTube's oEmbed API → returns title/author/thumbnail/video ID for an embedded player.
  - Other URLs → server-side scrape of Open Graph tags (`og:title`, `og:description`, `og:image`) with `<title>`/meta-description fallback.
  - SSRF-hardened: blocks literal private/loopback/link-local/CGNAT/multicast IPs, resolves hostnames via Node's `dns.lookup()` to catch DNS-rebinding bypasses. Fails closed on DNS resolution failure. Redirects are manually followed with re-validation at each hop.
  - Rate-limited: 30 requests/min per client (via `x-forwarded-for`), checked before cache lookup and upstream fetch. Returns 429 with Retry-After.
  - 5-second timeout, ~400KB body read cap, in-memory cache (10 minutes, resets on serverless cold start).
  - Privacy-safe error logging: structured `console.error` for 429, 400, and upstream failures. No URLs, IPs, or user content logged.
  - Dev parity: `vite.config.js` imports `processLinkPreviewRequest` from the same module as dev middleware (POST body, same checks as production).
- **TURN credentials** — minted by the signaling Durable Object when a room pairs and delivered over the socket; the old `api/turn-credentials.mjs` endpoint has been removed (old cached clients get a 404 and fall back to STUN).

## Data flows

### Pairing
1. Device A loads the app, clicks "Start a session" → `createRoom()` → connects to the Cloudflare Worker via `PartySocket`, generates a room code + QR.
2. Device B scans the QR (or enters the code manually) → opens the app with `#room=<code>` (the code stays in the fragment so it never reaches server logs; `?room=` is still read for one release) → `joinRoom()` → connects to the same Durable Object room instance.
3. Once both are connected via the signaling relay, they exchange WebRTC offer/answer/ICE candidates through it.
4. Once the WebRTC data channel opens, all further content (text, files, position updates, etc.) flows directly peer-to-peer — the signaling server is no longer involved except for heartbeats (liveness only) and the occasional content-free `activity` marker that keeps the room's TTL alive.

### Protocol versioning (signaling and data channel)
- `PROTOCOL_VERSION` (in `src/js/signaling.js`) is sent as the `protocolVersion` WS query param and in `sync_hello`. A client seeing a peer `sync_hello` with a higher version shows "Your other device has a newer version — refresh".
- **Changes are additive only.** Never rename or remove a message type or field, never change a field's meaning or type, and never make a new field required: old clients (and old cached tabs) must keep working against a new relay and a new peer, and must ignore what they don't know. Add a new type/field instead and bump `PROTOCOL_VERSION`. Both sides already ignore unknown types (the relay resets nothing for them).

### Content sync (canvas blocks)
- New block created → sent as a data channel message (`text`, `link`, `file_start`/`file_chunk_meta`/`file_complete` for files) → received peer renders it.
- Block moved/resized → `position_update` message (percentage-based `xPct`/`yPct`/`wPct`/`hPct`) → received peer applies it, scaled to their own canvas dimensions.
- Text block edited → `content_update` message (only sent on save/blur, not live keystrokes) → received peer applies it immediately, unless that peer currently has the same block open in local edit mode, in which case the update is deferred (applied only if the local edit is cancelled, discarded if the local edit is saved — last save wins).
- Link block created → frontend calls `/api/link-preview` independently on each device (not synced as part of the block content itself) to fetch preview metadata.

### Block position/size storage (`this.blocks` map in `ui.js`)
- Keyed consistently by **item id** (the block's logical id) across all block types. This was NOT always true. Fixed and verified; if any new block-creation code is added, it must follow this same `item.id` keying convention or the same class of bug will reoccur.
- Collision avoidance: when a block is placed/dragged/resized (or grows after async content load, e.g. a link preview), it's checked against other blocks' real rendered rects (`getBoundingClientRect`, not the stored percentages) via `collectOtherRects`/`resolveCollisionForElement`. If overlap exceeds 40% of the smaller block's area, the block is nudged to the nearest clear space found via a 16-ring outward search. This is local-only avoidance, not a grid — peer-synced position nudges are applied locally on receipt and never echoed back (avoids infinite nudge loops between two devices).

## Technologies / dependencies
- **Frontend build:** Vite 6, vanilla JS/TS.
- **Signaling:** `partyserver`, `partysocket`, Cloudflare Workers + Durable Objects (SQLite-backed).
- **PDF rendering:** `pdfjs-dist` (^6.2.108), lazy-loaded, worker wired via Vite's `?worker` import pattern.
- **QR codes:** `qrcode` npm package.
- **Dev-only:** `wrangler` (Cloudflare CLI), `typescript`, `@cloudflare/workers-types`.
- **TURN/STUN:** Cloudflare Realtime (free tier, 1,000GB/month). Credentials minted by the signaling Durable Object at pairing time and delivered over the socket; STUN (`stun.cloudflare.com:3478`) only when minting is disabled or fails.

## File structure
```
NoteLoPettuko/
├── api/
│   └── link-preview.mjs
├── party/
│   └── signaling.ts                 (Cloudflare Worker / Durable Object)
├── public/
│   ├── favicon.svg
│   ├── favicon.png
│   ├── og-image.png
│   └── manifest.json
├── src/
│   ├── index.html
│   ├── css/
│   │   ├── main.css                 (design tokens, theme system, utility classes)
│   │   ├── layout.css               (landing, app shell, FAB, pairing, canvas surface)
│   │   ├── components.css           (blocks, buttons, inputs, media viewer, toasts)
│   │   ├── canvas-polish.css        (canvas interaction, responsive polish)
│   │   └── block-actions.css        (action trigger and contextual menu)
│   └── js/
│       ├── app.js
│       ├── ui.js                    (largest file — canvas/blocks/UI logic)
│       ├── signaling.js
│       ├── webrtc.js
│       ├── fileManager.js
│       ├── voiceRecorder.js
│       ├── qrScanner.js
│       └── sessionSync.js           (reconnect sync planning)
├── test/
│   ├── link-preview.test.js
│   ├── webrtc-transfer.test.js
│   ├── session-sync.test.js
│   ├── signaling.test.js
│   └── run-all.js
├── vercel.json                       (SPA rewrites for sub-page routes)
├── wrangler.json                     (Cloudflare Worker deploy config)
├── vite.config.js
├── package.json
└── tsconfig.json
```

## Important implementation details worth preserving
- **Percentage-based positioning is load-bearing.** Never switch to pixel-based storage for block position/size — it was specifically chosen so blocks scale proportionally between a PC's wide canvas and a phone's narrow one.
- **`this.blocks` map key must always be `item.id`**, consistently, everywhere. See the historical bug in the project history.
- **PartyKit host resolution must fail loudly, not silently guess wrong.** `getPartyHost()` in `signaling.js` deliberately returns `null`/errors rather than falling back to a plausible-but-wrong host in production.
- **TURN/STUN credentials must never be hardcoded in client source.** This was a real issue fixed twice (once for Metered's static credentials, and the Cloudflare migration is deliberately using short-lived server-generated credentials for the same reason).
- **Environment variables intended for the client must be prefixed `VITE_`** (Vite's convention for bundling into client JS); anything that must stay server-only (API secrets) must NOT have that prefix.
