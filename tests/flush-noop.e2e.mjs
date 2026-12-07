#!/usr/bin/env node
/** Regression for ACK-aware background saves and oversized keepalive bounds. */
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
      api: { ...AV.api },
      state: AV.state,
      userId: AV.currentUserId,
      apiFetch: AV.apiFetch,
      fetch: window.fetch,
      lastUploaded: AV._lastUploadedStateJSON,
      lastUser: AV._lastUploadedUserId
    };
    const calls = [];
    let apiSaves = 0;
    try {
      AV.api.online = true;
      AV.api.authenticated = true;
      AV.api.ready = true;
      AV.api.revision = 1;
      AV.currentUserId = 101;
      AV.state = { version: 2, trades: [], user: {} };
      AV._lastUploadedStateJSON = null;
      AV._lastUploadedUserId = null;
      AV.apiFetch = async (path, opts) => {
        if (path === '/api/state' && opts?.method === 'PUT') {
          apiSaves++;
          return {
            ok: true, status: 200,
            json: async () => ({ revision: 2, userId: 101 })
          };
        }
        throw new Error('Unexpected mocked API call');
      };
      const savedOk = await AV.pushStateImmediate();
      window.fetch = async (url, opts) => {
        calls.push({ url, keepalive: opts.keepalive, body: opts.body });
        return new Response('{"ok":true}', { status: 200 });
      };

      AV.flushState();
      AV.flushState();
      const afterAckNoop = calls.length;
      AV.state.trades.push({ id: 'local-direct-mutation' });
      AV.flushState();
      const directMutationSent = calls.length === 1
        && calls[0].keepalive === true
        && JSON.parse(calls[0].body).state.trades.length === 1;

      AV.state.largeJournal = 'x'.repeat(80_000);
      AV.flushState();
      const largeStateFallback = calls.length === 2
        && calls[1].keepalive === false
        && JSON.parse(calls[1].body).state.largeJournal.length === 80_000;

      // Same bytes from another user must not be mistaken for an ACK.
      AV.state = JSON.parse(AV._lastUploadedStateJSON);
      AV.currentUserId = 102;
      AV.flushState();
      const identityScoped = calls.length === 3
        && JSON.parse(calls[2].body).ownerId === 102;
      return {
        savedOk, apiSaves, afterAckNoop, directMutationSent,
        largeStateFallback, identityScoped
      };
    } finally {
      window.fetch = saved.fetch;
      AV.apiFetch = saved.apiFetch;
      AV.state = saved.state;
      AV.currentUserId = saved.userId;
      AV._lastUploadedStateJSON = saved.lastUploaded;
      AV._lastUploadedUserId = saved.lastUser;
      Object.keys(AV.api).forEach(key => delete AV.api[key]);
      Object.assign(AV.api, saved.api);
    }
  });

  assert.equal(observed.savedOk, true);
  assert.equal(observed.apiSaves, 1, 'a successful autosave must be acknowledged');
  assert.equal(observed.afterAckNoop, 0, 'unchanged hidden + pagehide must not duplicate a write');
  assert.equal(observed.directMutationSent, true, 'unscheduled local mutations must still flush');
  assert.equal(observed.largeStateFallback, true, 'large states must avoid invalid keepalive');
  assert.equal(observed.identityScoped, true, 'ACKs must never cross user identity');
  console.log('PASS redundant saves removed; unsaved, large and cross-account states protected');
} finally {
  await browser.close();
}
