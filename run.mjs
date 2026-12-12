/**
 * Runs the acceptance suite: starts a local server, waits for it,
 * runs test/test.mjs, then shuts the server down.
 *
 * Usage: npm test
 */
import { spawn } from 'node:child_process';
import { setTimeout as sleep } from 'node:timers/promises';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';

const HERE = dirname(fileURLToPath(import.meta.url));
const PORT = Number(process.env.PORT || 8765);
const URL_ = `http://127.0.0.1:${PORT}/index.html`;

console.log(`[run] starting static server on port ${PORT}...`);
const server = spawn(process.execPath, [join(HERE, 'serve.mjs'), String(PORT)], {
  stdio: 'inherit',
});

// wait for the server
let ready = false;
for (let i = 0; i < 40; i++) {
  await sleep(250);
  try {
    const r = await fetch(URL_);
    if (r.ok) { ready = true; break; }
  } catch {}
}
if (!ready) {
  console.error('[run] server did not become ready');
  server.kill();
  process.exit(2);
}
console.log('[run] server ready, launching acceptance suite\n');

const test = spawn(process.execPath, [join(HERE, 'test.mjs')], {
  stdio: 'inherit',
  env: { ...process.env, SHAPE_SHIFT_URL: URL_ },
});

const code = await new Promise(res => test.on('exit', res));
try { server.kill(); } catch {}
process.exit(code ?? 1);
