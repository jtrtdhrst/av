#!/usr/bin/env node
/** Real UI navigation test. Intercepts Stripe before loading checkout or submitting payment. */
import assert from 'node:assert/strict';
import fs from 'node:fs';
import { chromium } from 'playwright-core';

const CHECKOUT_URL = 'https://buy.stripe.com/eVqaEX1Le20vcdLdNQ0kE02';
const ACADEMY_URL = 'https://alphamoves.pl/';
const BASE = process.env.APP_URL || 'http://127.0.0.1:4173';
const chrome = [process.env.CHROME_PATH, '/usr/bin/google-chrome', '/usr/bin/chromium']
  .find((path) => path && fs.existsSync(path));
if (!chrome) throw new Error('Chrome required for actual checkout CTA E2E');

const browser = await chromium.launch({ executablePath: chrome, headless: true, args: ['--no-sandbox'] });
try {
  const context = await browser.newContext({ baseURL: BASE });
  const page = await context.newPage();
  const pageErrors = [];
  page.on('pageerror', (err) => pageErrors.push(err.message));
  await page.goto('/', { waitUntil: 'load' });
  await page.waitForFunction(() => window.AV?.ready === true, null, { timeout: 20000 });

  const offer = await page.evaluate(() => {
    const purchase = document.querySelector('#auth .plan [data-buy="solo"]');
    const demo = document.querySelector('#auth .plan [data-demo="solo"]');
    const academy = document.querySelector('#auth .plan a[href="https://alphamoves.pl/"]');
    return {
      purchase: purchase?.textContent.trim(),
      demo: demo?.textContent.trim(),
      academy: academy?.href,
      oldDisclaimer: document.body.textContent.includes('Te przyciski demo nie inicjują płatności'),
      oldQuestion: document.body.textContent.includes('Czym jest Akademia Alpha Moves?')
    };
  });
  assert.match(offer.purchase, /Kup Alpha Vault/);
  assert.equal(offer.demo, 'Podgląd planu · demo');
  assert.equal(offer.academy, ACADEMY_URL);
  assert.equal(offer.oldDisclaimer, false);
  assert.equal(offer.oldQuestion, false);

  await page.click('#auth [data-demo="solo"]');
  assert.equal(await page.locator('#buyModeLabel').textContent(), 'Podgląd planu · demo');
  assert.match(await page.locator('#buyIntro').textContent(), /Nie zawierasz subskrypcji/);
  assert.equal(await page.locator('#buyGo').textContent(), 'Kontynuuj podgląd · demo');
  assert.equal(await page.locator('#buyGo').isEnabled(), true);
  assert.equal(await page.locator('#buyM [data-ck]:visible').count(), 0);
  const stateBeforePreview = await page.evaluate(() => JSON.stringify({
    subscription: AV.state.subscription,
    entitlement: AV.api.me?.subscription ?? null,
    authenticated: AV.api.authenticated
  }));
  await page.click('#buyGo');
  assert.match(await page.locator('#gBody').textContent(), /Nie zawierasz subskrypcji/);
  assert.match(await page.locator('#gBody').textContent(), /BingX/);
  assert.equal(await page.locator('#activateDemo').count(), 0, 'preview must not offer activating a fake subscription');
  const stateAfterPreview = await page.evaluate(() => JSON.stringify({
    subscription: AV.state.subscription,
    entitlement: AV.api.me?.subscription ?? null,
    authenticated: AV.api.authenticated
  }));
  assert.equal(stateAfterPreview, stateBeforePreview, 'preview must not mutate subscription, entitlement or authentication');
  await page.locator('[data-gclose]').last().click();

  await page.click('#auth [data-buy="solo"]');
  assert.equal(await page.locator('#buyModeLabel').textContent(), 'Zakup subskrypcji · Stripe');
  assert.equal(await page.locator('#buyGo').getAttribute('data-stripe-url'), CHECKOUT_URL);
  assert.equal(await page.locator('#buyGo').isDisabled(), true);
  assert.equal(await page.locator('#buyM [data-ck]:visible').count(), 3);
  await page.locator('#buyM [data-ck]').nth(0).click();
  await page.locator('#buyM [data-ck]').nth(1).click();
  assert.equal(await page.locator('#buyGo').isDisabled(), true, '2 of 3 confirmations must not allow payment');
  await page.locator('#buyM [data-ck]').nth(2).click();
  assert.equal(await page.locator('#buyGo').isEnabled(), true);
  await page.locator('#buyM [data-ck]').nth(1).click();
  assert.equal(await page.locator('#buyGo').isDisabled(), true, 'unchecking confirmation must relock payment');
  await page.locator('#buyM [data-ck]').nth(1).click();

  // Intercept the *actual* outgoing browser request. No checkout session or payment is submitted.
  let attemptedUrl;
  await page.route('https://buy.stripe.com/**', (route) => {
    attemptedUrl = route.request().url();
    return route.abort();
  });
  await page.locator('#buyGo').click({ noWaitAfter: true }).catch(() => {});
  await page.waitForTimeout(1000);
  assert.equal(attemptedUrl, CHECKOUT_URL, 'buy button must navigate to real customer-facing Stripe link');
  assert.deepEqual(pageErrors, [], 'no browser JavaScript errors');
  console.log('PASS Stripe checkout CTA: verified link, three consents, demo isolation, academy redirect, no payment');
} finally {
  await browser.close();
}
