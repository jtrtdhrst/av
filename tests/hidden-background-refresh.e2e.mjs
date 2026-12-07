#!/usr/bin/env node
/** Browser E2E: nonessential background polling is suspended, resume is fresh. */
import assert from 'node:assert/strict';
import { chromium } from 'playwright-core';

const base = process.env.APP_URL || 'http://127.0.0.1:4173';
const executablePath = process.env.CHROME_PATH || '/usr/bin/google-chrome';
const browser = await chromium.launch({ executablePath, headless: true, args: ['--no-sandbox'] });
const context = await browser.newContext({ baseURL: base, serviceWorkers: 'block' });

try {
  await context.addInitScript(() => {
    window.__avMinuteCallbacks = [];
    window.__avFiveMinuteCallbacks = [];
    const original = window.setInterval.bind(window);
    window.setInterval = (callback, delay, ...args) => {
      if (delay === 60000) window.__avMinuteCallbacks.push(callback);
      if (delay === 300000) window.__avFiveMinuteCallbacks.push(callback);
      return original(callback, delay, ...args);
    };
  });

  const page = await context.newPage();
  await page.goto('/', { waitUntil: 'load' });
  await page.waitForFunction(() => window.AV?.ready
    && window.__avMinuteCallbacks?.length >= 4
    && window.__avFiveMinuteCallbacks?.length === 3);

  const observed = await page.evaluate(async () => {
    const saved = {
      loggedIn: AV.isLoggedIn,
      view: AV.currentView,
      events: AV.loadEvents,
      macro: AV.loadMacroEvents,
      wearables: AV.loadWearables,
      quotes: AV.loadQuotes,
      instruments: AV.loadInstrumentQuotes,
      role: AV.checkAccess,
      visibility: Object.getOwnPropertyDescriptor(document, 'visibilityState')
    };
    let visibility = 'hidden';
    let events = 0, macro = 0, wearables = 0, role = 0;
    try {
      Object.defineProperty(document, 'visibilityState', {
        configurable: true, get: () => visibility
      });
      AV.isLoggedIn = () => true;
      AV.currentView = 'akad';
      AV.loadEvents = async () => { events++; return true; };
      AV.loadMacroEvents = async () => { macro++; return true; };
      AV.loadWearables = async () => { wearables++; return true; };
      AV.loadQuotes = async () => true;
      AV.loadInstrumentQuotes = async () => true;
      AV.checkAccess = async () => { role++; return true; };

      // Academy minute poll plus standard five-minute polls.
      await window.__avMinuteCallbacks.at(-1)();
      for (const tick of window.__avFiveMinuteCallbacks) await tick();
      const hidden = { events, macro, wearables };

      // Existing native resume handler must fetch all three immediately.
      visibility = 'visible';
      document.dispatchEvent(new Event('visibilitychange'));
      await Promise.resolve();
      const resume = { events, macro, wearables };

      // All polls still work normally while visible.
      await window.__avMinuteCallbacks.at(-1)();
      for (const tick of window.__avFiveMinuteCallbacks) await tick();
      const academyVisible = { events, macro, wearables };

      AV.currentView = 'pulpit';
      for (const tick of window.__avFiveMinuteCallbacks) await tick();
      const dashboardVisible = { events, macro, wearables };
      return { hidden, resume, academyVisible, dashboardVisible };
    } finally {
      AV.isLoggedIn = saved.loggedIn;
      AV.currentView = saved.view;
      AV.loadEvents = saved.events;
      AV.loadMacroEvents = saved.macro;
      AV.loadWearables = saved.wearables;
      AV.loadQuotes = saved.quotes;
      AV.loadInstrumentQuotes = saved.instruments;
      AV.checkAccess = saved.role;
      if (saved.visibility) Object.defineProperty(document, 'visibilityState', saved.visibility);
      else delete document.visibilityState;
    }
  });

  assert.deepEqual(observed.hidden, { events: 0, macro: 0, wearables: 0 },
    'hidden tabs must not poll data');
  assert.deepEqual(observed.resume, { events: 1, macro: 1, wearables: 1 },
    'visible tabs must refresh all datasets');
  assert.deepEqual(observed.academyVisible, { events: 2, macro: 2, wearables: 2 },
    'academy active polling must remain');
  assert.deepEqual(observed.dashboardVisible, { events: 3, macro: 3, wearables: 3 },
    'dashboard active polling must remain');
  console.log('PASS hidden polling off; resume and active Academy/dashboard polling unchanged');
} finally {
  await browser.close();
}
