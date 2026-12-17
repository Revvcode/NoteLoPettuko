import { resolve, dirname } from 'node:path';
import { fileURLToPath } from 'node:url';
import { defineConfig, loadEnv } from 'vite';
import { processLinkPreviewRequest, MAX_BODY_JSON_BYTES } from './api/link-preview.mjs';

const root = dirname(fileURLToPath(import.meta.url));

const linkPreviewDev = () => ({
  name: 'link-preview-dev',
  configureServer(server) {
    server.middlewares.use('/api/link-preview', async (req, res) => {
      // Read a small JSON body (the URL travels in the body, never the path).
      let raw = '';
      let tooBig = false;
      if (req.method === 'POST') {
        for await (const chunk of req) {
          raw += chunk;
          if (raw.length > MAX_BODY_JSON_BYTES) { tooBig = true; break; }
        }
      }
      const send = (status, headers, body) => {
        res.statusCode = status;
        for (const [k, v] of Object.entries(headers)) res.setHeader(k, v);
        res.setHeader('Content-Type', 'application/json');
        res.end(JSON.stringify(body));
      };
      if (tooBig) return send(413, {}, { ok: false, error: 'too large' });
      try {
        const out = await processLinkPreviewRequest({
          method: req.method,
          headers: req.headers,
          remoteAddress: req.socket?.remoteAddress,
          body: raw
        });
        send(out.status, out.headers, out.json);
      } catch (err) {
        console.error(`[link-preview] unexpected error: ${err?.message || err}`);
        send(500, {}, { ok: false, error: 'unexpected error' });
      }
    });
  }
});

export default defineConfig(({ mode }) => {
  // Fail the production build loudly instead of shipping a bundle that would
  // silently fall back to a dead signaling host.
  if (mode === 'production') {
    const env = loadEnv(mode, process.cwd(), 'VITE_');
    // VITE_PARTYKIT_HOST is the legacy alias still read by src/js/signaling.js.
    if (!env.VITE_SIGNALING_HOST && !env.VITE_PARTYKIT_HOST) {
      throw new Error(
        'VITE_SIGNALING_HOST is empty. Set it (e.g. in Vercel project env vars) before running a production build.'
      );
    }
  }
  return {
  root: 'src',
  publicDir: '../public',
  build: {
    outDir: '../dist',
    emptyOutDir: true,
    target: 'esnext',
    rollupOptions: {
      input: resolve(root, 'src/index.html')
    }
  },
  server: {
    port: 5173
  },
  plugins: [linkPreviewDev()]
  };
});
