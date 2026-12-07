#!/usr/bin/env node
/** Browser regression for quote polling in hidden versus visible tabs. */
import assert from 'node:assert/strict';
import { chromium } from 'playwright-core';

const base = process.env.APP_URL || 'http://127.0.0.1:4173';
const executablePath = process.env.CHROME_PATH || '/usr/bin/google-chrome';
const browser = await chromium.launch({ executablePath, headless: true, args: ['--no-sandbox'] });
const context = await browser.newContext({ baseURL: base, serviceWorkers: 'block' });
let quoteRequests = 0;

try {
  await context.addInitScript(() => {
    window.__minuteCallbacks = [];
    const original = window.setInterval.bind(window);
    window.setInterval = (callback, delay, ...args) => {
      if (delay === 60000) window.__minuteCallbacks.push(callback);
      return original(callback, delay, ...args);
    };
  });

  await context.route('**/api/quotes**', (route) => {
    quoteRequests += 1;
    return route.fulfill({
      status: 200,
      contentType: 'application/json',
      body: JSON.stringify({ quotes: [], updatedAt: null, stale: true })
    });
  });
  const page = await context.newPage();
  await page.goto('/', { waitUntil: 'load' });
  await page.waitForFunction(() => window.AV?.ready && window.__minuteCallbacks?.length >= 2);

  const hidden = await page.evaluate(async () => {
    window.__testVisibility = 'hidden';
    Object.defineProperty(document, 'visibilityState', {
      configurable: true,
      get: () => window.__testVisibility
    });
    const first = window.__minuteCallbacks[0];
    const second = window.__minuteCallbacks[1];
    await first();
    const previousView = AV.currentView;
    AV.currentView = 'kalk';
    let instrumentCalls = 0;
    const originalLoad = AV.loadInstrumentQuotes;
    AV.loadInstrumentQuotes = async () => { instrumentCalls++; };
    await second();
    AV.loadInstrumentQuotes = originalLoad;
    AV.currentView = previousView;
    return instrumentCalls;
  });
  assert.equal(quoteRequests, 0, 'hidden tabs must not poll ticker');
  assert.equal(hidden, 0, 'hidden tabs must not poll calculator prices');

  const visible = await page.evaluate(async () => {
    window.__testVisibility = 'visible';
    await window.__minuteCallbacks[0]();
    const previousView = AV.currentView;
    AV.currentView = 'kalk';
    const originalLoad = AV.loadInstrumentQuotes;
    let instrumentCalls = 0;
    AV.loadInstrumentQuotes = async () => { instrumentCalls++; };
    await window.__minuteCallbacks[1]();
    AV.loadInstrumentQuotes = originalLoad;
    AV.currentView = previousView;
    return instrumentCalls;
  });
  assert.equal(quoteRequests, 1, 'visible tabs must continue polling ticker');
  assert.equal(visible, 1, 'visible calculator must continue updating prices');
  console.log('PASS hidden quote polling suppressed; visible ticker and calculator polling retained');
} finally {
  await browser.close();
}
