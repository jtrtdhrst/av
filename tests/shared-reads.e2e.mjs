#!/usr/bin/env node
/** No UI changes: verify only identical overlapping GETs share a transport. */
import assert from 'node:assert/strict';
import { chromium } from 'playwright-core';

const base = process.env.APP_URL || 'http://127.0.0.1:4173';
const browser = await chromium.launch({
  executablePath: process.env.CHROME_PATH || '/usr/bin/google-chrome',
  headless: true, args: ['--no-sandbox']
});
const context = await browser.newContext({ baseURL: base, serviceWorkers: 'block' });

try {
  const page = await context.newPage();
  await page.goto('/', { waitUntil: 'load' });
  await page.waitForFunction(() => window.AV?.ready);

  const observed = await page.evaluate(async () => {
    const saved = {
      fetch: window.fetch,
      authenticated: AV.api.authenticated,
      userId: AV.currentUserId
    };
    let hits = 0;
    try {
      AV.api.authenticated = true;
      AV.currentUserId = 101;
      let release;
      const gate = new Promise((resolve) => { release = resolve; });
      window.fetch = () => {
        hits++;
        return gate.then(() => new Response(JSON.stringify({ value: hits }), {
          status: 200, headers: { 'Content-Type': 'application/json' }
        }));
      };
      const a = AV.apiFetch('/api/events');
      const b = AV.apiFetch('/api/events');
      const oneTransport = hits;
      release();
      const [ra, rb] = await Promise.all([a, b]);
      const bothReadable = (await ra.json()).value === 1 && (await rb.json()).value === 1;
      await AV.apiFetch('/api/events');
      const noResponseCache = hits;

      // Same URL, different authenticated identity: no cross-user sharing.
      let unlock;
      const blocked = new Promise((resolve) => { unlock = resolve; });
      window.fetch = () => {
        hits++;
        return blocked.then(() => new Response('{"ok":true}', {
          status: 200, headers: { 'Content-Type': 'application/json' }
        }));
      };
      AV.currentUserId = 102;
      const differentOne = AV.apiFetch('/api/macro-events');
      AV.currentUserId = 103;
      const differentTwo = AV.apiFetch('/api/macro-events');
      const differentUsers = hits;
      unlock();
      await Promise.all([differentOne, differentTwo]);

      // Writes are never coalesced, even for an otherwise shared read path.
      AV.currentUserId = 104;
      const writeOne = AV.apiFetch('/api/events', { method: 'POST' });
      const writeTwo = AV.apiFetch('/api/events', { method: 'POST' });
      await Promise.all([writeOne, writeTwo]);
      const afterWrites = hits;
      return { oneTransport, bothReadable, noResponseCache, differentUsers, afterWrites };
    } finally {
      window.fetch = saved.fetch;
      AV.api.authenticated = saved.authenticated;
      AV.currentUserId = saved.userId;
      AV._inflightSharedReads.clear();
    }
  });

  assert.equal(observed.oneTransport, 1, 'two overlapping requests must share one fetch');
  assert.equal(observed.bothReadable, true, 'each consumer independently receives full JSON');
  assert.equal(observed.noResponseCache, 2, 'later fetch must read server again');
  assert.equal(observed.differentUsers, 4, 'user switch must not share an in-flight response');
  assert.equal(observed.afterWrites, 6, 'POST writes must never coalesce');
  console.log('PASS read coalescing, response isolation, no cache, no cross-user sharing or write dedup');
} finally {
  await browser.close();
}
