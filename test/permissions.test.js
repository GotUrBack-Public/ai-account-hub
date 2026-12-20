'use strict';

const test = require('node:test');
const assert = require('node:assert');
const { decideCommandPolicy, assessCommandRisk, normalizePermissionMode } = require('../src/agent/command-safety');

const decide = (mode, cmd) => decideCommandPolicy(mode, cmd, assessCommandRisk(cmd));

test('supervised never auto-runs commands', () => {
  assert.strictEqual(decide('supervised', 'npm test').auto, false);
  assert.strictEqual(decide('supervised', 'git status').auto, false);
});

test('allow_some auto-runs verification and read-only commands', () => {
  assert.strictEqual(decide('allow_some', 'npm test').auto, true);
  assert.strictEqual(decide('allow_some', 'npm run typecheck').auto, true);
  assert.strictEqual(decide('allow_some', 'git status').auto, true);
  assert.strictEqual(decide('allow_some', 'Get-ChildItem src').auto, true);
});

test('allow_some asks for unknown, chained or multi-line commands', () => {
  assert.strictEqual(decide('allow_some', 'node build.js').auto, false);
  assert.strictEqual(decide('allow_some', 'npm test; node evil.js').auto, false);
  assert.strictEqual(decide('allow_some', 'git status | clip').auto, false);
  assert.strictEqual(decide('allow_some', 'npm test\nnode evil.js').auto, false);
});

test('turbo runs normal commands but high-risk commands always ask', () => {
  assert.strictEqual(decide('turbo', 'node build.js').auto, true);
  assert.strictEqual(decide('turbo', 'Remove-Item -Recurse -Force .\\src').auto, false);
  assert.strictEqual(decide('turbo', 'git reset --hard').auto, false);
  assert.strictEqual(decide('allow_some', 'git reset --hard').auto, false);
});

test('normalizePermissionMode migrates the legacy auto-apply flag', () => {
  assert.strictEqual(normalizePermissionMode(undefined, true), 'allow_some');
  assert.strictEqual(normalizePermissionMode(undefined, false), 'supervised');
  assert.strictEqual(normalizePermissionMode('turbo', false), 'turbo');
  assert.strictEqual(normalizePermissionMode('bogus', false), 'supervised');
});
