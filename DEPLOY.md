# Deploying your own copy

Two pieces: the signaling Worker (Cloudflare) and the static frontend plus `api/` functions (Vercel or similar).

## 1. Signaling Worker
1. `npm ci`, then `npx wrangler login`.
2. Edit `wrangler.json`: set a `name`, and add a `routes` entry for your own domain if you want a custom domain (otherwise the `*.workers.dev` URL is used).
3. `npx wrangler deploy`. Note the host (for example `my-worker.<subdomain>.workers.dev`).

Deploy the Worker before the frontend. A Worker deploy drops all live rooms and clients must reconnect.

## 2. Frontend
1. Import the repo into Vercel (or any host that can build Vite and run Node functions from `api/`).
2. Environment variables:
   - `VITE_SIGNALING_HOST`: the Worker host from step 1 (no `https://`). Required: the production build fails without it.
   - `TURN_KEY_ID`, `TURN_KEY_API_TOKEN` (optional): Cloudflare Realtime TURN credentials, server-side only. Without them the app uses STUN only, which works on open networks but not behind strict NATs.
3. Build command `npm run build`, output directory `dist`.

## 3. Optional CI deploy
`.github/workflows/ci.yml` runs the tests. To deploy the Worker from CI, add a step running `npx wrangler deploy` with a `CLOUDFLARE_API_TOKEN` secret limited to Workers Scripts: Edit.

## 4. Operating it
- Watch your provider quotas; free tiers have daily limits and clients show "can't connect" when the Worker is over quota.
- Keep dependencies updated (`npm audit --omit=dev`).
- Roll back the Worker with `npx wrangler rollback`; roll back the frontend from your host's dashboard.
