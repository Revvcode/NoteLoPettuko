# NoteLoPettuko

**Move anything between your phone and your computer, instantly.** Open the site on two devices, pair with a QR code, and drop notes, links, files, voice notes and sketches onto one shared pan-and-zoom canvas. No account, no app, nothing stored on a server.

**Live:** [notelopettuko.com](https://notelopettuko.com)

<p align="center">
  <a href="https://notelopettuko.com">
    <img src=".github/assets/demo-preview.webp" width="720" alt="Demo: a note, a photo from a phone and a sketch land on the shared canvas, then the canvas is panned, zoomed and a card dragged into place">
  </a>
</p>

## Let your AI agent set this up

Paste this into Claude Code, Gemini CLI, ChatGPT/Codex, Cursor or any coding agent that can run a shell:

```text
Set up my own copy of NoteLoPettuko (zero-account phone <-> PC transfer over WebRTC).

1. Clone https://github.com/Revvcode/NoteLoPettuko, read DEPLOY.md end to end and follow it. Use Node 24+, then run `npm ci` and `npm run test:ci`.
2. Signaling: run `npx wrangler login`, set a unique "name" in wrangler.json, then deploy the Cloudflare Durable Object Worker with `npx wrangler deploy`. Note its host (e.g. my-worker.<subdomain>.workers.dev).
3. Frontend: deploy to Vercel (build `npm run build`, output `dist`) with the env var VITE_SIGNALING_HOST=<that Worker host> (no https://).
4. Optional TURN for strict networks: create a Cloudflare Realtime TURN key and store TURN_KEY_ID and TURN_KEY_API_TOKEN as Worker secrets with `npx wrangler secret put`, then redeploy the Worker.
5. Verify: open the live URL on two devices (or two browsers), pair with the room code, send a note both ways and confirm both show Connected. Report the frontend and Worker URLs.

Stop and ask me before creating accounts, accepting terms or entering any credentials.
```

## Screenshots

| Desktop canvas (dark) | Pairing (light) | Phone (375 px) |
| :---: | :---: | :---: |
| <img src=".github/assets/desktop-dark.webp" width="420" alt="Desktop canvas in dark mode with notes, a photo and a sketch"> | <img src=".github/assets/pairing-light.webp" width="420" alt="QR pairing screen in light mode"> | <img src=".github/assets/mobile-dark.webp" width="180" alt="Phone view of the same session"> |

## Quick start (manual)

Requires Node 24+. Full steps, options and rollback notes are in [DEPLOY.md](DEPLOY.md).

1. **Signaling Worker:** `npm ci`, `npx wrangler login`, set a `name` in `wrangler.json`, then `npx wrangler deploy`. Note the Worker host.
2. **Frontend:** deploy to Vercel (or any Vite host with Node functions) with `VITE_SIGNALING_HOST=<worker host>` (no `https://`). Build `npm run build`, output `dist`.
3. **Pair:** open the site on two devices, scan the QR code (or type the 6-character code) and drop something.

Local development:

```
npm ci
cp .env.example .env.local     # set VITE_SIGNALING_HOST=127.0.0.1:8787
npm run party:dev              # signaling Worker on :8787 (separate terminal)
npm run dev                    # Vite dev server
npm run test:ci                # full test suite (starts its own local Worker)
```

A production build (`npm run build`) fails if `VITE_SIGNALING_HOST` is empty.

## Privacy and architecture

- **Peer to peer.** Content travels over an encrypted WebRTC data channel straight between your devices. The server never sees it.
- **Signaling only.** A small Cloudflare Worker + Durable Object (`party/`) relays the WebRTC handshake and, optionally, mints short-lived Cloudflare TURN credentials for strict networks.
- **Ephemeral.** No accounts and no database. Sessions are wiped after 60 idle minutes by default.
- **Static frontend.** Vite + vanilla JS/TS (`src/`), deployable to any static host (Vercel config included); `api/` holds the link-preview function.

See [ARCHITECTURE.md](ARCHITECTURE.md) for how it works, [SECURITY.md](SECURITY.md) for the trust model and [CONTRIBUTING.md](CONTRIBUTING.md) to help.

## License

Code is MIT licensed (see [LICENSE](LICENSE)). The NoteLoPettuko name and logo are not licensed: please pick your own name and branding for forks and hosted copies.
