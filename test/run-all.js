/**
 * NoteLoPettuko — aggregate test runner
 *
 * Runs every test suite in sequence regardless of individual failures, so one
 * broken suite never masks unrelated, healthy suites. Exits non-zero if ANY
 * suite failed.
 *
 * Suites:
 *   - link-preview   (offline, fully mocked — no server required)
 *   - webrtc-transfer (offline, drives the protocol bounds directly)
 *   - session-sync    (offline, reconnect sync planning)
 *   - geometry        (offline, world-space collision / legacy % / sanitizer)
 *   - camera          (offline, pan/zoom camera math)
 *   - gestures        (offline, pointer gesture arbiter reducer)
 *   - signaling       (integration — requires `npm run party:dev:test`, i.e.
 *                      `wrangler dev --var HEARTBEAT_TIMEOUT_MS:3000`)
 */
import { spawnSync } from 'node:child_process';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const root = path.join(__dirname, '..');

const SUITES = [
  { name: 'link-preview', file: 'test/link-preview.test.js' },
  { name: 'webrtc-transfer', file: 'test/webrtc-transfer.test.js' },
  { name: 'session-sync', file: 'test/session-sync.test.js' },
  { name: 'geometry', file: 'test/geometry.test.js' },
  { name: 'camera', file: 'test/camera.test.js' },
  { name: 'gestures', file: 'test/gestures.test.js' },
  { name: 'signaling', file: 'test/signaling.test.js' }
];

const results = [];
for (const suite of SUITES) {
  const file = path.join(root, suite.file);
  process.stdout.write(`\n=== ${suite.name} (${suite.file}) ===\n`);
  const res = spawnSync(process.execPath, [file], { stdio: 'inherit', timeout: 180000 });
  let status = 'PASSED';
  if (res.status === null && res.signal) status = `KILLED (${res.signal})`;
  else if (res.error?.code === 'ETIMEDOUT') status = 'TIMED OUT';
  else if (res.status !== 0) status = 'FAILED';
  results.push({ name: suite.name, status });
  console.log(`--- ${suite.name}: ${status}${res.status === 0 ? '' : ` (exit ${res.status})`} ---`);
  if (res.error) console.error(`    [run-all] ${res.error.message}`);
}

process.stdout.write('\n');
const failed = results.filter((r) => r.status !== 'PASSED');
for (const r of results) process.stdout.write(`  ${r.status === 'PASSED' ? '✓' : '✗'} ${r.name}\n`);
console.log(failed.length ? `\nrun-all: ${failed.length}/${results.length} suite(s) failed` : '\nrun-all: all suites passed');
if (failed.some((r) => r.name === 'signaling')) {
  console.log('Hint: signaling tests need the party dev server up — run `npm run party:dev:test` first.');
}
process.exit(failed.length > 0 ? 1 : 0);