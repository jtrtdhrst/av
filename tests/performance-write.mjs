#!/usr/bin/env node
/**
 * Isolated 200-user state PUT diagnostic, including shared-IP rate limiting.
 * Only against localhost with 200 disposable synthetic accounts.
 */
import assert from 'node:assert/strict';
import fs from 'node:fs/promises';
import { performance } from 'node:perf_hooks';
import { setTimeout as sleep } from 'node:timers/promises';

const base = process.env.AV_PERF_BASE || 'http://127.0.0.1:4173';
assert.equal(new URL(base).hostname, '127.0.0.1');
assert.equal(process.env.AV_PERF_TESTS, '1');
const users = JSON.parse(await fs.readFile('tests/.perf-users.json', 'utf8'));
assert.ok(users.length >= 200);

const writes = [];
await Promise.all(users.slice(0, 200).map(async (user, index) => {
  await sleep(index * 16);
  try {
    const headers = { Cookie: user.cookie, Accept: 'application/json' };
    const get = await fetch(base + '/api/state', {
      headers, signal: AbortSignal.timeout(6000)
    });
    if (!get.ok) {
      writes.push({ status: 'get_' + get.status, elapsed: null });
      return;
    }
    const payload = await get.json();
    if (Number(payload.userId) !== Number(user.id)) {
      writes.push({ status: 'identity_leak', elapsed: null });
      return;
    }
    const started = performance.now();
    const res = await fetch(base + '/api/state', {
      method: 'PUT',
      headers: {
        ...headers,
        Origin: base,
        'Content-Type': 'application/json'
      },
      body: JSON.stringify({
        state: payload.state,
        baseRevision: payload.revision,
        ownerId: user.id
      }),
      signal: AbortSignal.timeout(8000)
    });
    const data = await res.json().catch(() => ({}));
    let status = res.status;
    if (res.ok && Number(data.userId) !== Number(user.id)) status = 'identity_leak';
    writes.push({ status, elapsed: performance.now() - started });
  } catch (error) {
    writes.push({ status: error?.name || 'network_error', elapsed: null });
  }
}));

const counts = {};
for (const x of writes) counts[x.status] = (counts[x.status] || 0) + 1;
const times = writes.filter(x => x.status === 200 && x.elapsed !== null)
  .map(x => x.elapsed).sort((a,b) => a-b);
const p95 = times.length ? Math.round(times[Math.min(times.length - 1, Math.ceil(times.length * 0.95)-1)]) : null;
const summary = {
  test: '200 authenticated no-op full-state PUTs from one shared loopback IP',
  total: writes.length,
  statusCounts: counts,
  successP95Ms: p95,
  note: 'HTTP 429 may reflect existing shared-IP anti-abuse policy, not PHP saturation'
};
console.log('PERF_WRITE_LAB ' + JSON.stringify(summary));
await fs.writeFile('tests/performance-write-results.json', JSON.stringify(summary, null, 2));
assert.equal(writes.length, 200);
assert.ok(!counts.identity_leak, 'No user identity cross-over is allowed');
assert.ok(!counts.network_error && !counts.TimeoutError,
  'Write diagnostics must not lose requests to timeouts');
assert.equal(counts[200] || 0, 200,
  '200 distinct authenticated users behind one NAT must all write successfully');
assert.equal(counts[429] || 0, 0,
  'Shared-IP write limiter must not reject independent authorized users');
