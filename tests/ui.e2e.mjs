#!/usr/bin/env node
/**
 * Alpha Vault — testy UI e2e (Playwright + systemowy Chrome).
 * Uruchom: npm run test:ui
 * Wymaga serwera: npm start
 */
import assert from 'node:assert/strict';
import { chromium } from 'playwright-core';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { execFileSync } from 'node:child_process';

const ROOT = path.dirname(fileURLToPath(import.meta.url));
const BASE = process.env.APP_URL || 'http://127.0.0.1:4173';
const candidates = [
  process.env.CHROME_PATH,
  path.join(process.env.LOCALAPPDATA || '', 'Google', 'Chrome', 'Application', 'chrome.exe'),
  'C:/Program Files/Google/Chrome/Application/chrome.exe',
  'C:/Program Files (x86)/Google/Chrome/Application/chrome.exe',
  'C:/Program Files/Microsoft/Edge/Application/msedge.exe',
  '/usr/bin/google-chrome',
  '/usr/bin/google-chrome-stable',
  '/usr/bin/chromium',
  '/usr/bin/chromium-browser'
].filter(Boolean);
const executablePath = candidates.find((p) => fs.existsSync(p));
if (!executablePath) {
  console.error('Brak Chrome/Edge. Ustaw CHROME_PATH.');
  process.exit(2);
}

const results = [];
const consoleErrors = [];
const pageErrors = [];
let apiFixtureBackup = null;
let fixtureUserId = null;
let fixtureRestored = false;
function log(name, ok, info = '') {
  results.push({ name, ok, info });
  console.log(`${ok ? 'PASS' : 'FAIL'}  ${name}${info ? '  · ' + info : ''}`);
}

const browser = await chromium.launch({ executablePath, headless: true, args: ['--no-sandbox'] });
const context = await browser.newContext({ baseURL: BASE, viewport: { width: 1440, height: 1000 } });
const page = await context.newPage();
page.on('console', (msg) => { if (msg.type() === 'error') consoleErrors.push(msg.text()); });
page.on('pageerror', (err) => pageErrors.push(err.message));

// Deterministyczne notowania: test nie zależy od sieci ani od dostawcy.
const QUOTE_STUB = {
  quotes: [
    { symbol: 'BTC', price: 71411.5, changePercent: 1.2 },
    { symbol: 'ETH', price: 3407.25, changePercent: -0.7 },
    { symbol: 'SOL', price: 81.48, changePercent: -2.1 },
    { symbol: 'NAS100', price: 21426, changePercent: 0.4 },
    { symbol: 'US500', price: 6192, changePercent: 0.2 },
    { symbol: 'XAUUSD', price: 3881.6, changePercent: 0.7 },
    { symbol: 'EUR/USD', price: 1.1057, changePercent: -0.3 },
    { symbol: 'OIL', price: 71.78, changePercent: 1.1 },
    { symbol: 'BTC/USDT', price: 71411.5, changePercent: 1.2 },
    { symbol: 'SOL/USDT', price: 81.48, changePercent: -2.1 }
  ],
  updatedAt: '2026-11-12T12:00:00Z',
  stale: false
};
let quoteRequests = 0;
let academyMaterialItems = [];
await context.route('**/api/academy/materials**', (route) => {
  return route.fulfill({
    status: 200,
    contentType: 'application/json; charset=utf-8',
    body: JSON.stringify({ items: academyMaterialItems, nextCursor: null, sync: { status: 'success' } })
  });
});
await context.route('**/api/quotes**', (route) => {
  quoteRequests++;
  return route.fulfill({
    status: 200,
    contentType: 'application/json; charset=utf-8',
    body: JSON.stringify(QUOTE_STUB)
  });
});
try {
  await page.goto('/', { waitUntil: 'load' });
  await page.waitForFunction(() => window.AV && AV.ready);
  log('UI start', await page.locator('#auth').isVisible(), 'ekran logowania');
  const numericPanelRegression = await page.evaluate(() => ({
    polishGrouped: AV.pnum('1.234,56 zł'),
    englishGrouped: AV.pnum('1,234.56 USD'),
    formattedLoss: AV.pnum(AV.money(-1234.56, 2, 'PLN')),
    negativePercentage: AV.pnum('−0,75%'),
    fractionalPrice: AV.pnum('1.234'),
    commaDecimal: AV.pnum('0,25')
  }));
  log('Panel parses grouped PL/EN amounts and formatted negative PnL without losing precision',
    numericPanelRegression.polishGrouped === 1234.56
      && numericPanelRegression.englishGrouped === 1234.56
      && numericPanelRegression.formattedLoss === -1234.56
      && numericPanelRegression.negativePercentage === -0.75
      && numericPanelRegression.fractionalPrice === 1.234
      && numericPanelRegression.commaDecimal === 0.25,
    JSON.stringify(numericPanelRegression));
  const offlineStorageFailure = await page.evaluate(() => {
    const saved = {
      state: AV.state, stateKey: AV.stateKey, safeSet: AV.safeSet,
      toast: AV.toast, online: AV.api.online
    };
    let message = '';
    try {
      AV.state = { test: 'synthetic-only' };
      AV.stateKey = () => 'e2e.synthetic.offline-storage';
      AV.safeSet = () => false; // Browser storage rejected the write.
      AV.toast = (text) => { message = text; };
      AV.api.online = false;
      AV.saveNow();
      return { warned: message.includes('Pamięć przeglądarki pełna') };
    } finally {
      AV.state = saved.state;
      AV.stateKey = saved.stateKey;
      AV.safeSet = saved.safeSet;
      AV.toast = saved.toast;
      AV.api.online = saved.online;
    }
  });
  log('Offline panel warns when localStorage refuses to persist state',
    offlineStorageFailure.warned, JSON.stringify(offlineStorageFailure));
  const failedAuthStates = await page.evaluate(async () => {
    const execute = async (mode) => {
      const saved = {
        api: { ...AV.api },
        state: AV.state,
        currentUserId: AV.currentUserId,
        apiFetch: AV.apiFetch,
        fetch: window.fetch,
        authClass: document.getElementById('auth').className,
        expiredClass: document.getElementById('expired').className,
        gateClass: document.getElementById('roleGate').className
      };
      let outcome;
      try {
        window.fetch = mode === '401'
          ? async () => new Response('{}', { status: 401, headers: { 'Content-Type': 'application/json' } })
          : async () => { throw new TypeError('offline_fixture'); };
        const result = await AV.bootstrap();
        outcome = {
          result,
          authenticated: AV.api.authenticated,
          serverAuthorized: AV.api.serverAuthorized,
          gateVisible: document.getElementById('roleGate').classList.contains('on'),
          authVisible: !document.getElementById('auth').classList.contains('hide'),
          appInert: document.querySelector('.app').hasAttribute('inert')
        };
      } finally {
        window.fetch = saved.fetch;
        AV.apiFetch = saved.apiFetch;
        Object.keys(AV.api).forEach((key) => delete AV.api[key]);
        Object.assign(AV.api, saved.api);
        AV.state = saved.state;
        AV.currentUserId = saved.currentUserId;
        document.getElementById('auth').className = saved.authClass;
        document.getElementById('expired').className = saved.expiredClass;
        document.getElementById('roleGate').className = saved.gateClass;
        AV.syncSessionExportLinks();
        AV.renderAll();
        AV.syncShellInert(true);
        outcome = {
          ...outcome,
          globalsRestored: AV.apiFetch === saved.apiFetch
            && window.fetch === saved.fetch
            && AV.currentUserId === saved.currentUserId
            && Object.keys(AV.api).length === Object.keys(saved.api).length
            && Object.keys(saved.api).every((key) => AV.api[key] === saved.api[key])
        };
      }
      return outcome;
    };
    return {
      unauthorized: await execute('401'),
      offline: await execute('offline')
    };
  });
  log(
    'bootstrap zamyka panel przy 401 i nie przyznaje dostępu offline bez autoryzacji serwera',
    failedAuthStates.unauthorized.result.denied
      && !failedAuthStates.unauthorized.authenticated
      && !failedAuthStates.unauthorized.serverAuthorized
      && failedAuthStates.unauthorized.gateVisible
      && failedAuthStates.unauthorized.appInert
      && failedAuthStates.offline.result.offline
      && failedAuthStates.offline.result.authenticated === false
      && !failedAuthStates.offline.authenticated
      && !failedAuthStates.offline.serverAuthorized
      && failedAuthStates.offline.authVisible
      && failedAuthStates.offline.appInert
      && failedAuthStates.unauthorized.globalsRestored
      && failedAuthStates.offline.globalsRestored,
    JSON.stringify(failedAuthStates)
  );
  const demoAccessPolicy = await page.evaluate(() => {
    const original = AV.api.demoAllowed;
    try {
      AV.api.demoAllowed = true;
      const allowed = AV.hasPanelAccess({ isDemo: true, subscription: { roleVerified: false, hasAcademyAccess: false } });
      AV.api.demoAllowed = false;
      const denied = AV.hasPanelAccess({ isDemo: true, subscription: { roleVerified: false, hasAcademyAccess: false } });
      return { serverFlag: original, allowedWhenEnabled: allowed, deniedWhenDisabled: denied };
    } finally {
      AV.api.demoAllowed = original;
    }
  });
  log(
    'demo omija bramkę wyłącznie przy demoAllowed=true',
    typeof demoAccessPolicy.serverFlag === 'boolean'
      && demoAccessPolicy.allowedWhenEnabled
      && !demoAccessPolicy.deniedWhenDisabled,
    JSON.stringify(demoAccessPolicy)
  );
  const unauthenticatedExports = await page.evaluate(() => ({
    sessionAuthenticated: AV.api.sessionAuthenticated,
    links: Array.from(document.querySelectorAll('[data-session-export]')).map((link) => ({
      id: link.id,
      hidden: link.hidden
    }))
  }));
  log(
    'linki eksportu są ukryte bez aktywnej sesji',
    unauthenticatedExports.sessionAuthenticated === false
      && unauthenticatedExports.links.length > 0
      && unauthenticatedExports.links.every((link) => link.hidden),
    JSON.stringify(unauthenticatedExports)
  );
  const pricingOffer = await page.evaluate(() => {
    const purchase = document.querySelector('#auth .plan button[data-buy="solo"]');
    const academy = document.querySelector('#auth .plan a[href="https://alphamoves.pl/"]');
    const heading = document.querySelector('#auth .access-cta-heading');
    return {
      purchase: purchase?.textContent.trim(),
      purchaseType: purchase?.type,
      academy: academy?.textContent.trim(),
      academyUrl: academy?.href,
      heading: heading?.querySelector('strong')?.textContent.trim(),
      headingPrice: heading?.querySelector('small')?.textContent.trim(),
      academyPrice: academy?.closest('.plan')?.querySelector('.pr')?.textContent.trim(),
      vaultPrice: purchase?.closest('.plan')?.querySelector('.pr')?.textContent.trim(),
      noPreviewButton: !document.querySelector('[data-demo]'),
      noPreviewCopy: !document.body.textContent.includes('Podgląd planu · demo'),
      academyUpgradePrice: document.querySelector('#akUp .dim')?.textContent.trim(),
      noStaleUpgradeClaim: !document.body.textContent.includes('Dopłacasz 119 $'),
      removedDisclaimer: !document.body.textContent.includes('Te przyciski demo nie inicjują płatności'),
      removedAcademyQuestion: !document.body.textContent.includes('Czym jest Akademia Alpha Moves?'),
      soloPlan: !!purchase?.closest('.plan')?.textContent.includes('Dziennik, plan dnia i statystyki')
    };
  });
  log(
    'oferty: Uzyskaj dostęp, Akademia 250 USD i dwa właściwe przyciski subskrypcji bez demo',
    pricingOffer.purchase === 'Zasubskrybuj Alpha Vault' && pricingOffer.purchaseType === 'button'
      && pricingOffer.academy === 'Zasubskrybuj Akademię'
      && pricingOffer.academyUrl === 'https://alphamoves.pl/'
      && pricingOffer.heading === 'Uzyskaj dostęp'
      && pricingOffer.headingPrice === 'Akademia · 250 $ / miesiąc'
      && pricingOffer.academyPrice.includes('250 $')
      && pricingOffer.vaultPrice.includes('49 $')
      && pricingOffer.noPreviewButton && pricingOffer.noPreviewCopy
      && pricingOffer.academyUpgradePrice.includes('250 $ / miesiąc') && pricingOffer.noStaleUpgradeClaim
      && pricingOffer.removedDisclaimer && pricingOffer.removedAcademyQuestion && pricingOffer.soloPlan,
    JSON.stringify(pricingOffer)
  );
  await page.click('#auth [data-buy="solo"]');
  const checkoutModal = await page.evaluate(() => ({
    visible: document.getElementById('buyM')?.classList.contains('on') || false,
    mode: AV.buyMode,
    label: document.getElementById('buyModeLabel')?.textContent.trim(),
    title: document.getElementById('buyT')?.textContent.trim(),
    continueLabel: document.getElementById('buyGo')?.textContent.trim(),
    continueType: document.getElementById('buyGo')?.type,
    disabled: document.getElementById('buyGo')?.disabled,
    checkoutUrl: document.getElementById('buyGo')?.dataset.stripeUrl,
    checkboxes: document.querySelectorAll('#buyM [data-ck]').length
  }));
  log(
    'rzeczywisty zakup: zweryfikowany publiczny Stripe Link, trzy zgody i zablokowany przycisk',
    checkoutModal.visible && checkoutModal.mode === 'checkout'
      && checkoutModal.title === 'Alpha Vault'
      && checkoutModal.label.includes('Stripe')
      && checkoutModal.continueType === 'button' && checkoutModal.disabled
      && checkoutModal.continueLabel === 'Przejdź do płatności · Stripe'
      && checkoutModal.checkoutUrl === 'https://buy.stripe.com/eVqaEX1Le20vcdLdNQ0kE02'
      && checkoutModal.checkboxes === 3,
    JSON.stringify(checkoutModal)
  );
  await page.evaluate(() => document.querySelectorAll('#buyM [data-ck]').forEach((el) => el.click()));
  const completedConsent = await page.evaluate(() => ({
    enabled: !document.getElementById('buyGo').disabled,
    checked: [...document.querySelectorAll('#buyM [data-ck]')].every((el) => el.classList.contains('on'))
  }));
  log('zakup Stripe odblokowuje się po wszystkich potwierdzeniach', completedConsent.enabled && completedConsent.checked, JSON.stringify(completedConsent));
  await page.evaluate(() => document.querySelector('#buyM [data-close="buyM"]')?.click());

  await page.click('#enter');
  await page.waitForSelector('#demoEnter');
  log('modal logowania', await page.locator('#demoEnter').isVisible(), 'Discord niepodłączony → demo');

  await page.click('#demoEnter');
  await page.waitForFunction(() => document.querySelector('#auth')?.classList.contains('hide'), null, { timeout: 15000 });
  await page.waitForFunction(() => window.AV?.ready && AV.api.authenticated);
  // The test drives many synchronous in-memory state mutations. The deferred
  // 300 ms auto-push (state.js schedulePush) races with them and a stale-
  // revision 409 reloads state mid-assertion. Explicit pushes in saveTrade /
  // closeTradeModal still persist; suppress only the ambient timer.
  await page.evaluate(() => { AV.schedulePush = () => {}; });
  log('logowanie demo + sesja', await page.locator('#auth').evaluate((el) => el.classList.contains('hide')), 'cookie + sesja');
  log('start: jedno zapytanie o notowania', quoteRequests <= 1, quoteRequests + ' requestów');
  const academyGate = await page.evaluate(() => {
    AV.setPlan(false, true);
    return {
      hasAcademyAccess: AV.api.me?.subscription?.hasAcademyAccess === true,
      academyVisible: getComputedStyle(document.querySelector('#akFull')).display !== 'none',
      panelAccess: AV.hasPanelAccess(),
      consultationShortcutVisible: document.querySelector('#consultOpen').closest('.strip').style.display !== 'none'
    };
  });
  log(
    'lokalna zmiana planu nie odblokowuje Akademii, a skrót panelu zależy od dostępu panelowego',
    !academyGate.hasAcademyAccess && !academyGate.academyVisible
      && academyGate.panelAccess && academyGate.consultationShortcutVisible,
    JSON.stringify(academyGate)
  );

  // linki prawne w modalu Akademii oraz na ekranach wygaśnięcia i braku roli
  await page.evaluate(() => document.querySelector('[data-doc="ak"]').click());
  await page.waitForSelector('#docM.on');
  const docLinks = await page.evaluate(() => ({
    privacy: !!document.querySelector('#docB a[href="/polityka-prywatnosci"]'),
    terms: !!document.querySelector('#docB a[href="/regulamin"]'),
    contact: !!document.querySelector('#docB a[href^="mailto:kontakt@alphamoves.pl"]'),
    academyUrl: document.querySelector('#docB a[href="https://alphamoves.pl/"]')?.href || ''
  }));
  log('modal Akademii: linki prawne', docLinks.privacy && docLinks.terms && docLinks.contact, JSON.stringify(docLinks));
  log(
    'opis Akademii prowadzi do oficjalnej strony Akademii',
    docLinks.academyUrl === 'https://alphamoves.pl/',
    docLinks.academyUrl
  );
  await page.evaluate(() => document.querySelector('#docM [data-close]').click());
  const gateLinks = await page.evaluate(() => ({
    expired: !!document.querySelector('#expired a[href="/polityka-prywatnosci"]') && !!document.querySelector('#expired a[href="/regulamin"]'),
    role: !!document.querySelector('#roleGate a[href="/polityka-prywatnosci"]') && !!document.querySelector('#roleGate a[href="/regulamin"]')
  }));
  log('ekrany wygaśnięcia i roli: linki prawne', gateLinks.expired && gateLinks.role, JSON.stringify(gateLinks));

  const policy = await page.evaluate(async () => {
    const html = await (await fetch('/polityka-prywatnosci')).text();
    return {
      mcp: html.includes('13.2. Zewnętrzni asystenci przez MCP'),
      provider: html.includes('OpenAI (ChatGPT), Anthropic (Claude), xAI (Grok)'),
      writes: html.includes('zapis zależy od konfiguracji serwera') &&
        html.includes('Nie ma osobnego zakresu OAuth dla zapisu') &&
        html.includes('Usunięcia trafiają do kosza'),
      healthScope: html.includes('Dane fizjologiczne z urządzenia') &&
        html.includes('health.physiologyScore') && html.includes('alphavault.health') &&
        html.includes('bez niego pole <code>health</code> jest <code>null</code>'),
      checkinReadiness: html.includes('readiness.score</code> może być dostępny również bez zakresu urządzeń') &&
        html.includes('check-in i jego ocena należą do danych wpisanych w panelu'),
      staleReadOnlyClaim: html.includes('działa w trybie tylko do odczytu') || html.includes('zapis jest wyłączony po stronie serwera'),
      revoke: html.includes('oauth/connected')
    };
  });
  log('polityka prywatności: zakres MCP odczytu/zapisu i wycofanie zgody',
    policy.mcp && policy.provider && policy.writes && policy.healthScope && policy.checkinReadiness &&
      !policy.staleReadOnlyClaim && policy.revoke, JSON.stringify(policy));

  const rows = await page.locator('#tbody tr').count();
  assert.equal(rows, 47);
  log('dziennik z bazy', rows === 47, rows + ' transakcji');

  await page.click('.navg button[data-v="akad"]');
  await page.waitForTimeout(600);
  const liveTitle = (await page.locator('#liveTitle').innerText()).trim();
  const liveWho = (await page.locator('#liveWho').innerText()).trim();
  const acadText = (await page.locator('#acad').innerText()).trim();
  const liveTop = (await page.locator('#liveTop').innerText()).trim();
  const liveHref = await page.locator('#liveJoin').getAttribute('href');
  const liveCardText = await page.locator('#liveCard').innerText();
  const academyConsultControls = await page.locator('#akad #consultMonth, #akad #consultUsed, #akad #consultBar, #akad #nextConsult, #akad #nextConsultWho, #akad #bookBtn, #akad #shareTrade').count();
  const academyLiveGridColumns = await page.locator('#liveCard').evaluate((el) => el.parentElement.style.gridTemplateColumns);
  log('Discord live z API', liveTitle.includes('AT - Marcin') && liveWho.includes('Marcin'), liveTitle + ' / ' + liveWho);
  log('Discord live link', /^https:\/\/discord\.com\/events\/\d{17,20}\/\d{17,20}$/.test(liveHref || ''), liveHref || 'brak');
  log('brak countdownu Start za', !liveCardText.includes('Start za'), liveCardText.replace(/\s+/g, ' ').slice(0, 80));
  log('karta konsultacji usunięta z Akademii', academyConsultControls === 0, academyConsultControls + ' pozostałych kontrolek');
  log('karta live zajmuje pełną szerokość', academyLiveGridColumns === '1fr', academyLiveGridColumns);
  log('Discord harmonogram tygodnia', acadText.includes('AT - Marcin'), acadText.slice(0, 120));
  log('Discord strip live', liveTop.length > 0, liveTop);

  await page.click('.navg button[data-v="pulpit"]');
  await page.click('#consultOpen');
  const consultationDialog = await page.evaluate(() => {
    const dialog = document.querySelector('#gBody');
    const labelledBy = dialog?.getAttribute('aria-labelledby') || '';
    return {
      labelled: dialog?.getAttribute('role') === 'dialog' && dialog?.getAttribute('aria-modal') === 'true' &&
        !!labelledBy && !!document.getElementById(labelledBy),
      focused: !!dialog?.contains(document.activeElement)
    };
  });
  await page.keyboard.press('Shift+Tab');
  const shiftTabTrapped = await page.evaluate(() => document.activeElement?.id === 'shareTrade');
  await page.keyboard.press('Tab');
  const tabTrapped = await page.evaluate(() => document.activeElement?.hasAttribute('data-gclose'));
  await page.keyboard.press('Escape');
  const focusRestored = await page.evaluate(() =>
    !document.querySelector('#gModal')?.classList.contains('on') && document.activeElement?.id === 'consultOpen'
  );
  log('modal konsultacji ma etykietę, focus trap i zwrot fokusu',
    consultationDialog.labelled && consultationDialog.focused && shiftTabTrapped && tabTrapped && focusRestored,
    JSON.stringify({ ...consultationDialog, shiftTabTrapped, tabTrapped, focusRestored }));
  await page.click('#consultOpen');
  const consultationBefore = await page.evaluate(() => ({
    consultation: AV.state.meta?.consultation || null,
    consultationUsed: AV.state.meta?.consultationUsed || 0,
    nextConsultation: AV.api.events?.nextConsultation || null
  }));
  const nextConsult = (await page.locator('#gBody #nextConsult').innerText()).trim();
  const nextConsultWho = (await page.locator('#gBody #nextConsultWho').innerText()).trim();
  const consultationControls = await page.locator('#gBody [data-setting="remindDay"], #gBody [data-setting="remindHour"], #gBody #bookBtn, #gBody #shareTrade').count();
  const viewAfterConsultOpen = await page.locator('.view.on').getAttribute('id');
  log('skrót pulpitu otwiera szczegóły konsultacji', nextConsult.length > 0 && nextConsultWho.includes('Discord') && consultationControls === 4 && viewAfterConsultOpen === 'pulpit', nextConsult + ' / ' + nextConsultWho);
  for (const [key, label] of [['remindDay', 'dzień wcześniej'], ['remindHour', '1 h przed']]) {
    const reminderToggle = page.locator(`#gBody [data-setting="${key}"]`);
    const reminderBefore = await reminderToggle.getAttribute('aria-checked');
    await reminderToggle.click();
    const reminderChanged = await reminderToggle.getAttribute('aria-checked');
    await reminderToggle.click();
    const reminderRestored = await reminderToggle.getAttribute('aria-checked');
    log(`przypomnienie konsultacji ${label} pozostaje dostępne`, reminderBefore !== reminderChanged && reminderBefore === reminderRestored, reminderBefore + ' → ' + reminderChanged + ' → ' + reminderRestored);
  }
  await page.click('#gBody #bookBtn');
  const bookingSlots = await page.locator('#gBody #bookSlots [data-slot]').count();
  log('rezerwacja konsultacji pozostaje dostępna', bookingSlots === 6, bookingSlots + ' terminów');
  await page.locator('#gBody #bookSlots [data-slot="0"]').click();
  const bookingState = await page.evaluate(() => ({
    consultation: AV.state.meta.consultation,
    consultationUsed: AV.state.meta.consultationUsed
  }));
  const expectedConsultationUsed = Math.min(3, consultationBefore.consultationUsed + 1);
  log('rezerwacja zapisuje wybrany termin i wykorzystane godziny',
    /^\d{4}-\d{2}-\d{2}$/.test(bookingState.consultation?.date || '') &&
      bookingState.consultation.time === '18:00' &&
      bookingState.consultation.who === 'Marcin' &&
      bookingState.consultationUsed === expectedConsultationUsed,
    JSON.stringify(bookingState));
  await page.evaluate(() => {
    if (AV.api.events) AV.api.events.nextConsultation = null;
    AV.openConsultationPanel();
  });
  const localBooking = await page.evaluate(() => ({
    date: document.querySelector('#gBody #nextConsult')?.textContent.trim() || '',
    details: document.querySelector('#gBody #nextConsultWho')?.textContent.trim() || ''
  }));
  log('lokalna rezerwacja widoczna bez wydarzenia Discord',
    localBooking.date.includes('18:00') && localBooking.details.includes('rezerwacja lokalna'),
    localBooking.date + ' / ' + localBooking.details);
  await page.evaluate((before) => {
    AV.state.meta.consultation = before.consultation;
    AV.state.meta.consultationUsed = before.consultationUsed;
    if (AV.api.events) AV.api.events.nextConsultation = before.nextConsultation;
    AV.saveNow();
    AV.renderAcademy();
    AV.renderUser();
  }, consultationBefore);
  await page.locator('#gBody [data-gclose]').click();
  await page.click('#consultOpen');
  await page.click('#gBody #shareTrade');
  const shareTradeView = await page.locator('.view.on').getAttribute('id');
  log('wysłanie transakcji do omówienia pozostaje dostępne', shareTradeView === 'trans', shareTradeView || '');

  // nawigacja po wszystkich widokach
  const views = ['plan', 'trans', 'play', 'nowa', 'kalk', 'prop', 'stat', 'mentor', 'akad', 'tax', 'kal', 'cialo', 'gieldy', 'ust', 'pulpit'];
  for (const v of views) {
    await page.click(`.navg button[data-v="${v}"]`);
    const on = await page.locator('.view.on').getAttribute('id');
    assert.equal(on, v, 'widok ' + v);
  }
  log('nawigacja wszystkich widoków', true, views.length + ' widoków');

  const aliases = await page.evaluate(() => {
    const out = {};
    ['plan3', 'dziennik3', 'playbook3', 'akad3', 'stat3'].forEach((slug) => {
      location.hash = '#/' + slug;
      out[slug] = AV.viewFromHash();
    });
    location.hash = '#/pulpit';
    return out;
  });
  log('stare trasy *3 działają', aliases.plan3 === 'plan' && aliases.dziennik3 === 'trans' && aliases.playbook3 === 'play' && aliases.akad3 === 'akad' && aliases.stat3 === 'stat', JSON.stringify(aliases));

  // zaufanie: brak deklaracji 2FA/sesji/kodu API, uczciwe copy integracji
  await page.click('.navg button[data-v="ust"]');
  const trust = await page.evaluate(() => {
    const ust = document.querySelector('#ust')?.innerText || '';
    return {
      twofa: ust.includes('2FA na Discordzie'),
      sessions: ust.includes('Aktywne sesje') || !!document.querySelector('#outAll'),
      apiCode: !!document.querySelector('[data-setting="apiCode"]'),
      deviceSession: ust.includes('Sesja na tym urządzeniu'),
      simExp: !!document.querySelector('#simExp'),
      simSolo: !!document.querySelector('#simSolo')
    };
  });
  log('konto: brak fałszywego 2FA/sesji/kodu API', !trust.twofa && !trust.sessions && !trust.apiCode && trust.deviceSession && !trust.simExp && !trust.simSolo, JSON.stringify(trust));
  await page.click('.navg button[data-v="gieldy"]');
  const exCopy = await page.evaluate(() => document.querySelector('#gieldy')?.innerText || '');
  log('giełdy: klucz tylko do odczytu', /tylko\s+odczyt/i.test(exCopy) && !exCopy.includes('dowolne (odczyt wystarcza)'), exCopy.slice(0, 120));
  const landingCopy = await page.evaluate(() => document.body.innerText);
  log('landing: bez dowolnych uprawnień', !landingCopy.includes('dowolnymi uprawnieniami'), 'ok');
  await page.click('.navg button[data-v="trans"]');
  const journalCopy = await page.evaluate(() => document.querySelector('#trans')?.innerText || '');
  log('dziennik: import do 25 minut', journalCopy.includes('do 25 minut') && !journalCopy.includes('co 30 minut'), 'ok');
  await page.click('.navg button[data-v="mentor"]');
  await page.waitForFunction(() => {
    const state = document.querySelector('.mcp-server-status')?.dataset.state;
    return ['read', 'write', 'unknown'].includes(state || '');
  });
  const mentorCopy = await page.evaluate(() => document.querySelector('#mentor')?.innerText || '');
  const mcpStatus = await page.evaluate(async () => {
    const pill = document.querySelector('.mcp-server-status');
    const response = await fetch('/api/mcp', { credentials: 'same-origin' });
    const data = response.ok ? await response.json() : null;
    const expectedState = !data ? 'unknown' : data.writesEnabled === true ? 'write' : 'read';
    const expectedLabel = {
      write: 'MCP · ZAPIS',
      read: 'MCP · TYLKO ODCZYT',
      unknown: 'MCP · KONFIGURACJA NIEDOSTĘPNA'
    }[expectedState];
    return {
      actualState: pill?.dataset.state || '',
      expectedState,
      actualLabel: pill?.innerText.trim() || '',
      expectedLabel
    };
  });
  log('MCP: konfiguracja panelu zgodna z GET /api/mcp',
    mcpStatus.actualState === mcpStatus.expectedState && mcpStatus.actualLabel === mcpStatus.expectedLabel,
    JSON.stringify(mcpStatus));
  log('MCP: konfiguracja bez fałszywego statusu serwera',
    /MCP · (TYLKO ODCZYT|ZAPIS|KONFIGURACJA NIEDOSTĘPNA)/.test(mentorCopy) &&
      mentorCopy.includes('Nie sprawdza zdalnej dostępności ani konfiguracji serwera') &&
      mentorCopy.includes('mcp.alphavault.pl') &&
      mentorCopy.includes('czy konto jest objęte allowlistą pilota') &&
      !mentorCopy.includes('SERWER MCP GOTOWY'),
    mentorCopy.match(/MCP · [^\n]+/)?.[0] || 'brak statusu');
  const mcpFallback = await page.evaluate(async () => {
    const AV = window.AV;
    const originalApiFetch = AV.apiFetch;
    try {
      AV.apiFetch = async (path, ...args) => {
        if (path === '/api/mcp') throw new Error('kontrolowany błąd testowy');
        return originalApiFetch(path, ...args);
      };
      await AV.loadMcpStatus();
      const pill = document.querySelector('.mcp-server-status');
      return { state: pill?.dataset.state || '', label: pill?.innerText.trim() || '' };
    } finally {
      AV.apiFetch = originalApiFetch;
    }
  });
  log('MCP: kontrolowany błąd API pokazuje neutralny fallback',
    mcpFallback.state === 'unknown' && mcpFallback.label === 'MCP · KONFIGURACJA NIEDOSTĘPNA',
    JSON.stringify(mcpFallback));
  const navLabel = await page.locator('.navg button[data-v="mentor"]').innerText();
  log('sidebar: Integracje AI', navLabel.includes('Integracje AI') && !navLabel.includes('Mentor AI'), navLabel);

  // statystyki: zero transakcji nie może pokazywać fikcyjnych liczb
  const emptyStats = await page.evaluate(() => {
    const backup = AV.state.trades;
    AV.state.trades = [];
    AV.renderStats();
    const out = {
      pf: document.querySelector('#stPf')?.textContent.trim() || '',
      wr: document.querySelector('#stWr')?.textContent.trim() || '',
      plan: document.querySelector('#stPlan')?.textContent.trim() || '',
      fees: document.querySelector('#stFees')?.textContent.trim() || '',
      checklist: document.querySelector('#checklistStats')?.textContent || '',
      insight: document.querySelector('#gradeInsight')?.textContent || ''
    };
    AV.state.trades = backup;
    AV.renderStats();
    return out;
  });
  log('statystyki: puste dane bez fikcji', emptyStats.pf === '—' && emptyStats.wr === '—' && emptyStats.plan === '—' && emptyStats.fees === '—' && emptyStats.checklist.includes('Brak danych') && !emptyStats.checklist.includes('7/7') && !emptyStats.insight.includes('Tak trzymaj'), JSON.stringify(emptyStats));

  // wyniki z API/MCP mogą przyjść jako tekst — sumy muszą być numeryczne
  const textNumberStats = await page.evaluate(() => {
    const s = AV.buildEmpty();
    s.accounts = [{ id: 'a_num', name: 'WEEX', balance: '1000', start: '1000', currency: 'USDT', include: true, primary: true }];
    const date = new Date().toISOString();
    const trade = (id, result, r, grade) => ({
      id, date, pair: 'BTC/USDT', dir: 'l', result, r, grade, account: 'WEEX', setup: 'Tekst'
    });
    s.trades = [
      trade('n1', '120.50', '1.2', 'A'),
      trade('n2', '-40.25', '-0.4', 'B'),
      trade('n3', '10.75', '0.1', 'A')
    ];
    const st = AV.computeStats(s.trades, s);
    const ts = AV.todayStats(s);
    const ss = AV.setupStats(s, 'Tekst');
    return {
      net: st.net, gp: st.gp, gl: st.gl, pf: st.pf, expR: st.expR,
      equity: st.curve[st.curve.length - 1].eq,
      gradeA: st.byGrade.find((g) => g.grade === 'A').net,
      today: ts.pnl, setup: ss.net, setupR: ss.avgR
    };
  });
  log('statystyki: tekstowe wyniki sumowane numerycznie',
    Math.abs(textNumberStats.net - 91) < 0.001 &&
    Math.abs(textNumberStats.gp - 131.25) < 0.001 &&
    Math.abs(textNumberStats.gl - 40.25) < 0.001 &&
    textNumberStats.pf > 3.25 && textNumberStats.pf < 3.27 &&
    Math.abs(textNumberStats.expR - 0.3) < 0.001 &&
    Math.abs(textNumberStats.equity - 1091) < 0.001 &&
    Math.abs(textNumberStats.gradeA - 131.25) < 0.001 &&
    Math.abs(textNumberStats.today - 91) < 0.001 &&
    Math.abs(textNumberStats.setup - 91) < 0.001 &&
    Math.abs(textNumberStats.setupR - 0.3) < 0.001,
    JSON.stringify(textNumberStats));

  const historicalChecklistLabels = await page.evaluate(() => {
    const originalChecklist = AV.state.settings.checklist;
    AV.state.settings.checklist = ['Punkt A', 'Punkt B'];
    AV.renderChecklistStats({
      n: 2,
      full: { n: 1, net: 100, wr: 100 },
      part: { n: 1, net: -50, wr: 0 },
      withSL: 50,
      withSLCount: 1
    });
    const text = document.querySelector('#checklistStats')?.textContent || '';
    AV.state.settings.checklist = originalChecklist;
    AV.renderStats();
    return text;
  });
  log(
    'statystyki: etykiety checklisty nie zależą od bieżącej konfiguracji',
    historicalChecklistLabels.includes('Wszystkie zaznaczone punkty')
      && historicalChecklistLabels.includes('Część zaznaczonych punktów')
      && !historicalChecklistLabels.includes('2/2')
      && !historicalChecklistLabels.includes('≤1/2'),
    historicalChecklistLabels
  );

  const fresh = await page.evaluate(() => {
    const s = AV.buildEmpty();
    const p = { approvedAt: 1, market: 'ETH', bias: 'short' };
    const ambiguousState = {
      plans: {
        '2026-01-01#long': { id: 'long', date: '2026-01-01', market: 'ETH', bias: 'long', approvedAt: 1 },
        '2026-01-01#short': { id: 'short', date: '2026-01-01', market: 'ETH', bias: 'short', approvedAt: 1 }
      }
    };
    return {
      match: AV.planMatchesTrade(p, 'ETH/USDT', 's'),
      wrongPair: AV.planMatchesTrade(p, 'BTC/USDT', 's'),
      wrongDir: AV.planMatchesTrade(p, 'ETH/USDT', 'l'),
      draft: AV.planMatchesTrade({ ...p, approvedAt: null }, 'ETH/USDT', 's'),
      compactPair: AV.planMatchesTrade({ ...p, market: 'ETH/USDT' }, 'ETHUSDT', 's'),
      ambiguous: AV.tradePlanMatch(ambiguousState, { date: '2026-01-01T12:00:00Z', pair: 'ETH/USDT', dir: 'l' }),
      joined: s.user.joined,
      progress: s.meta.courseProgress,
      sessions: s.meta.sessions.length,
      bingx: s.settings.connections.bingx.connected,
      plan: s.subscription.plan
    };
  });
  log('plan: zgodność rynku i kierunku bez arbitrażu', fresh.match && !fresh.wrongPair && !fresh.wrongDir && !fresh.draft && fresh.compactPair && !fresh.ambiguous, JSON.stringify(fresh));
  log('świeże konto: bez demo-seedu', fresh.joined === null && fresh.progress === 0 && fresh.sessions === 0 && fresh.bingx === false, JSON.stringify(fresh));

  // A new or untouched legacy account must never imply a WEEX connection.
  const brokerDefaults = await page.evaluate(() => {
    const fresh = AV.buildEmpty();
    const legacy = structuredClone(fresh);
    legacy.accounts[0].exchange = 'WEEX';
    const empty = AV.normalizeServer(legacy);
    const historical = structuredClone(legacy);
    historical.trades = [{ id: 'legacy-real-trade', account: 'Konto główne', source: 'WEEX' }];
    const preserved = AV.normalizeServer(historical);
    const explicit = structuredClone(legacy);
    explicit.accounts[0].brokerExplicit = true;
    const customized = structuredClone(legacy);
    customized.accounts[0].sizeUnit = 'lots';
    customized.accounts[0].contractSize = 100;
    const trash = structuredClone(legacy);
    trash.trash = [{ kind: 'trade', record: { account: 'Konto główne', source: 'WEEX' } }];
    const prop = structuredClone(legacy);
    prop.prop.challenges = [{ id: 'legacy-prop', account: 'Konto główne' }];
    const demo = AV.normalizeServer(AV.buildDemo(), { isDemo: true });
    const oldState = AV.state;
    AV.state = fresh;
    AV.renderAccounts();
    const canRemovePrimary = !!document.querySelector('[data-acc-del="acc1"]');
    AV.state = oldState;
    AV.renderAccounts();
    return {
      fresh: fresh.accounts[0].exchange,
      legacy: empty.accounts[0].exchange,
      rawLegacy: legacy.accounts[0].exchange,
      historical: preserved.accounts[0].exchange,
      source: preserved.trades[0].source,
      explicit: AV.normalizeServer(explicit).accounts[0].exchange,
      customized: AV.normalizeServer(customized).accounts[0].exchange,
      trash: AV.normalizeServer(trash).accounts[0].exchange,
      prop: AV.normalizeServer(prop).accounts[0].exchange,
      removed: AV.normalizeServer({ ...fresh, accounts: [] }).accounts.length,
      idempotent: JSON.stringify(AV.normalizeServer(empty)) === JSON.stringify(empty),
      demoPreserved: demo.accounts.some(a => a.exchange === 'WEEX'),
      defaultSelect: document.querySelector('#accExchange')?.options[0]?.value,
      canRemovePrimary
    };
  });
  log('accounts: no phantom WEEX; historical attribution preserved; primary removable',
    brokerDefaults.fresh === 'Inne' && brokerDefaults.legacy === 'Inne' && brokerDefaults.rawLegacy === 'WEEX'
      && brokerDefaults.historical === 'WEEX' && brokerDefaults.source === 'WEEX'
      && brokerDefaults.explicit === 'WEEX' && brokerDefaults.customized === 'WEEX' && brokerDefaults.trash === 'WEEX'
      && brokerDefaults.prop === 'WEEX' && brokerDefaults.removed === 0 && brokerDefaults.idempotent
      && brokerDefaults.demoPreserved && brokerDefaults.defaultSelect === 'Inne'
      && brokerDefaults.canRemovePrimary, JSON.stringify(brokerDefaults));

  // Real authenticated non-demo lifecycle on a disposable, separate CI identity.
  if (process.env.GITHUB_ACTIONS === 'true' && /^http:\/\/(127\.0\.0\.1|localhost)(:|\/)/.test(BASE)) {
    const brokerContext = await browser.newContext({ baseURL: BASE, serviceWorkers: 'block' });
    const brokerPage = await brokerContext.newPage();
    let brokerUserId;
    let entitlementBackup;
    const fixture = (script, payload) => execFileSync('php', [path.join(ROOT, script), String(brokerUserId)], {
      env: { ...process.env, ALPHA_VAULT_CONFIG: process.env.ALPHA_VAULT_CONFIG || 'tests/config.test.json' },
      input: JSON.stringify(payload), encoding: 'utf8', stdio: ['pipe', 'pipe', 'pipe']
    }).trim();
    const readBrokerState = async () => {
      const response = await brokerContext.request.get('/api/state');
      assert.equal(response.status(), 200);
      const data = await response.json();
      if (data.state !== null) assert.equal(data.userId, brokerUserId);
      else assert.equal(data.revision, 0);
      return data;
    };
    try {
      const login = await brokerContext.request.post('/auth/demo', {
        headers: { Origin: new URL(BASE).origin }, data: { remember: true }
      });
      assert.equal(login.status(), 200);
      brokerUserId = (await login.json()).user.id;
      const mainUserId = await page.evaluate(() => AV.currentUserId);
      assert.notEqual(brokerUserId, mainUserId);
      entitlementBackup = JSON.parse(fixture('academy-entitlement-fixture.php', { action: 'backup' }));
      assert.equal(entitlementBackup.is_demo, 1);
      fixture('academy-entitlement-fixture.php', { action: 'set', scenario: 'academy_only' });
      const meResponse = await brokerContext.request.get('/api/me');
      assert.equal(meResponse.status(), 200);
      assert.equal((await meResponse.json()).user.isDemo, false);
      assert.equal((await readBrokerState()).state, null);
      await brokerPage.goto('/', { waitUntil: 'load' });
      await brokerPage.waitForFunction(() => window.AV?.ready && AV.api.authenticated && AV.api.ready);
      const newState = await readBrokerState();
      assert.equal(newState.state.accounts[0].exchange, 'Inne');
      assert.equal(newState.state.trades.length, 0);

      const legacyState = structuredClone(newState.state);
      legacyState.accounts[0].exchange = 'WEEX';
      fixture('restore-api-fixture.php', { state: legacyState });
      const legacy = await readBrokerState();
      assert.equal(legacy.state.accounts[0].exchange, 'WEEX');
      let raced = false;
      await brokerPage.route('**/api/state', async route => {
        if (!raced && route.request().method() === 'PUT') {
          raced = true;
          const concurrent = await readBrokerState();
          concurrent.state.meta.brokerRace = 'keep this newer edit';
          const write = await brokerContext.request.put('/api/state', {
            headers: { Origin: new URL(BASE).origin },
            data: { state: concurrent.state, baseRevision: concurrent.revision, ownerId: brokerUserId }
          });
          assert.equal(write.status(), 200);
        }
        await route.continue();
      });
      await brokerPage.reload({ waitUntil: 'load' });
      await brokerPage.waitForFunction(() => window.AV?.ready && AV.api.authenticated && AV.api.ready);
      await brokerPage.unroute('**/api/state');
      assert.equal(raced, true, 'the migration must encounter an actual revision conflict');
      const migrated = await readBrokerState();
      assert.equal(migrated.state.meta.brokerRace, 'keep this newer edit');
      assert.equal(migrated.state.accounts[0].exchange, 'Inne', 'legacy broker correction must persist on login');
      assert.ok(migrated.revision > legacy.revision);
      await brokerPage.reload({ waitUntil: 'load' });
      await brokerPage.waitForFunction(() => window.AV?.ready && AV.api.authenticated && AV.api.ready);
      const stable = await readBrokerState();
      assert.equal(stable.state.accounts[0].exchange, 'Inne');
      assert.equal(stable.revision, migrated.revision, 'migration must be idempotent on reload');

      // Reproduce a cached legacy account with an authorized but unavailable
      // state endpoint. Never seed demo data into a real user's offline view.
      await brokerPage.evaluate(state => {
        AV.safeSet(AV.stateKey(), JSON.stringify(state));
      }, legacyState);
      await brokerPage.route('**/api/state', route => route.abort('failed'));
      await brokerPage.reload({ waitUntil: 'load' });
      await brokerPage.waitForFunction(() => window.AV?.ready && AV.api.authenticated && !AV.api.online);
      assert.equal(await brokerPage.evaluate(() => AV.state.accounts[0].exchange), 'Inne');
      assert.equal(await brokerPage.evaluate(() => AV.state.trades.length), 0);
      await brokerPage.unroute('**/api/state');
      assert.equal((await readBrokerState()).state.accounts[0].exchange, 'Inne');
      await brokerPage.reload({ waitUntil: 'load' });
      await brokerPage.waitForFunction(() => window.AV?.ready && AV.api.authenticated && AV.api.online);

      await brokerPage.click('.navg button[data-v="ust"]');
      await brokerPage.selectOption('[data-acc-exchange="acc1"]', 'WEEX');
      await brokerPage.waitForFunction(async () => {
        const response = await fetch('/api/state', { cache: 'no-store' });
        if (!response.ok) return false;
        const data = await response.json();
        return data.state?.accounts?.[0]?.exchange === 'WEEX' && data.state.accounts[0].brokerExplicit === true;
      }, null, { timeout: 15000 });
      await brokerPage.reload({ waitUntil: 'load' });
      await brokerPage.waitForFunction(() => window.AV?.ready && AV.api.authenticated && AV.api.ready);
      assert.equal((await readBrokerState()).state.accounts[0].exchange, 'WEEX', 'explicit selection must survive reload');
      await brokerPage.click('.navg button[data-v="ust"]');
      await brokerPage.click('[data-acc-del="acc1"]');
      await brokerPage.waitForSelector('#gModal.on');
      await brokerPage.click('#gConfirmOk');
      await brokerPage.waitForFunction(async () => {
        const response = await fetch('/api/state', { cache: 'no-store' });
        if (!response.ok) return false;
        const data = await response.json();
        return data.state?.accounts?.length === 0;
      }, null, { timeout: 15000 });
      await brokerPage.reload({ waitUntil: 'load' });
      await brokerPage.waitForFunction(() => window.AV?.ready && AV.api.authenticated && AV.api.ready);
      assert.deepEqual((await readBrokerState()).state.accounts, [], 'deleted final account must not reappear');
      assert.equal(await brokerPage.evaluate(() => AV.state.accounts.length), 0);
      assert.equal(await page.evaluate(() => AV.currentUserId), mainUserId);
      log('accounts E2E: new non-demo, legacy migration persisted, reload idempotency, explicit WEEX, final account deletion and isolation', true);
    } finally {
      await brokerContext.close();
      if (brokerUserId && entitlementBackup) fixture('academy-entitlement-fixture.php', { action: 'restore', backup: entitlementBackup });
    }
  }

  // Mentor AI: integracje MCP
  await page.click('.navg button[data-v="mentor"]');
  await page.waitForSelector('.mcp-endpoint-card');
  assert.equal((await page.locator('#mcpUrl').innerText()).trim(), 'https://mcp.alphavault.pl/mcp');
  assert.equal(await page.locator('#mcpTabs button[aria-selected="true"]').getAttribute('data-mcp-client'), 'chatgpt');
  assert.match(await page.locator('#mcpSetupTitle').innerText(), /ChatGPT/);
  assert.equal(await page.locator('#msgs').count(), 0);
  await page.click('#mcpTabs button[data-mcp-client="claude"]');
  assert.match(await page.locator('#mcpSetupTitle').innerText(), /Claude/);
  assert.match(await page.locator('#mcpSteps').innerText(), /niestandardowy konektor/);
  await page.locator('#mcpTabs button[data-mcp-client="claude"]').focus();
  await page.keyboard.press('ArrowRight');
  assert.equal(await page.locator('#mcpTabs button[aria-selected="true"]').getAttribute('data-mcp-client'), 'grok');
  await page.click('#mcpCopy');
  // The shared toast may be replaced by an asynchronous prop risk alert.
  // Verify the copy button's own confirmation after the clipboard promise.
  await page.waitForFunction(() => document.querySelector('#mcpCopyLabel')?.textContent?.includes('Skopiowano'),
    null, { timeout: 5000 });
  assert.match(await page.locator('#mcpCopyLabel').innerText(), /Skopiowano/i);
  assert.equal(await page.locator('.mcp-permission-card').isVisible(), true);
  log('Mentor AI: integracje MCP + zakładki + kopiowanie', true);

  // backup stanu po stronie klienta (do przywrócenia po testach zapisu)
  apiFixtureBackup = await page.evaluate(() => JSON.stringify(AV.state));
  fixtureUserId = await page.evaluate(async () => (await (await AV.apiFetch('/api/state')).json()).userId);

  // Two-tab conflict regression against the disposable CI database. Never
  // retry an entire stale snapshot over a newer server revision.
  const concurrentPanelSave = await page.evaluate(async () => {
    const load = async () => {
      const response = await AV.apiFetch('/api/state');
      if (!response.ok) throw new Error('conflict fixture GET ' + response.status);
      return response.json();
    };
    const persist = async (state, revision) => {
      const response = await AV.apiFetch('/api/state', {
        method: 'PUT',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ state, baseRevision: revision, ownerId: AV.currentUserId })
      });
      const data = await response.json();
      if (!response.ok) throw new Error('conflict fixture PUT ' + response.status + ': ' + (data.error || 'unknown'));
      return data.revision;
    };
    const initial = await load();
    if (!initial.state || typeof initial.revision !== 'number') throw new Error('missing server state fixture');
    const saved = {
      state: AV.state, revision: AV.api.revision, dirty: AV.api.dirty,
      ack: AV._lastUploadedStateJSON, ackUser: AV._lastUploadedUserId,
      hydrated: AV._lastHydratedStateJSON,
      lastError: AV.api.lastError, saveError: AV.api.saveError,
      blocked: AV._stateConflictBlocked
    };
    const token = 'e2e-' + Date.now();
    const result = {};
    try {
      const remote = JSON.parse(JSON.stringify(initial.state));
      remote.meta = { ...(remote.meta || {}), twoTabRemote: token };
      await persist(remote, initial.revision); // tab B saves first

      const local = JSON.parse(JSON.stringify(initial.state));
      local.meta = { ...(local.meta || {}), twoTabLocal: token };
      AV.state = AV.normalizeServer(local, { isDemo: !!AV.api.me?.isDemo });
      AV.api.revision = initial.revision; // tab A still at old revision
      AV._lastUploadedStateJSON = JSON.stringify(initial.state);
      AV._lastUploadedUserId = AV.currentUserId;
      AV.api.dirty = false;
      result.disjointSaveSucceeded = await AV.pushStateImmediate();
      const combined = await load();
      result.keptRemote = combined.state?.meta?.twoTabRemote === token;
      result.keptLocal = combined.state?.meta?.twoTabLocal === token;

      const nextRemote = JSON.parse(JSON.stringify(combined.state));
      nextRemote.meta.twoTabShared = 'server-' + token;
      await persist(nextRemote, combined.revision);
      const nextLocal = JSON.parse(JSON.stringify(combined.state));
      nextLocal.meta.twoTabShared = 'client-' + token;
      AV.state = AV.normalizeServer(nextLocal, { isDemo: !!AV.api.me?.isDemo });
      AV.api.revision = combined.revision;
      AV._lastUploadedStateJSON = JSON.stringify(combined.state);
      AV._lastUploadedUserId = AV.currentUserId;
      AV.api.dirty = false;
      result.overlapRejected = !(await AV.pushStateImmediate());
      const postConflict = await load();
      result.keptServerOnOverlap = postConflict.state?.meta?.twoTabShared === 'server-' + token;
      result.keptLocalDraftOnOverlap = AV.state?.meta?.twoTabShared === 'client-' + token;
      result.userWarned = String(AV.api.saveError || '').includes('Konflikt');
      result.blockedRecoveryRejected = !(await AV.pushStateImmediate()) && AV._stateConflictBlocked;
      const afterRejectedRetry = await load();
      result.blockedRecoveryProtectedServer =
        afterRejectedRetry.state?.meta?.twoTabShared === 'server-' + token;
      // CI-only remote reversion makes the previously blocked local draft safe
      // to replay. It must be preserved without a blind overwrite.
      await persist(combined.state, afterRejectedRetry.revision);
      result.blockedRecoverySucceeded = await AV.pushStateImmediate();
      const afterSafeRecovery = await load();
      result.safeRecoverySavedDraft = afterSafeRecovery.state?.meta?.twoTabShared === 'client-' + token;
      result.safeRecoveryUnblocked = AV._stateConflictBlocked === false;
      result.arrayCollisionRejected = AV.mergeConcurrentState(
        { trades: [{ id: 'a', result: 1 }] },
        { trades: [{ id: 'a', result: 2 }] },
        { trades: [{ id: 'a', result: 3 }] }
      ) === null;
      const combinedIndependent = AV.mergeConcurrentState(
        { trades: [{ id: 'a', result: 1 }, { id: 'b', result: 1 }] },
        { trades: [{ id: 'a', result: 2 }, { id: 'b', result: 1 }, { id: 'c', result: 4 }] },
        { trades: [{ id: 'a', result: 1 }, { id: 'b', result: 3 }, { id: 'd', result: 5 }] }
      );
      result.independentTradeEditsMerged = combinedIndependent?.trades?.length === 4
        && combinedIndependent.trades.find(t => t.id === 'a')?.result === 2
        && combinedIndependent.trades.find(t => t.id === 'b')?.result === 3
        && combinedIndependent.trades.find(t => t.id === 'c')?.result === 4
        && combinedIndependent.trades.find(t => t.id === 'd')?.result === 5;
      result.deleteVsEditRejected = AV.mergeConcurrentState(
        { trades: [{ id: 'a', result: 1 }] },
        { trades: [] },
        { trades: [{ id: 'a', result: 2 }] }
      ) === null;
      result.duplicateTradeIdRejected = AV.mergeConcurrentState(
        { trades: [{ id: 'a', result: 1 }] },
        { trades: [{ id: 'a', result: 2 }, { id: 'a', result: 4 }] },
        { trades: [{ id: 'a', result: 3 }] }
      ) === null;
      result.oneSidedDuplicateRejected = AV.mergeConcurrentState(
        { trades: [{ id: 'a', result: 1 }], meta: {} },
        { trades: [{ id: 'a', result: 2 }, { id: 'a', result: 4 }], meta: {} },
        { trades: [{ id: 'a', result: 1 }], meta: { serverEdit: true } }
      ) === null;
      result.unchangedParentDuplicateRejected = AV.mergeConcurrentState(
        { trades: [{ id: 'a', result: 1 }] },
        { trades: [{ id: 'a', result: 1 }] },
        { trades: [{ id: 'a', result: 1 }, { id: 'a', result: 3 }] }
      ) === null;
      result.unsafeInsertionOrderRejected = AV.mergeConcurrentState(
        { trades: [{ id: 'a', result: 1 }] },
        { trades: [{ id: 'c', result: 7 }, { id: 'a', result: 1 }] },
        { trades: [{ id: 'a', result: 3 }] }
      ) === null;
    } finally {
      // Restore the exact original fixture; synthetic edits cannot leak to
      // any later case in the suite, even if an assertion fails.
      const current = await load();
      const restoredRevision = await persist(initial.state, current.revision);
      AV.state = saved.state;
      AV.api.revision = restoredRevision;
      AV.api.dirty = saved.dirty;
      AV._stateConflictBlocked = saved.blocked;
      AV._lastUploadedStateJSON = JSON.stringify(initial.state);
      AV._lastUploadedUserId = AV.currentUserId;
      AV._lastHydratedStateJSON = saved.hydrated;
      AV.api.lastError = saved.lastError;
      AV.api.saveError = saved.saveError;
      AV.updateEnvBadge();
      if (AV.renderAll) AV.renderAll();
    }
    return result;
  });
  log('Two-tab writes merge disjoint changes and reject overlapping stale snapshots',
    concurrentPanelSave.disjointSaveSucceeded
      && concurrentPanelSave.keptRemote
      && concurrentPanelSave.keptLocal
      && concurrentPanelSave.overlapRejected
      && concurrentPanelSave.keptServerOnOverlap
      && concurrentPanelSave.keptLocalDraftOnOverlap
      && concurrentPanelSave.userWarned
      && concurrentPanelSave.blockedRecoveryRejected
      && concurrentPanelSave.blockedRecoveryProtectedServer
      && concurrentPanelSave.blockedRecoverySucceeded
      && concurrentPanelSave.safeRecoverySavedDraft
      && concurrentPanelSave.safeRecoveryUnblocked
      && concurrentPanelSave.arrayCollisionRejected
      && concurrentPanelSave.independentTradeEditsMerged
      && concurrentPanelSave.deleteVsEditRejected
      && concurrentPanelSave.duplicateTradeIdRejected
      && concurrentPanelSave.oneSidedDuplicateRejected
      && concurrentPanelSave.unchangedParentDuplicateRejected
      && concurrentPanelSave.unsafeInsertionOrderRejected,
    JSON.stringify(concurrentPanelSave));

  // Deferred network responses: regression for an account switch and a late
  // conflicting edit while a safe retry is already in flight.
  const deferredSaveGuards = await page.evaluate(async () => {
    const saved = {
      apiFetch: AV.apiFetch, userId: AV.currentUserId,
      generation: AV._sessionGeneration, token: AV._saveRequestToken,
      state: AV.state, revision: AV.api.revision, me: AV.api.me,
      ack: AV._lastUploadedStateJSON, ackUser: AV._lastUploadedUserId,
      hydrated: AV._lastHydratedStateJSON,
      blocked: AV._stateConflictBlocked, pushing: AV.api.pushing,
      dirty: AV.api.dirty, lastError: AV.api.lastError, saveError: AV.api.saveError,
      lastSavedAt: AV.api.lastSavedAt
    };
    const response = (status, data) => ({ status, ok: status >= 200 && status < 300, json: async () => data });
    const run = async (mode) => {
      const owner = saved.userId;
      const base = { meta: { original: 'yes' }, trades: [{ id: 'one', result: 1 }] };
      const local = { meta: { original: 'yes', mine: 'local' }, trades: [{ id: 'one', result: 1 }] };
      const remote = { meta: { original: 'yes' }, trades: [{ id: 'one', result: 3 }] };
      let requestCount = 0;
      let notifyRetry, releaseRetry;
      const retryStarted = new Promise((resolve) => { notifyRetry = resolve; });
      const heldRetry = new Promise((resolve) => { releaseRetry = resolve; });
      AV.currentUserId = owner;
      AV._sessionGeneration = saved.generation;
      AV._saveRequestToken = null;
      AV._stateConflictBlocked = false;
      AV.api.pushing = false;
      AV.api.dirty = false;
      AV.api.lastError = null;
      AV.api.saveError = null;
      AV.state = local;
      AV.api.revision = 11;
      AV._lastUploadedStateJSON = JSON.stringify(base);
      AV._lastUploadedUserId = owner;
      AV.apiFetch = async (path, opts = {}) => {
        if (path !== '/api/state') throw new Error('unexpected async save path');
        if (!opts.method) {
          const committed = mode === 'redundant' && requestCount >= 2;
          const state = committed
            ? { meta: { original: 'yes', mine: 'local' }, trades: [{ id: 'one', result: 3 }] }
            : remote;
          return response(200, { state, revision: committed ? 13 : 12, userId: owner });
        }
        requestCount++;
        if (requestCount === 1) return response(409, { error: 'revision_conflict', revision: 12, userId: owner });
        if (requestCount === 2) {
          notifyRetry();
          await heldRetry;
          return response(200, { revision: 13, userId: owner });
        }
        throw new Error('unexpected extra write attempt');
      };
      const task = AV.pushStateImmediate();
      await retryStarted;
      if (mode === 'account') {
        AV.currentUserId = owner + 1;
        AV._sessionGeneration++;
        AV._saveRequestToken = null;
        AV.api.pushing = false;
        AV.state = { meta: { ownerB: true }, trades: [] };
        AV.api.revision = 99;
        AV._lastUploadedStateJSON = 'account-b-ack';
        AV._lastUploadedUserId = owner + 1;
      } else {
        // Mode redundant represents an edit which is already included in the
        // merged write; the hydrated state should remain clean and reloadable.
        AV.state.trades[0].result = mode === 'redundant' ? 3 : 2;
        AV.api.dirty = true;
      }
      releaseRetry();
      const completed = await task;
      if (mode === 'redundant') {
        const cleanHydrated = AV._lastHydratedStateJSON === JSON.stringify(AV.state);
        const notBlocked = AV._stateConflictBlocked === false;
        const noRedundantWriteQueued = AV.api.dirty === false;
        const cleanReload = await AV.reloadStateFromServer();
        return {
          saveSucceeded: completed === true,
          cleanHydrated, notBlocked, noRedundantWriteQueued, cleanReload,
          committedResultKept: AV.state.trades?.[0]?.result === 3,
          requestCount
        };
      }
      return mode === 'account'
        ? {
          oldResponseIgnored: completed === false,
          stateIsStillB: AV.state?.meta?.ownerB === true,
          ackStillB: AV._lastUploadedStateJSON === 'account-b-ack',
          revisionStillB: AV.api.revision === 99,
          requestCount
        }
        : {
          requiresResolution: completed === false && AV._stateConflictBlocked === true,
          serverRevisionAcknowledged: AV.api.revision === 13,
          confirmedTrade: JSON.parse(AV._lastUploadedStateJSON || '{}').trades?.[0]?.result === 3,
          localDraftPreserved: AV.state?.trades?.[0]?.result === 2,
          actionableWarning: String(AV.api.saveError || '').includes('nowsza edycja'),
          requestCount
        };
    };
    try {
      return { account: await run('account'), late: await run('late'), redundant: await run('redundant') };
    } finally {
      AV.apiFetch = saved.apiFetch;
      AV.currentUserId = saved.userId;
      AV._sessionGeneration = saved.generation;
      AV._saveRequestToken = saved.token;
      AV._stateConflictBlocked = saved.blocked;
      AV.api.pushing = saved.pushing;
      AV.api.dirty = saved.dirty;
      AV.api.lastError = saved.lastError;
      AV.api.saveError = saved.saveError;
      AV.api.lastSavedAt = saved.lastSavedAt;
      AV.api.revision = saved.revision;
      AV.api.me = saved.me;
      AV.state = saved.state;
      AV._lastUploadedStateJSON = saved.ack;
      AV._lastUploadedUserId = saved.ackUser;
      AV._lastHydratedStateJSON = saved.hydrated;
      AV.updateEnvBadge();
    }
  });
  log('Deferred save: account switch cannot leak A state into B, and late trade edits remain safe',
    deferredSaveGuards.redundant.saveSucceeded
      && deferredSaveGuards.redundant.cleanHydrated
      && deferredSaveGuards.redundant.notBlocked
      && deferredSaveGuards.redundant.noRedundantWriteQueued
      && deferredSaveGuards.redundant.cleanReload
      && deferredSaveGuards.redundant.committedResultKept
      && deferredSaveGuards.redundant.requestCount === 2
      && deferredSaveGuards.account.oldResponseIgnored
      && deferredSaveGuards.account.stateIsStillB
      && deferredSaveGuards.account.ackStillB
      && deferredSaveGuards.account.revisionStillB
      && deferredSaveGuards.account.requestCount === 2
      && deferredSaveGuards.late.requiresResolution
      && deferredSaveGuards.late.serverRevisionAcknowledged
      && deferredSaveGuards.late.confirmedTrade
      && deferredSaveGuards.late.localDraftPreserved
      && deferredSaveGuards.late.actionableWarning
      && deferredSaveGuards.late.requestCount === 2,
    JSON.stringify(deferredSaveGuards));

  const reloadSessionFence = await page.evaluate(async () => {
    const saved = {
      apiFetch: AV.apiFetch, userId: AV.currentUserId,
      generation: AV._sessionGeneration, state: AV.state, revision: AV.api.revision,
      ack: AV._lastUploadedStateJSON, ackUser: AV._lastUploadedUserId,
      blocked: AV._stateConflictBlocked, hydrated: AV._lastHydratedStateJSON
    };
    let unlock, signalReady;
    const ready = new Promise((resolve) => { signalReady = resolve; });
    const blockedResponse = new Promise((resolve) => { unlock = resolve; });
    try {
      AV._stateConflictBlocked = false;
      AV._lastHydratedStateJSON = JSON.stringify(AV.state);
      AV.apiFetch = async () => {
        signalReady();
        return blockedResponse;
      };
      const pending = AV.reloadStateFromServer();
      await ready;
      AV.currentUserId = saved.userId + 1;
      AV._sessionGeneration++;
      AV.state = { meta: { userBOnly: true } };
      AV.api.revision = 999;
      AV._lastUploadedStateJSON = 'user-B-ack';
      AV._lastUploadedUserId = AV.currentUserId;
      unlock({
        ok: true, status: 200,
        json: async () => ({ userId: saved.userId, revision: 42, state: { meta: { userAOnly: true } } })
      });
      const applied = await pending;
      return {
        staleIgnored: applied === false,
        stateBelongsToB: AV.state?.meta?.userBOnly === true,
        revisionBelongsToB: AV.api.revision === 999,
        ackBelongsToB: AV._lastUploadedStateJSON === 'user-B-ack'
      };
    } finally {
      AV.apiFetch = saved.apiFetch;
      AV.currentUserId = saved.userId;
      AV._sessionGeneration = saved.generation;
      AV.state = saved.state;
      AV.api.revision = saved.revision;
      AV._lastUploadedStateJSON = saved.ack;
      AV._lastUploadedUserId = saved.ackUser;
      AV._stateConflictBlocked = saved.blocked;
      AV._lastHydratedStateJSON = saved.hydrated;
    }
  });
  log('Server reload ignores stale account-A response after switching to account B',
    reloadSessionFence.staleIgnored
      && reloadSessionFence.stateBelongsToB
      && reloadSessionFence.revisionBelongsToB
      && reloadSessionFence.ackBelongsToB,
    JSON.stringify(reloadSessionFence));

  const reloadLocalEditFence = await page.evaluate(async () => {
    const saved = {
      apiFetch: AV.apiFetch, userId: AV.currentUserId,
      generation: AV._sessionGeneration, state: AV.state, revision: AV.api.revision,
      ack: AV._lastUploadedStateJSON, ackUser: AV._lastUploadedUserId,
      blocked: AV._stateConflictBlocked, hydrated: AV._lastHydratedStateJSON
    };
    let unlock, signalReady;
    const ready = new Promise((resolve) => { signalReady = resolve; });
    const slowResponse = new Promise((resolve) => { unlock = resolve; });
    try {
      AV._stateConflictBlocked = false;
      AV.state = { meta: { original: 'yes' } };
      AV.api.revision = 42;
      AV._lastUploadedStateJSON = JSON.stringify(AV.state);
      AV._lastUploadedUserId = AV.currentUserId;
      AV._lastHydratedStateJSON = JSON.stringify(AV.state);
      AV.apiFetch = async () => { signalReady(); return slowResponse; };
      const pending = AV.reloadStateFromServer();
      await ready;
      AV.state.meta.localEditWhileWaiting = 'preserve-me';
      unlock({
        ok: true, status: 200,
        json: async () => ({ userId: saved.userId, revision: 43, state: { meta: { olderServer: true } } })
      });
      const result = await pending;
      return {
        responseIgnored: result === false,
        localEditPreserved: AV.state.meta.localEditWhileWaiting === 'preserve-me',
        revisionUnchanged: AV.api.revision === 42,
        ackUnchanged: AV._lastUploadedStateJSON === JSON.stringify({ meta: { original: 'yes' } })
      };
    } finally {
      AV.apiFetch = saved.apiFetch;
      AV.currentUserId = saved.userId;
      AV._sessionGeneration = saved.generation;
      AV.state = saved.state;
      AV.api.revision = saved.revision;
      AV._lastUploadedStateJSON = saved.ack;
      AV._lastUploadedUserId = saved.ackUser;
      AV._stateConflictBlocked = saved.blocked;
      AV._lastHydratedStateJSON = saved.hydrated;
    }
  });
  log('Server reload cannot erase a local edit made while same-user GET is pending',
    reloadLocalEditFence.responseIgnored
      && reloadLocalEditFence.localEditPreserved
      && reloadLocalEditFence.revisionUnchanged
      && reloadLocalEditFence.ackUnchanged,
    JSON.stringify(reloadLocalEditFence));

  const rejectedTradeSave = await page.evaluate(async () => {
    const saved = {
      apiFetch: AV.apiFetch,
      state: AV.state, revision: AV.api.revision,
      lastError: AV.api.lastError, saveError: AV.api.saveError,
      dirty: AV.api.dirty, blocked: AV._stateConflictBlocked
    };
    let requests = 0;
    try {
      AV._stateConflictBlocked = false;
      AV.apiFetch = async (path, opts = {}) => {
        requests++;
        if (path !== '/api/state' || opts.method !== 'PUT')
          throw new Error('Rejected trade mutation must not trigger a retry or server-state GET');
        return {
          status: 409, ok: false,
          json: async () => ({ error: 'closed_trade_metrics_unsupported',
            message: 'Cannot safely recalculate this closed trade.' })
        };
      };
      const accepted = await AV.pushStateImmediate();
      return {
        rejected: accepted === false,
        requests,
        revisionUnchanged: AV.api.revision === saved.revision,
        notClassifiedAsTwoTab: !AV._stateConflictBlocked
          && String(AV.api.saveError || '').includes('Cannot safely recalculate')
      };
    } finally {
      AV.apiFetch = saved.apiFetch;
      AV.state = saved.state;
      AV.api.revision = saved.revision;
      AV.api.lastError = saved.lastError;
      AV.api.saveError = saved.saveError;
      AV.api.dirty = saved.dirty;
      AV._stateConflictBlocked = saved.blocked;
      AV.updateEnvBadge();
    }
  });
  log('Trade-rule HTTP 409 is never mistaken for a revision conflict or retried',
    rejectedTradeSave.rejected && rejectedTradeSave.requests === 1
      && rejectedTradeSave.revisionUnchanged
      && rejectedTradeSave.notClassifiedAsTwoTab,
    JSON.stringify(rejectedTradeSave));

  const preexistingDraftReload = await page.evaluate(async () => {
    const saved = {
      apiFetch: AV.apiFetch, userId: AV.currentUserId,
      state: AV.state, revision: AV.api.revision,
      hydrated: AV._lastHydratedStateJSON,
      blocked: AV._stateConflictBlocked
    };
    let getCount = 0;
    try {
      AV._stateConflictBlocked = false;
      const clean = JSON.stringify(AV.state);
      AV._lastHydratedStateJSON = clean;
      AV.state = { ...AV.state, meta: { ...(AV.state.meta || {}), unsavedBeforeGet: 'preserve' } };
      AV.apiFetch = async () => {
        getCount++;
        return { ok: true, status: 200,
          json: async () => ({ userId: saved.userId, revision: 999,
            state: { meta: { remoteWouldOverwrite: true } } }) };
      };
      const applied = await AV.reloadStateFromServer();
      return {
        responseNotApplied: applied === false,
        getPrevented: getCount === 0,
        localDraftRetained: AV.state.meta.unsavedBeforeGet === 'preserve',
        revisionUnchanged: AV.api.revision === saved.revision
      };
    } finally {
      AV.apiFetch = saved.apiFetch;
      AV.state = saved.state;
      AV.api.revision = saved.revision;
      AV._lastHydratedStateJSON = saved.hydrated;
      AV._stateConflictBlocked = saved.blocked;
    }
  });
  log('Server reload cannot erase a pre-existing unsaved same-account draft',
    preexistingDraftReload.responseNotApplied
      && preexistingDraftReload.getPrevented
      && preexistingDraftReload.localDraftRetained
      && preexistingDraftReload.revisionUnchanged,
    JSON.stringify(preexistingDraftReload));

  // plan: chipy rynku/biasu, poziomy, zatwierdzenie i trwały zapis w MySQL
  await page.click('.navg button[data-v="plan"]');
  const beforeLevels = await page.locator('#lvls .lvl').count();
  await page.click('#addLvl');
  const afterAdd = await page.locator('#lvls .lvl').count();
  const levelRow = page.locator('#lvls .lvl').last();
  await levelRow.locator('select').selectOption({ label: 'Płynność' });
  await levelRow.locator('input.mono').fill('70 123');
  await levelRow.locator('input:not(.mono):not(.lvl-type)').fill('E2E poziom');
  await page.click('#addLvl');
  const poiRow = page.locator('#lvls .lvl').last();
  await poiRow.locator('select').selectOption({ label: 'POI' });
  await poiRow.locator('input.mono').fill('70 124');
  await poiRow.locator('input:not(.mono):not(.lvl-type)').fill('E2E POI');
  await page.click('#addLvl');
  const customRow = page.locator('#lvls .lvl').last();
  await customRow.locator('select').selectOption({ label: 'Własny…' });
  await customRow.locator('.lvl-type').fill('VWAP dzienny');
  await customRow.locator('input.mono').fill('70 125');
  await customRow.locator('input:not(.mono):not(.lvl-type)').fill('E2E własny poziom');
  await page.click('#planMarkets .chip[data-m="ETH"]');
  await page.click('#planBias .chip[data-b="short"]');
  const chips = await page.evaluate(() => ({
    market: document.querySelector('#planMarkets .chip.on')?.dataset.m,
    bias: document.querySelector('#planBias .chip.on')?.dataset.b
  }));
  const why = 'E2E: plan dnia ' + Date.now();
  await page.fill('#planWhy', why);
  await page.click('#savePlan');
  await page.waitForFunction(async () => {
    const res = await fetch('/api/state', { cache: 'no-store' });
    if (!res.ok) return false;
    const data = await res.json();
    return !!data.state?.plans?.[AV.dateKey(new Date())]?.approvedAt;
  }, null, { timeout: 15000 });
  const approved = await page.evaluate(() => {
    const p = AV.planById(AV.state, AV.planId);
    return { id: p?.id, ok: !!p?.approvedAt, market: p?.market, bias: p?.bias, levels: p?.levels || [], why: p?.why };
  });
  log('plan dnia: chipy rynku i biasu', chips.market === 'ETH' && chips.bias === 'short', JSON.stringify(chips));
  log('plan dnia: poziomy + zatwierdzenie', afterAdd === beforeLevels + 1 && approved.ok && approved.levels.length >= 2, JSON.stringify(approved));
  log('plan dnia: poziomy Liquidity (Płynność) i POI', approved.levels.some((l) => l.type === 'Liquidity' && l.price === '70 123') && approved.levels.some((l) => l.type === 'POI' && l.price === '70 124'), JSON.stringify(approved.levels));
  log('plan dnia: własny kluczowy poziom', approved.levels.some((l) => l.type === 'VWAP dzienny' && l.price === '70 125'), JSON.stringify(approved.levels));
  const adherence = await page.evaluate(() => document.querySelector('#adherenceHint')?.textContent || '');
  log('plan: bez fikcyjnych statystyk', !adherence.includes('31,40') && !adherence.includes('42,10'), adherence);
  const navBadges = await page.evaluate(() => {
    const p = document.querySelector('.navg button[data-v="plan"] .badge');
    const a = document.querySelector('.navg button[data-v="akad"] .badge');
    const live = AV.liveInfo ? AV.liveInfo().liveNow : false;
    return { plan: p?.textContent.trim(), planVisible: p ? getComputedStyle(p).display !== 'none' : false, acad: a?.textContent.trim(), acadVisible: a ? getComputedStyle(a).display !== 'none' : false, live };
  });
  log('badge planu zależy od zatwierdzenia', navBadges.plan === '✓' && navBadges.planVisible, JSON.stringify(navBadges));
  log('badge LIVE tylko podczas live', navBadges.acadVisible === navBadges.live && (navBadges.live ? navBadges.acad === 'LIVE' : navBadges.acad === ''), JSON.stringify(navBadges));

  // trwałość: przeładowanie czyta plan z MySQL
  await page.reload({ waitUntil: 'load' });
  await page.waitForFunction(() => window.AV?.ready && AV.api.authenticated, null, { timeout: 15000 });
  await page.click('.navg button[data-v="plan"]');
  const planReload = await page.evaluate(() => {
    const p = AV.planById(AV.state, AV.planId);
    return {
      id: p?.id,
      date: p?.date,
      market: document.querySelector('#planMarkets .chip.on')?.dataset.m,
      bias: document.querySelector('#planBias .chip.on')?.dataset.b,
      why: document.querySelector('#planWhy')?.value,
      levels: Array.from(document.querySelectorAll('#lvls .lvl')).map((row) => ({
        type: row.querySelector('select').value === '__custom' ? row.querySelector('.lvl-type').value : row.querySelector('select').value,
        price: row.querySelector('input.mono').value
      })),
      approved: !!p?.approvedAt
    };
  });
  log('plan dnia: zapis w bazie po reloadzie', planReload.market === 'ETH' && planReload.bias === 'short' && planReload.why === why && planReload.levels.length >= 2 && planReload.approved, JSON.stringify(planReload));
   log('plan dnia: typy poziomów po reloadzie', planReload.levels.some((l) => l.type === 'Liquidity' && l.price === '70 123') && planReload.levels.some((l) => l.type === 'POI' && l.price === '70 124'), JSON.stringify(planReload.levels));
   log('plan dnia: własny poziom po reloadzie', planReload.levels.some((l) => l.type === 'VWAP dzienny' && l.price === '70 125'), JSON.stringify(planReload.levels));

  // plan globalny: zakładka, zapis bez daty i kafelkowy podgląd
  await page.click('#planSeg button[data-day="global"]');
  const globalWhy = 'E2E: plan globalny ' + Date.now();
  await page.click('#addLvl');
  const globalLevel = page.locator('#lvls .lvl').last();
  await globalLevel.locator('input.mono').fill('68 500');
  await globalLevel.locator('input:not(.mono):not(.lvl-type)').fill('E2E poziom globalny');
  await page.click('#planMarkets .chip[data-m="BTC"]');
  await page.click('#planBias .chip[data-b="long"]');
  await page.fill('#planWhy', globalWhy);
  await page.click('#savePlan');
  await page.waitForFunction(() => AV.plansForDate(AV.state, 'global').some((p) => p.approvedAt), null, { timeout: 15000 });
  const globalPlan = await page.evaluate(async () => {
    const plans = AV.plansForDate(AV.state, 'global');
    const res = await fetch('/api/state', { cache: 'no-store' });
    const data = await res.json();
    return {
      count: plans.length,
      date: plans[0]?.date,
      approved: !!plans[0]?.approvedAt,
      why: plans[0]?.why,
      tiles: document.querySelectorAll('#planGlobalGrid [data-plan-open="global"]').length,
      tabOn: document.querySelector('#planSeg button[data-day="global"]')?.classList.contains('on'),
      outcomeHidden: getComputedStyle(document.querySelector('#planOutcomeCard')).display === 'none',
      server: JSON.stringify(data.state?.plans?.global || '')
    };
  });
  log('plan globalny: zapis i kafelki bez podsumowania dnia', globalPlan.count >= 1 && globalPlan.date === 'global' && globalPlan.approved && globalPlan.why === globalWhy && globalPlan.tiles >= 1 && globalPlan.tabOn && globalPlan.outcomeHidden, JSON.stringify(globalPlan));
  log('plan globalny: trwały zapis w bazie', globalPlan.server.includes('global'), globalPlan.server.slice(0, 200));

  // dwa niezależne plany tego samego dnia i rynku pozostają osobnymi rekordami po reloadzie
  const firstPlanId = planReload.id;
  await page.click('#planSeg button[data-day="0"]');
  await page.waitForFunction(() => AV.planDate === AV.dateKey(new Date()), null, { timeout: 10000 });
  const sameMarketBefore = await page.evaluate(() => AV.plansForDate(AV.state, AV.planDate).filter((p) => p.market === 'ETH').length);
  const secondWhy = 'E2E: drugi plan ETH ' + Date.now();
  await page.click('#addPlan');
  const secondPlanId = await page.evaluate(() => AV.planId);
  await page.selectOption('#planMarketSelect', 'ETH');
  await page.click('#planBias [data-b="long"]');
  await page.fill('#planWhy', secondWhy);
  await page.click('#addLvl');
  const secondLevel = page.locator('#lvls .lvl').last();
  await secondLevel.locator('select').selectOption({ label: 'POI' });
  await secondLevel.locator('input.mono').fill('70 456');
  await secondLevel.locator('input:not(.mono):not(.lvl-type)').fill('E2E drugi plan');
  await page.click('#savePlan');
  await page.waitForFunction(async ({ id, why: expectedWhy }) => {
    const res = await fetch('/api/state', { cache: 'no-store' });
    if (!res.ok) return false;
    const data = await res.json();
    return Object.values(data.state?.plans || {}).some((p) => p?.id === id && p.why === expectedWhy && p.approvedAt);
  }, { id: secondPlanId, why: secondWhy }, { timeout: 15000 });
  const sameMarketAfter = await page.evaluate(() => AV.plansForDate(AV.state, AV.planDate)
    .filter((p) => p.market === 'ETH')
    .map((p) => ({ id: p.id, date: p.date, bias: p.bias, why: p.why })));
  log('plan dnia: ten sam dzień i rynek mają niezależne plany', !!firstPlanId && !!secondPlanId && firstPlanId !== secondPlanId && sameMarketAfter.length === sameMarketBefore + 1 && sameMarketAfter.some((p) => p.id === secondPlanId && p.why === secondWhy), JSON.stringify(sameMarketAfter));
  const waitForPlanOutcome = async (id, completionStatus, expectedWhy = null) => page.waitForFunction(async ({ planId, status, why }) => {
    const res = await fetch('/api/state', { cache: 'no-store' });
    if (!res.ok) return false;
    const data = await res.json();
    const plans = Object.values(data.state?.plans || {}).flatMap((plan) => Array.isArray(plan) ? plan : [plan]);
    return plans.some((plan) => plan?.id === planId &&
      (status == null ? plan.completionStatus == null : plan.completionStatus === status) &&
      (why == null || plan.why === why));
  }, { planId: id, status: completionStatus, why: expectedWhy }, { timeout: 15000 });
  const waitForOutcomeControls = () => page.waitForFunction(() =>
    !document.querySelector('#planOutcomeRealized')?.disabled &&
    !document.querySelector('#planOutcomeUnrealized')?.disabled, null, { timeout: 15000 });
  const selectionSwitchWhy = secondWhy + ' · zmiana planu E2E';
  await page.selectOption('#planSelect', firstPlanId);
  await page.fill('#planWhy', selectionSwitchWhy);
  await page.selectOption('#planSelect', secondPlanId);
  await waitForPlanOutcome(firstPlanId, null, selectionSwitchWhy);
  const selectedPlanAfterSwitch = await page.evaluate(() => {
    const plan = AV.readPlanForm();
    return {
      selectedId: AV.planId,
      formId: plan.id,
      market: plan.market,
      bias: plan.bias,
      why: plan.why,
      levelTypes: plan.levels.map((level) => level.type)
    };
  });
  log('plan dnia: zmiana planu zapisuje szkic poprzedniego i ładuje wybrany',
    selectedPlanAfterSwitch.selectedId === secondPlanId &&
      selectedPlanAfterSwitch.formId === secondPlanId &&
      selectedPlanAfterSwitch.market === 'ETH' &&
      selectedPlanAfterSwitch.bias === 'long' &&
      selectedPlanAfterSwitch.why === secondWhy &&
      selectedPlanAfterSwitch.levelTypes.includes('POI'),
    JSON.stringify(selectedPlanAfterSwitch));
  const firstOutcomeWhy = why + ' · status E2E';
  await page.selectOption('#planSelect', firstPlanId);
  await page.fill('#planWhy', firstOutcomeWhy);
  await page.click('#planOutcomeRealized');
  await waitForPlanOutcome(firstPlanId, 'realized', firstOutcomeWhy);
  await waitForOutcomeControls();
  await page.selectOption('#planSelect', secondPlanId);
  await page.click('#planOutcomeUnrealized');
  await waitForPlanOutcome(secondPlanId, 'unrealized');
  await waitForOutcomeControls();
  const outcomeSummary = await page.evaluate(({ firstId, secondId }) => {
    const approved = AV.plansForDate(AV.state, AV.planDate).filter((plan) => !!plan.approvedAt);
    const count = (selector) => Number(document.querySelector(selector)?.textContent.trim());
    return {
      realized: count('#planOutcomeRealizedCount'),
      unrealized: count('#planOutcomeUnrealizedCount'),
      pending: count('#planOutcomePendingCount'),
      expectedRealized: approved.filter((plan) => plan.completionStatus === 'realized').length,
      expectedUnrealized: approved.filter((plan) => plan.completionStatus === 'unrealized').length,
      expectedPending: approved.filter((plan) => !['realized', 'unrealized'].includes(plan.completionStatus)).length,
      firstStatus: AV.planById(AV.state, firstId)?.completionStatus,
      secondStatus: AV.planById(AV.state, secondId)?.completionStatus
    };
  }, { firstId: firstPlanId, secondId: secondPlanId });
  log('plan dnia: podsumowanie zatwierdzonych planów', outcomeSummary.realized === outcomeSummary.expectedRealized &&
    outcomeSummary.unrealized === outcomeSummary.expectedUnrealized && outcomeSummary.pending === outcomeSummary.expectedPending &&
    outcomeSummary.firstStatus === 'realized' && outcomeSummary.secondStatus === 'unrealized', JSON.stringify(outcomeSummary));
  await page.click('#planOutcomeClear');
  await waitForPlanOutcome(secondPlanId, null);
  await waitForOutcomeControls();
  await page.waitForFunction((expectedPending) =>
    Number(document.querySelector('#planOutcomePendingCount')?.textContent.trim()) === expectedPending,
  outcomeSummary.pending + 1, { timeout: 15000 });
  const clearedOutcome = await page.evaluate(() => ({
    status: AV.planById(AV.state, AV.planId)?.completionStatus,
    pending: Number(document.querySelector('#planOutcomePendingCount')?.textContent.trim())
  }));
  log('plan dnia: cofnięcie oznaczenia', clearedOutcome.status == null && clearedOutcome.pending === outcomeSummary.pending + 1, JSON.stringify(clearedOutcome));
  await page.click('#planOutcomeUnrealized');
  await waitForPlanOutcome(secondPlanId, 'unrealized');
  await waitForOutcomeControls();
  const copyFixture = await page.evaluate(async (sourceId) => {
    clearTimeout(AV._pushTimer);
    if (AV.api.pushing && !(await AV.waitForPushIdle(15000))) throw new Error('Poprzedni zapis planu nie zakończył się przed testem kopiowania.');
    clearTimeout(AV._pushTimer);
    const source = AV.planById(AV.state, sourceId);
    if (!source) throw new Error('Brak planu źródłowego dla testu kopiowania.');
    const market = 'E2E-COPY-' + Date.now().toString(36);
    const date = AV.planDate;
    const yesterday = AV.dateKey(AV.addDays(new Date(date + 'T12:00:00'), -1));
    const base = AV.clone(source);
    const target = { ...base, id: AV.uid('plan'), date, market, approvedAt: Date.now(), completionStatus: null };
    const priorDay = { ...base, id: AV.uid('plan'), date: yesterday, market, approvedAt: Date.now(), completionStatus: 'realized' };
    AV.storePlan(AV.state, target);
    AV.storePlan(AV.state, priorDay);
    AV.renderPlan();
    let saved = await AV.pushStateImmediate();
    if (!saved && AV.api.pushing) {
      await AV.waitForPushIdle(15000);
      saved = await AV.pushStateImmediate();
    }
    if (!saved) throw new Error('Nie udało się zapisać fixture do kopiowania planu.');
    return { targetId: target.id, date, yesterday, market };
  }, secondPlanId);
  await page.selectOption('#planSelect', copyFixture.targetId);
  await page.click('#copyPlan');
  await page.waitForFunction((targetId) => !!AV.planId && AV.planId !== targetId, copyFixture.targetId, { timeout: 15000 });
  const copiedPlanId = await page.evaluate(() => AV.planId);
  await waitForPlanOutcome(copiedPlanId, null);
  const copiedOutcome = await page.evaluate(() => {
    const plan = AV.planById(AV.state, AV.planId);
    return { id: plan?.id, date: plan?.date, market: plan?.market, approved: !!plan?.approvedAt, completionStatus: plan?.completionStatus };
  });
  log('plan dnia: kopia oznaczonego wczorajszego planu zaczyna bez wyniku',
    copiedOutcome.id === copiedPlanId && copiedOutcome.date === copyFixture.date && copiedOutcome.market === copyFixture.market &&
      !copiedOutcome.approved && copiedOutcome.completionStatus == null,
    JSON.stringify({ fixture: copyFixture, copied: copiedOutcome }));
  const ambiguousPlanDashboard = await page.evaluate(() => {
    AV.showView('pulpit');
    return {
      plans: AV.plansForDate(AV.state, AV.dateKey(new Date())).length,
      trades: document.querySelector('#dayTrades')?.textContent.trim() || '',
      tradesBar: getComputedStyle(document.querySelector('#tradesBar').parentElement).display,
      risk: document.querySelector('#dayRisk')?.textContent.trim() || '',
      riskBar: getComputedStyle(document.querySelector('#riskBar').parentElement).display,
      tag: document.querySelector('#dashPlanTag')?.textContent.trim() || ''
    };
  });
  log('pulpit: wiele planów nie wybiera arbitralnie limitów',
    ambiguousPlanDashboard.plans > 1 && !ambiguousPlanDashboard.trades.includes('/') &&
      ambiguousPlanDashboard.tradesBar === 'none' && !ambiguousPlanDashboard.risk.includes('/') &&
      ambiguousPlanDashboard.riskBar === 'none' && ambiguousPlanDashboard.tag === 'wiele planów',
    JSON.stringify(ambiguousPlanDashboard));

  await page.reload({ waitUntil: 'load' });
  await page.waitForFunction(() => window.AV?.ready && AV.api.authenticated, null, { timeout: 15000 });
  await page.click('.navg button[data-v="plan"]');
  await page.waitForFunction((ids) => ids.every((id) => Array.from(document.querySelectorAll('#planSelect option')).some((o) => o.value === id)), [firstPlanId, secondPlanId], { timeout: 15000 });
  await page.selectOption('#planSelect', firstPlanId);
  const firstPlanAfterReload = await page.evaluate(() => {
    const p = AV.planById(AV.state, AV.planId);
    return { id: p?.id, date: p?.date, market: p?.market, bias: p?.bias, why: p?.why, levels: p?.levels || [], completionStatus: p?.completionStatus };
  });
  await page.selectOption('#planSelect', secondPlanId);
  const secondPlanAfterReload = await page.evaluate(() => {
    const p = AV.planById(AV.state, AV.planId);
    return { id: p?.id, date: p?.date, market: p?.market, bias: p?.bias, why: p?.why, levels: p?.levels || [], completionStatus: p?.completionStatus };
  });
  log('plan dnia: dwa plany tego samego rynku niezależne po reloadzie',
    firstPlanAfterReload.id === firstPlanId && secondPlanAfterReload.id === secondPlanId &&
      firstPlanAfterReload.date === secondPlanAfterReload.date && firstPlanAfterReload.market === 'ETH' &&
      secondPlanAfterReload.market === 'ETH' && firstPlanAfterReload.why === firstOutcomeWhy && secondPlanAfterReload.why === secondWhy &&
      firstPlanAfterReload.completionStatus === 'realized' && secondPlanAfterReload.completionStatus === 'unrealized' &&
      firstPlanAfterReload.bias !== secondPlanAfterReload.bias &&
      firstPlanAfterReload.levels.some((l) => l.type === 'Liquidity') && firstPlanAfterReload.levels.some((l) => l.type === 'POI') &&
      secondPlanAfterReload.levels.some((l) => l.type === 'POI'),
    JSON.stringify({ firstPlanAfterReload, secondPlanAfterReload }));

  // plan: edycja przez select rynku (działa też na telefonie) i własny rynek
  await page.selectOption('#planMarketSelect', 'SOL');
  await page.click('#planBias [data-b="long"]');
  await page.waitForTimeout(300);
  const planSelect = await page.evaluate(() => {
    const p = AV.planById(AV.state, AV.planId) || {};
    return { market: p.market, bias: p.bias, select: document.querySelector('#planMarketSelect').value, chip: document.querySelector('#planMarkets .chip.on')?.dataset.m, completionStatus: p.completionStatus };
  });
  log('plan: select rynku i bias zachowuje podsumowanie', planSelect.market === 'SOL' && planSelect.bias === 'long' && planSelect.select === 'SOL' && planSelect.chip === 'SOL' && planSelect.completionStatus === 'unrealized', JSON.stringify(planSelect));

  await page.selectOption('#planMarketSelect', '__other');
  await page.fill('#planMarketCustom', 'EURUSD');
  await page.waitForTimeout(900);
  const planCustom = await page.evaluate(() => ({
    market: (AV.planById(AV.state, AV.planId) || {}).market,
    visible: getComputedStyle(document.querySelector('#planMarketCustom')).display !== 'none'
  }));
  log('plan: własny rynek spoza listy', planCustom.market === 'EURUSD' && planCustom.visible, JSON.stringify(planCustom));
  await page.selectOption('#planMarketSelect', 'ETH');
  await page.waitForTimeout(200);

  // plan: render w tle nie może nadpisać szkicu po utracie fokusu
  await page.selectOption('#planSelect', firstPlanId);
  await page.waitForFunction((id) => AV.planId === id, firstPlanId);
  const draftMarker = 'E2E plan draft render ' + Date.now();
  const draftKept = await page.evaluate((marker) => {
    const input = document.querySelector('#planWhy');
    input.value = marker;
    input.dispatchEvent(new Event('input', { bubbles: true }));
    clearTimeout(AV._planAutosaveTimer);
    AV._planAutosaveTimer = null;
    document.activeElement?.blur();
    AV.renderPlan();
    return { value: document.querySelector('#planWhy').value, dirty: !!AV._planDirty };
  }, draftMarker);
  log('plan: render w tle nie nadpisuje niezapisanego szkicu',
    draftKept.value === draftMarker && draftKept.dirty, JSON.stringify({ expected: draftMarker, ...draftKept }));
  await page.evaluate(() => AV.savePlanDraft());

  // plan: kosz, konflikt ID i przywracanie (mobile viewport)
  await page.setViewportSize({ width: 390, height: 844 });
  const globalPlanId = await page.evaluate((why) =>
    AV.plansForDate(AV.state, 'global').find((plan) => plan.why === why)?.id || '', globalWhy);
  await page.selectOption('#planSelect', firstPlanId);
  await page.waitForFunction((id) => AV.planId === id, firstPlanId);
  const deletePlanVisibleMobile = await page.locator('#deletePlan').isVisible();
  const latestDraftWhy = 'E2E latest unsaved plan draft';
  await page.fill('#planWhy', latestDraftWhy);
  await page.click('#deletePlan');
  await page.waitForSelector('#gModal.on');
  await page.click('#gConfirmOk');
  await page.waitForFunction(async (id) => {
    const response = await fetch('/api/state', { cache: 'no-store' });
    if (!response.ok) return false;
    const data = await response.json();
    const plans = Object.values(data.state?.plans || {}).flatMap((plan) => Array.isArray(plan) ? plan : [plan]);
    return !plans.some((plan) => plan?.id === id) &&
      (data.state?.trash || []).some((item) => item.kind === 'plan' && item.record?.id === id);
  }, firstPlanId, { timeout: 15000 });
  const dailyPlanTrash = await page.evaluate(async (id) => {
    const data = await (await fetch('/api/state', { cache: 'no-store' })).json();
    return (data.state?.trash || []).find((item) => item.kind === 'plan' && item.record?.id === id) || null;
  }, firstPlanId);
  log('plan: kosz zachowuje ostatni niezapisany tekst',
    dailyPlanTrash?.record?.why === latestDraftWhy,
    JSON.stringify({ expected: latestDraftWhy, actual: dailyPlanTrash?.record?.why }));
  const dailyTrashButton = page.locator(`#planTrash [data-plan-restore="${dailyPlanTrash?.id || ''}"]`);
  await page.evaluate((id) => {
    AV.state.plans['global#e2e-conflict-' + id] = {
      id, date: 'global', market: 'BTC', markets: ['BTC'], bias: 'long', why: 'E2E konflikt ID'
    };
    AV.renderPlanTrash();
  }, firstPlanId);
  await dailyTrashButton.click();
  const dailyConflictPreserved = await page.evaluate((id) => {
    const item = AV.state.trash.find((record) => record.kind === 'plan' && record.record?.id === id);
    return !!item && AV.planById(AV.state, id)?.why === 'E2E konflikt ID';
  }, firstPlanId);
  log('plan: konflikt ID nie usuwa wpisu z kosza', dailyConflictPreserved, firstPlanId);
  await page.evaluate((id) => {
    delete AV.state.plans['global#e2e-conflict-' + id];
    AV.renderPlan();
  }, firstPlanId);
  await dailyTrashButton.click();
  await page.waitForFunction(async (id) => {
    const response = await fetch('/api/state', { cache: 'no-store' });
    if (!response.ok) return false;
    const data = await response.json();
    const plans = Object.values(data.state?.plans || {}).flatMap((plan) => Array.isArray(plan) ? plan : [plan]);
    return plans.some((plan) => plan?.id === id) &&
      !(data.state?.trash || []).some((item) => item.kind === 'plan' && item.record?.id === id);
  }, firstPlanId, { timeout: 15000 });
  log('plan: daily trash można przywrócić na mobile', deletePlanVisibleMobile && !!dailyPlanTrash?.id, JSON.stringify({ id: firstPlanId, mobile: deletePlanVisibleMobile }));

  await page.click('#planSeg button[data-day="global"]');
  await page.waitForFunction((id) => AV.planId === id, globalPlanId);
  await page.click('#deletePlan');
  await page.waitForSelector('#gModal.on');
  await page.click('#gConfirmOk');
  await page.waitForFunction(async (id) => {
    const response = await fetch('/api/state', { cache: 'no-store' });
    if (!response.ok) return false;
    const data = await response.json();
    const plans = Object.values(data.state?.plans || {}).flatMap((plan) => Array.isArray(plan) ? plan : [plan]);
    return !plans.some((plan) => plan?.id === id) &&
      (data.state?.trash || []).some((item) => item.kind === 'plan' && item.record?.id === id && item.record?.date === 'global');
  }, globalPlanId, { timeout: 15000 });
  const globalTrashId = await page.evaluate(async (id) => {
    const data = await (await fetch('/api/state', { cache: 'no-store' })).json();
    return (data.state?.trash || []).find((item) => item.kind === 'plan' && item.record?.id === id)?.id || '';
  }, globalPlanId);
  const globalTrashButton = page.locator(`#planTrash [data-plan-restore="${globalTrashId}"]`);
  await globalTrashButton.click();
  await page.waitForFunction(async (id) => {
    const response = await fetch('/api/state', { cache: 'no-store' });
    if (!response.ok) return false;
    const data = await response.json();
    return (data.state?.plans?.global?.id === id || Object.values(data.state?.plans || {}).some((plan) =>
      (Array.isArray(plan) ? plan : [plan]).some((item) => item?.id === id))) &&
      !(data.state?.trash || []).some((item) => item.kind === 'plan' && item.record?.id === id);
  }, globalPlanId, { timeout: 15000 });
  log('plan: global trash można przywrócić', !!globalPlanId && !!globalTrashId, JSON.stringify({ globalPlanId, globalTrashId }));
  const mobileVisibility = async (view, selectors) => {
    await page.evaluate((viewId) => AV.showView(viewId), view);
    const results = [];
    for (const selector of selectors) {
      results.push(await page.evaluate((sel) => {
        const element = document.querySelector(sel);
        if (!element) return false;
        element.scrollIntoView({ block: 'center', inline: 'nearest' });
        const style = getComputedStyle(element);
        const rect = element.getBoundingClientRect();
        const noHorizontalOverflow = document.documentElement.scrollWidth <= document.documentElement.clientWidth + 1;
        return style.display !== 'none' && style.visibility !== 'hidden' &&
          rect.width > 0 && rect.height > 0 &&
          rect.left >= -1 && rect.right <= window.innerWidth + 1 &&
          rect.top >= -1 && rect.bottom <= window.innerHeight + 1 &&
          noHorizontalOverflow;
      }, selector));
    }
    return results;
  };
  const mobileDashboard = await mobileVisibility('pulpit', ['#dayRisk']);
  const mobileCalculator = await mobileVisibility('kalk', ['#cPortfolio', '#cBal', '#cSize', '#rMain']);
  const mobileStatistics = await mobileVisibility('stat', ['#statSeg', '#stResult']);
  log('mobile: Daily Risk widoczne', mobileDashboard.every(Boolean), JSON.stringify(mobileDashboard));
  log('mobile: kalkulator widoczny', mobileCalculator.every(Boolean), JSON.stringify(mobileCalculator));
  log('mobile: zakres i wynik statystyk widoczne', mobileStatistics.every(Boolean), JSON.stringify(mobileStatistics));
  await page.setViewportSize({ width: 1440, height: 1000 });

  // dziennik: filtry
  await page.click('.navg button[data-v="trans"]');
  await page.click('#fRes [data-f="win"]');
  const winRows = await page.locator('#tbody tr').count();
  await page.click('#fRes [data-f="open"]');
  const openRows = await page.locator('#tbody tr').count();
  await page.click('#fRes [data-f="all"]');
  await page.click('#fGrade [data-f="A"]');
  const aRows = await page.locator('#tbody tr').count();
  await page.click('#fGrade [data-f="all"]');
  log('filtry dziennika', winRows === 24 && openRows === 1 && aRows === 21, `${winRows}/${openRows}/${aRows}`);

  // szczegóły transakcji
  await page.locator('#tbody tr').first().click();
  await page.waitForSelector('#tm.on');
  log('szczegóły transakcji', await page.locator('#tmBody').innerText().then((t) => t.includes('SOL/USDT')));
  await page.locator('#tm #mc').click();

  // kalkulator
  await page.click('.navg button[data-v="kalk"]');
  // Use a funded account: sizing must stay empty when no positive balance exists.
  await page.selectOption('#cPortfolio', 'acc1');
  await page.waitForFunction(() => document.querySelector('#rMain')?.textContent !== '—', null, { timeout: 15000 });
  const calc = await page.locator('#rMain').innerText();
  const levWarn = await page.locator('#levWarn').isVisible();
  log('kalkulator: ostrzeżenie o dźwigni', levWarn, levWarn ? 'widoczne' : 'brak');
  await page.click('#calcMode [data-m="fx"]');
  const calcFx = await page.locator('#rMainL').innerText();
  log('kalkulator krypto + FX', calc !== '—' && calcFx.includes('MT4'), calc + ' / ' + calcFx);

  // cena live z API: bez etykiety demo i bez technicznych etykiet w nagłówku
  await page.click('#calcMode [data-m="crypto"]');
  await page.selectOption('#cInst', { label: 'SOL/USDT' });
  await page.waitForFunction(() => document.querySelector('#cPrice b')?.textContent === '81,48', null, { timeout: 15000 });
  const liveCalc = await page.evaluate(() => ({
    shown: document.querySelector('#cPrice b').textContent,
    label: document.querySelector('#cPrice').parentElement.querySelector('.label').textContent,
    envHidden: document.querySelector('#envBadge').hidden,
    envText: document.querySelector('#envBadge').textContent,
    syncHidden: document.querySelector('#syncBadge').hidden,
    syncText: document.querySelector('#syncBadge').textContent,
    ticker: document.querySelector('#ticker').textContent
  }));
  assert.equal(liveCalc.shown, '81,48');
  assert.ok(!/demo/i.test(liveCalc.label), 'etykieta bez demo: ' + liveCalc.label);
  assert.ok(liveCalc.envHidden && !/mysql|połączono/i.test(liveCalc.envText), 'pasek bez statusu bazy: ' + liveCalc.envText);
  assert.ok(liveCalc.syncHidden && !/brak połączeń/i.test(liveCalc.syncText), 'chip giełd ukryty bez połączeń: ' + liveCalc.syncText);
  assert.ok(liveCalc.ticker.includes('BTC') && liveCalc.ticker.includes('NAS100'), 'ticker z API: ' + liveCalc.ticker);
  log('cena live z API + czysty nagłówek', true, 'SOL/USDT ' + liveCalc.shown + ' · 8 notowań w tickerze');

  // kalkulator: portfel → saldo i MM z planu
  await page.selectOption('#cPortfolio', 'acc1');
  const calcPortfolio = await page.evaluate(() => {
    const acc = AV.state.accounts.find((a) => a.id === 'acc1');
    return {
      bal: document.querySelector('#cBal').value,
      expected: String(acc.balance),
      risk: document.querySelector('#cRisk').value,
      lev: document.querySelector('#cLev').value,
      mm: document.querySelector('#cMM').textContent,
      account: AV.calc.accountId
    };
  });
  log('kalkulator: portfel ustawia saldo i MM', calcPortfolio.bal === calcPortfolio.expected && calcPortfolio.risk === '1' && calcPortfolio.lev === '10' && calcPortfolio.mm.includes('1%') && calcPortfolio.account === 'acc1', JSON.stringify(calcPortfolio));

  // kalkulator: saldo portfela jest linkowane, a ręczne saldo pozostaje override
  const calcSyncSnapshot = await page.evaluate(() => ({
    balance: AV.state.accounts.find((account) => account.id === 'acc1')?.balance ?? 0,
    calc: { ...AV.calc },
    fields: Object.fromEntries(['cBal', 'cLev', 'cRisk', 'cEn', 'cSl', 'cTp', 'cRRCustom']
      .map((id) => [id, document.querySelector('#' + id)?.value ?? '']))
  }));
  const editAccountBalance = async (balance) => {
    await page.click('.navg button[data-v="ust"]');
    const field = page.locator('#ust [data-acc-balance="acc1"]');
    await field.fill(String(balance));
    await field.dispatchEvent('change');
    await page.click('.navg button[data-v="kalk"]');
    await page.waitForFunction((value) =>
      AV.state.accounts.find((account) => account.id === 'acc1')?.balance === Number(value), balance);
  };
  const calcSyncChecks = {};
  try {
    await editAccountBalance(4321);
    await page.waitForFunction(() => document.querySelector('#cBal')?.value === '4321');
    await page.waitForFunction(async () => {
      const response = await fetch('/api/state', { cache: 'no-store' });
      if (!response.ok) return false;
      const state = (await response.json()).state;
      return state?.calc?.balanceLinked === true && Number(state.calc.bal) === 4321;
    }, null, { timeout: 15000 });
    calcSyncChecks.persistedLinked = true;
    calcSyncChecks.linked = await page.evaluate(() =>
      AV.calc.balanceLinked && AV.calc.accountId === 'acc1' && document.querySelector('#cBal').value === '4321');
    await page.fill('#cBal', '777');
    await page.waitForFunction(() => AV.calc.balanceLinked === false);
    await page.waitForFunction(() => AV.state.calc?.balanceLinked === false && Number(AV.state.calc.bal) === 777);
    calcSyncChecks.persistedOverride = await page.evaluate(async () => {
      // A balance-change autosave can still be in flight when the user types
      // the manual override. A concurrent push returns false while marking
      // the state dirty; verify committed server state, not just that return.
      clearTimeout(AV._pushTimer);
      if (!(await AV.waitForPushIdle(15000))) return false;
      for (let attempt = 0; attempt < 4; attempt++) {
        clearTimeout(AV._pushTimer);
        if (!(await AV.waitForPushIdle(15000))) return false;
        await AV.pushStateImmediate();
        const response = await fetch('/api/state', { cache: 'no-store' });
        if (response.ok) {
          const state = (await response.json()).state;
          if (state?.calc?.balanceLinked === false && Number(state.calc.bal) === 777) {
            return true;
          }
        }
        await new Promise((resolve) => setTimeout(resolve, 200));
      }
      return false;
    });
    await page.reload({ waitUntil: 'load' });
    await page.waitForFunction(() => window.AV?.ready && AV.api.authenticated, null, { timeout: 15000 });
    await page.evaluate(() => { AV.schedulePush = () => {}; });
    await page.click('.navg button[data-v="kalk"]');
    await page.waitForFunction(() => AV.calc.balanceLinked === false && document.querySelector('#cBal')?.value === '777');
    calcSyncChecks.restoredOverride = true;
    await editAccountBalance(5555);
    calcSyncChecks.override = await page.evaluate(() =>
      !AV.calc.balanceLinked && AV.state.accounts.find((account) => account.id === 'acc1').balance === 5555 &&
      document.querySelector('#cBal').value === '777');
    await page.selectOption('#cPortfolio', '');
    await page.selectOption('#cPortfolio', 'acc1');
    await editAccountBalance(0);
    await page.waitForFunction(() => document.querySelector('#cBal')?.value === '0');
    calcSyncChecks.zeroBalance = await page.evaluate(() =>
      AV.calc.balanceLinked && document.querySelector('#cBal').value === '0' && AV.calc.accountId === 'acc1');
    calcSyncChecks.missingBalance = await page.evaluate(() => {
      const account = AV.state.accounts.find((row) => row.id === 'acc1');
      account.balance = null;
      AV.syncCalcAccountBalance('acc1');
      return AV.calc.balanceLinked && document.querySelector('#cBal').value === '';
    });
    await editAccountBalance(0);
    calcSyncChecks.legacySeedSaved = await page.evaluate(async () => {
      const account = AV.state.accounts.find((row) => row.id === 'acc1');
      AV.state.calc = { ...AV.state.calc, accountId: 'acc1', bal: String(account?.balance ?? '') };
      delete AV.state.calc.balanceLinked;
      clearTimeout(AV._pushTimer);
      return AV.pushStateImmediate();
    });
    await page.reload({ waitUntil: 'load' });
    await page.waitForFunction(() => window.AV?.ready && AV.api.authenticated, null, { timeout: 15000 });
    await page.evaluate(() => { AV.schedulePush = () => {}; });
    await page.click('.navg button[data-v="kalk"]');
    await page.waitForFunction(() =>
      AV.calc.balanceLinked === true && AV.calc.accountId === 'acc1' &&
      document.querySelector('#cBal')?.value === '0');
    calcSyncChecks.legacyRelinked = true;
  } finally {
    await editAccountBalance(calcSyncSnapshot.balance);
    await page.evaluate(async ({ calc, fields }) => {
      clearTimeout(AV._saveTimer);
      clearTimeout(AV._pushTimer);
      if (AV.api.pushing) await AV.waitForPushIdle(15000);
      clearTimeout(AV._saveTimer);
      clearTimeout(AV._pushTimer);
      AV.calc = { ...calc };
      document.querySelector('#cPortfolio').value = calc.accountId || '';
      for (const [id, value] of Object.entries(fields)) {
        const input = document.querySelector('#' + id);
        if (input) input.value = value;
      }
      AV.saveCalcState();
      AV.calcResult();
      AV.calcTargets();
      AV.renderCalcPortfolios();
      clearTimeout(AV._saveTimer);
      clearTimeout(AV._pushTimer);
      let saved = await AV.pushStateImmediate();
      if (!saved && AV.api.pushing) {
        await AV.waitForPushIdle(15000);
        clearTimeout(AV._saveTimer);
        clearTimeout(AV._pushTimer);
        saved = await AV.pushStateImmediate();
      }
      if (!saved) throw new Error('Nie zapisano przywróconego kalkulatora testowego: ' + (AV.api.lastError || 'push nie powiódł się'));
    }, calcSyncSnapshot);
  }
  log('kalkulator: linked saldo zapisuje się w stanie API', !!calcSyncChecks.persistedLinked, JSON.stringify(calcSyncChecks));
  log('kalkulator: manual override przeżywa zapis i reload', !!calcSyncChecks.persistedOverride && !!calcSyncChecks.restoredOverride, JSON.stringify(calcSyncChecks));
  log('kalkulator: linked saldo aktualizuje się po edycji portfela', !!calcSyncChecks.linked, JSON.stringify(calcSyncChecks));
  log('kalkulator: ręczne saldo zachowuje override', !!calcSyncChecks.override, JSON.stringify(calcSyncChecks));
  log('kalkulator: zero nie używa kapitału startowego', !!calcSyncChecks.zeroBalance, JSON.stringify(calcSyncChecks));
  log('kalkulator: brak salda pozostaje pusty bez kapitału startowego',
    !!calcSyncChecks.missingBalance, JSON.stringify(calcSyncChecks));
  log('kalkulator: legacy state bez flagi odtwarza zgodny link',
    !!calcSyncChecks.legacySeedSaved && !!calcSyncChecks.legacyRelinked,
    JSON.stringify(calcSyncChecks));

  // kalkulator: wybór R:R i własna wartość
  await page.click('#cDir [data-d="long"]');
  for (const presetValue of ['1.2', '1.5']) {
    await page.selectOption('#cRR', presetValue);
    await page.click('#cAuto');
    const presetRatio = await page.evaluate(() => {
      const en = AV.pnum(document.querySelector('#cEn').value);
      const sl = AV.pnum(document.querySelector('#cSl').value);
      const tp = AV.pnum(document.querySelector('#cTp').value);
      return {
        selected: document.querySelector('#cRR').value,
        en, sl, tp,
        ratio: Math.abs(tp - en) / Math.abs(en - sl),
        label: document.querySelector('#cAuto').textContent.trim()
      };
    });
    const expectedLabel = '1 : ' + presetValue.replace('.', ',');
    log('kalkulator: gotowe R:R ' + presetValue,
      presetRatio.selected === presetValue && presetRatio.sl > 0 && presetRatio.sl < presetRatio.en &&
        presetRatio.tp > presetRatio.en && Math.abs(presetRatio.ratio - Number(presetValue)) < 0.15 &&
        presetRatio.label.includes(expectedLabel),
      JSON.stringify(presetRatio));
  }
  await page.selectOption('#cRR', 'custom');
  await page.fill('#cRRCustom', '4');
  await page.waitForTimeout(500);
  const rrLabel = await page.locator('#cAuto').innerText();
  await page.click('#cAuto');
  const rrRatio = await page.evaluate(() => {
    const en = AV.pnum(document.querySelector('#cEn').value);
    const sl = AV.pnum(document.querySelector('#cSl').value);
    const tp = AV.pnum(document.querySelector('#cTp').value);
    return { en, sl, tp, ratio: Math.abs(tp - en) / Math.abs(en - sl) };
  });
  log('kalkulator: własne R:R 4 i ustawiony SL', /1 : 4/.test(rrLabel) && rrRatio.sl > 0 && rrRatio.sl < rrRatio.en && rrRatio.tp > rrRatio.en && Math.abs(rrRatio.ratio - 4) < 0.2, JSON.stringify({ label: rrLabel, ...rrRatio }));
  await page.selectOption('#cRR', '3');

  // kalkulator: cena wejścia nie jest nadpisywana przez live ani przez auto SL/TP
  await page.fill('#cEn', '123.45');
  await page.evaluate(() => AV.setPrice());
  const entryAfterLive = await page.inputValue('#cEn');
  await page.click('#cAuto');
  const entryAfterAuto = await page.inputValue('#cEn');
  log('kalkulator: cena wejścia pozostaje ręczna', entryAfterLive === '123.45' && entryAfterAuto === '123.45', JSON.stringify({ entryAfterLive, entryAfterAuto }));

  // kalkulator: brak notowań nie blokuje auto SL/TP przy wpisanej cenie wejścia
  const savedQuotes = await page.evaluate(() => {
    const quotes = AV.instrumentQuotes;
    AV.instrumentQuotes = {};
    return quotes;
  });
  await page.click('#cAuto');
  const noQuoteAuto = await page.evaluate(() => {
    const en = AV.pnum(document.querySelector('#cEn').value);
    const sl = AV.pnum(document.querySelector('#cSl').value);
    const tp = AV.pnum(document.querySelector('#cTp').value);
    return {
      en, sl, tp,
      ratio: Math.abs(tp - en) / Math.abs(en - sl),
      toast: document.querySelector('#toast')?.textContent || ''
    };
  });
  await page.evaluate(async (quotes) => {
    AV.instrumentQuotes = quotes;
    if (!Object.keys(quotes).length) await AV.loadInstrumentQuotes();
    AV.setPrice();
  }, savedQuotes);
  log('kalkulator: bez notowań auto SL/TP liczy od wpisanej ceny wejścia',
    noQuoteAuto.en === 123.45 && noQuoteAuto.sl > 0 && noQuoteAuto.sl < noQuoteAuto.en && noQuoteAuto.tp > noQuoteAuto.en &&
      Math.abs(noQuoteAuto.ratio - 3) < 0.2 && /Brak notowań/.test(noQuoteAuto.toast),
    JSON.stringify(noQuoteAuto));

  // kalkulator: tryb odwrotny — kwota wejścia pod ryzyko
  await page.fill('#cSl', '120');
  await page.click('#cSize');
  const sizeSuggestion = await page.evaluate(() => ({
    label: document.querySelector('#rMainL')?.textContent || '',
    value: document.querySelector('#rMain')?.textContent || '',
    hint: document.querySelector('#rMainH')?.textContent || ''
  }));
  log('kalkulator: propozycja wielkości pozycji', sizeSuggestion.label.includes('Proponowana wielkość pozycji') && /^\d/.test(sizeSuggestion.value) && sizeSuggestion.hint.includes('ryzyko'), JSON.stringify(sizeSuggestion));

  // kalkulator: sizing ma niezależnie sprawdzalny wynik liczbowy
  const sizeOracleSnapshot = await page.evaluate(() => ({
    calc: { ...AV.calc },
    instrument: document.querySelector('#cInst')?.value ?? '',
    fields: Object.fromEntries(['cBal', 'cLev', 'cRisk', 'cEn', 'cSl', 'cTp', 'cRRCustom']
      .map((id) => [id, document.querySelector('#' + id)?.value ?? '']))
  }));
  let exactSize = null;
  try {
    await page.click('#calcMode [data-m="crypto"]');
    await page.fill('#cBal', '10000');
    await page.fill('#cRisk', '1');
    await page.fill('#cEn', '100');
    await page.fill('#cSl', '95');
    await page.click('#cSize');
    exactSize = await page.evaluate(() => ({
      value: AV.pnum(document.querySelector('#rMain')?.textContent || ''),
      label: document.querySelector('#rMainL')?.textContent || '',
      linked: AV.calc.balanceLinked
    }));
  } finally {
    if (await page.evaluate((mode) => AV.calc.mode !== mode, sizeOracleSnapshot.calc.mode)) {
      await page.click(`#calcMode [data-m="${sizeOracleSnapshot.calc.mode}"]`);
    }
    await page.evaluate(({ calc, instrument, fields }) => {
      AV.calc = { ...calc };
      AV.fillInst(false);
      document.querySelector('#cInst').value = instrument;
      AV.setPrice();
      for (const [id, value] of Object.entries(fields)) {
        const input = document.querySelector('#' + id);
        if (input) input.value = value;
      }
      AV.saveCalcState();
      AV.calcResult();
      AV.calcTargets();
      AV.renderCalcPortfolios();
    }, sizeOracleSnapshot);
  }
  log('kalkulator: niezależny sizing 10 000 × 1% ÷ 5 = 20',
    exactSize?.value === 20 && exactSize.label.includes('Proponowana wielkość pozycji') && exactSize.linked === false,
    JSON.stringify(exactSize));

  // kalkulator: uśrednianie wejść i wiele TP
  await page.click('#addAvg');
  await page.click('#addAvg');
  const avgRows = page.locator('#avgRows .avg-row');
  await avgRows.nth(0).locator('.avg-price').fill('100');
  await avgRows.nth(0).locator('.avg-pct').fill('50');
  await avgRows.nth(1).locator('.avg-price').fill('120');
  await avgRows.nth(1).locator('.avg-pct').fill('50');
  const avgOut = await page.locator('#avgOut').innerText();
  await page.click('#useAvg');
  const avgEntry = await page.inputValue('#cEn');
  await page.click('#addTp');
  await page.click('#addTp');
  const tpRows = page.locator('#tpRows .tp-row');
  await tpRows.nth(0).locator('.tp-price').fill('120');
  await tpRows.nth(0).locator('.tp-pct').fill('50');
  await tpRows.nth(1).locator('.tp-price').fill('130');
  await tpRows.nth(1).locator('.tp-pct').fill('50');
  const tpOut = await page.locator('#tpOut').innerText();
  log('kalkulator: uśrednianie wejść', avgOut.includes('110,00') && /^110([,.]0+)?$/.test(avgEntry), JSON.stringify({ avgOut, avgEntry }));
  log('kalkulator: wiele TP i łączny zysk', tpOut.includes('Łączny zysk') && tpOut.includes('pokrycie 100,00%') && tpOut.includes('ważone R:R'), tpOut);

  // statystyki
  await page.click('.navg button[data-v="stat"]');
  const pnlRangeBeforeStatsChange = await page.locator('#pnlCalSeg button.on').getAttribute('data-pc');
  const st90 = await page.locator('#stResult').innerText();
  await page.click('#statSeg [data-r="7"]');
  const st7 = await page.locator('#stResult').innerText();
  const pnlRangeAfterStatsChange = await page.locator('#pnlCalSeg button.on').getAttribute('data-pc');
  await page.click('#statSeg [data-r="90"]');
  log('statystyki: zakresy', st90 !== st7, st90 + ' → ' + st7);
  log('statystyki: zakres ogólny nie zmienia kalendarza PnL',
    pnlRangeBeforeStatsChange === pnlRangeAfterStatsChange,
    `${pnlRangeBeforeStatsChange} → ${pnlRangeAfterStatsChange}`);

  // statystyki: kalendarz PnL ma własny zakres i nawigację
  const pnl7 = await page.evaluate(() => {
    document.querySelector('#pnlCalSeg [data-pc="7"]').click();
    return { cells: document.querySelectorAll('#pnlCal i').length, label: document.querySelector('#pnlCalLabel').textContent };
  });
  const pnlMonth = await page.evaluate(() => {
    document.querySelector('#pnlCalSeg [data-pc="month"]').click();
    return { cells: document.querySelectorAll('#pnlCal i').length, label: document.querySelector('#pnlCalLabel').textContent };
  });
  const pnlPrev = await page.evaluate(() => {
    document.querySelector('#stat [data-pcnav="-1"]').click();
    return document.querySelector('#pnlCalLabel').textContent;
  });
  const statsRangeAfterPnlChange = await page.locator('#statSeg button.on').getAttribute('data-r');
  log('statystyki: kalendarz PnL zmienia okres', pnl7.cells !== pnlMonth.cells && pnl7.label !== pnlMonth.label && pnlPrev !== pnlMonth.label, `${pnl7.cells} (${pnl7.label}) → ${pnlMonth.cells} (${pnlMonth.label}) → ${pnlPrev}`);
  log('statystyki: kalendarz PnL nie zmienia zakresu ogólnego',
    statsRangeAfterPnlChange === '90',
    statsRangeAfterPnlChange || '');
  await page.evaluate(() => document.querySelector('#stat [data-pcnav="today"]').click());

  // Statystyki: niezależny oracle dla granic zakresów 7/30/90/all.
  const statsBoundary = await page.evaluate(() => {
    const day = (offset) => {
      const date = new Date();
      date.setHours(12, 0, 0, 0);
      date.setDate(date.getDate() + offset);
      return AV.dateKey(date);
    };
    const at = (offset) => day(offset) + 'T12:00:00';
    const previous = { state: AV.state, buildEvents: AV.buildEvents, statRange: AV.ui.statRange };
    const pnlCalendarRange = document.querySelector('#pnlCalSeg button.on')?.dataset.pc || '';
    const events = [[-6, 10], [-7, 20], [-29, -5], [-30, 7], [-89, 3], [-90, 11]];
    const fixture = {
      ...AV.state,
      accounts: [{ id: 'stats-boundary', name: 'Stats boundary', include: true, start: 1000, balance: 1000, currency: 'USDT' }],
      trades: events.map(([offset, result], index) => ({
        id: 'stats-boundary-' + index,
        date: at(offset),
        account: 'Stats boundary',
        accountId: 'stats-boundary',
        result: null,
        partials: [{ at: at(offset), result }],
        pair: 'BTC/USDT',
        entry: 100,
        sl: 90,
        size: 1
      }))
    };
    const values = {};
    let calendarAfter = '';
    try {
      AV.state = fixture;
      for (const range of ['7', '30', '90', 'all']) {
        document.querySelector(`#statSeg [data-r="${range}"]`).click();
        values[range] = AV.pnum(document.querySelector('#stResult')?.textContent || '');
      }
      calendarAfter = document.querySelector('#pnlCalSeg button.on')?.dataset.pc || '';
    } finally {
      AV.state = previous.state;
      AV.buildEvents = previous.buildEvents;
      AV.ui.statRange = previous.statRange;
      AV.renderStats();
      if (AV.renderPnlCal) AV.renderPnlCal();
    }
    return { values, calendarBefore: pnlCalendarRange, calendarAfter };
  });
  log('statystyki: niezależny oracle dla granic 7/30/90/all',
    statsBoundary.values['7'] === 10 && statsBoundary.values['30'] === 25 &&
      statsBoundary.values['90'] === 35 && statsBoundary.values.all === 46,
    JSON.stringify(statsBoundary));
  log('statystyki: zakresy nie zmieniają kalendarza PnL',
    statsBoundary.calendarBefore === statsBoundary.calendarAfter,
    JSON.stringify({ before: statsBoundary.calendarBefore, after: statsBoundary.calendarAfter }));

  // Daily Risk Used: brak ręcznego salda jest pusty; dodatnie saldo daje jawny procent.
  const dailyRiskFixture = await page.evaluate(() => {
    const previous = AV.state;
    const fixture = {
      ...previous,
      plans: {},
      flows: [],
      accounts: [{ id: 'risk-boundary', name: 'Risk boundary', include: true, start: 5000, balance: 0, currency: 'USDT' }],
      trades: [{
        id: 'risk-boundary-open',
        account: 'Risk boundary',
        accountId: 'risk-boundary',
        date: AV.dateKey(new Date()) + 'T12:00:00',
        result: null,
        entry: 100,
        sl: 90,
        size: 2,
        r: null
      }]
    };
    try {
      AV.state = fixture;
      AV.renderDashboard();
      const zeroBalance = {
        risk: document.querySelector('#dayRisk')?.textContent || '',
        bar: document.querySelector('#riskBar')?.style.width || '',
        riskValue: AV.pnum(document.querySelector('#dayRisk')?.textContent || ''),
        equity: AV.calculatedEquity(AV.state)
      };
      fixture.accounts[0].balance = 1000;
      AV.renderDashboard();
      const funded = {
        risk: document.querySelector('#dayRisk')?.textContent || '',
        bar: document.querySelector('#riskBar')?.style.width || '',
        riskValue: AV.pnum(document.querySelector('#dayRisk')?.textContent || ''),
        equity: AV.calculatedEquity(AV.state)
      };
      return { zeroBalance, funded };
    } finally {
      AV.state = previous;
      AV.renderDashboard();
    }
  });
  log('daily risk: puste saldo nie używa fallbacku do 1 ani kapitału startowego',
    dailyRiskFixture.zeroBalance.risk === '' && dailyRiskFixture.zeroBalance.bar === '0%' &&
    dailyRiskFixture.zeroBalance.equity === 5000,
    JSON.stringify(dailyRiskFixture.zeroBalance));
  log('daily risk: procent liczony od ręcznego salda',
    dailyRiskFixture.funded.riskValue === 2 && dailyRiskFixture.funded.bar !== '0%' &&
    dailyRiskFixture.funded.equity === 5000,
    JSON.stringify(dailyRiskFixture.funded));

  // Analytics follow each realized close/partial event, not the trade's entry date.
  const realizedAnalytics = await page.evaluate(() => {
    const day = (offset) => {
      const date = new Date();
      date.setHours(12, 0, 0, 0);
      date.setDate(date.getDate() + offset);
      return AV.dateKey(date);
    };
    const at = (key) => key + 'T12:00:00';
    const oldDay = day(-20), macroDay = day(-1), today = day(0);
    const previous = { state: AV.state, buildEvents: AV.buildEvents };
    const fixture = {
      ...AV.state,
      accounts: [{ name: 'Analytics fixture', include: true, start: 10000, balance: 10000 }],
      trades: [
        {
          id: 'ui-realized-open', date: at(oldDay), account: 'Analytics fixture', result: null,
          partials: [{ at: at(macroDay), result: 20 }], grade: 'A', emotion: 'FOMO',
          pair: 'BTC/USDT', checklist: 7, checkTotal: 7, errors: [], r: 1
        },
        {
          id: 'ui-realized-legacy', date: at(oldDay), account: 'Analytics fixture', result: -5,
          closedAt: at(macroDay), partials: [{ result: 5 }], grade: 'B', emotion: 'Spokój',
          pair: 'ETH/USDT', checklist: 7, checkTotal: 7, errors: [], r: -1
        }
      ]
    };
    try {
      AV.state = fixture;
      AV.buildEvents = () => [{ date: at(macroDay), imp: 3, name: 'Fixture macro' }];
      const legacyEvents = AV.tradeRealizedEvents(fixture.trades[1]);
      const weekly = AV.rangeStats(fixture, 8);
      AV.renderWeekly();
      AV.renderMacroStats();
      const mentor = AV.mentorData(fixture);
      const challenge = AV.prop.compute({
        id: 'ui-realized-prop', name: 'Realized events', account: 'Analytics fixture',
        accountSize: 10000, startBalance: 10000, startDate: day(-2), endDate: day(1),
        targetPct: 1000, dailyLossPct: 5, maxLossPct: 10, minDays: 1
      }, fixture.trades, new Date(at(today)), ['Analytics fixture']);
      return {
        oldDay,
        macroDay,
        legacyPartialDay: legacyEvents.find((event) => event.type === 'partial')?.dateKey,
        weekly: {
          n: weekly.n, net: weekly.net
        },
        macro: {
          net: document.querySelector('#macroStats')?.textContent || '',
          expectedNet: AV.signed(10, 2, ''),
          hint: document.querySelector('#macroStatsHint')?.textContent || '',
          mentorNet: mentor.macroWynik,
          mentorExpectedNet: AV.money(10, 2, ''),
          mentorN: mentor.macroN
        },
        prop: {
          balance: challenge.balance,
          tradingDays: challenge.tradingDays,
          dailyRows: challenge.dailyRows,
          curveDays: challenge.curve.slice(1).map((point) => AV.prop.dateKey(point.date))
        }
      };
    } finally {
      AV.state = previous.state;
      AV.buildEvents = previous.buildEvents;
      AV.renderWeekly();
      AV.renderMacroStats();
    }
  });
  log('realizacje: weekly, korelacja makro, mentor i prop używają dat/wyników partial/close',
    realizedAnalytics.legacyPartialDay === realizedAnalytics.oldDay &&
      realizedAnalytics.weekly.n === 2 && realizedAnalytics.weekly.net === 10 &&
      realizedAnalytics.macro.net.includes(realizedAnalytics.macro.expectedNet) &&
      realizedAnalytics.macro.mentorNet === realizedAnalytics.macro.mentorExpectedNet &&
      realizedAnalytics.macro.mentorN === 2 &&
      realizedAnalytics.prop.balance === 10010 && realizedAnalytics.prop.tradingDays === 1 &&
      realizedAnalytics.prop.dailyRows.length === 1 &&
      realizedAnalytics.prop.dailyRows[0].date === realizedAnalytics.macroDay &&
      realizedAnalytics.prop.dailyRows[0].pnl === 10 &&
      realizedAnalytics.prop.dailyRows[0].n === 2 &&
      realizedAnalytics.prop.curveDays.every((key) => key === realizedAnalytics.macroDay),
    JSON.stringify(realizedAnalytics));

  // prop challenge: szablony, create, walidacja, XSS, alert, archiwum, reload, delete
  const dayKeyLocal = (d) => d.getFullYear() + '-' + String(d.getMonth() + 1).padStart(2, '0') + '-' + String(d.getDate()).padStart(2, '0');
  const dStart = new Date(); dStart.setDate(dStart.getDate() - 20);
  const dEnd = new Date(); dEnd.setDate(dEnd.getDate() + 10);
  await page.click('.navg button[data-v="prop"]');
  assert.equal(await page.locator('.view.on').getAttribute('id'), 'prop');
  await page.click('#prop .head [data-prop-templates]');
  await page.waitForSelector('#gModal.on');
  const templateCount = await page.locator('#gModal [data-prop-template]').count();
  log('prop: katalog szablonów', templateCount >= 8, templateCount + ' szablonów');
  await page.evaluate(() => AV.closeModal());

  await page.click('#prop .head [data-prop-new]');
  await page.waitForSelector('#peSave');
  await page.selectOption('#peTemplate', 'ftmo-2step');
  await page.fill('#peName', 'E2E Prop 10K');
  await page.selectOption('#peAccount', 'WEEX');
  await page.fill('#peSize', '10000');
  await page.fill('#peStartBalance', '10000');
  await page.fill('#peTarget', '10');
  await page.fill('#peDaily', '5');
  await page.fill('#peMax', '10');
  await page.fill('#peStart', dayKeyLocal(dStart));
  await page.fill('#peEnd', dayKeyLocal(dEnd));
  await page.click('#peSave');
  await page.waitForTimeout(350);
  const createdProp = await page.evaluate(() => AV.state.prop.challenges.find((c) => c.name === 'E2E Prop 10K'));
  assert.ok(createdProp, 'challenge nie zapisany');
  assert.equal(createdProp.account, 'WEEX');
  assert.equal(createdProp.targetPct, 10);
  const kpiCount = await page.locator('#propKpis .card').count();
  const propText = await page.locator('#prop').innerText();
  log('prop: nowy challenge + 4 KPI', kpiCount === 4 && !propText.includes('WKRÓTCE'), kpiCount + ' KPI');

  // walidacja: pusta nazwa nie zapisuje
  await page.click('[data-prop-act="edit"]');
  await page.waitForSelector('#peSave');
  await page.fill('#peName', '');
  await page.click('#peSave');
  const validationVisible = await page.locator('#peError').isVisible();
  assert.ok(validationVisible, 'brak komunikatu walidacji');
  await page.fill('#peName', 'E2E Prop Edited');
  await page.click('#peSave');
  await page.waitForTimeout(300);
  log('prop: walidacja formularza', validationVisible, 'pusta nazwa zablokowana');

  // XSS w nazwie: literal w stanie, zero wykonania
  await page.click('[data-prop-act="edit"]');
  await page.fill('#peName', '<img src=x onerror="window.__xss=1">');
  await page.click('#peSave');
  await page.waitForTimeout(250);
  const xssState = await page.evaluate(() => ({
    literal: AV.state.prop.challenges.some((c) => c.name === '<img src=x onerror="window.__xss=1">'),
    fired: window.__xss === 1,
    injected: document.querySelectorAll('#prop img[src="x"]').length
  }));
  assert.ok(xssState.literal && !xssState.fired && xssState.injected === 0);
  await page.click('[data-prop-act="edit"]');
  await page.fill('#peName', 'E2E Prop Edited');
  await page.click('#peSave');
  await page.waitForTimeout(250);
  log('prop: XSS w nazwie', true, 'escaped');

  // alarm: tymczasowa strata ponad dzienny limit + banner na pulpicie
  await page.evaluate(() => {
    const c = AV.state.prop.challenges.find((x) => x.name === 'E2E Prop Edited');
    c.dailyLossPct = 0.01;
    AV.state.trades.push({ id: 'e2e_prop_tmp', date: new Date().toISOString(), result: -100, r: -1, account: 'WEEX', pair: 'E2E/USDT' });
    AV.propSetSelected(c.id);
    AV.renderProp();
    AV.renderPropDashboard();
  });
  await page.waitForTimeout(120);
  const alarmText = await page.locator('#propAlerts').innerText();
  const dashState = await page.evaluate(() => ({
    display: document.querySelector('#propDash')?.style.display,
    title: document.querySelector('#propDashTitle')?.textContent,
    desc: document.querySelector('#propDashDesc')?.textContent
  }));
  assert.ok(/dzienny limit/i.test(alarmText), 'brak alarmu dziennego limitu');
  assert.notEqual(dashState.display, 'none', 'banner prop nie został pokazany');
  log('prop: alarm limitu + pulpit', true, dashState.title + ' / ' + dashState.desc);
  await page.evaluate(() => {
    AV.state.trades = AV.state.trades.filter((t) => t.id !== 'e2e_prop_tmp');
    const c = AV.state.prop.challenges.find((x) => x.name === 'E2E Prop Edited');
    c.dailyLossPct = 5;
    AV.renderProp();
    AV.renderPropDashboard();
    AV.saveNow();
  });

  // archiwum: ukrycie, podgląd, przywrócenie
  await page.click('[data-prop-act="archive"]');
  await page.waitForTimeout(150);
  const archived = await page.evaluate(() => AV.state.prop.challenges.find((c) => c.name === 'E2E Prop Edited')?.archived);
  assert.equal(archived, true);
  await page.waitForTimeout(400);
  await page.locator('#propArchToggle').scrollIntoViewIfNeeded();
  await page.click('#propArchToggle');
  await page.waitForTimeout(150);
  const archivedOption = await page.locator('#propSelect option').allTextContents();
  assert.ok(archivedOption.some((t) => t.includes('E2E Prop Edited') && t.includes('archiwum')));
  await page.selectOption('#propSelect', { label: 'E2E Prop Edited · archiwum' });
  await page.click('[data-prop-act="archive"]');
  await page.waitForTimeout(120);
  const restored = await page.evaluate(() => AV.state.prop.challenges.find((c) => c.name === 'E2E Prop Edited')?.archived);
  assert.equal(restored, false);
  await page.waitForTimeout(200);
  await page.locator('#propArchToggle').scrollIntoViewIfNeeded();
  await page.click('#propArchToggle');
  log('prop: archiwum + przywrócenie', true);

  // empty state po zarchiwizowaniu wszystkiego (i powrót)
  await page.evaluate(async () => {
    clearTimeout(AV._saveTimer);
    clearTimeout(AV._pushTimer);
    if (!(await AV.waitForPushIdle(15000))) {
      throw new Error('Poprzedni zapis challenge nie zakończył się przed testem empty state.');
    }
    clearTimeout(AV._saveTimer);
    clearTimeout(AV._pushTimer);
    if (!(await AV.pushStateImmediate())) {
      throw new Error('Nie udało się zapisać przywróconego challenge przed testem empty state.');
    }
  });
  const archivedBefore = await page.evaluate(() => AV.state.prop.challenges.map((c) => c.archived));
  await page.evaluate(() => {
    AV.state.prop.challenges.forEach((c) => { c.archived = true; });
    AV._propShowArchived = false;
    AV.renderProp();
  });
  const emptyVisible = await page.locator('#propEmpty').isVisible();
  assert.ok(emptyVisible, 'brak empty state');
  const archiveOnEmpty = await page.locator('#propArchToggle').isVisible();
  assert.ok(archiveOnEmpty, 'brak dostępu do archiwum w empty state');
  await page.click('#propArchToggle');
  await page.waitForTimeout(100);
  const archivedView = await page.locator('#propBody').isVisible();
  assert.ok(archivedView, 'archiwum nie otwiera się z empty state');
  await page.evaluate((before) => {
    AV.state.prop.challenges.forEach((c, i) => { c.archived = before[i]; });
    AV._propShowArchived = false;
    AV.renderProp();
  }, archivedBefore);
  log('prop: empty state + archiwum', emptyVisible && archiveOnEmpty && archivedView);

  // trwałość: zapis do MySQL i reload
  await page.waitForTimeout(900);
  await page.reload({ waitUntil: 'load' });
  await page.waitForFunction(() => window.AV && AV.ready);
  await page.waitForFunction(() => window.AV?.api?.authenticated);
  const persisted = await page.evaluate(() => AV.state.prop.challenges.some((c) => c.name === 'E2E Prop Edited' && !c.archived));
  assert.ok(persisted, 'challenge nie przeżył reloadu');
  log('prop: przeżył reload (MySQL)', persisted);

  // usunięcie challenge'u przez UI
  await page.click('.navg button[data-v="prop"]');
  await page.selectOption('#propSelect', { label: 'E2E Prop Edited' });
  await page.click('[data-prop-act="delete"]');
  await page.waitForSelector('#gModal.on');
  await page.click('#gConfirmOk');
  await page.waitForTimeout(200);
  const deleted = await page.evaluate(() => !AV.state.prop.challenges.some((c) => c.name === 'E2E Prop Edited'));
  assert.ok(deleted, 'challenge nie usunięty');
  log('prop: usuwanie challenge', deleted);

  // mentor: karta MCP nadal dostępna po zapisach
  await page.click('.navg button[data-v="mentor"]');
  await page.waitForSelector('.mcp-card');
  assert.equal((await page.locator('#mcpUrl').innerText()).trim(), 'https://mcp.alphavault.pl/mcp');
  assert.equal(await page.locator('#msgs').count(), 0);
  log('mentor: karta MCP po zapisach', true);

  // krok mentora prowadzi do planu dnia
  await page.evaluate(() => { AV.renderDashMentor({ closed: [] }); AV.showView('pulpit'); });
  await page.click('#dashMentor .step');
  const planFromStep = await page.evaluate(() => ({ on: document.querySelector('#plan').classList.contains('on'), hash: location.hash }));
  log('mentor: krok plan dnia → zakładka', planFromStep.on && planFromStep.hash === '#/plan', JSON.stringify(planFromStep));

  // pulpit: podgląd salda portfela i skrót do ustawień balansu
  await page.evaluate(() => AV.showView('pulpit'));
  await page.evaluate(() => { document.querySelector('#dashBal').open = false; });
  const dashBalClosed = await page.locator('#dashBal').evaluate((el) => !el.open);
  await page.click('#dashBal summary');
  const dashAccounts = await page.evaluate(() => ({
    open: document.querySelector('#dashBal').open,
    rows: document.querySelectorAll('#dashAccountList .dash-account').length,
    expected: AV.state.accounts.length,
    view: AV.currentView
  }));
  log('pulpit: rozwijany podgląd kont', dashBalClosed && dashAccounts.open && dashAccounts.rows > 0 && dashAccounts.rows === dashAccounts.expected && dashAccounts.view === 'pulpit', JSON.stringify(dashAccounts));
  const dashBal = await page.evaluate(() => ({
    val: (document.querySelector('#dashBalVal')?.textContent || '').replace(/\s+/g, ' ').trim(),
    sub: document.querySelector('#dashBalSub')?.textContent || ''
  }));
  log('pulpit: podgląd salda portfela', dashBal.val.length > 0 && dashBal.sub.includes('główne'), JSON.stringify(dashBal));
  const emptyBalanceGrowth = await page.evaluate(() => {
    const account = AV.state.accounts.find((item) => item.include);
    const beforeBalance = account?.balance;
    const beforeStart = account?.start;
    if (account) account.balance = '';
    AV.renderDashBalance();
    const row = Array.from(document.querySelectorAll('#dashAccountList .dash-account'))
      .find((item) => item.querySelector('b')?.textContent.trim() === account?.name);
    const result = {
      balance: row?.querySelector('.dash-account-values b')?.textContent.trim() || '',
      details: row?.querySelector('.dash-account-values small')?.textContent || '',
      total: document.querySelector('#dashBalVal')?.textContent.trim() || '',
      summary: document.querySelector('#dashBalSub')?.textContent || ''
    };
    if (account) {
      account.balance = beforeBalance;
      account.start = '';
      AV.renderDashBalance();
      result.missingStartSummary = document.querySelector('#dashBalSub')?.textContent || '';
      account.start = beforeStart;
    }
    AV.renderDashBalance();
    return result;
  });
  log('pulpit: puste saldo nie pokazuje fałszywego −100%',
    emptyBalanceGrowth.balance === '' && !emptyBalanceGrowth.details.includes('100%') &&
      emptyBalanceGrowth.total === '' && !emptyBalanceGrowth.summary.includes('od startu') &&
      !(emptyBalanceGrowth.missingStartSummary || '').includes('od startu'),
    JSON.stringify(emptyBalanceGrowth));

  await page.click('#dashBal [data-go="ust"]');
  const balGo = await page.evaluate(() => ({ view: AV.currentView, hash: location.hash }));
  log('pulpit: saldo prowadzi do Konto i zasady', balGo.view === 'ust' && balGo.hash === '#/konto', JSON.stringify(balGo));
  const startCapitalHeader = ((await page.locator('#ust .accounts-table th.acc-start').textContent()) || '').trim();
  log('konto: nagłówek Kapitał startowy', startCapitalHeader === 'Kapitał startowy', startCapitalHeader);

  const balEdit = await page.evaluate(async () => {
    const input = document.querySelector('[data-acc-balance="acc1"]');
    if (!input) return { ok: false };
    input.value = '2000';
    input.dispatchEvent(new Event('change', { bubbles: true }));
    await new Promise((resolve) => setTimeout(resolve, 300));
    return { value: AV.state.accounts.find((a) => a.id === 'acc1').balance, total: AV.totalCapital(AV.state) };
  });
  log('konto: edycja salda zapisuje portfel', balEdit.value === 2000 && balEdit.total >= 2000, JSON.stringify(balEdit));

  // konto: duplikat nazwy, tworzenie, wpłata i usuwanie przez UI
  const accountsBefore = await page.evaluate(() => ({
    count: AV.state.accounts.length,
    name: AV.state.accounts[0]?.name || ''
  }));
  await page.click('#addAcc');
  await page.fill('#accName', '  ' + accountsBefore.name.toLowerCase() + '  ');
  await page.fill('#accStart', '500');
  await page.click('#saveAcc');
  await page.waitForTimeout(250);
  const duplicateAccount = await page.evaluate((count) => ({
    count: AV.state.accounts.length,
    open: getComputedStyle(document.querySelector('#accForm')).display !== 'none',
    toast: document.querySelector('#toast')?.textContent || ''
  }), accountsBefore.count);
  log('konto: duplikat nazwy jest odrzucany niezależnie od wielkości liter',
    duplicateAccount.count === accountsBefore.count && duplicateAccount.open && duplicateAccount.toast.includes('już istnieje'),
    JSON.stringify(duplicateAccount));

  const newAccountName = 'E2E Konto ' + Date.now();
  await page.fill('#accName', newAccountName);
  await page.fill('#accStart', '1000');
  await page.click('#saveAcc');
  await page.waitForFunction((name) => {
    const account = AV.state.accounts.find((row) => row.name === name);
    return !!account && (document.querySelector('#accBody')?.innerText || '').includes(name);
  }, newAccountName, { timeout: 10000 });
  const createdAccount = await page.evaluate((name) => {
    const account = AV.state.accounts.find((row) => row.name === name);
    return {
      id: account?.id, balance: Number(account?.balance), start: Number(account?.start),
      count: AV.state.accounts.length, row: (document.querySelector('#accBody')?.innerText || '').includes(name)
    };
  }, newAccountName);
  log('konto: formularz tworzy konto z saldem startowym',
    createdAccount.count === accountsBefore.count + 1 && createdAccount.balance === 1000 && createdAccount.start === 1000 && createdAccount.row,
    JSON.stringify(createdAccount));

  // Correcting broker metadata does not require deleting the account.
  await page.selectOption(`[data-acc-exchange="${createdAccount.id}"]`, 'BingX');
  await page.waitForFunction(async (id) => {
    const response = await fetch('/api/state', { cache: 'no-store' });
    if (!response.ok) return false;
    const data = await response.json();
    return (data.state?.accounts || []).some(row => row.id === id && row.exchange === 'BingX');
  }, createdAccount.id, { timeout: 15000 });
  await page.selectOption(`[data-acc-exchange="${createdAccount.id}"]`, 'Inne');
  await page.waitForFunction(async (id) => {
    const response = await fetch('/api/state', { cache: 'no-store' });
    if (!response.ok) return false;
    const data = await response.json();
    return (data.state?.accounts || []).some(row => row.id === id && row.exchange === 'Inne');
  }, createdAccount.id, { timeout: 15000 });
  log('konto: zmiana i odpięcie etykiety giełdy zapisane w API', true);

  await page.click('#addFlow');
  await page.waitForSelector('#flAcc', { timeout: 10000 });
  await page.selectOption('#flAcc', newAccountName);
  await page.fill('#flAmount', '250');
  await page.fill('#flFiat', '1000');
  await page.click('#flSave');
  await page.waitForFunction((name) => Number(AV.state.accounts.find((row) => row.name === name)?.balance) === 1250, newAccountName, { timeout: 10000 });
  const flowCreated = await page.evaluate((name) => {
    const account = AV.state.accounts.find((row) => row.name === name);
    const flow = AV.state.flows.find((row) => row.account === name);
    return {
      id: flow?.id, balance: Number(account?.balance), amount: Number(flow?.amount),
      type: flow?.type, row: (document.querySelector('#flowBody')?.innerText || '').includes('250')
    };
  }, newAccountName);
  log('konto: wpłata przez UI zwiększa saldo i trafia do historii',
    flowCreated.balance === 1250 && flowCreated.amount === 250 && flowCreated.type === 'Wpłata' && flowCreated.row,
    JSON.stringify(flowCreated));
  await page.waitForFunction(async (name) => {
    const response = await fetch('/api/state', { cache: 'no-store' });
    if (!response.ok) return false;
    const data = await response.json();
    const account = (data.state?.accounts || []).find((row) => row.name === name);
    return Number(account?.balance) === 1250 && (data.state?.flows || []).some((row) => row.account === name && Number(row.amount) === 250);
  }, newAccountName, { timeout: 15000 });

  await page.evaluate((id) => document.querySelector(`[data-flow-del="${id}"]`)?.click(), flowCreated.id);
  await page.waitForSelector('#gModal.on', { timeout: 10000 });
  await page.click('#gConfirmOk');
  await page.waitForFunction((name) => {
    const account = AV.state.accounts.find((row) => row.name === name);
    return Number(account?.balance) === 1000 && !AV.state.flows.some((row) => row.account === name);
  }, newAccountName, { timeout: 10000 });
  // Exercise the previously forbidden primary-account deletion on a synthetic fixture.
  await page.evaluate((id) => {
    AV.state.accounts.forEach(row => { row.primary = row.id === id; });
    AV.renderAccounts(); AV.saveNow();
  }, createdAccount.id);
  await page.waitForFunction(async (id) => {
    const response = await fetch('/api/state', { cache: 'no-store' });
    if (!response.ok) return false;
    const data = await response.json();
    return (data.state?.accounts || []).some(row => row.id === id && row.primary);
  }, createdAccount.id, { timeout: 15000 });
  await page.evaluate((id) => document.querySelector(`[data-acc-del="${id}"]`)?.click(), createdAccount.id);
  await page.waitForSelector('#gModal.on', { timeout: 10000 });
  await page.click('#gConfirmOk');
  await page.waitForFunction((id) => !AV.state.accounts.some((row) => row.id === id), createdAccount.id, { timeout: 10000 });
  await page.waitForFunction(async (id) => {
    const response = await fetch('/api/state', { cache: 'no-store' });
    if (!response.ok) return false;
    const data = await response.json();
    const accounts = data.state?.accounts || [];
    return !accounts.some((row) => row.id === id) && accounts.filter(row => row.primary).length === 1;
  }, createdAccount.id, { timeout: 15000 });
  const accountCleanup = await page.evaluate(({ count, id, name }) => ({
    count: AV.state.accounts.length,
    row: (document.querySelector('#accBody')?.innerText || '').includes(name),
    account: AV.state.accounts.some((row) => row.id === id),
    flow: AV.state.flows.some((row) => row.account === name)
  }), { count: accountsBefore.count, id: createdAccount.id, name: newAccountName });
  log('konto: usunięcie wpłaty i konta przywraca stan i czyści UI',
    accountCleanup.count === accountsBefore.count && !accountCleanup.row && !accountCleanup.account && !accountCleanup.flow,
    JSON.stringify(accountCleanup));

  // akademia
  const academyUiFixture = await page.evaluate(() => {
    const saved = { me: AV.api.me, plan: AV.state.subscription.plan, isDemo: AV.state.user.isDemo };
    AV.api.me = {
      ...(saved.me || {}),
      isDemo: false,
      subscription: {
        ...(saved.me?.subscription || {}),
        plan: 'full',
        accessUntil: null,
        hasAcademyAccess: true
      }
    };
    AV.state.subscription.plan = 'full';
    AV.state.user.isDemo = false;
    AV.renderAcademy();
    return saved;
  });
  await page.click('.navg button[data-v="akad"]');
  const liveJoinState = await page.evaluate(() => ({
    href: document.querySelector('#liveJoin')?.getAttribute('href') || '',
    hidden: getComputedStyle(document.querySelector('#liveJoin')).display === 'none',
    note: document.querySelector('#liveJoinNote')?.textContent || ''
  }));
  log('akademia: „Dołącz” jest dostępny przez cały czas', !liveJoinState.hidden && !!liveJoinState.href && !/15 minut przed startem/.test(liveJoinState.note), JSON.stringify(liveJoinState).slice(0, 180));

  academyMaterialItems = [{
    channelId: '1186973732925874217',
    sourceMessageId: '123456789012345678',
    category: 'Nagrania',
    title: 'E2E nagranie z Discorda',
    description: 'Link dodany do wiadomości',
    authorName: 'Marcin',
    publishedAt: '2026-12-01T10:00:00Z',
    materialType: 'video',
    discordUrl: 'https://discord.com/channels/123456789012345678/1186973732925874217/123456789012345678'
  }];
  const materialLoaded = await page.evaluate(async () => {
    const meBefore = AV.api.me;
    const planBefore = AV.state.subscription.plan;
    AV.api.me = Object.assign({}, AV.api.me || {}, {
      isDemo: false,
      subscription: { ...(AV.api.me?.subscription || {}), hasAcademyAccess: true }
    });
    AV.state.subscription.plan = 'full';
    const ok = await AV.loadAcademyMaterials();
    AV.api.me = meBefore;
    AV.state.subscription.plan = planBefore;
    return ok;
  });
  const materialView = await page.evaluate(() => ({
    count: document.querySelectorAll('#recList .rec').length,
    text: document.querySelector('#recList')?.textContent || '',
    id: document.querySelector('#recList .rec')?.getAttribute('data-recording') || ''
  }));
  await page.click('#recList .rec');
  const materialModal = await page.evaluate(() => ({
    link: document.querySelector('.modal.on a[href*="discord.com"]')?.getAttribute('href') || ''
  }));
  await page.evaluate(() => AV.closeModal());
  log('akademia: linki z wiadomości Discord trafiają do Ostatnich nagrań',
    materialLoaded && materialView.count === 1 && materialView.text.includes('E2E nagranie z Discorda')
      && materialView.id.startsWith('discord-') && /discord\.com\/channels\//.test(materialModal.link),
    JSON.stringify({ materialLoaded, materialView, materialModal }));

  const academyAccessLoss = await page.evaluate(async () => {
    const saved = {
      api: { ...AV.api },
      state: AV.state,
      stateUser: { ...AV.state.user },
      stateSubscription: { ...AV.state.subscription },
      currentUserId: AV.currentUserId,
      apiFetch: AV.apiFetch
    };
    let outcome;
    try {
      const academyUser = {
        ...(saved.api.me || {}),
        isDemo: false,
        subscription: {
          ...(saved.api.me?.subscription || {}),
          plan: 'full',
          roleVerified: true,
          accessUntil: null,
          hasAcademyAccess: true
        }
      };
      AV.api.authenticated = true;
      AV.api.serverAuthorized = true;
      AV.api.sessionAuthenticated = true;
      AV.api.me = academyUser;
      AV.state.user.isDemo = false;
      AV.state.subscription.plan = 'full';
      AV.api.academyMaterialsLoaded = true;
      AV.renderAcademy();
      const before = {
        academyAccess: AV.api.me.subscription.hasAcademyAccess === true,
        academyVisible: getComputedStyle(document.querySelector('#akFull')).display !== 'none',
        cachedItemCount: AV.api.academyMaterials?.items?.length || 0,
        staleMaterialVisible: document.querySelector('#recList')?.textContent.includes('E2E nagranie z Discorda') || false
      };
      const roleOnlyUser = {
        ...academyUser,
        subscription: {
          ...academyUser.subscription,
          plan: 'solo',
          hasAcademyAccess: false
        }
      };
      AV.apiFetch = async (url) => {
        if (url !== '/api/me') throw new Error('unexpected_test_request');
        return new Response(JSON.stringify({
          authenticated: true,
          roleCheckConfigured: true,
          demoAllowed: false,
          user: roleOnlyUser
        }), { status: 200, headers: { 'Content-Type': 'application/json' } });
      };
      const checkAccessResult = await AV.checkAccess();
      const academyVisibleBeforePlanChange = getComputedStyle(document.querySelector('#akFull')).display !== 'none';
      AV.setPlan(false, true);
      const after = {
        checkAccessResult,
        academyAccess: AV.api.me?.subscription?.hasAcademyAccess === true,
        panelAccess: AV.hasPanelAccess() === true,
        academyVisible: academyVisibleBeforePlanChange,
        academyGatedAfterPlanChange: getComputedStyle(document.querySelector('#akFull')).display === 'none',
        upsellVisible: getComputedStyle(document.querySelector('#akUp')).display !== 'none',
        consultationShortcutVisible: getComputedStyle(document.querySelector('#consultOpen').closest('.strip')).display !== 'none',
        materialsCleared: AV.api.academyMaterials === null && AV.api.academyMaterialsLoaded === false,
        staleMaterialVisible: document.querySelector('#recList')?.textContent.includes('E2E nagranie z Discorda') || false
      };
      outcome = { before, after };
    } finally {
      AV.apiFetch = saved.apiFetch;
      Object.keys(AV.api).forEach((key) => delete AV.api[key]);
      Object.assign(AV.api, saved.api);
      AV.state = saved.state;
      AV.state.user = saved.stateUser;
      AV.state.subscription = saved.stateSubscription;
      AV.currentUserId = saved.currentUserId;
      AV.syncSessionExportLinks();
      AV.renderAcademy();
      outcome.restored = AV.apiFetch === saved.apiFetch
        && AV.currentUserId === saved.currentUserId
        && Object.keys(AV.api).length === Object.keys(saved.api).length
        && Object.keys(saved.api).every((key) => AV.api[key] === saved.api[key])
        && JSON.stringify(AV.state.user) === JSON.stringify(saved.stateUser)
        && JSON.stringify(AV.state.subscription) === JSON.stringify(saved.stateSubscription);
    }
    return outcome;
  });
  log(
    'utrata server hasAcademyAccess ukrywa Akademię, ale plan lokalny zachowuje akcje panelu',
    academyAccessLoss.before.academyAccess
      && academyAccessLoss.before.academyVisible
      && academyAccessLoss.before.cachedItemCount > 0
      && academyAccessLoss.before.staleMaterialVisible
      && academyAccessLoss.after.checkAccessResult
      && !academyAccessLoss.after.academyAccess
      && academyAccessLoss.after.panelAccess
      && !academyAccessLoss.after.academyVisible
      && academyAccessLoss.after.academyGatedAfterPlanChange
      && academyAccessLoss.after.upsellVisible
      && academyAccessLoss.after.consultationShortcutVisible
      && academyAccessLoss.after.materialsCleared
      && !academyAccessLoss.after.staleMaterialVisible
      && academyAccessLoss.restored,
    JSON.stringify(academyAccessLoss)
  );

  academyMaterialItems = [];
  await page.evaluate(() => { AV.api.academyMaterials = null; AV.renderAcademy(); });

  const recording = await page.evaluate(() => {
    const rec = AV.state.recordings[0];
    AV.openRecording(rec.id);
    const modal = document.querySelector('.modal.on');
    const out = {
      hasInput: !!modal?.querySelector('#recUrlInput'),
      fake: (modal?.innerText || '').includes('Odtwarzanie w wersji produkcyjnej')
    };
    AV.closeModal();
    return out;
  });
  log('nagrania: brak linku → pole na link, bez fałszywego playera', recording.hasInput && !recording.fake, JSON.stringify(recording));

  const academyRecordingsFixture = await page.evaluate(() => {
    const saved = {
      hadRecordings: Object.prototype.hasOwnProperty.call(AV.state, 'recordings'),
      recordings: Array.isArray(AV.state.recordings)
        ? AV.state.recordings.map((item) => ({ ...item }))
        : AV.state.recordings
    };
    AV.state.recordings = [
      { id: 'rec1', title: 'E2E local recording fixture', category: 'Poranna odprawa', meta: '', url: '' },
      { id: 'rec-e2e-other', title: 'E2E other category fixture', category: 'Warsztat', meta: '', url: '' }
    ];
    AV.renderAcademy();
    return saved;
  });
  await page.click('#recCats [data-rcat="Poranna odprawa"]');
  const recFiltered = await page.locator('#recList .rec').count();
  await page.click('#recList .rec');
  await page.fill('#recUrlInput', 'https://www.youtube.com/watch?v=dQw4w9WgXcQ');
  await page.click('#recUrlSave');
  await page.waitForTimeout(250);
  const recPlay = await page.evaluate(() => ({
    iframe: !!document.querySelector('.modal.on iframe'),
    url: (AV.state.recordings.find((r) => r.id === 'rec1') || {}).url || ''
  }));
  await page.evaluate(() => AV.closeModal());
  log('nagrania: kategorie i odtwarzanie z linku', recFiltered === 1 && recPlay.iframe && /youtube/.test(recPlay.url), `${recFiltered} w kategorii, iframe=${recPlay.iframe}`);
  await page.evaluate((saved) => {
    if (saved.hadRecordings) AV.state.recordings = saved.recordings;
    else delete AV.state.recordings;
    AV.saveNow();
    AV.renderAcademy();
  }, academyRecordingsFixture);

  const acadProgress = await page.evaluate(() => {
    const meta = AV.state.meta;
    const before = { done: (meta.courseDone || []).slice(), camp: (meta.bootcampDone || []).slice() };
    meta.courseDone = [0, 1, 2];
    meta.bootcampDone = [0, 1, 2, 3];
    AV.renderAcademy();
    const out = {
      course: document.querySelector('#courseTxt')?.textContent || '',
      courseBar: document.querySelector('#courseBar')?.style.width || '',
      bootcamp: document.querySelector('#bootcampTxt')?.textContent || '',
      bootcampBar: document.querySelector('#bootcampBar')?.style.width || ''
    };
    AV.openCourse();
    out.courseChecks = document.querySelectorAll('#gBody [data-course-mod]').length;
    out.courseChecked = document.querySelectorAll('#gBody [data-course-mod]:checked').length;
    AV.closeModal();
    AV.openBootcamp();
    out.bootcampChecks = document.querySelectorAll('#gBody [data-bootcamp-mod]').length;
    out.bootcampChecked = document.querySelectorAll('#gBody [data-bootcamp-mod]:checked').length;
    AV.closeModal();
    meta.courseDone = before.done;
    meta.bootcampDone = before.camp;
    AV.renderAcademy();
    return out;
  });
  log('akademia: postęp kursu liczony z ukończonych lekcji', acadProgress.course.includes('25%') && acadProgress.courseBar === '25%' && acadProgress.courseChecks === 12 && acadProgress.courseChecked === 3, JSON.stringify(acadProgress));
  log('akademia: licznik bootcampu i checklista modułów', acadProgress.bootcamp === 'moduł 4 z 6' && acadProgress.bootcampChecks === 6 && acadProgress.bootcampChecked === 4, JSON.stringify(acadProgress));

  const recurring = await page.evaluate(() => {
    const start = new Date(Date.now() - 2 * 864e5);
    start.setUTCHours(8, 0, 0, 0);
    const events = AV.expandAcadEvents([{
      id: 'e2e-rec', name: 'E2E cykliczny', startAt: start.toISOString(),
      recurrenceRule: { frequency: 3, interval: 1, count: 4 }
    }]);
    const duplicate = AV.expandAcadEvents([{
      id: 'e2e-rec', name: 'E2E cykliczny', startAt: events[1]?.startAt,
      recurrenceRule: { frequency: 3, interval: 1, count: 2 }
    }]);
    return {
      len: events.length,
      dates: Array.from(new Set(events.map((e) => e.localDate))).length,
      generated: events.filter((e) => e.recurring).length,
      deduped: duplicate.filter((e) => e.startAt === events[1]?.startAt).length
    };
  });
  log('akademia: cykliczne live generują kolejne dni bez duplikatów', recurring.len >= 3 && recurring.dates === recurring.len && recurring.generated >= 2 && recurring.deduped === 1, JSON.stringify(recurring));

  const acadSchedule = await page.evaluate(() => {
    document.querySelector('#acadSeg [data-s="month"]').click();
    const month = { cells: document.querySelectorAll('#acad .mcell').length, range: document.querySelector('#acadRange').textContent, cls: document.querySelector('#acad').className };
    document.querySelector('#acadSeg [data-s="week"]').click();
    const week = { days: document.querySelectorAll('#acad .aday').length, range: document.querySelector('#acadRange').textContent };
    return { month, week };
  });
  log('akademia: harmonogram tydzień/miesiąc', acadSchedule.month.cells >= 28 && acadSchedule.month.cls === 'mcal' && acadSchedule.week.days === 7, JSON.stringify(acadSchedule));
  const acadDenseDay = await page.evaluate(() => {
    const day = AV.dateKey(new Date());
    const previous = { scale: AV.ui.acadScale, offset: AV.ui.acadOffset };
    const events = [0, 1, 2, 3].map((i) => ({
      id: 'e2e-dense-' + i,
      name: 'E2E gęsty ' + i,
      localDate: day,
      localTime: '0' + (9 + i) + ':00'
    }));
    AV.ui.acadScale = 'month';
    AV.ui.acadOffset = 0;
    AV.renderAcadSchedule(events, day);
    const cell = document.querySelector('#acad .mcell.today');
    const out = {
      count: cell?.querySelectorAll('b').length || 0,
      text: cell?.textContent || '',
      summary: /wydarzenia/.test(cell?.textContent || ''),
      clipped: !!cell && cell.scrollHeight > cell.clientHeight + 1
    };
    AV.ui.acadScale = previous.scale;
    AV.ui.acadOffset = previous.offset;
    AV.renderAcademy();
    return out;
  });
  log('akademia: miesiąc pokazuje wszystkie wydarzenia przy 4 w jednym dniu',
    acadDenseDay.count === 4 && acadDenseDay.text.includes('E2E gęsty 0') && acadDenseDay.text.includes('E2E gęsty 3') &&
      !acadDenseDay.summary && !acadDenseDay.clipped,
    JSON.stringify(acadDenseDay));
  const acadNext = await page.evaluate(() => {
    const before = AV.ui.acadOffset;
    document.querySelector('#akad [data-aw="1"]').click();
    const next = AV.ui.acadOffset;
    document.querySelector('#akad [data-aw="-1"]').click();
    return { before, next, restored: AV.ui.acadOffset, label: document.querySelector('#akad [data-aw="1"]').textContent.trim() };
  });
  log('akademia: klik Następny → przesuwa i przywraca tydzień', acadNext.next === acadNext.before + 1 && acadNext.restored === acadNext.before && acadNext.label === 'Następny →', JSON.stringify(acadNext));

  const remCustom = await page.evaluate(() => {
    const sel = document.querySelector('#liveRemMin');
    sel.value = '30';
    sel.dispatchEvent(new Event('change', { bubbles: true }));
    return { value: AV.state.settings.liveReminderMinutes, label: document.querySelector('#liveRem').textContent };
  });
  log('akademia: własny czas przypomnienia', remCustom.value === 30 && /30 min/.test(remCustom.label), JSON.stringify(remCustom));

  const materials = await page.evaluate(() => {
    AV.openGlossary();
    const total = document.querySelectorAll('#glossList .kv').length;
    const search = document.querySelector('#glossSearch');
    search.value = 'staking';
    search.dispatchEvent(new Event('input', { bubbles: true }));
    const filtered = document.querySelectorAll('#glossList .kv').length;
    AV.closeModal();
    AV.openAlphaTest();
    AV.ALPHA_TEST.forEach((x, i) => {
      const el = document.querySelector('input[name="at' + i + '"][value="' + x.ok + '"]');
      if (el) el.checked = true;
    });
    document.querySelector('#alphaTestSubmit').click();
    const score = AV.state.meta.alphaTestScore;
    const result = document.querySelector('#alphaTestResult').textContent;
    AV.closeModal();
    AV.openGoldenRules();
    const rules = document.querySelectorAll('.modal.on .row').length;
    AV.closeModal();
    return { total, filtered, score, result, rules, glossary: AV.GLOSSARY.length };
  });
  log('akademia: słownik z wyszukiwaniem', materials.total === materials.glossary && materials.filtered === 1, `${materials.total} pojęć, filtr=${materials.filtered}`);
  log('akademia: Alpha Testy zapisują wynik', materials.score === 6 && /6 \/ 6/.test(materials.result), JSON.stringify({ score: materials.score, result: materials.result }));
  log('akademia: złote zasady bezpieczeństwa', materials.rules === 8, materials.rules + ' zasad');
  await page.evaluate((saved) => {
    AV.api.me = saved.me;
    AV.state.subscription.plan = saved.plan;
    AV.state.user.isDemo = saved.isDemo;
    AV.renderAcademy();
  }, academyUiFixture);
  const emptyJournal = await page.evaluate(() => {
    const backup = AV.state.trades;
    AV.state.trades = [];
    AV.renderJournal();
    const text = document.querySelector('#jEmpty')?.textContent || '';
    AV.state.trades = backup;
    AV.renderJournal();
    return text;
  });
  log('dziennik: pusty stan z CTA', emptyJournal.includes('Dodaj transakcję') && emptyJournal.includes('Giełdy i API') && !emptyJournal.includes('spełniających filtry'), emptyJournal);

  // kalendarz
  await page.click('.navg button[data-v="kal"]');
  const calWeek0 = await page.locator('#calRange').innerText();
  const ev0 = await page.locator('#evFull .ev').count();
  const nextWeekLabel = (await page.locator('#calSeg [data-w="1"]').innerText()).trim();
  await page.click('#calSeg [data-w="1"]');
  const ev1 = await page.locator('#evFull .ev').count();
  await page.click('#calSeg [data-w="2"]');
  const ev2 = await page.locator('#evFull .ev').count();
  const calWeek2 = await page.locator('#calRange').innerText();
  await page.click('#calSeg [data-w="3"]');
  const calWeek3 = await page.locator('#calRange').innerText();
  const selectedWeek3 = (await page.locator('#calSeg [data-w="3"]').getAttribute('class') || '').includes('on');
  await page.click('#calSeg [data-w="0"]');
  const calBack = await page.locator('#calRange').innerText();
  const widget = await page.locator('#mwList .mev').count();
  log('kalendarz: strzałka przy Następny', nextWeekLabel === 'Następny →', nextWeekLabel);
  log('kalendarz: tygodnie', ev1 > 0, `${ev0} → ${ev1}`);
  log('kalendarz: kolejne tygodnie i powrót', ev2 > 0 && calWeek2 !== calWeek0 && calBack === calWeek0, `${calWeek0} → ${calWeek2} → ${calBack}`);
  log('kalendarz: tydzień +3', selectedWeek3 && calWeek3 !== calWeek2 && calBack === calWeek0, `${calWeek2} → ${calWeek3} → ${calBack}`);
  log('makro: widget z API', widget > 0, `${widget} wydarzeń`);
  const macroSyncNotice = await page.evaluate(async () => {
    const previousSync = AV.api.macroSync;
    const previousError = AV.api.macroError;
    const previousApiFetch = AV.apiFetch;
    const previousEvents = JSON.stringify(AV.api.macroEvents);
    AV.api.macroSync = { status: 'partial', stale: true };
    AV.api.macroError = null;
    AV.renderCalendar();
    const partial = document.querySelector('#macroSyncNotice')?.textContent || '';
    AV.apiFetch = async () => ({ ok: false, status: 503 });
    await AV.loadMacroEvents();
    const apiFailure = document.querySelector('#macroSyncNotice')?.textContent || '';
    const retainedEvents = JSON.stringify(AV.api.macroEvents) === previousEvents;
    AV.api.macroError = null;
    AV.api.macroSync = { status: 'error', stale: false, lastError: 'ForexFactory failed' };
    AV.renderCalendar();
    const freshError = document.querySelector('#macroSyncNotice')?.textContent || '';
    AV.api.macroSync = previousSync;
    AV.api.macroError = previousError;
    AV.apiFetch = previousApiFetch;
    AV.renderCalendar();
    return {
      partial, apiFailure, freshError, retainedEvents,
      eventCount: document.querySelectorAll('#evFull .ev').length,
      noticeSpan: document.querySelector('#macroSyncNotice')?.style.gridColumn || ''
    };
  });
  log(
    'makro: sygnał partial/API bez czyszczenia ostatnich wydarzeń',
    macroSyncNotice.partial.includes('częściowa') &&
      macroSyncNotice.apiFailure.includes('ostatnie dobre wydarzenia') &&
      macroSyncNotice.freshError.includes('nie powiodła się') &&
      macroSyncNotice.retainedEvents &&
      macroSyncNotice.noticeSpan === '1 / -1' &&
      macroSyncNotice.eventCount === ev0,
    JSON.stringify(macroSyncNotice)
  );

  // ciało: check-in
  await page.click('.navg button[data-v="cialo"]');
  await page.locator('#checkMood .chip', { hasText: 'Spokój' }).click();
  await page.locator('#checkEnergy .chip', { hasText: '5' }).click();
  await page.click('#saveCheck');
  const savedCheck = await page.evaluate(() => {
    const key = AV.dateKey(new Date());
    const c = (AV.state.checkins || []).find((x) => x.date === key);
    return c ? { mood: c.mood, energy: c.energy, score: c.score } : null;
  });
  log('check-in: zapis', !!savedCheck && savedCheck.mood === 'Spokój' && savedCheck.energy === 5, JSON.stringify(savedCheck));

  // ustawienia: profil
  await page.click('.navg button[data-v="ust"]');
  await page.fill('#nameIn', 'E2E Tester');
  await page.waitForTimeout(400);
  const sideName = await page.locator('#sideName').innerText();
  log('profil: zapis imienia', sideName === 'E2E Tester', sideName);
  const planDates = await page.evaluate(() => {
    const prev = AV.state.subscription.until;
    const expected = new Date(prev).toLocaleDateString('pl-PL');
    const read = () => ({
      side: document.querySelector('#sidePlan').textContent.trim(),
      row: document.querySelector('#planUntilRow').style.display,
      until: document.querySelector('#planValidUntil').textContent.trim()
    });
    AV.state.subscription.until = null;
    AV.renderUser();
    const none = read();
    AV.state.subscription.until = prev;
    AV.renderUser();
    return { none, restored: read(), expected };
  });
  log('profil: bez daty bez adnotacji', planDates.none.side === 'Alpha + Akademia' && planDates.none.row === 'none', JSON.stringify(planDates.none));
  log('profil: data z API w miejscu daty', planDates.restored.until === planDates.expected && planDates.restored.side.endsWith(planDates.expected), planDates.restored.until + ' = ' + planDates.expected);
  const removedFields = await page.evaluate(() => ({
    motto: !!document.querySelector('#mottoIn'),
    style: !!document.querySelector('#styleChips'),
    greeting: !!document.querySelector('[data-setting="greeting"]'),
    gender: !!document.querySelector('#gender'),
    greet: !!document.querySelector('#greet'),
    badge: document.querySelector('#profileBadge').textContent.trim()
  }));
  log('personalizacja: usunięte pola', !removedFields.motto && !removedFields.style && !removedFields.greeting && !removedFields.gender && !removedFields.greet && removedFields.badge === 'Krypto', JSON.stringify(removedFields));
  const h1 = await page.locator('#pulpit .head h1').innerText();
  log('pulpit: nazwa bez powitania', h1.trim() === 'E2E Tester.', h1);

  // nowa transakcja: obejście limitu + zapis + zamknięcie
  await page.click('.navg button[data-v="trans"]');
  await page.click('#fRes [data-f="win"]');
  await page.click('#fGrade [data-f="A"]');
  const filterNeedle = 'E2E filtr przed zapisem ' + Date.now();
  await page.fill('#jSearch', filterNeedle);
  await page.waitForFunction((query) => AV.ui.jSearch === query && AV.filteredTrades().length === 0, filterNeedle, { timeout: 5000 });
  const filteredBeforeSave = await page.evaluate(() => ({
    result: AV.ui.jFilter,
    grade: AV.ui.jGrade,
    search: AV.ui.jSearch,
    rows: document.querySelectorAll('#tbody tr').length
  }));
  log('dziennik: poprzednie filtry przed nowym wpisem', filteredBeforeSave.result === 'win' && filteredBeforeSave.grade === 'A' && filteredBeforeSave.search === filterNeedle && filteredBeforeSave.rows === 0, JSON.stringify(filteredBeforeSave));
  await page.click('.navg button[data-v="nowa"]');
  // Fixture demo ma stałą datę; wymuś 2 straty dziś, żeby tryb ochronny był deterministyczny.
  await page.evaluate(() => {
    const today = AV.dateKey(new Date());
    const mk = (id) => ({
      id, date: new Date().toISOString(), pair: 'E2E/LOCK', dir: 'l', entry: '100', exit: '99', sl: '98', tp: '104',
      size: '1', result: -10, r: -1, grade: 'B', checklist: 6, checkTotal: 7, errors: [], emotion: 'Spokój',
      note: '', mentor: '', setup: 'E2E', session: 'Londyn', mae: 0, mfe: 0, durationMin: 20, fee: 0,
      plan: true, source: 'E2E', screens: {}
    });
    AV.state.settings.safetyEnabled = true;
    AV.state.trades = AV.state.trades
      .filter((t) => AV.dateKey(new Date(t.date)) !== today)
      .concat([mk('e2e_lock_a'), mk('e2e_lock_b')]);
    AV.renderLock();
  });
  await page.evaluate(() => document.getElementById('pastTrade').click());
  const emptyForm = await page.evaluate(() => ({
    pair: document.querySelector('#ntPair')?.value || '',
    entry: document.querySelector('#ntEntry')?.value || '',
    size: document.querySelector('#ntSize')?.value || '',
    sl: document.querySelector('#ntSl')?.value || '',
    tp: document.querySelector('#ntTp')?.value || '',
    note: document.querySelector('#ntNote')?.value || '',
    checklist: document.querySelector('#clN')?.textContent.trim() || '',
    grades: document.querySelectorAll('.gp.on').length,
    risk: document.querySelector('#ntRisk')?.textContent || ''
  }));
  log('nowa transakcja: formularz pusty', !emptyForm.pair && !emptyForm.entry && !emptyForm.size && !emptyForm.sl && !emptyForm.tp && !emptyForm.note, JSON.stringify(emptyForm));
  log('nowa transakcja: checklista 0 i brak oceny', emptyForm.checklist === '0/7' && emptyForm.grades === 0, emptyForm.checklist + ' / ' + emptyForm.grades);
  log('nowa transakcja: limit i ryzyko osobno', emptyForm.risk.includes('Limit') && emptyForm.risk.includes('Ryzyko'), emptyForm.risk.slice(0, 100));
  const accountSizeUnitBackup = await page.evaluate(() => {
    const account = AV.state.accounts.find((item) => item.name === 'WEEX');
    if (!account) return null;
    const backup = {
      hasSizeUnit: Object.prototype.hasOwnProperty.call(account, 'sizeUnit'),
      sizeUnit: account.sizeUnit,
      hasContractSize: Object.prototype.hasOwnProperty.call(account, 'contractSize'),
      contractSize: account.contractSize
    };
    account.sizeUnit = 'quote';
    delete account.contractSize;
    AV.renderNewTradeForm();
    return backup;
  });
  const tradeSelectors = await page.evaluate(() => {
    const accountName = document.querySelector('#ntAccount')?.value || '';
    const account = AV.state.accounts.find((item) => item.name === accountName);
    return {
      accounts: Array.from(document.querySelectorAll('#ntAccount option')).map((option) => option.value),
      account: accountName,
      exchange: account?.exchange || '',
      sizeUnit: account?.sizeUnit || '',
      sizeLabel: document.querySelector('#ntSizeLabel')?.textContent || '',
      sizeHint: document.querySelector('#ntSizeHint')?.textContent || '',
      hasBrokerSelector: !!document.querySelector('#ntBroker')
    };
  });
  log('nowa transakcja: broker i jednostka pozycji wynikają z konta',
    tradeSelectors.accounts.length >= 1 && tradeSelectors.account === 'WEEX' && tradeSelectors.exchange === 'WEEX' &&
      tradeSelectors.sizeUnit === 'quote' && tradeSelectors.sizeLabel.includes('kwota kwotowana') &&
      tradeSelectors.sizeHint.includes('dzielona przez cenę wejścia') && !tradeSelectors.hasBrokerSelector,
    JSON.stringify(tradeSelectors));

  await page.evaluate(() => document.querySelector('#clList [data-cl="SL przed wejściem"]')?.click());
  const manualSlChecklist = await page.evaluate(() => {
    const checkedAfterClick = AV.ui.ntChecks['SL przed wejściem'] === true;
    AV.renderChecklist();
    return {
      checkedAfterClick,
      checkedAfterRerender: AV.ui.ntChecks['SL przed wejściem'] === true,
      checkedInList: document.querySelector('#clList [data-cl="SL przed wejściem"]')?.classList.contains('on') || false,
      hasAutoLabel: !!document.querySelector('#clList [data-cl="SL przed wejściem"] .auto')
    };
  });
  log(
    'nowa transakcja: punkt SL checklisty jest dobrowolny i ręcznie edytowalny',
    manualSlChecklist.checkedAfterClick && manualSlChecklist.checkedAfterRerender &&
      manualSlChecklist.checkedInList && !manualSlChecklist.hasAutoLabel,
    JSON.stringify(manualSlChecklist)
  );
  await page.evaluate(() => document.querySelector('#clList [data-cl="SL przed wejściem"]')?.click());

  const tradeNote = 'E2E regression: niska relacja RR i pusta checklista ' + Date.now();
  await page.evaluate(async () => {
    // The deferred PUT from #pastTrade (state.js schedulePush, 300 ms) would
    // otherwise land between the mutations below and the assertions, reloading
    // AV.state from the server (state.js 409 handler) and discarding them.
    await AV.waitForPushIdle();
    clearTimeout(AV._pushTimer);
    AV.state.settings.checklist = ['Poziom z planu', 'Spokojna głowa'];
    AV.ui.ntChecks = {};
    AV.renderChecklist();
  });
  await page.evaluate(() => document.querySelector('#ntDir [data-d="l"]')?.click());
  await page.fill('#ntPair', 'ETH/USDT');
  await page.waitForTimeout(250);
  const initiallyChecked = await page.evaluate(() =>
    !!document.querySelector('#clList [data-cl="Poziom z planu"]')?.classList.contains('on'));
  if (!initiallyChecked) await page.evaluate(() => document.querySelector('#clList [data-cl="Poziom z planu"]')?.click());
  await page.evaluate(() => document.querySelector('#clList [data-cl="Poziom z planu"]')?.click());
  await page.fill('#ntNote', tradeNote);
  await page.waitForTimeout(250);
  const manualPlanLevel = await page.evaluate(() => ({
      matches: AV.tradePlanMatch(AV.state, { date: new Date().toISOString(), pair: 'ETH/USDT', dir: 'l' }),
    checked: document.querySelector('#clList [data-cl="Poziom z planu"]')?.classList.contains('on') || false,
    count: document.querySelector('#clN')?.textContent.trim(),
    warning: document.querySelector('#clWarn')?.textContent.trim() || '',
    checkedCount: Object.values(AV.ui.ntChecks || {}).filter(Boolean).length,
    total: Object.keys(AV.ui.ntChecks || {}).length
  }));
    log('nowa transakcja: niejednoznaczne plany nie tworzą zgodności', !manualPlanLevel.matches && !manualPlanLevel.checked && manualPlanLevel.count === '0/2' && manualPlanLevel.checkedCount === 0, JSON.stringify(manualPlanLevel));
   log('nowa transakcja: checklista dobrowolna przy zerze', manualPlanLevel.warning === 'Checklista jest dobrowolna; zapis nie wymaga minimum. Zaznaczono 0 z 2 punktów.', manualPlanLevel.warning);
   await page.evaluate(() => document.querySelector('#clList [data-cl="Spokojna głowa"]')?.click());

  // Keep the note value stable across the re-render triggered by field edits.
  await page.evaluate((note) => {
    const noteEl = document.getElementById('ntNote');
    if (noteEl) noteEl.value = note;
  }, tradeNote);
  const beforeTrades = await page.evaluate(() => AV.state.trades.length);
  await page.fill('#ntEntry', '100');
  await page.fill('#ntTp', '100.5');
  await page.fill('#ntSize', '100');
  await page.click('#saveTrade');
  const missingSl = await page.evaluate((before) => ({
    unchanged: AV.state.trades.length === before,
    message: document.querySelector('#toast')?.textContent || ''
  }), beforeTrades);
  log('nowa transakcja: SL wymagany', missingSl.unchanged && /stop loss/i.test(missingSl.message), JSON.stringify(missingSl));

  await page.fill('#ntSl', '99');
  await page.click('#saveTrade');
  await page.evaluate(() => clearTimeout(AV._pushTimer));
  const afterTrades = await page.evaluate(() => AV.state.trades.length);
  const addedId = await page.evaluate((note) => AV.state.trades.find((t) => t.note === note)?.id, tradeNote);
  const journalImmediate = await page.evaluate((id) => {
    const row = Array.from(document.querySelectorAll('#tbody tr')).find((tr) => tr.dataset.id === id);
    return {
      view: AV.currentView,
      visible: !!row,
      row: row?.innerText || '',
      result: AV.ui.jFilter,
      grade: AV.ui.jGrade,
      search: AV.ui.jSearch,
      searchInput: document.querySelector('#jSearch')?.value || ''
    };
  }, addedId);
  log('nowa transakcja: natychmiast widoczna w dzienniku po filtrach',
    afterTrades === beforeTrades + 1 && journalImmediate.view === 'trans' && journalImmediate.visible &&
      journalImmediate.row.includes('ETH/USDT') && journalImmediate.result === 'all' &&
      journalImmediate.grade === 'all' && journalImmediate.search === '' && journalImmediate.searchInput === '',
    JSON.stringify({ afterTrades, beforeTrades, journalImmediate }));
  await page.waitForTimeout(500);
  log('nowa transakcja: zapis', afterTrades === beforeTrades + 1, beforeTrades + ' → ' + afterTrades);
  const addedTrade = await page.evaluate((id) => {
    const t = AV.state.trades.find((x) => x.id === id);
    return t ? {
      risk: t.risk, riskPct: t.riskPct, mae: t.mae, mfe: t.mfe, sl: t.sl, checklist: t.checklist,
      checkTotal: t.checkTotal, checklistItems: t.checklistItems || [], plan: t.plan, account: t.account, broker: t.broker,
      size: t.size, sizeUnit: t.sizeUnit, sizeNum: AV.pnum(t.size),
      rr: Math.abs(AV.pnum(t.tp) - AV.pnum(t.entry)) / Math.abs(AV.pnum(t.entry) - AV.pnum(t.sl))
    } : null;
  }, addedId);
  log('nowa transakcja: ryzyko zapisane, MAE/MFE puste', !!addedTrade && addedTrade.risk === 1 && addedTrade.mae === null && addedTrade.mfe === null, JSON.stringify(addedTrade));
  log('nowa transakcja: broker i jednostka zapisane zgodnie z kontem',
    !!addedTrade && addedTrade.account === 'WEEX' && addedTrade.broker === 'WEEX' &&
      addedTrade.sizeUnit === 'quote' && addedTrade.sizeNum === 1,
    JSON.stringify(addedTrade));
  await page.evaluate((backup) => {
    const account = AV.state.accounts.find((item) => item.name === 'WEEX');
    if (!account || !backup) return;
    if (backup.hasSizeUnit) account.sizeUnit = backup.sizeUnit;
    else delete account.sizeUnit;
    if (backup.hasContractSize) account.contractSize = backup.contractSize;
    else delete account.contractSize;
  }, accountSizeUnitBackup);
  const missingMetricDisplay = await page.evaluate((id) => {
    AV.openTrade(id);
    const metric = (label) => {
      const card = Array.from(document.querySelectorAll('#tmBody .card.flat'))
        .find((item) => item.querySelector('.lbl')?.textContent.trim() === label);
      return card?.querySelector('.mono')?.textContent.trim() ?? null;
    };
    const values = { mae: metric('MAE'), mfe: metric('MFE') };
    document.querySelector('#mc')?.click();
    return values;
  }, addedId);
  log('transakcja: puste MAE/MFE nie wyglądają jak 0.0R',
    missingMetricDisplay.mae === '' && missingMetricDisplay.mfe === '',
    JSON.stringify(missingMetricDisplay));
  const earlyExitStats = await page.evaluate(() => {
    const el = document.querySelector('#errCost');
    const originalHtml = el?.innerHTML;
    const now = new Date().toISOString();
    const stats = AV.computeStats([
      { date: now, result: 10, r: 1, mfe: null, errors: ['Za wczesne wyjście'], grade: 'B', checklist: 1, checkTotal: 2 },
      { date: now, result: 10, r: 1, mfe: 2, errors: ['Za wczesne wyjście'], grade: 'B', checklist: 1, checkTotal: 2 }
    ], AV.state);
    AV.renderErrorCost(stats);
    const rendered = el?.textContent || '';
    if (el && originalHtml !== undefined) el.innerHTML = originalHtml;
    const metricStats = AV.computeStats([
      { date: now, result: 10, r: 1, mae: '', mfe: ' ', errors: [], checklist: null, checkTotal: null },
      { date: now, result: 20, r: 2, mae: 0, mfe: 3, errors: [], checklist: null, checkTotal: null }
    ], AV.state);
    return {
      unpriced: stats.unpricedEarlyExits, errors: stats.errors, rendered,
      measuredAverage: [metricStats.avgMaeWin, metricStats.avgMfeWin, metricStats.avgExitR, metricStats.maeSampleCount]
    };
  });
  log('statystyki: brak MFE nie jest liczony jako zero przy wczesnym wyjściu',
    earlyExitStats.unpriced === 1 && earlyExitStats.errors.length === 1 &&
      earlyExitStats.errors[0].n === 1 && Math.abs(earlyExitStats.errors[0].cost + 10) < 0.01 &&
      earlyExitStats.rendered.includes('bez pomiaru MFE lub R') &&
      JSON.stringify(earlyExitStats.measuredAverage) === JSON.stringify([0, 3, 2, 1]),
    JSON.stringify(earlyExitStats));
  const csvMetricImports = await page.evaluate(() => {
    const unknown = AV.mapCsvTrades([
      ['symbol', 'date', 'pnl', 'fee'],
      ['BTCUSDT', '2026-11-01T12:00:00Z', ' ', '']
    ]);
    const measured = AV.mapCsvTrades([
      ['symbol', 'side', 'date', 'pnl', 'fee', 'mae', 'mfe'],
      ['BTCUSDT', 'buy', '2026-11-01T12:00:00Z', '0', '0', '0', '1,25']
    ])[0];
    const derived = AV.mapCsvTrades([
      ['symbol', 'side', 'date', 'entry', 'exit', 'qty', 'fee'],
      ['ETHUSDT', 'buy', '2026-11-01T12:00:00Z', '100', '101', '2', '']
    ])[0];
    const unknownDirection = AV.mapCsvTrades([
      ['symbol', 'date', 'entry', 'exit', 'qty'],
      ['ETHUSDT', '2026-11-01T12:00:00Z', '100', '101', '2']
    ]);
    const invalidDates = AV.mapCsvTrades([
      ['symbol', 'side', 'date', 'pnl'],
      ['ETHUSDT', 'buy', '2026-02-30T12:00:00Z', '5'],
      ['ETHUSDT', 'buy', '31.02.2026', '5']
    ]);
    return {
      unknownRows: unknown.length,
      measured: [measured.result, measured.mae, measured.mfe, measured.durationMin, measured.fee, measured.checklist, measured.grade],
      derived: [derived.result, derived.mae, derived.mfe, derived.durationMin, derived.fee],
      unknownDirectionRows: unknownDirection.length,
      invalidDateRows: invalidDates.length
    };
  });
  log('CSV: brak pomiarów zostaje pusty, dostępne MAE/MFE i PnL 0 są zachowane',
    csvMetricImports.unknownRows === 0 &&
      JSON.stringify(csvMetricImports.measured) === JSON.stringify([0, 0, 1.25, null, 0, null, null]) &&
      JSON.stringify(csvMetricImports.derived) === JSON.stringify([2, null, null, null, null]) &&
      csvMetricImports.unknownDirectionRows === 0 && csvMetricImports.invalidDateRows === 0,
    JSON.stringify(csvMetricImports));
   log('nowa transakcja: elastyczne RR i brak minimum checklisty',
     !!addedTrade && addedTrade.sl !== 'brak' && addedTrade.checklist === 1 && addedTrade.checkTotal === 2 &&
       JSON.stringify(addedTrade.checklistItems) === JSON.stringify(['Spokojna głowa']) &&
        !addedTrade.plan && Math.abs(addedTrade.rr - 0.5) < 0.01,
     JSON.stringify(addedTrade));
   await page.evaluate((id) => AV.editTrade(id), addedId);
   const editedChecklist = await page.evaluate(() => ({
     selected: document.querySelector('#clList [data-cl="Spokojna głowa"]')?.classList.contains('on') || false,
     planLevel: document.querySelector('#clList [data-cl="Poziom z planu"]')?.classList.contains('on') || false,
     saved: AV.state.trades.find((t) => t.note === document.querySelector('#ntNote')?.value)?.checklistItems || []
   }));
    log('nowa transakcja: edycja zachowuje ręczny wybór checklisty',
      editedChecklist.selected && !editedChecklist.planLevel && editedChecklist.saved.includes('Spokojna głowa'),
      JSON.stringify(editedChecklist));
    await page.click('#cancelEdit');
    const legacyChecklist = await page.evaluate(async () => {
      const id = 'ui-legacy-checklist-' + Date.now();
      const archivedId = id + '-archived-point';
      const draftKey = AV.draftKey();
      const priorDraft = AV.safeGet(draftKey);
      const priorChecklist = AV.state.settings.checklist;
      const originalSaveNow = AV.saveNow;
      const originalRenderAll = AV.renderAll;
       const trade = {
        id, date: '2025-04-03T12:00:00.000Z', pair: 'LEGACY/USDT', dir: 'l',
        entry: '100', sl: '99', tp: '102', size: '1', exit: 'otwarta',
        result: null, r: null, grade: 'B', checklist: 6, checkTotal: 10,
        note: 'Historyczna transakcja', setup: 'Bez setupu', emotion: 'Spokój',
        errors: [], risk: 1, riskPct: 0.01, plan: false, mae: null, mfe: null,
         durationMin: 0, fee: 0, source: 'Ręcznie', account: 'Konto główne', screens: {}
       };
      const noTotalTrade = { ...trade, id: id + '-no-total', pair: 'LEGACY/DEFAULT/USDT' };
      const archivedPointTrade = {
        ...trade, id: archivedId, pair: 'LEGACY/ARCHIVE/USDT', checklist: 1, checkTotal: 2,
        checklistItems: ['Usunięta zasada']
      };
       delete noTotalTrade.checkTotal;
      AV.saveNow = () => {};
      AV.renderAll = () => {};
      AV.safeSet(draftKey, JSON.stringify({
        pair: 'DRAFT/SHOULD-NOT-LEAK', note: 'Nie nadpisuj szkicu',
        entry: '999', size: '9', sl: '900', tp: '1200'
      }));
        AV.state.trades.push(trade, noTotalTrade, archivedPointTrade);
      AV.state.settings.checklist = ['Aktualna zasada', 'Poziom z planu'];
      const result = {};
      result.id = id;
      try {
        AV.editTrade(id);
         result.open = {
          editId: AV.ui.editId,
          pair: document.querySelector('#ntPair')?.value,
          entry: document.querySelector('#ntEntry')?.value,
          size: document.querySelector('#ntSize')?.value,
          sl: document.querySelector('#ntSl')?.value,
          tp: document.querySelector('#ntTp')?.value,
          note: document.querySelector('#ntNote')?.value,
          direction: document.querySelector('#ntDir .chip.on')?.dataset.d,
          grade: document.querySelector('#gp .gp.on')?.dataset.g || '',
          summary: document.querySelector('#clN')?.textContent.trim(),
          selected: document.querySelectorAll('#clList .cl.on').length,
           warning: document.querySelector('#clWarn')?.textContent || ''
         };
         AV.editTrade(noTotalTrade.id);
         result.noTotalSummary = document.querySelector('#clN')?.textContent.trim() || '';
         AV.editTrade(id);
        const noteInput = document.querySelector('#ntNote');
        noteInput.value = 'Historia: edytowano notatkę';
        noteInput.dispatchEvent(new Event('input', { bubbles: true }));
        await new Promise((resolve) => setTimeout(resolve, 250));
        result.inputGrade = document.querySelector('#gp .gp.on')?.dataset.g || '';
        AV.saveTrade();
        const afterUntouchedSave = AV.state.trades.find((row) => row.id === id);
        result.untouchedSave = {
          note: afterUntouchedSave?.note,
          grade: afterUntouchedSave?.grade,
          checklist: afterUntouchedSave?.checklist,
          checkTotal: afterUntouchedSave?.checkTotal,
          hasItems: Object.prototype.hasOwnProperty.call(afterUntouchedSave || {}, 'checklistItems'),
          draft: JSON.parse(AV.safeGet(draftKey) || '{}')
        };
        AV.editTrade(id);
        document.querySelector('#clList [data-cl="Poziom z planu"]')?.click();
        result.manualSelection = {
          count: document.querySelector('#clN')?.textContent.trim(),
          selected: Array.from(document.querySelectorAll('#clList .cl.on')).map((row) => row.dataset.cl)
        };
        AV.saveTrade();
        const afterManualSave = AV.state.trades.find((row) => row.id === id);
        result.savedSelection = {
          checklist: afterManualSave?.checklist,
          checkTotal: afterManualSave?.checkTotal,
          items: afterManualSave?.checklistItems
        };
        AV.editTrade(id);
        result.reopenedSelection = Array.from(document.querySelectorAll('#clList .cl.on')).map((row) => row.dataset.cl);
        const selectionNote = document.querySelector('#ntNote');
        selectionNote.value = 'Historia: zachowana checklista';
        selectionNote.dispatchEvent(new Event('input', { bubbles: true }));
        await new Promise((resolve) => setTimeout(resolve, 250));
        AV.saveTrade();
        const afterUntouchedSelectionSave = AV.state.trades.find((row) => row.id === id);
         result.preservedSelectionAfterUntouchedSave = {
          checklist: afterUntouchedSelectionSave?.checklist,
          checkTotal: afterUntouchedSelectionSave?.checkTotal,
           items: afterUntouchedSelectionSave?.checklistItems
         };
         AV.state.settings.checklist = ['Aktualna zasada'];
         AV.editTrade(archivedId);
         result.changedConfiguration = {
           labels: Array.from(document.querySelectorAll('#clList [data-cl]')).map((row) => row.dataset.cl),
           selected: Array.from(document.querySelectorAll('#clList .cl.on')).map((row) => row.dataset.cl)
         };
         document.querySelector('#clList [data-cl="Usunięta zasada"]')?.click();
         document.querySelector('#clList [data-cl="Aktualna zasada"]')?.click();
         AV.saveTrade();
         const afterConfigEdit = AV.state.trades.find((row) => row.id === archivedId);
         result.changedConfiguration.saved = {
           items: afterConfigEdit?.checklistItems,
           checklist: afterConfigEdit?.checklist,
           checkTotal: afterConfigEdit?.checkTotal
         };
       } finally {
          AV.state.trades = AV.state.trades.filter((row) => row.id !== id && row.id !== noTotalTrade.id && row.id !== archivedId);
         AV.state.settings.checklist = priorChecklist;
         AV.ui.editId = null;
         AV.ui.ntChecks = {};
         AV.ui.ntChecklistHistory = [];
        AV.ui.ntChecklistTouched = false;
        AV.ui.ntScreens = {};
        AV.saveNow = originalSaveNow;
        AV.renderAll = originalRenderAll;
        if (priorDraft === null) AV.safeDel(draftKey);
        else AV.safeSet(draftKey, priorDraft);
        originalRenderAll();
      }
      return result;
    });
    log(
      'historia checklisty: legacy zachowuje pola, 6/10 i szkic bez fikcyjnych punktów',
      legacyChecklist.open?.editId === legacyChecklist.id &&
        legacyChecklist.open.pair === 'LEGACY/USDT' && legacyChecklist.open.entry === '100' &&
        legacyChecklist.open.size === '1' && legacyChecklist.open.sl === '99' &&
        legacyChecklist.open.tp === '102' && legacyChecklist.open.direction === 'l' &&
        legacyChecklist.open.grade === 'B' && legacyChecklist.inputGrade === 'B' &&
        legacyChecklist.open.note === 'Historyczna transakcja' && legacyChecklist.open.summary === '6/10' &&
        legacyChecklist.noTotalSummary === '6/7' &&
        legacyChecklist.open.selected === 0 && legacyChecklist.open.warning.includes('nie zapisał konkretnych zaznaczeń') &&
        legacyChecklist.untouchedSave.grade === 'B' &&
        legacyChecklist.untouchedSave.checklist === 6 && legacyChecklist.untouchedSave.checkTotal === 10 &&
        !legacyChecklist.untouchedSave.hasItems && legacyChecklist.untouchedSave.draft.pair === 'DRAFT/SHOULD-NOT-LEAK',
      JSON.stringify(legacyChecklist)
    );
    log(
      'historia checklisty: jawny wybór zastępuje nieznane punkty i wraca po ponownej edycji',
      legacyChecklist.manualSelection.count === '1/2' &&
        JSON.stringify(legacyChecklist.manualSelection.selected) === JSON.stringify(['Poziom z planu']) &&
        legacyChecklist.savedSelection.checklist === 1 && legacyChecklist.savedSelection.checkTotal === 2 &&
        JSON.stringify(legacyChecklist.savedSelection.items) === JSON.stringify(['Poziom z planu']) &&
        JSON.stringify(legacyChecklist.reopenedSelection) === JSON.stringify(['Poziom z planu']) &&
        legacyChecklist.preservedSelectionAfterUntouchedSave.checklist === 1 &&
        legacyChecklist.preservedSelectionAfterUntouchedSave.checkTotal === 2 &&
        JSON.stringify(legacyChecklist.preservedSelectionAfterUntouchedSave.items) === JSON.stringify(['Poziom z planu']),
      JSON.stringify(legacyChecklist)
    );
    log(
      'historia checklisty: po zmianie konfiguracji stary zaznaczony punkt pozostaje widoczny i edytowalny',
      JSON.stringify(legacyChecklist.changedConfiguration?.labels) === JSON.stringify(['Aktualna zasada', 'Usunięta zasada']) &&
        JSON.stringify(legacyChecklist.changedConfiguration?.selected) === JSON.stringify(['Usunięta zasada']) &&
        JSON.stringify(legacyChecklist.changedConfiguration?.saved?.items) === JSON.stringify(['Aktualna zasada']) &&
        legacyChecklist.changedConfiguration?.saved?.checklist === 1 &&
        legacyChecklist.changedConfiguration?.saved?.checkTotal === 2,
      JSON.stringify(legacyChecklist.changedConfiguration)
    );
   const tradeAccount = await page.evaluate((note) => {
    const trade = AV.state.trades.find((t) => t.note === note);
    const account = AV.state.accounts.find((a) => a.name === trade?.account);
    return { id: account?.id || '', name: account?.name || '', include: !!account?.include };
  }, tradeNote);
  if (tradeAccount.id) {
    await page.click('.navg button[data-v="ust"]');
    if (tradeAccount.include) await page.evaluate((id) => document.querySelector(`#accBody [data-acc-inc="${id}"]`)?.click(), tradeAccount.id);
     const excluded = await page.evaluate((name) => {
      const account = AV.state.accounts.find((a) => a.name === name);
      return { include: !!account?.include, account: account?.name };
    }, tradeAccount.name);
    await page.click('.navg button[data-v="trans"]');
    const excludedJournal = await page.locator(`#tbody tr[data-id="${addedId}"]`).count();
    const tradeExcludedFromStats = await page.evaluate((note) => {
      const trade = AV.state.trades.find((t) => t.note === note);
      return !!trade && !AV.includedTrades(AV.state).includes(trade);
    }, tradeNote);
    log('dziennik: wpis widoczny przy koncie poza statystykami',
      !excluded.include && tradeExcludedFromStats && excludedJournal === 1,
      JSON.stringify({ account: tradeAccount.name, include: excluded.include, tradeExcludedFromStats, rows: excludedJournal }));
    await page.click('.navg button[data-v="stat"]');
    const visibleAccountStats = await page.evaluate(() => ({
      visible: document.querySelector('#stResult')?.textContent.trim() || '',
      expected: AV.dispMoney(AV.computeStats(AV.rangeTrades(AV.state, AV.ui.statRange), AV.state).net, 2)
    }));
    log('statystyki: widoczny wynik odzwierciedla filtr konta',
      visibleAccountStats.visible === visibleAccountStats.expected,
      JSON.stringify(visibleAccountStats));
    await page.click('.navg button[data-v="trans"]');
    const journalCsv = await page.evaluate((note) => {
      const originalDownload = AV.download;
      let captured = null;
      try {
        AV.download = (filename, content) => { captured = { filename, content }; };
        AV.exportTradesCsv();
        const content = String(captured?.content || '');
        return {
          filename: captured?.filename || '',
          includesExcludedTrade: content.includes(note),
          header: content.split(/\r?\n/)[0] || ''
        };
      } finally {
        AV.download = originalDownload;
      }
    }, tradeNote);
    log('dziennik CSV: eksportuje transakcję spoza statystyk i pomiary MAE/MFE',
      journalCsv.filename === 'alpha-vault-transakcje.csv' && journalCsv.includesExcludedTrade
      && journalCsv.header.includes('MAE') && journalCsv.header.includes('MFE'),
      JSON.stringify(journalCsv));
    const excludedEmptyState = await page.evaluate((note) => {
      const trades = AV.state.trades;
      const filter = AV.ui.jFilter;
      AV.state.trades = trades.filter((t) => t.note === note);
      AV.ui.jFilter = 'win';
      AV.renderJournal();
      const text = document.querySelector('#jEmpty')?.textContent || '';
      AV.state.trades = trades;
      AV.ui.jFilter = filter;
      AV.renderJournal();
      return text;
    }, tradeNote);
    log('dziennik: wpisy poza statystykami nie fałszują pustego stanu',
      excludedEmptyState.includes('Brak transakcji spełniających filtry') && !excludedEmptyState.includes('Dodaj transakcję'),
      excludedEmptyState);
    if (tradeAccount.include) {
      await page.click('.navg button[data-v="ust"]');
      await page.waitForSelector(`#accBody [data-acc-inc="${tradeAccount.id}"]`, { timeout: 10000 });
      const restoredAccount = await page.evaluate((id) => {
        const selector = `#accBody [data-acc-inc="${id}"]`;
        const accountId = id;
        // Toggle until the account is included again (idempotent restore).
        for (let attempt = 0; attempt < 3; attempt++) {
          const el = document.querySelector(selector);
          if (!el) break;
          const current = AV.state.accounts.find((a) => String(a.id) === String(accountId));
          if (current?.include) break;
          el.click();
        }
        return AV.state.accounts.find((a) => String(a.id) === String(accountId))?.include;
      }, tradeAccount.id);
      await page.click('.navg button[data-v="trans"]');
      log('konto: przywrócono przełącznik statystyk po regresji', restoredAccount === true, tradeAccount.name);
    }
  } else {
    log('dziennik: wpis widoczny przy koncie poza statystykami', false, 'nie znaleziono konta przypisanego do testowej transakcji');
  }
  // Earlier UI assertions deliberately mutate the in-memory trade list
  // without persistence (to test filters and legacy checklists). Those drafts
  // are not legal trade deletions and must not be sent in a later full-state
  // PUT. Start the *next* authenticated save scenario from the exact server
  // fixture; do not disable immutable-trade validation.
  const closeFixtureReadback = await page.evaluate(async () => {
    await AV.waitForPushIdle(15000);
    const response = await AV.apiFetch('/api/state');
    if (!response.ok) throw new Error('Cannot restore persisted trade fixture');
    const payload = await response.json();
    if (Number(payload.userId) !== Number(AV.currentUserId))
      throw new Error('Fixture identity changed');
    AV.state = AV.normalizeServer(payload.state, { isDemo: !!AV.api.me?.isDemo });
    AV.applyServerUser(AV.api.me);
    AV.api.revision = payload.revision;
    AV._lastUploadedStateJSON = JSON.stringify(payload.state);
    AV._lastUploadedUserId = AV.currentUserId;
    AV._lastHydratedStateJSON = JSON.stringify(AV.state);
    AV._stateConflictBlocked = false;
    AV.api.lastError = null;
    AV.api.saveError = null;
    AV.updateEnvBadge();
    AV.renderAll();
    const cleanReload = await AV.reloadStateFromServer();
    return { revision: payload.revision, trades: AV.state.trades.length, cleanReload };
  });
  log('trade persistence scenario starts from server-authoritative revision',
    closeFixtureReadback.revision > 0 && closeFixtureReadback.trades > 0
      && closeFixtureReadback.cleanReload === true,
    JSON.stringify(closeFixtureReadback));

  // In-memory manipulation tests may have reloaded state; re-discover the
  // test trade by its unique note right before closing it.
  const closeId = await page.evaluate((note) =>
    AV.state.trades.find((t) => t.note === note && !AV.isTradeClosed(t))?.id || '', tradeNote);
  if (closeId) {
    await page.evaluate(async () => {
      if (!(await AV.waitForPushIdle(15000))) {
        throw new Error('Poprzedni zapis stanu nie zakończył się przed zamknięciem testowej transakcji.');
      }
    });
    await page.evaluate((id) => AV.closeTradeModal(id), closeId);
    await page.waitForSelector('#ctExit', { timeout: 10000 });
    await page.evaluate(() => {
      const exit = document.getElementById('ctExit');
      const result = document.getElementById('ctResult');
      if (exit) { exit.value = '105'; exit.dispatchEvent(new Event('input', { bubbles: true })); }
      if (result) { result.value = '5'; result.dispatchEvent(new Event('input', { bubbles: true })); }
    });
    await page.evaluate(() => document.getElementById('ctSave')?.click());
    const closed = await page.evaluate((id) => AV.state.trades.find((t) => t.id === id)?.result, closeId);
    log('zamknięcie pozycji', closed === 5, String(closed));
  }
  const resultOnlyId = await page.evaluate(async () => {
    await AV.waitForPushIdle(15000);
    const id = 'ui-result-only-' + Date.now();
    AV.state.trades.push({
      id, date: new Date().toISOString(), pair: 'RO/USDT', dir: 'l',
      entry: '100', sl: '95', tp: '120', size: '2', exit: 'otwarta',
      result: null, r: null, mae: null, mfe: null, durationMin: null, fee: null,
      source: 'Ręcznie', account: AV.state.accounts.find((a) => a.include)?.name || 'Konto główne',
      grade: '', checklist: null, checkTotal: null, errors: [], emotion: '', setup: '', note: '',
      mentor: '', session: '', plan: false, screens: {}
    });
    // Persist the trade before closing it. A 409 reload restores server state,
    // so a trade that exists only in memory would vanish mid-close.
    let saved = await AV.pushStateImmediate();
    if (!saved) {
      await AV.waitForPushIdle(15000);
      saved = await AV.pushStateImmediate();
    }
    if (!saved) {
      const current = await AV.apiFetch('/api/state');
      const server = current.ok ? await current.json() : {};
      let ack = {};
      try { ack = JSON.parse(AV._lastUploadedStateJSON || '{}'); } catch {}
      const keys = [...new Set([...Object.keys(ack), ...Object.keys(AV.state), ...Object.keys(server.state || {})])];
      const changed = (a, b) => JSON.stringify(a) !== JSON.stringify(b);
      const conflictingTopLevel = keys.filter(k =>
        AV.mergeConcurrentState({ [k]: ack[k] }, { [k]: AV.state[k] }, { [k]: server.state?.[k] }) === null
      );
      const baseById = new Map((ack.trades || []).map(x => [x.id, x]));
      const localById = new Map((AV.state.trades || []).map(x => [x.id, x]));
      const remoteById = new Map((server.state?.trades || []).map(x => [x.id, x]));
      const changedLocalIds = [...localById.keys()].filter(k => changed(baseById.get(k), localById.get(k)));
      const changedRemoteIds = [...remoteById.keys()].filter(k => changed(baseById.get(k), remoteById.get(k)));
      throw new Error('test trade save was blocked: ' + JSON.stringify({
        conflictingTopLevel, changedLocalTradeCount: changedLocalIds.length,
        changedRemoteTradeCount: changedRemoteIds.length,
        overlappingTradeEditCount: changedLocalIds.filter(k => changedRemoteIds.includes(k)).length,
        blocked: AV._stateConflictBlocked,
        saveError: AV.api.saveError,
        currentRevision: AV.api.revision,
        serverRevision: server.revision,
        localTrades: AV.state.trades?.length,
        remoteTrades: server.state?.trades?.length,
        baselineTrades: ack.trades?.length,
        ackUserMatches: AV._lastUploadedUserId === AV.currentUserId,
        localHasTrade: AV.state.trades?.some(t => t.id === id),
        remoteHasTrade: server.state?.trades?.some(t => t.id === id)
      }));
    }
    const response = await AV.apiFetch('/api/state');
    if (response.ok) AV.api.revision = (await response.json()).revision;
    return id;
  });
  assert.ok(resultOnlyId, 'nie udało się zapisać transakcji przed zamknięciem wynikiem');
  await page.evaluate((id) => AV.closeTradeModal(id), resultOnlyId);
  await page.evaluate(() => {
    const exit = document.getElementById('ctExit');
    const result = document.getElementById('ctResult');
    if (exit) { exit.value = ''; exit.dispatchEvent(new Event('input', { bubbles: true })); }
    if (result) { result.value = '20'; result.dispatchEvent(new Event('input', { bubbles: true })); }
  });
  await page.evaluate(() => document.getElementById('ctSave')?.click());
  await page.waitForFunction((id) => AV.state.trades.find((t) => t.id === id)?.result != null, resultOnlyId, { timeout: 10000 }).catch(() => {});
  await page.evaluate(() => AV.waitForPushIdle(15000));
  const resultOnly = await page.evaluate((id) => {
    const trade = AV.state.trades.find((t) => t.id === id);
    return { exit: trade?.exit, result: trade?.result, resultOverride: AV.pnum(trade?.resultOverride), r: trade?.r };
  }, resultOnlyId);
  log('zamknięcie tylko wynikiem: exit pozostaje pusty, R liczone z SL',
    resultOnly.exit === '' && resultOnly.result === 20 && resultOnly.resultOverride === 20 && resultOnly.r === 2,
    JSON.stringify(resultOnly));
  await page.evaluate((id) => AV.editTrade(id), resultOnlyId);
  const manualClosedEdit = await page.evaluate(() => ({
    editing: !!AV.ui.editId,
    viewVisible: !!document.querySelector('#nowa')?.classList.contains('on'),
    executionLocked: !!AV.ui.ntExecutionLocked,
    entryDisabled: !!document.querySelector('#ntEntry')?.disabled,
    exitDisabled: !!document.querySelector('#ntExit')?.disabled,
    exitVisible: getComputedStyle(document.querySelector('#ntExitWrap')).display !== 'none',
    resultOverrideVisible: getComputedStyle(document.querySelector('#ntResultOverrideWrap')).display !== 'none'
  }));
  log('zamknięta transakcja ręczna: pola wykonania dostępne do korekty',
    manualClosedEdit.editing && manualClosedEdit.viewVisible && !manualClosedEdit.executionLocked &&
      !manualClosedEdit.entryDisabled && !manualClosedEdit.exitDisabled && manualClosedEdit.exitVisible &&
      manualClosedEdit.resultOverrideVisible,
    JSON.stringify(manualClosedEdit));
  await page.fill('#ntResultOverride', '');
  await page.fill('#ntEntry', '105');
  await page.fill('#ntSl', '100');
  await page.fill('#ntTp', '125');
  await page.fill('#ntSize', '2');
  await page.fill('#ntExit', '120');
  await page.click('#saveTrade');
  const correctedManualTrade = await page.evaluate((id) => {
    const trade = AV.state.trades.find((row) => row.id === id);
    return trade ? {
      entry: trade.entry, exit: trade.exit, sl: trade.sl, size: trade.size, sizeNum: AV.pnum(trade.size),
      entryNum: AV.pnum(trade.entry), exitNum: AV.pnum(trade.exit), slNum: AV.pnum(trade.sl),
      result: trade.result, r: trade.r
    } : null;
  }, resultOnlyId);
  log('zamknięta transakcja ręczna: korekta przelicza wynik z wykonania',
    correctedManualTrade?.entryNum === 105 && correctedManualTrade.exitNum === 120 &&
      correctedManualTrade.slNum === 100 && correctedManualTrade.sizeNum === 2 &&
      correctedManualTrade.result === 30 && correctedManualTrade.r === 3,
    JSON.stringify(correctedManualTrade));
  const externalIdLocks = await page.evaluate((id) => {
    const base = AV.state.trades.find((trade) => trade.id === id);
    if (!base) return [];
    const fields = ['externalId', 'exchangeId', 'extId'];
    const fixtures = fields.map((field) => {
      const trade = { ...base, id: 'ui-external-' + field, source: 'manual' };
      fields.forEach((key) => delete trade[key]);
      trade[field] = 'provider:' + field;
      return { field, trade };
    });
    const blank = { ...base, id: 'ui-external-blank', source: 'manual' };
    fields.forEach((key) => delete blank[key]);
    blank.extId = '   ';
    AV.state.trades.push(...fixtures.map((fixture) => fixture.trade), blank);
    const result = [...fixtures, { field: 'blank extId', trade: blank }].map(({ field, trade }) => {
      AV.editTrade(trade.id);
      return {
        field,
        locked: !!AV.ui.ntExecutionLocked,
        pairDisabled: !!document.querySelector('#ntPair')?.disabled
      };
    });
    AV.state.trades = AV.state.trades.filter((trade) =>
      !fixtures.some((fixture) => fixture.trade.id === trade.id) && trade.id !== blank.id);
    AV.ui.editId = null;
    AV.ui.ntExecutionLocked = false;
    AV.renderNewTradeForm();
    return result;
  }, resultOnlyId);
  log('transakcje z externalId/exchangeId/extId są tylko do odczytu',
    externalIdLocks.length === 4 &&
      externalIdLocks.slice(0, 3).every((row) => row.locked && row.pairDisabled) &&
      !externalIdLocks[3].locked && !externalIdLocks[3].pairDisabled,
    JSON.stringify(externalIdLocks));
  const emptyResultState = await page.evaluate(() => {
    const state = {
      ...AV.state,
      trades: [{ id: 'ui-empty-result', date: new Date().toISOString(), account: AV.state.accounts.find((a) => a.include)?.name, result: '' }]
    };
    return { open: AV.openTrades(state).length, closed: AV.closedTrades(state).length };
  });
  log('dziennik: pusty wynik jest otwarty, nie break-even',
    emptyResultState.open === 1 && emptyResultState.closed === 0,
    JSON.stringify(emptyResultState));

  await page.evaluate(() => {
    clearTimeout(AV._pushTimer);
    AV.ui.editId = null;
    if (AV.lockInfo(AV.state).active) {
      AV.state.overrides = AV.state.overrides || [];
      AV.state.overrides.push({ date: AV.dateKey(new Date()), at: Date.now(), reason: 'E2E break-even' });
    }
    AV.showView('nowa');
    AV.renderNewTradeForm();
    AV.renderLock();
  });
  await page.fill('#ntPair', 'E2E-BE/USDT');
  await page.fill('#ntEntry', '100');
  await page.fill('#ntSl', '99');
  await page.fill('#ntTp', '103');
  await page.fill('#ntSize', '1');
  await page.click('#saveTrade');
  await page.waitForTimeout(500);
  const breakEvenId = await page.evaluate(() => AV.state.trades.find((t) => t.pair === 'E2E-BE/USDT' && !AV.isTradeClosed(t))?.id);
  if (breakEvenId) {
    await page.evaluate(async (id) => {
      clearTimeout(AV._pushTimer);
      if (AV.api.pushing && !(await AV.waitForPushIdle(15000))) throw new Error('Poprzedni zapis stanu nie zakończył się przed zamknięciem break-even.');
      clearTimeout(AV._pushTimer);
      AV.api.dirty = false;
      if (!(await AV.pushStateImmediate())) throw new Error('Nie udało się zapisać wpisu testowego break-even.');
      const response = await AV.apiFetch('/api/state');
      if (!response.ok) throw new Error('Nie udało się zweryfikować wpisu testowego break-even.');
      const payload = await response.json();
      if (typeof payload.revision === 'number') AV.api.revision = payload.revision;
      if (!(payload.state?.trades || []).some((trade) => trade.id === id)) {
        throw new Error('Wpis testowy break-even nie dotarł do serwera.');
      }
    }, breakEvenId);
    await page.evaluate((id) => AV.closeTradeModal(id), breakEvenId);
    await page.evaluate(() => {
      const exit = document.getElementById('ctExit');
      if (exit) { exit.value = '100'; exit.dispatchEvent(new Event('input', { bubbles: true })); }
    });
    await page.evaluate(() => document.getElementById('ctSave')?.click());
    await page.waitForTimeout(500);
    if (await page.evaluate((id) => AV.state.trades.find((x) => x.id === id)?.result == null, breakEvenId)) {
      await page.evaluate(async () => {
        await AV.waitForPushIdle();
        const response = await AV.apiFetch('/api/state');
        if (response.ok) AV.api.revision = (await response.json()).revision;
      });
      if (await page.locator('#ctSave').count()) await page.evaluate(() => document.getElementById('ctSave')?.click());
      await page.waitForTimeout(500);
    }
  }
  const breakEvenUi = await page.evaluate((id) => {
    const trade = AV.state.trades.find((t) => t.id === id);
    AV.renderDashMentor({ closed: trade ? [trade] : [] });
    return {
      result: trade?.result,
      mentor: trade?.mentor,
      dashTitle: document.querySelector('#dashMentor h3')?.textContent,
    };
  }, breakEvenId);
  log('break-even: komentarz i dashboard nie nazywają wyniku zyskiem', !!breakEvenId
    && breakEvenUi.result === 0
    && breakEvenUi.mentor.includes('zero (break-even)')
    && !breakEvenUi.mentor.includes('zyskiem')
    && breakEvenUi.dashTitle.includes('Wynik na zero'), JSON.stringify(breakEvenUi));

  // zarządzanie otwartą pozycją: live P&L, SL, BE, częściowe TP i usuwanie
  const manageId = await page.evaluate(async () => {
    clearTimeout(AV._pushTimer);
    if (AV.api.pushing && !(await AV.waitForPushIdle(15000))) throw new Error('Poprzedni zapis stanu nie zakończył się przed testem zarządzania pozycją.');
    clearTimeout(AV._pushTimer);
    AV.api.dirty = false;
    const id = 'ui-manage-' + Date.now();
    AV.state.trades.push({
      id, date: new Date().toISOString(), pair: 'E2E-MANAGE/USDT', dir: 'l', entry: '100', exit: 'otwarta',
      sl: '95', tp: '120', size: '2', result: null, r: null, grade: 'B', checklist: 5, checkTotal: 7,
      errors: [], emotion: 'Spokój', note: '', mentor: '', setup: 'E2E', session: 'Londyn',
      mae: null, mfe: null, durationMin: null, fee: 0, plan: false, source: 'Ręcznie',
      account: 'WEEX', broker: 'BingX', screens: {}
    });
    AV.saveNow();
    clearTimeout(AV._pushTimer);
    let saved = await AV.pushStateImmediate();
    if (!saved && AV.api.pushing) {
      await AV.waitForPushIdle(15000);
      clearTimeout(AV._pushTimer);
      AV.api.dirty = false;
      saved = await AV.pushStateImmediate();
    }
    if (!saved) throw new Error('Nie udało się zapisać wpisu testowego zarządzania pozycją.');
    const response = await AV.apiFetch('/api/state');
    if (!response.ok) throw new Error('Nie udało się zweryfikować wpisu testowego zarządzania pozycją.');
    const payload = await response.json();
    if (typeof payload.revision === 'number') AV.api.revision = payload.revision;
    if (!(payload.state?.trades || []).some((trade) => trade.id === id)) {
      throw new Error('Wpis testowy zarządzania pozycją nie dotarł do serwera.');
    }
    AV.renderAll();
    return id;
  });
  const livePnlRow = await page.evaluate((id) => {
    const original = AV.instrumentQuote;
    AV.instrumentQuote = () => ({ price: 110, chg: 0 });
    AV.renderJournal();
    const row = Array.from(document.querySelectorAll('#tbody tr')).find((tr) => tr.dataset.id === id);
    const text = row?.innerText || '';
    AV.instrumentQuote = original;
    AV.renderJournal();
    return text;
  }, manageId);
  log('dziennik: otwarta pozycja pokazuje live P&L', livePnlRow.includes('+20,00') && livePnlRow.includes('+10,00%'), livePnlRow);
  await page.evaluate((id) => AV.openTrade(id), manageId);
  const tradeDetailActions = await page.evaluate(() => ({
    fakeChart: !!document.querySelector('#tmBody .chartbox'),
    timeframeControls: document.querySelectorAll('#tmBody .tfs, #tmBody [data-tf]').length,
    setSl: document.querySelector('#tmBody [data-trade-sl]')?.textContent.trim() || ''
  }));
  log('szczegóły transakcji: bez wykresu/interwałów, z akcją ustawienia SL',
    !tradeDetailActions.fakeChart && tradeDetailActions.timeframeControls === 0 &&
      tradeDetailActions.setSl === 'Ustaw / zmień SL',
    JSON.stringify(tradeDetailActions));
  await page.click(`#tmBody [data-trade-sl="${manageId}"]`);
  await page.waitForSelector('#tradeSlValue', { timeout: 10000 });
  await page.fill('#tradeSlValue', '97');
  await page.click('#tradeSlSave');
  await page.waitForFunction((id) => {
    const trade = AV.state.trades.find((row) => row.id === id);
    const modalClosed = !document.querySelector('#gModal')?.classList.contains('on');
    return AV.pnum(trade?.sl) === 97 && modalClosed;
  }, manageId, { timeout: 15000 });
  const setSlState = await page.evaluate(async (id) => {
    const trade = AV.state.trades.find((row) => row.id === id);
    const response = await fetch('/api/state', { cache: 'no-store' });
    const payload = response.ok ? await response.json() : null;
    const persistedTrade = (payload?.state?.trades || []).find((row) => row.id === id);
    return {
      sl: trade?.sl, slNum: AV.pnum(trade?.sl), risk: trade?.risk,
      serverSl: persistedTrade?.sl, serverSlNum: AV.pnum(persistedTrade?.sl),
      serverRisk: persistedTrade?.risk, serverRiskNum: AV.pnum(persistedTrade?.risk)
    };
  }, manageId);
  log('pozycja: akcja Ustaw / zmień SL zapisuje cenę i ryzyko',
    setSlState.slNum === 97 && setSlState.risk === 6 &&
      setSlState.serverSlNum === 97 && setSlState.serverRiskNum === 6, JSON.stringify(setSlState));
  await page.evaluate((id) => AV.breakevenTrade(id), manageId);
  const beState = await page.evaluate((id) => {
    const t = AV.state.trades.find((x) => x.id === id);
    return { sl: t?.sl, be: t?.be };
  }, manageId);
  log('pozycja: zabezpieczenie BE przenosi SL na wejście', beState.sl === '100' && beState.be === true, JSON.stringify(beState));
  await page.evaluate((id) => AV.closeTradeModal(id), manageId);
  await page.waitForSelector('#ctExit', { timeout: 10000 });
  await page.click('#ctPct [data-pct="50"]');
  await page.fill('#ctExit', '110');
  await page.click('#ctSave');
  await page.waitForFunction((id) => {
    const t = AV.state.trades.find((x) => x.id === id);
    return !!t && (t.partials || []).length === 1 && !AV.isTradeClosed(t);
  }, manageId, { timeout: 15000 });
  await page.waitForFunction(async (id) => {
    const res = await fetch('/api/state', { cache: 'no-store' });
    if (!res.ok) return false;
    const data = await res.json();
    const t = (data.state?.trades || []).find((x) => x.id === id);
    return !!t && (t.partials || []).length === 1 && Number(t.size) === 1;
  }, manageId, { timeout: 15000 });
  const partialState = await page.evaluate(async (id) => {
    const t = AV.state.trades.find((x) => x.id === id);
    const res = await fetch('/api/state', { cache: 'no-store' });
    const data = res.ok ? await res.json() : { state: {} };
    const server = (data.state?.trades || []).find((x) => x.id === id);
    return {
      size: t?.size, partials: t?.partials, partialResult: t?.partialResult, open: !AV.isTradeClosed(t),
      serverSize: server?.size, serverPartials: server?.partials, serverSl: server?.sl, serverBe: server?.be
    };
  }, manageId);
  log('pozycja: częściowe TP zamyka 50% i zostawia resztę otwartą',
    partialState.open && Number(partialState.size) === 1 && partialState.partials?.length === 1 && Number(partialState.partialResult) === 10
      && Number(partialState.serverSize) === 1 && partialState.serverPartials?.length === 1 && partialState.serverSl === '100' && partialState.serverBe === true,
    JSON.stringify(partialState));
  await page.evaluate((id) => AV.closeTradeModal(id), manageId);
  await page.waitForSelector('#ctPctCustom', { timeout: 10000 });
  await page.fill('#ctPctCustom', '40');
  const customHint = await page.evaluate(() => ({
    value: document.querySelector('#ctPctCustom').value,
    activePresets: document.querySelectorAll('#ctPct .chip.on').length,
    hint: document.querySelector('#ctHint').textContent
  }));
  log('pozycja: własny procent odznacza presety i aktualizuje podgląd',
    customHint.value === '40' && customHint.activePresets === 0 && customHint.hint.includes('zamykasz 40%'), JSON.stringify(customHint));
  await page.fill('#ctPctCustom', '');
  const clearedPct = await page.evaluate(() => ({
    value: document.querySelector('#ctPctCustom').value,
    preset: document.querySelector('#ctPct .chip.on')?.dataset.pct || '',
    hint: document.querySelector('#ctHint').textContent
  }));
  log('pozycja: wyczyszczenie własnego procentu wraca do 100%',
    clearedPct.value === '' && clearedPct.preset === '100' && clearedPct.hint.includes('zamykasz 100%'), JSON.stringify(clearedPct));
  await page.fill('#ctPctCustom', '40');
  await page.fill('#ctExit', '110');
  await page.click('#ctSave');
  await page.waitForFunction((id) => {
    const t = AV.state.trades.find((x) => x.id === id);
    return !!t && (t.partials || []).length === 2 && Math.abs(Number(t.size) - 0.6) < 1e-9;
  }, manageId, { timeout: 15000 });
  await page.waitForFunction(async (id) => {
    const res = await fetch('/api/state', { cache: 'no-store' });
    if (!res.ok) return false;
    const data = await res.json();
    const t = (data.state?.trades || []).find((x) => x.id === id);
    return !!t && (t.partials || []).length === 2 && Math.abs(Number(t.size) - 0.6) < 1e-9;
  }, manageId, { timeout: 15000 });
  const customPartialState = await page.evaluate(async (id) => {
    const t = AV.state.trades.find((x) => x.id === id);
    const res = await fetch('/api/state', { cache: 'no-store' });
    const data = res.ok ? await res.json() : { state: {} };
    const server = (data.state?.trades || []).find((x) => x.id === id);
    return {
      size: t?.size, pct: t?.partials?.[1]?.pct, partials: t?.partials?.length, partialResult: t?.partialResult,
      serverSize: server?.size, serverPct: server?.partials?.[1]?.pct, serverPartials: server?.partials?.length,
      serverPartialResult: server?.partialResult, open: !AV.isTradeClosed(t)
    };
  }, manageId);
  log('pozycja: własny procent zamyka wskazaną część i zapisuje ją na serwerze',
    customPartialState.open && Number(customPartialState.size) === 0.6 && customPartialState.pct === 40
      && customPartialState.partials === 2 && Number(customPartialState.partialResult) === 14
      && Number(customPartialState.serverSize) === 0.6 && customPartialState.serverPct === 40
      && customPartialState.serverPartials === 2 && Number(customPartialState.serverPartialResult) === 14,
    JSON.stringify(customPartialState));
  await page.evaluate(async () => {
    await AV.waitForPushIdle(15000);
    AV.closeModal();
  });
  await page.evaluate((id) => AV.openTrade(id), manageId);
  await page.click('[data-trade-del="' + manageId + '"]');
  await page.click('#gConfirmOk');
  await page.waitForFunction(async (id) => {
    if (AV.state.trades.some((t) => t.id === id)) return false;
    const res = await fetch('/api/state', { cache: 'no-store' });
    if (!res.ok) return false;
    const data = await res.json();
    return !(data.state?.trades || []).some((t) => t.id === id);
  }, manageId, { timeout: 15000 });
  const deleteState = await page.evaluate(async (id) => {
    const res = await fetch('/api/state', { cache: 'no-store' });
    const data = await res.json();
    return {
      removed: !AV.state.trades.some((t) => t.id === id),
      trash: (AV.state.trash || []).some((x) => x.kind === 'trade' && x.record?.id === id),
      serverRemoved: !(data.state?.trades || []).some((t) => t.id === id),
      serverTrash: (data.state?.trash || []).some((x) => x.kind === 'trade' && x.record?.id === id)
    };
  }, manageId);
  log('dziennik: usuwanie pozycji działa i trafia do kosza', deleteState.removed && deleteState.trash && deleteState.serverRemoved && deleteState.serverTrash, JSON.stringify(deleteState));

  // odznaki: każda z 8 reguł niezależnie + dynamiczny licznik i poziom
  const badges = await page.evaluate(() => {
    const base = () => ({ accounts: [{ name: 'A', include: true }], trades: [], plans: {}, checkins: [] });
    const iso = (offset) => new Date(AV.addDays(new Date(), offset)).toISOString();
    const key = (offset) => AV.dateKey(AV.addDays(new Date(), offset));
    const trade = (offset, extra = {}) => ({ date: iso(offset), pair: 'BTC/USDT', dir: 'l', result: 10, sl: '100', grade: 'A', emotion: 'Spokój', plan: true, errors: [], ...extra });
    const plan = (state, offset, approved = true) => {
      const k = key(offset);
      state.plans[k] = { date: k, market: 'BTC', bias: 'long', approvedAt: approved ? new Date(AV.addDays(new Date(), offset)).setHours(8, 0, 0, 0) : null };
    };
    const badge = (state, index) => AV.badges(state)[index];
    const out = {};
    const empty = base();
    out.count = AV.badges(empty).length;
    out.empty = AV.badges(empty).every((b) => !b.done && b.progress === 0);
    out.emptySummary = AV.badgeSummary(AV.badges(empty));

    let s = base(); plan(s, 0); out.plan = badge(s, 0);
    s = base(); for (let i = 0; i < 7; i++) s.trades.push(trade(-i)); out.seven = badge(s, 1);
    s = base(); for (let i = 0; i < 50; i++) s.trades.push(trade(0)); out.sl50 = badge(s, 2);
    s = base(); for (let i = 0; i < 49; i++) s.trades.push(trade(0)); out.sl49 = badge(s, 2);
    s = base(); for (let i = 0; i < 5; i++) { plan(s, -i); s.trades.push(trade(-i)); } out.week = badge(s, 3);
    s = base(); for (let i = 0; i < 30; i++) plan(s, -i); out.plans30 = badge(s, 4);
    s = base(); for (let i = 0; i < 100; i++) s.trades.push(trade(0)); out.a100 = badge(s, 5);
    s = base(); for (let i = 0; i < 10; i++) s.trades.push(trade(-i)); out.fomo10 = badge(s, 6);
    s = base(); for (let i = 0; i < 10; i++) s.trades.push(trade(-i, { emotion: i === 5 ? 'FOMO' : 'Spokój' })); out.fomoBreak = badge(s, 6);
    s = base(); for (let i = 0; i < 10; i++) s.trades.push(trade(-i * 2)); out.fomoGaps = badge(s, 6);
    s = base(); for (let i = 0; i < 5; i++) { plan(s, -i * 2); s.trades.push(trade(-i * 2)); } out.weekGaps = badge(s, 3);

    const prev = new Date(new Date().getFullYear(), new Date().getMonth() - 1, 12, 12, 0, 0).toISOString();
    s = base(); s.trades.push({ ...trade(0), date: prev, result: 100 }); out.month = badge(s, 7);
    s = base(); s.trades.push({ ...trade(0), date: prev, result: 100, grade: 'C' }); out.monthC = badge(s, 7);

    s = base();
    plan(s, 0);
    for (let i = 0; i < 10; i++) s.trades.push(trade(-i, { grade: 'B', result: 0 }));
    for (let i = 0; i < 50; i++) s.trades.push(trade(0, { grade: 'B', result: 0 }));
    out.summary4 = AV.badgeSummary(AV.badges(s));
    out.live = AV.badgeSummary(AV.badges(AV.state));
    return out;
  });
  log('odznaka 1: pierwszy plan dnia', badges.plan.done && badges.plan.progress === 100, badges.plan.hint);
  log('odznaka 2: 7 dni z dziennikiem', badges.seven.done && badges.seven.progress === 100, badges.seven.hint);
  log('odznaka 3: 50 × ze stop lossem', badges.sl50.done && !badges.sl49.done && badges.sl49.hint === '49 / 50', badges.sl49.hint);
  log('odznaka 4: tydzień bez złamania zasad', badges.week.done && badges.week.progress === 100, badges.week.hint);
  log('odznaka 4: przerwy w kalendarzu nie przerywają serii', badges.weekGaps.done && badges.weekGaps.progress === 100, badges.weekGaps.hint);
  log('odznaka 5: 30 planów dnia', badges.plans30.done && badges.plans30.progress === 100, badges.plans30.hint);
  log('odznaka 6: 100 transakcji A', badges.a100.done && badges.a100.progress === 100, badges.a100.hint);
  log('odznaka 7: 10 dni bez FOMO', badges.fomo10.done && !badges.fomoBreak.done && badges.fomoBreak.hint === '5 / 10', badges.fomoBreak.hint);
  log('odznaka 7: przerwy w kalendarzu nie przerywają serii', badges.fomoGaps.done && badges.fomoGaps.progress === 100, badges.fomoGaps.hint);
  log('odznaka 8: miesiąc na plusie bez C', badges.month.done && !badges.monthC.done, badges.month.hint);
  log('odznaki: puste dane bez fałszywych postępów', badges.count === 8 && badges.empty && badges.emptySummary.done === 0 && badges.emptySummary.level === 1, JSON.stringify(badges.emptySummary));
  log('odznaki: 4 z 8 daje poziom 3', badges.summary4.done === 4 && badges.summary4.level === 3, JSON.stringify(badges.summary4));
  const summaryText = await page.locator('#badgeSummary').innerText();
  const levelText = await page.locator('#levelBadge').innerText();
  log('odznaki: dynamiczny licznik i poziom', summaryText === `${badges.live.done} z ${badges.live.total} · poziom ${badges.live.level}` && levelText === 'poziom ' + badges.live.level, summaryText + ' / ' + levelText);

  // Przywróć stan demo bezpośrednio w bazie: nowy backend blokuje
  // usuwanie transakcji przez validateTransition przy zwykłym PUT /api/state.
  await page.evaluate(async () => {
    clearTimeout(AV._pushTimer);
    clearTimeout(AV._saveTimer);
    clearTimeout(AV._planAutosaveTimer);
    if (AV.api.pushing) await AV.waitForPushIdle();
  });
  execFileSync('php', [path.join(ROOT, 'restore-api-fixture.php'), String(fixtureUserId)], {
    env: { ...process.env, ALPHA_VAULT_CONFIG: process.env.ALPHA_VAULT_CONFIG || 'tests/config.test.json' },
    input: JSON.stringify({ state: JSON.parse(apiFixtureBackup) }),
    stdio: ['pipe', 'pipe', 'pipe']
  });
  fixtureRestored = true;
  await page.reload({ waitUntil: 'load' });
  await page.waitForFunction(() => window.AV?.ready && AV.api.authenticated, null, { timeout: 15000 });
  await page.evaluate(() => { AV.schedulePush = () => {}; });
  const restoredCount = await page.evaluate(async () => {
    const response = await AV.apiFetch('/api/state');
    const payload = await response.json();
    return Array.isArray(payload.state?.trades) ? payload.state.trades.length : -1;
  });
  log('przywrócenie stanu demo', restoredCount === 47, restoredCount);

  // audyt UI: semantyka, klawiatura i spójność stanów
  const authA11y = await page.evaluate(() => {
    const auth = document.getElementById('auth'), app = document.querySelector('.app');
    const buy = document.querySelector('#auth [data-buy="solo"]');
    const academy = document.querySelector('#auth .plan a[href="https://alphamoves.pl/"]');
    const remember = document.getElementById('remember');
    auth.classList.remove('hide');
    AV.syncShellInert();
    const shown = {
      inert: app.hasAttribute('inert'),
      hidden: app.getAttribute('aria-hidden') === 'true',
      authInert: auth.hasAttribute('inert'),
      buyButton: buy?.tagName === 'BUTTON',
      academyLink: academy?.tagName === 'A' && academy?.textContent.trim() === 'Zasubskrybuj Akademię',
      rememberRole: remember?.getAttribute('role'),
      rememberTab: remember?.tabIndex,
      rememberChecked: remember?.getAttribute('aria-checked'),
      rememberExpected: remember?.classList.contains('on') ? 'true' : 'false'
    };
    auth.classList.add('hide');
    AV.syncShellInert();
    return { shown, appRestored: !app.hasAttribute('inert') && auth.hasAttribute('inert') };
  });
  log('auth: panel jest inertny, zakup jest przyciskiem, Akademia ma prawdziwy link',
    authA11y.shown.inert && authA11y.shown.hidden && !authA11y.shown.authInert
      && authA11y.shown.buyButton && authA11y.shown.academyLink && authA11y.shown.rememberRole === 'switch'
      && authA11y.shown.rememberTab === 0 && authA11y.shown.rememberChecked === authA11y.shown.rememberExpected
      && authA11y.appRestored,
    JSON.stringify(authA11y));

  await page.evaluate(() => AV.showView('ust'));
  const switchBefore = await page.evaluate(() => {
    const el = document.querySelector('[data-setting="requireReason"]');
    return { role: el.getAttribute('role'), tab: el.tabIndex, checked: el.getAttribute('aria-checked') };
  });
  await page.focus('[data-setting="requireReason"]');
  await page.keyboard.press('Space');
  const switchAfter = await page.evaluate(() => {
    const el = document.querySelector('[data-setting="requireReason"]');
    return { on: el.classList.contains('on'), checked: el.getAttribute('aria-checked') };
  });
  log('ustawienia: przełącznik działa klawiaturą i aktualizuje aria-checked',
    switchBefore.role === 'switch' && switchBefore.tab === 0 && switchBefore.checked !== switchAfter.checked
      && switchAfter.on === (switchAfter.checked === 'true'),
    JSON.stringify({ switchBefore, switchAfter }));
  await page.evaluate((checked) => {
    const el = document.querySelector('[data-setting="requireReason"]');
    if ((el.getAttribute('aria-checked') === 'true') !== (checked === 'true')) el.click();
    AV.showView('pulpit');
  }, switchBefore.checked);

  await page.evaluate(() => AV.showView('cialo'));
  await page.focus('#checkMood .chip');
  await page.keyboard.press('Space');
  await page.waitForFunction(() => document.querySelector('#checkMood .chip.on')?.getAttribute('aria-pressed') === 'true');
  const chipAfter = await page.evaluate(() => {
    const el = document.querySelector('#checkMood .chip.on');
    return { text: el?.textContent || '', pressed: document.activeElement?.getAttribute('aria-pressed'), focused: document.activeElement?.classList.contains('chip') };
  });
  log('check-in: wybór nastroju działa spacją i ma aria-pressed',
    !!chipAfter.text && chipAfter.pressed === 'true' && chipAfter.focused, JSON.stringify(chipAfter));

  await page.evaluate(() => AV.showView('trans'));
  const journalId = await page.evaluate(() => {
    const row = document.querySelector('#tbody tr[data-id]');
    if (!row) return '';
    row.focus();
    return row.dataset.id;
  });
  await page.keyboard.press('Enter');
  const journalOpened = await page.evaluate(() => ({
    open: document.getElementById('tm').classList.contains('on'),
    focused: document.getElementById('tmBody').contains(document.activeElement)
  }));
  await page.keyboard.press('Escape');
  const journalClosed = await page.evaluate(() => !document.getElementById('tm').classList.contains('on'));
  log('dziennik: wiersz otwiera szczegóły Enterem i wraca Escape',
    !!journalId && journalOpened.open && journalOpened.focused && journalClosed,
    JSON.stringify({ journalId, journalOpened, journalClosed }));

  const calcA11y = await page.evaluate(() => {
    AV.showView('kalk');
    const prev = AV.calc.accountId;
    const account = (AV.state.accounts || [])[0];
    if (account) { AV.calc.accountId = account.id; AV.applyCalcPortfolio(); }
    AV.setVal('#cBal', '1000');
    AV.setVal('#cEn', '100');
    AV.setVal('#cSl', '95');
    AV.setVal('#cTp', '115');
    AV.calcResult();
    const out = {
      currency: account?.currency || AV.calcCurrency(),
      label: document.getElementById('cBalLabel')?.textContent || '',
      mainH: document.getElementById('rMainH')?.textContent || '',
      inst: document.getElementById('cInst')?.getAttribute('aria-label'),
      en: document.getElementById('cEn')?.getAttribute('aria-label'),
      sl: document.getElementById('cSl')?.getAttribute('aria-label'),
      tp: document.getElementById('cTp')?.getAttribute('aria-label')
    };
    AV.calc.accountId = prev;
    AV.applyCalcPortfolio();
    AV.showView('pulpit');
    return out;
  });
  log('kalkulator: pola mają etykiety, a wyniki walutę wybranego konta',
    calcA11y.inst === 'Instrument' && calcA11y.en === 'Cena wejścia' && calcA11y.sl === 'Stop loss' && calcA11y.tp === 'Take profit'
      && calcA11y.label.includes(calcA11y.currency) && calcA11y.mainH.includes(calcA11y.currency),
    JSON.stringify(calcA11y));

  const contentA11y = await page.evaluate(async () => {
    const recBefore = AV.state.recordings;
    const meBefore = AV.api.me;
    AV.api.academyMaterials = { items: [] };
    AV.api.me = Object.assign({}, AV.api.me || {}, { isDemo: false });
    AV.state.recordings = AV.RECORDINGS.map((row) => Object.assign({}, row));
    AV.renderAcademy();
    const seededText = document.getElementById('recList')?.textContent || '';
    AV.state.recordings = [];
    AV.renderAcademy();
    const recText = document.getElementById('recList')?.textContent || '';
    const fakeTitle = AV.RECORDINGS?.[0]?.title || '';
    AV.state.recordings = recBefore;
    AV.api.me = meBefore;
    AV.renderAcademy();

    const mcpBefore = AV.api.mcp;
    AV.api.mcp = { proposals: [], error: 'E2E błąd MCP' };
    AV.renderMcpProposals();
    const emptyDisplay = getComputedStyle(document.getElementById('mcpPendingEmpty')).display;
    const errorDisplay = getComputedStyle(document.getElementById('mcpPendingError')).display;
    AV.api.mcp = mcpBefore;
    AV.renderMcpProposals();

    AV.toast('E2E live region');
    const toast = document.getElementById('toast');
    await new Promise((resolve) => setTimeout(resolve, 320));
    return {
      seededHidden: !fakeTitle || !seededText.includes(fakeTitle),
      recordingsEmpty: recText.includes('po pierwszym live') && (!fakeTitle || !recText.includes(fakeTitle)),
      mcpEmptyHidden: emptyDisplay === 'none',
      mcpErrorShown: errorDisplay === 'block',
      toastRole: toast.getAttribute('role'),
      toastLive: toast.getAttribute('aria-live'),
      toastVisibility: getComputedStyle(toast).visibility
    };
  });
  log('akademia: brak fikcyjnych nagrań, błąd MCP wyklucza pusty stan, toast jest live region',
    contentA11y.seededHidden && contentA11y.recordingsEmpty && contentA11y.mcpEmptyHidden && contentA11y.mcpErrorShown
      && contentA11y.toastRole === 'status' && contentA11y.toastLive === 'polite' && contentA11y.toastVisibility === 'visible',
    JSON.stringify(contentA11y));

  const escapeLayers = await page.evaluate(() => {
    AV.showView('trans');
    const id = AV.state.trades[0]?.id;
    AV.openTrade(id);
    AV.confirm({ title: 'E2E Escape' });
    return { id, both: document.querySelectorAll('.modal.on').length };
  });
  await page.keyboard.press('Escape');
  const escapeFirst = await page.evaluate(() => ({
    confirmClosed: !document.getElementById('gModal').classList.contains('on'),
    tradeOpen: document.getElementById('tm').classList.contains('on')
  }));
  await page.keyboard.press('Escape');
  const escapeSecond = await page.evaluate(() => !document.getElementById('tm').classList.contains('on'));
  log('modale: Escape zamyka tylko wierzchnią warstwę',
    !!escapeLayers.id && escapeLayers.both >= 2 && escapeFirst.confirmClosed && escapeFirst.tradeOpen && escapeSecond,
    JSON.stringify({ escapeLayers, escapeFirst, escapeSecond }));
  await page.evaluate(() => AV.showView('pulpit'));

  // bramka roli: pełnoekranowa blokada panelu
  await page.evaluate(() => {
    document.getElementById('roleGate').classList.add('on');
    AV.syncShellInert(true);
  });
  const gateVisible = await page.locator('#roleGate').isVisible();
  const gateZ = await page.locator('#roleGate').evaluate((el) => Number(getComputedStyle(el).zIndex));
  const roleGateA11y = await page.evaluate(async () => {
    const gate = document.getElementById('roleGate');
    const btn = document.getElementById('roleRecheck');
    const original = AV.apiFetch;
    const savedApi = { ...AV.api };
    let calls = 0;
    let result;
    try {
      AV.apiFetch = async () => {
        calls++;
        return new Response(JSON.stringify({ authenticated: false }), { status: 200, headers: { 'Content-Type': 'application/json' } });
      };
      btn.click();
      await new Promise((resolve) => setTimeout(resolve, 80));
      result = {
        calls,
        disabled: btn.disabled,
        gateButtons: document.querySelectorAll('#roleGate button').length,
        roleCheckIds: document.querySelectorAll('#roleCheck').length,
        appInert: document.querySelector('.app').hasAttribute('inert'),
        dialogRole: gate.getAttribute('role'),
        ariaModal: gate.getAttribute('aria-modal'),
        labelledBy: gate.getAttribute('aria-labelledby'),
        labelledByResolves: !!document.getElementById(gate.getAttribute('aria-labelledby')),
        accessibleName: document.getElementById(gate.getAttribute('aria-labelledby'))?.textContent.trim() || '',
        academyCtaHref: gate.querySelector('a[href="https://alphavault.pl/#/pulpit"]')?.getAttribute('href') || null,
        policyCopy: gate.innerText.replace(/\s+/g, ' ').trim()
      };
    } finally {
      AV.apiFetch = original;
      Object.assign(AV.api, savedApi);
      AV.syncSessionExportLinks();
    }
    return result;
  });
  const gateFocusables = await page.locator('#roleGate').evaluate((gate) =>
    Array.from(gate.querySelectorAll('a[href],button:not([disabled]),input:not([disabled]),select:not([disabled]),textarea:not([disabled]),[tabindex]:not([tabindex="-1"])'))
      .filter((el) => el.offsetParent !== null && !el.closest('[inert]'))
      .map((el) => ({ id: el.id, href: el.getAttribute('href') }))
  );
  await page.locator('#roleGate').evaluate((gate) => {
    const first = Array.from(gate.querySelectorAll('a[href],button:not([disabled]),input:not([disabled]),select:not([disabled]),textarea:not([disabled]),[tabindex]:not([tabindex="-1"])'))
      .filter((el) => el.offsetParent !== null && !el.closest('[inert]'))[0];
    first?.focus();
  });
  await page.keyboard.press('Shift+Tab');
  const gateShiftTabTrapped = await page.locator('#roleGate').evaluate((gate) =>
    document.activeElement === Array.from(gate.querySelectorAll('a[href],button:not([disabled]),input:not([disabled]),select:not([disabled]),textarea:not([disabled]),[tabindex]:not([tabindex="-1"])'))
      .filter((el) => el.offsetParent !== null && !el.closest('[inert]')).at(-1)
  );
  await page.keyboard.press('Tab');
  const gateTabTrapped = await page.locator('#roleGate').evaluate((gate) =>
    document.activeElement === Array.from(gate.querySelectorAll('a[href],button:not([disabled]),input:not([disabled]),select:not([disabled]),textarea:not([disabled]),[tabindex]:not([tabindex="-1"])'))
      .filter((el) => el.offsetParent !== null && !el.closest('[inert]'))[0]
  );
  await page.keyboard.press('Escape');
  const gateEscapeBlocked = await page.locator('#roleGate').evaluate((gate) => gate.classList.contains('on'));
  log('bramka roli blokuje panel', gateVisible && gateZ >= 150 && roleGateA11y.appInert, 'z-index ' + gateZ);
  log('bramka roli: przycisk ponownego sprawdzenia ma unikalny identyfikator i działa',
    roleGateA11y.calls === 1 && !roleGateA11y.disabled && roleGateA11y.gateButtons === 2 && roleGateA11y.roleCheckIds === 1,
    JSON.stringify(roleGateA11y));
  log('bramka dostępu: CTA prowadzi pod dokładny URL i wyjaśnia obie ścieżki dostępu',
    roleGateA11y.academyCtaHref === 'https://alphavault.pl/#/pulpit'
      && roleGateA11y.policyCopy.includes('Dostęp do panelu wymaga zaakceptowanej roli dostępu na Discordzie (community lub Alpha Vault) albo aktywnego dostępu do Akademii.'),
    JSON.stringify({ academyCtaHref: roleGateA11y.academyCtaHref, policyCopy: roleGateA11y.policyCopy }));
  log('bramka roli ma semantykę modalnego dialogu i dostępną nazwę',
    roleGateA11y.dialogRole === 'dialog'
      && roleGateA11y.ariaModal === 'true'
      && !!roleGateA11y.labelledBy
      && roleGateA11y.labelledByResolves
      && !!roleGateA11y.accessibleName,
    JSON.stringify({
      role: roleGateA11y.dialogRole,
      ariaModal: roleGateA11y.ariaModal,
      labelledBy: roleGateA11y.labelledBy,
      labelledByResolves: roleGateA11y.labelledByResolves,
      accessibleName: roleGateA11y.accessibleName
    }));
  log(
    'bramka roli utrzymuje fokus w dialogu i nie zamyka się klawiszem Escape',
    gateFocusables.length > 3 && gateShiftTabTrapped && gateTabTrapped && gateEscapeBlocked,
    JSON.stringify({ gateFocusables, gateShiftTabTrapped, gateTabTrapped, gateEscapeBlocked })
  );
  await page.evaluate(() => {
    document.getElementById('roleGate').classList.remove('on');
    AV.syncShellInert();
  });

  // wylogowanie
  const leakMarker = 'E2E-LEAK-' + Date.now();
  await page.evaluate((marker) => {
    AV.state.e2eLeakMarker = marker;
    AV.saveNow();
    clearTimeout(AV._pushTimer);
  }, leakMarker);
  await page.waitForTimeout(400);
  await page.evaluate(() => document.querySelector('#logout').click());
  await page.waitForURL(BASE + '/', { timeout: 10000 }).catch(() => {});
  await page.waitForFunction(() => window.AV?.api?.authenticated === false, null, { timeout: 10000 });
  const cacheAfterLogout = await page.evaluate((marker) => ({
    body: document.body.innerText.includes(marker),
    state: JSON.stringify(window.AV?.state || {}).includes(marker),
    keys: Object.keys(localStorage).filter((key) => key.startsWith('alphavault.')),
    sessionAuthenticated: AV.api.sessionAuthenticated,
    exportLinks: Array.from(document.querySelectorAll('[data-session-export]')).map((link) => ({
      id: link.id,
      hidden: link.hidden
    }))
  }), leakMarker);
  log('wylogowanie', await page.locator('#auth').isVisible());
  log('wylogowanie czyści prywatny cache', !cacheAfterLogout.body && !cacheAfterLogout.state
    && !cacheAfterLogout.keys.some((key) => key.startsWith('alphavault.state.v2') || key.startsWith('alphavault.state.v3')),
    JSON.stringify(cacheAfterLogout.keys));
  log('wylogowanie ukrywa linki eksportu sesyjnego',
    cacheAfterLogout.sessionAuthenticated === false
      && cacheAfterLogout.exportLinks.length > 0
      && cacheAfterLogout.exportLinks.every((link) => link.hidden),
    JSON.stringify(cacheAfterLogout.exportLinks));
  log('ui: brak nieprzechwyconych wyjątków JavaScript', pageErrors.length === 0, JSON.stringify(pageErrors.slice(0, 2)));
} catch (err) {
  console.error('\nFAIL  test przerwany:', err.message);
  results.push({ name: 'test przerwany', ok: false, info: err.message });
  process.exitCode = 1;
} finally {
  await browser.close().catch(() => {});
  if (apiFixtureBackup && fixtureUserId) {
    try {
      execFileSync('php', [path.join(ROOT, 'restore-api-fixture.php'), String(fixtureUserId)], {
        env: { ...process.env, ALPHA_VAULT_CONFIG: process.env.ALPHA_VAULT_CONFIG || 'tests/config.test.json' },
        input: JSON.stringify({ state: JSON.parse(apiFixtureBackup) }),
        stdio: ['pipe', 'pipe', 'pipe']
      });
      fixtureRestored = true;
      console.log('Cleanup: stan fixture przywrócony po UI E2E.');
    } catch (restoreError) {
      console.error('FAIL cleanup: nie udało się przywrócić stanu fixture:', restoreError.message);
      process.exitCode = 1;
    }
  }
}

const failed = results.filter((r) => !r.ok);
console.log(`\n${results.length - failed.length}/${results.length} PASS`);
if (consoleErrors.length) console.log('Console errors:', consoleErrors.slice(0, 10));
if (pageErrors.length) console.log('Page errors:', pageErrors.slice(0, 10));
if (failed.length) process.exitCode = 1;
