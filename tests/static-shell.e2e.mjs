#!/usr/bin/env node
/** Static shell must be byte-identical to current anonymous PHP root output. */
import assert from 'node:assert/strict';
import fs from 'node:fs/promises';
import { execFileSync } from 'node:child_process';
const base = process.env.APP_URL || 'http://127.0.0.1:4173';

execFileSync('php', ['scripts/build-static-shell.php'], { stdio: 'pipe' });
const built = await fs.readFile('public/index.static.html', 'utf8');
assert.ok(built.startsWith('<!doctype html>'));
const response = await fetch(base + '/?parity=1', { cache: 'no-store' });
assert.equal(response.status, 200);
const dynamic = await response.text();
assert.equal(built, dynamic, 'Apache-ready shell must match exact PHP body');
assert.equal(response.headers.get('cache-control'), 'no-store');
const csp = response.headers.get('content-security-policy');
const htaccess = await fs.readFile('public/.htaccess', 'utf8');
const configuredCsp = htaccess.match(/Header always set Content-Security-Policy "([^"]+)"/)?.[1];
assert.ok(configuredCsp, 'Apache static shell must declare a CSP');
assert.equal(configuredCsp, csp, 'Apache static-shell CSP must equal existing PHP policy');
assert.match(csp, /(?:^|; )frame-src 'self' https:\/\/www\.youtube\.com(?:;|$)/, 'Academy YouTube recordings must be allowed to embed');
assert.match(csp, /(?:^|; )frame-ancestors 'none'(?:;|$)/, 'Do not permit third-party framing of Alpha Vault');
assert.doesNotMatch(csp, /frame-src[^;]*\*/, 'Never allow arbitrary third-party frames');
assert.match(htaccess, /Header always set Cache-Control "no-store"/);
assert.match(htaccess, /Header always set Permissions-Policy "camera=\(\), microphone=\(\), geolocation=\(\)"/);
assert.match(htaccess, /Header always set Cross-Origin-Opener-Policy "same-origin"/);
assert.match(htaccess, /Header always set Strict-Transport-Security "max-age=31536000; includeSubDomains"/);
assert.match(htaccess, /RewriteCond %\{REQUEST_METHOD\} \^\(GET\|HEAD\)\$/);
assert.match(htaccess, /RewriteRule \^\$ index\.static\.html \[L\]/);
const versions = [...built.matchAll(/src="js\/[A-Za-z0-9._-]+\.js\?v=(\d+)"/g)];
assert.ok(versions.length >= 8, 'all UI modules remain versioned');
assert.ok(versions.every(x => x[1] === versions[0][1]), 'asset version must stay consistent');
console.log('PASS byte-exact homepage, JS versioning, Apache CSP/headers and GET-only rewrite');
