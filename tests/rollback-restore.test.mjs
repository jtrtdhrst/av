#!/usr/bin/env node
// Isolated release rollback regression. This never touches LH or real customer data.
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { spawnSync } from 'node:child_process';

const root = fs.mkdtempSync(path.join(os.tmpdir(), 'av-exact-rollback-'));
const live = path.join(root, 'public_html', 'alphavault.pl');
const app = path.join(live, '.app');
const backups = path.join(root, 'backups');
const id = '20261208T213300Z';
function put(relative, value) {
  const full = path.join(root, relative);
  fs.mkdirSync(path.dirname(full), { recursive: true });
  fs.writeFileSync(full, value);
}
function get(relative) { return fs.readFileSync(path.join(root, relative), 'utf8'); }
function invoke(command, args) {
  const run = spawnSync(command, args, { encoding: 'utf8' });
  assert.equal(run.error, undefined, run.error?.message);
  return run;
}
try {
  fs.mkdirSync(backups, { recursive: true });
  const pub = 'public_html/alphavault.pl';
  const papp = pub + '/.app';
  put(pub + '/index.static.html', 'SAFE_SHELL');
  put(pub + '/.htaccess', 'SAFE_APACHE');
  put(pub + '/js/state.js', 'SAFE_JS');
  put(pub + '/uploads/avatar.jpg', 'USER_ORIGINAL');
  put(pub + '/tmp/cache.json', 'RUNTIME_ORIGINAL');
  put(pub + '/.well-known/acme-challenge', 'ACME_ORIGINAL');
  put(pub + '/app-path.php', 'POINTER_ORIGINAL');
  for (const dir of ['app', 'bin', 'cron', 'db', 'config']) {
    put(papp + '/' + dir + '/original.php', 'SAFE_' + dir);
  }
  put(papp + '/config.json', 'SAFE_PRIVATE_CONFIG');
  put(papp + '/.htaccess', 'Require all denied');
  put(papp + '/config/discord_event_rules.json', 'USER_RULES_ORIGINAL');
  put(papp + '/logs/runtime.log', 'RUNTIME_LOG_ORIGINAL');
  put(papp + '/.runtime/session.txt', 'RUNTIME_SESSION_ORIGINAL');
  put(papp + '/vendor/installed.txt', 'VENDOR_ORIGINAL');
  for (const [part, base, name] of [
    ['public', path.dirname(live), path.basename(live)],
    ['app', path.dirname(app), path.basename(app)]
  ]) {
    const tar = invoke('tar', ['-czf', path.join(backups, id + '-' + part + '.tar.gz'), '-C', base, name]);
    assert.equal(tar.status, 0, tar.stderr);
  }
  const jsPath = path.join(root, pub, 'js/state.js');
  const appPath = path.join(root, papp, 'app/original.php');
  const originalJsTimes = fs.statSync(jsPath);
  const originalAppTimes = fs.statSync(appPath);
  put(pub + '/index.static.html', 'BROKEN_SHELL');
  // Equal length and identical mtime must not hide a changed file during rollback.
  put(pub + '/js/state.js', 'BAD_JS!');
  put(pub + '/release.json', '{"sha":"BROKEN_RELEASE"}');
  put(pub + '/new-broken.js', 'REMOVE_ME');
  put(pub + '/uploads/avatar.jpg', 'USER_NEW_UPLOAD');
  put(pub + '/tmp/cache.json', 'RUNTIME_NEW');
  put(pub + '/.well-known/acme-challenge', 'ACME_NEW');
  put(pub + '/app-path.php', 'POINTER_NEW');
  put(papp + '/app/original.php', 'BAD_APP!');
  fs.utimesSync(jsPath, originalJsTimes.atime, originalJsTimes.mtime);
  fs.utimesSync(appPath, originalAppTimes.atime, originalAppTimes.mtime);
  put(papp + '/app/new-broken.php', 'REMOVE_ME');
  put(papp + '/config/broken.ini', 'REMOVE_ME');
  put(papp + '/config.json', 'BROKEN_PRIVATE_CONFIG');
  put(papp + '/config/discord_event_rules.json', 'USER_NEW_RULES');
  put(papp + '/logs/runtime.log', 'RUNTIME_NEW_LOG');
  put(papp + '/.runtime/session.txt', 'RUNTIME_NEW_SESSION');
  put(papp + '/vendor/installed.txt', 'VENDOR_NEW');

  const restore = invoke('bash', ['scripts/restore-alphavault.sh', backups, live, app, id]);
  assert.equal(restore.status, 0, restore.stderr || restore.stdout);
  assert.equal(get(pub + '/index.static.html'), 'SAFE_SHELL');
  assert.equal(get(pub + '/js/state.js'), 'SAFE_JS');
  assert.equal(get(papp + '/app/original.php'), 'SAFE_app');
  assert.equal(get(papp + '/config.json'), 'SAFE_PRIVATE_CONFIG');
  assert.ok(!fs.existsSync(path.join(root, pub, 'release.json')), 'Failed release SHA marker must be removed');
  assert.ok(!fs.existsSync(path.join(root, pub, 'new-broken.js')), 'Failed release JS must be removed');
  assert.ok(!fs.existsSync(path.join(root, papp, 'app/new-broken.php')), 'Failed PHP code must be removed');
  assert.ok(!fs.existsSync(path.join(root, papp, 'config/broken.ini')), 'Failed config code must be removed');
  assert.equal(get(pub + '/uploads/avatar.jpg'), 'USER_NEW_UPLOAD');
  assert.equal(get(pub + '/tmp/cache.json'), 'RUNTIME_NEW');
  assert.equal(get(pub + '/.well-known/acme-challenge'), 'ACME_NEW');
  assert.equal(get(pub + '/app-path.php'), 'POINTER_NEW');
  assert.equal(get(papp + '/config/discord_event_rules.json'), 'USER_NEW_RULES');
  assert.equal(get(papp + '/logs/runtime.log'), 'RUNTIME_NEW_LOG');
  assert.equal(get(papp + '/.runtime/session.txt'), 'RUNTIME_NEW_SESSION');
  assert.equal(get(papp + '/vendor/installed.txt'), 'VENDOR_NEW');

  put(pub + '/release.json', 'DO_NOT_TOUCH_ON_MISSING_PAIR');
  fs.unlinkSync(path.join(backups, id + '-app.tar.gz'));
  const missing = invoke('bash', ['scripts/restore-alphavault.sh', backups, live, app, id]);
  assert.notEqual(missing.status, 0, 'Missing app archive must refuse restore');
  assert.equal(get(pub + '/release.json'), 'DO_NOT_TOUCH_ON_MISSING_PAIR');
  const malformed = invoke('bash', ['scripts/restore-alphavault.sh', backups, live, app, '../old']);
  assert.notEqual(malformed.status, 0, 'Malformed backup ID must be refused');
  assert.equal(get(pub + '/release.json'), 'DO_NOT_TOUCH_ON_MISSING_PAIR');
  console.log('Exact release-managed rollback and runtime preservation: PASS');
} finally {
  fs.rmSync(root, { recursive: true, force: true });
}
