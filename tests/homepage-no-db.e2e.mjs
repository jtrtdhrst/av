#!/usr/bin/env node
/**
 * A public homepage must not consume a MySQL slot on the shared LH.pl host.
 * Only run against the disposable PHP server started below; never production.
 */
import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import path from 'node:path';
import { setTimeout as sleep } from 'node:timers/promises';

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const port = 4189;
const base = `http://127.0.0.1:${port}`;
const server = spawn('php', ['-S', `127.0.0.1:${port}`, '-t', 'public', 'public/router.php'], {
  cwd: root,
  env: {
    ...process.env,
    ALPHA_VAULT_CONFIG: 'tests/config.test.json',
    APP_URL: base,
    DB_HOST: '127.0.0.1',
    DB_PORT: '1'
  },
  stdio: 'ignore'
});

try {
  let homepage;
  for (let attempt = 0; attempt < 40; attempt++) {
    if (server.exitCode !== null) throw new Error('test PHP server exited unexpectedly');
    try {
      homepage = await fetch(base + '/', { signal: AbortSignal.timeout(1000) });
      break;
    } catch {
      await sleep(100);
    }
  }

  assert.ok(homepage, 'test PHP server must become ready');
  assert.equal(homepage.status, 200, 'HTML shell must work even when MySQL is unavailable');
  const body = await homepage.text();
  assert.ok(body.includes('<html'), 'existing HTML shell is served');
  assert.match(body, /src="js\/[A-Za-z0-9._-]+\.js\?v=\d+"/, 'existing JS version busting is preserved');
  assert.equal(homepage.headers.get('cache-control'), 'no-store');
  assert.match(homepage.headers.get('content-security-policy') || '', /default-src 'self'/);
  assert.equal(homepage.headers.get('x-frame-options'), 'DENY');

  const quotes = await fetch(base + '/api/quotes?symbols=NOT_A_SYMBOL', {
    headers: { Cookie: 'av_session=synthetic_invalid_session' },
    signal: AbortSignal.timeout(2000)
  });
  assert.equal(quotes.status, 200, 'public quotes must work without MySQL');
  assert.match(quotes.headers.get('content-type') || '', /application\/json/);
  assert.equal(quotes.headers.get('cache-control'), 'no-store');
  assert.deepEqual(await quotes.json(), { quotes: [], updatedAt: null, stale: true });

  const health = await fetch(base + '/api/health', { signal: AbortSignal.timeout(2000) });
  assert.equal(health.status, 500, 'authenticated/API bootstrap still fails closed without MySQL');

  console.log('PASS homepage 200 without MySQL; API fails closed; HTML, CSP and no-store preserved');
} finally {
  server.kill('SIGTERM');
}
