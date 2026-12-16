# NoteLoPettuko

Zero-account, ephemeral phone-to-PC transfer. Open the site on two devices, pair with a QR code, and move text, links, files and voice notes straight between them over WebRTC. Nothing is stored on a server and no account is needed.

- Frontend: Vite, vanilla JS/TS (`src/`), deployable to any static host (Vercel config included).
- Signaling: a small Cloudflare Worker + Durable Object (`party/`) that only relays the WebRTC handshake.
- Content flows peer-to-peer; the Worker never sees it.

## Quick start

Requires Node 24+.

```
npm ci
cp .env.example .env.local     # set VITE_SIGNALING_HOST
npm run party:dev              # signaling Worker on :8787 (separate terminal)
npm run dev                    # Vite dev server
npm run test:ci                # full test suite (starts its own local Worker)
```

For local development set `VITE_SIGNALING_HOST=127.0.0.1:8787`. A production build (`npm run build`) fails if `VITE_SIGNALING_HOST` is empty.

See [DEPLOY.md](DEPLOY.md) to host your own copy, [ARCHITECTURE.md](ARCHITECTURE.md) for how it works, [SECURITY.md](SECURITY.md) for the trust model, and [CONTRIBUTING.md](CONTRIBUTING.md) to help.

## License

Code is MIT licensed (see [LICENSE](LICENSE)). The NoteLoPettuko name and logo are not licensed: please pick your own name and branding for forks and hosted copies.
