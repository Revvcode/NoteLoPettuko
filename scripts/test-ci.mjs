/**
 * Runs the full test suite the way CI does: starts a local signaling Worker
 * (the same `wrangler dev --var ...` flags as `npm run party:dev:test`), waits for :8787, runs
 * test/run-all.js, then stops the Worker. Exit code mirrors the test run.
 */
import { spawn, spawnSync } from 'node:child_process';
import net from 'node:net';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const root = path.join(path.dirname(fileURLToPath(import.meta.url)), '..');
const PORT = Number(process.env.TEST_CI_PORT || 8787);
const wranglerBin = path.join(root, 'node_modules', 'wrangler', 'bin', 'wrangler.js');

function canConnect() {
  return new Promise((resolve) => {
    const s = net.connect({ port: PORT, host: '127.0.0.1' });
    s.once('connect', () => { s.destroy(); resolve(true); });
    s.once('error', () => resolve(false));
  });
}

if (await canConnect()) {
  console.error(`[test:ci] port ${PORT} is already in use; stop the running dev server first.`);
  process.exit(1);
}

const worker = spawn(
  process.execPath,
  [
    wranglerBin, 'dev', '--port', String(PORT),
    // Same vars as `npm run party:dev:test`: short heartbeat and room TTL, plus
    // the test-only hook the hibernation test uses.
    '--var', 'HEARTBEAT_TIMEOUT_MS:3000', '--var', 'ROOM_TTL_MS:8000', '--var', 'TEST_HOOKS:1'
  ],
  { cwd: root, stdio: ['ignore', 'inherit', 'inherit'] }
);
let workerExited = false;
worker.on('exit', () => { workerExited = true; });

function stopWorker() {
  if (workerExited || !worker.pid) return;
  if (process.platform === 'win32') {
    spawnSync('taskkill', ['/pid', String(worker.pid), '/T', '/F'], { stdio: 'ignore' });
  } else {
    worker.kill('SIGTERM');
  }
}
process.on('SIGINT', () => { stopWorker(); process.exit(130); });
process.on('SIGTERM', () => { stopWorker(); process.exit(143); });

let code = 1;
try {
  const deadline = Date.now() + 90_000;
  while (!(await canConnect())) {
    if (workerExited) throw new Error('wrangler dev exited before becoming ready');
    if (Date.now() > deadline) throw new Error(`timed out waiting for :${PORT}`);
    await new Promise((r) => setTimeout(r, 500));
  }
  const res = spawnSync(process.execPath, [path.join(root, 'test', 'run-all.js')], {
    cwd: root,
    stdio: 'inherit',
    env: { ...process.env, SIGNALING_HOST: `127.0.0.1:${PORT}` }
  });
  code = res.status ?? 1;
} catch (err) {
  console.error(`[test:ci] ${err.message}`);
} finally {
  stopWorker();
}
process.exit(code);
