#!/usr/bin/env node
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { spawnSync } from 'node:child_process';

const monitor = readFileSync('.github/workflows/monitor-production.yml', 'utf8');
const deploy = readFileSync('.github/workflows/deploy-alphavault.yml', 'utf8');
const releaseScript = readFileSync('scripts/deploy-alphavault.sh', 'utf8');
assert.match(monitor, /workflow_run:\s*\n\s*workflows:\s*\["Deploy AlphaVault"\]/);
assert.match(monitor, /types:\s*\[completed\]/);
assert.match(monitor, /branches:\s*\[main\]/);
assert.match(monitor, /workflow_run\.head_repository\.full_name == github\.repository/);
assert.match(monitor, /workflow_run\.head_branch == 'main'/);
assert.match(monitor, /workflow_run\.conclusion == 'success'/);
assert.match(monitor, /cron:\s*["']7,22,37,52 \* \* \* \*["']/);
assert.ok(monitor.includes('monitor-production-${{ github.event_name }}-${{ github.event.workflow_run.id || github.ref }}'),
  'Every completed deployment must retain its own independent monitor run');
assert.ok(monitor.includes('needs: [verify-deploy]'));
assert.ok(monitor.includes("needs.verify-deploy.outputs.deployed == 'true'"));
assert.match(monitor, /\.sha == \$sha/);
assert.match(deploy, /id: verify_production/);
assert.match(deploy, /Restore fresh backup after late E2E failure/);
assert.match(deploy, /steps\.verify_production\.outcome == 'failure'/);
assert.match(deploy, /\.av-release-backup-created/);
assert.match(deploy, /ROLLBACK: "true"/);
assert.match(deploy, /ROLLBACK_BACKUP_ID=.*\.av-release-backup-created/);
assert.match(releaseScript, /BACKUP_ID="\$\{ROLLBACK_BACKUP_ID:-\}"/);
assert.match(releaseScript, /Invalid backup identifier/);
assert.match(releaseScript, /Automatic rollback requires a nonempty backup ID/);
assert.match(deploy, /ROLLBACK_REQUIRE_ID=true/);
assert.match(deploy, /ROLLBACK_REQUIRE_ID: "true"/);
assert.match(releaseScript, /test ! -e "\$BACKUP_DIR\/\$TS-public\.tar\.gz"/);
assert.match(releaseScript, /test ! -e "\$BACKUP_DIR\/\$TS-app\.tar\.gz"/);

// Exercise the exact automatic-ID guard extracted from the release script.
const guardStart = releaseScript.indexOf('  BACKUP_ID="${ROLLBACK_BACKUP_ID:-}"');
const guardEnd = releaseScript.indexOf('  if [ -z "$BACKUP_ID" ]; then', guardStart);
assert.ok(guardStart >= 0 && guardEnd > guardStart, 'Backup guard must be present before manual fallback');
const autoIdGuard = releaseScript.slice(guardStart, guardEnd);
const runBackupGuard = (requireId, backupId) => spawnSync('bash', ['-c',
  'set -euo pipefail; fail() { exit 91; }; ' + autoIdGuard], {
  env: { ...process.env, ROLLBACK_REQUIRE_ID: requireId ? 'true' : 'false', ROLLBACK_BACKUP_ID: backupId },
  encoding: 'utf8'
});
assert.equal(runBackupGuard(true, '').status, 91, 'Empty automatic backup marker must fail closed');
assert.equal(runBackupGuard(true, '20261208T213000Z').status, 0, 'Valid explicit backup ID is accepted');
assert.equal(runBackupGuard(false, '').status, 0, 'Manual rollback may select newest paired backup');

assert.match(releaseScript, /test -s '\$LATEST_PUBLIC' && test -s '\$LATEST_APP'/);
assert.match(releaseScript, /test -d "\$DEPLOY_PATH"/);
assert.match(releaseScript, /test -d "\$APP_PATH"/);
assert.match(releaseScript, /test -s "\$BACKUP_DIR\/\$TS-public\.tar\.gz"/);
assert.match(releaseScript, /test -s "\$BACKUP_DIR\/\$TS-app\.tar\.gz"/);
assert.match(deploy, /Publish verified release provenance/);
assert.match(deploy, /name: alphavault-release-provenance/);
assert.match(monitor, /gh run download .*alphavault-release-provenance/);
assert.match(monitor, /release_sha: \$\{\{ steps\.gate\.outputs\.release_sha \}\}/);
assert.match(monitor, /RELEASE_SHA: \$\{\{ needs\.verify-deploy\.outputs\.release_sha \}\}/);
assert.ok(!monitor.includes('RELEASE_SHA: ${{ github.event.workflow_run.head_sha }}'),
  'Must not attribute deployed revision from workflow_run head SHA');
assert.match(monitor, /Mark failed deployment health as rollback \/ recovery check/);
assert.match(monitor, /github\.event\.workflow_run\.conclusion == 'failure'/);
assert.match(deploy, /Stamp immutable release revision/);
assert.match(deploy, /public\/release\.json/);
assert.match(deploy, /cmp -s public\/release\.json \/tmp\/av-deploy-release\.json/);
assert.match(deploy, /cmp -s public\/release\.json \/tmp\/alphavault-release\.json/);

// Exercise the precise jq expression embedded in the actual monitoring workflow,
// not a separate reimplementation that might accidentally accept dry runs.
const begin = monitor.indexOf("if printf '%s' \"$jobs\" | jq -e '");
const end = monitor.indexOf("' >/dev/null; then", begin + 1);
assert.ok(begin >= 0 && end > begin, 'Expected upstream job-evidence gate');
const predicate = monitor.slice(begin + "if printf '%s' \"$jobs\" | jq -e '".length, end).trim();
const check = (jobs) => {
  const result = spawnSync('jq', ['-e', predicate], {
    input: JSON.stringify({ jobs }), encoding: 'utf8'
  });
  assert.equal(result.error, undefined, result.error?.message);
  assert.ok([0, 1, 4].includes(result.status), result.stderr);
  return result.status === 0;
};
const run = (conclusion, e2e) => ({
  name: 'Deploy AlphaVault to alphavault.pl',
  conclusion,
  steps: [{ name: 'Deploy', conclusion }, { name: 'Verify production E2E', conclusion: e2e }]
});
assert.equal(check([run('success', 'success')]), true, 'A verified deploy must be eligible');
assert.equal(check([run('success', 'skipped')]), false, 'A dry run must not masquerade as a deployment');
assert.equal(check([run('skipped', 'skipped')]), false, 'A skipped deploy must not count');
assert.equal(check([run('failure', 'skipped')]), false, 'A failed deploy must not count');
assert.equal(check([run('success', 'failure')]), false, 'Failed production E2E must block attribution');
assert.equal(check([{ name: 'Unrelated job', conclusion: 'success', steps: [] }]), false);
assert.equal(check([]), false, 'Empty job list must never count as a deploy');
for (const path of ['/api/health', '/docs/', '/.app/config.json']) {
  assert.ok(monitor.includes(path), `Existing production health probe ${path} must remain`);
}
console.log('Production monitoring: upstream eligibility, release provenance and negative-path gates PASS');
