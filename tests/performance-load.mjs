#!/usr/bin/env node
/**
 * Bounded authenticated read-load laboratory.
 * Targets ONLY local 15-worker PHP server plus disposable MySQL.
 * A GitHub-hosted runner is not an LH.pl capacity guarantee.
 */
import assert from 'node:assert/strict';
import fs from 'node:fs/promises';
import { performance } from 'node:perf_hooks';
import { setTimeout as sleep } from 'node:timers/promises';

const base = process.env.AV_PERF_BASE || 'http://127.0.0.1:4173';
assert.equal(new URL(base).hostname, '127.0.0.1',
  'Refuse network load beyond local test host');
assert.equal(process.env.AV_PERF_TESTS, '1',
  'Refuse benchmarking without explicit isolated-test marker');

const users = JSON.parse(await fs.readFile('tests/.perf-users.json', 'utf8'));
assert.ok(users.length >= 200, 'Require 200 isolated users');
const endpoints = ['/api/me', '/api/state', '/api/events', '/api/macro-events', '/api/wearables'];
const levels = [10, 25, 50, 100, 200];
const stageMs = 12000;
const results = [];

function percentile(sorted, q) {
  if (sorted.length === 0) return null;
  return Math.round(sorted[Math.min(sorted.length - 1, Math.ceil(sorted.length * q) - 1)]);
}

for (const n of levels) {
  const values = [];
  const failures = [];
  const byEndpoint = Object.fromEntries(endpoints.map(x => [x, []]));
  let bytes = 0;
  let completed = 0;
  const start = performance.now();

  await Promise.all(users.slice(0, n).map(async (user, index) => {
    await sleep(Math.floor(index / 10) * 55 + (index % 10) * 45);
    let iteration = 0;
    while (performance.now() - start < stageMs) {
      const endpoint = endpoints[(index + iteration) % endpoints.length];
      const sent = performance.now();
      try {
        const response = await fetch(base + endpoint, {
          headers: { Cookie: user.cookie, Accept: 'application/json' },
          signal: AbortSignal.timeout(6000)
        });
        const raw = await response.text();
        if (!response.ok) {
          failures.push({ endpoint, status: response.status });
        } else {
          const data = JSON.parse(raw);
          if (endpoint === '/api/me' && Number(data.user?.id) !== Number(user.id)) {
            failures.push({ endpoint, status: 'identity_mismatch' });
          } else if (endpoint === '/api/state' && Number(data.userId) !== Number(user.id)) {
            failures.push({ endpoint, status: 'state_leak' });
          } else {
            const latency = performance.now() - sent;
            values.push(latency);
            byEndpoint[endpoint].push(latency);
            completed++;
            bytes += Buffer.byteLength(raw);
          }
        }
      } catch (error) {
        failures.push({ endpoint, status: error?.name || 'network_error' });
      }
      iteration++;
      await sleep(2200 + (index % 7) * 125);
    }
  }));

  const elapsedSec = (performance.now() - start) / 1000;
  values.sort((a, b) => a - b);
  const total = completed + failures.length;
  const record = {
    virtualUsers: n,
    phpWorkers: 15,
    seconds: Number(elapsedSec.toFixed(2)),
    requests: total,
    rps: Number((total / elapsedSec).toFixed(1)),
    success: completed,
    errors: failures.length,
    errorRatePct: Number((100 * failures.length / Math.max(1, total)).toFixed(2)),
    p50Ms: percentile(values, 0.5),
    p95Ms: percentile(values, 0.95),
    p99Ms: percentile(values, 0.99),
    megabytesReturned: Number((bytes / 1048576).toFixed(2)),
    endpointP95Ms: Object.fromEntries(endpoints.map(endpoint => {
      const sorted = byEndpoint[endpoint].slice().sort((a, b) => a - b);
      return [endpoint, percentile(sorted, 0.95)];
    })),
    endpointErrors: Object.fromEntries(endpoints.map(endpoint => [
      endpoint, failures.filter(x => x.endpoint === endpoint).length
    ])),
    failureTypes: [...new Set(failures.map(x => String(x.status)))].slice(0, 10)
  };
  results.push(record);
  console.log('PERF_LAB ' + JSON.stringify(record));
}

await fs.writeFile('tests/performance-results.json', JSON.stringify({
  environment: 'GitHub Actions disposable MySQL + 15 PHP CLI server workers',
  workload: 'authenticated GET /api/me,state,events,macro-events,wearables with ~2.2-3s think time',
  warning: 'Not an LH.pl throughput guarantee; no production traffic or customer data',
  results
}, null, 2));

const lowLoad = results.filter(x => x.virtualUsers <= 50);
assert.ok(lowLoad.every(x => x.errors === 0),
  'No response errors or isolation failures allowed at 10/25/50 users');
assert.ok(lowLoad.every(x => x.p95Ms !== null && x.p95Ms < 3500),
  'p95 must stay below 3.5s in low-load synthetic lab');
