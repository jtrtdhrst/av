#!/usr/bin/env node
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';

const workflow = readFileSync('.github/workflows/monitor-production.yml', 'utf8');
assert.match(workflow, /workflow_run:\s*\n\s*workflows:\s*\["Deploy AlphaVault"\]/,
  'Monitor must react to the native deployment workflow');
assert.match(workflow, /types:\s*\[completed\]/,
  'Monitor must check deployments after completion');
assert.match(workflow, /branches:\s*\[main\]/,
  'Only main-branch deployment events may trigger monitoring');
assert.match(workflow, /workflow_run\.head_repository\.full_name == github\.repository/,
  'Deployment readback must stay scoped to the current repository');
assert.match(workflow, /workflow_run\.head_branch == 'main'/,
  'Deployment readback must stay scoped to main');
assert.match(workflow, /cron:\s*["']7,22,37,52 \* \* \* \*["']/,
  'Scheduled checks should avoid GitHub Actions beginning-of-hour congestion');
assert.match(workflow, /group:\s*monitor-production-\$\{\{ github\.event_name \}\}/,
  'Scheduled checks must not cancel independent post-deploy checks');
assert.match(workflow, /github\.event\.workflow_run\.head_sha/,
  'Post-deploy monitoring must record the upstream release commit');
for (const path of ['/api/health', '/docs/', '/.app/config.json']) {
  assert.ok(workflow.includes(path), `Existing production health probe ${path} must remain`);
}
console.log('Monitor workflow deployment trigger and existing health guardrails: PASS');
