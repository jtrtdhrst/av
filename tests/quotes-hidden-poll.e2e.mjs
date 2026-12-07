#!/usr/bin/env node
/** Deterministic browser regression for quote timers when a tab is hidden. */
import assert from 'node:assert/strict';
import { chromium } from 'playwright-core';

const base = process.env.APP_URL || 'http://127.0.0.1:4173';
const executablePath = process.env.CHROME_PATH || '/usr/bin/google-chrome';
const browser = await chromium.launch({ executablePath, headless: true, args: ['--no-sandbox'] });
const context = await browser.newContext({ baseURL: base, serviceWorkers: 'block' });

try {
  await context.addInitScript(() => {
    window.__minuteCallbacks = [];
    const original = window.setInterval.bind(window);
    window.setInterval = (callback, delay, ...args) => {
      if (delay === 60000) window.__minuteCallbacks.push(callback);
      return original(callback, delay, ...args);
    };
  });

  const page = await context.newPage();
  await page.goto('/', { waitUntil: 'load' });
  await page.waitForFunction(() => window.AV?.ready && window.__minuteCallbacks?.length >= 2);

  const counts = await page.evaluate(async () => {
    const savedView = AV.currentView;
    const savedTicker = AV.loadQuotes;
    const savedCalculator = AV.loadInstrumentQuotes;
    const previousVisibility = Object.getOwnPropertyDescriptor(document, 'visibilityState');
    let ticker = 0;
    let calculator = 0;
    try {
      AV.currentView = 'kalk';
      AV.loadQuotes = async () => { ticker++; return true; };
      AV.loadInstrumentQuotes = async () => { calculator++; return true; };
      let visibility = 'hidden';
      Object.defineProperty(document, 'visibilityState', {
        configurable: true,
        get: () => visibility
      });
      // Both callbacks must be inert while hidden, even if an earlier quote
      // request is still in-flight. No browser timing or network race.
      await window.__minuteCallbacks[0]();
      await window.__minuteCallbacks[1]();
      const hidden = { ticker, calculator };

      visibility = 'visible';
      await window.__minuteCallbacks[0]();
      await window.__minuteCallbacks[1]();
      const visible = { ticker, calculator };
      return { hidden, visible };
    } finally {
      AV.currentView = savedView;
      AV.loadQuotes = savedTicker;
      AV.loadInstrumentQuotes = savedCalculator;
      if (previousVisibility) {
        Object.defineProperty(document, 'visibilityState', previousVisibility);
      } else {
        delete document.visibilityState;
      }
    }
  });

  assert.deepEqual(counts.hidden, { ticker: 0, calculator: 0 },
    'hidden tabs must not poll ticker or calculator');
  assert.deepEqual(counts.visible, { ticker: 1, calculator: 1 },
    'visible tabs must still poll ticker and calculator exactly once');
  console.log('PASS hidden quote timers suppressed, visible timers retained');
} finally {
  await browser.close();
}
