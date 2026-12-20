'use strict';

const { test } = require('node:test');
const assert = require('node:assert');
const { buildMissionState } = require('../src/agent/mission-state');

let seq = 0;
function call(name, args, result) {
  const id = `c${++seq}`;
  return [
    { role: 'assistant', content: null, tool_calls: [{ id, type: 'function', function: { name, arguments: JSON.stringify(args) } }] },
    { role: 'tool', tool_call_id: id, content: JSON.stringify(result) }
  ];
}

test('empty or tool-less sessions produce no state', () => {
  assert.strictEqual(buildMissionState([]), '');
  assert.strictEqual(buildMissionState(null), '');
  assert.strictEqual(buildMissionState([{ role: 'assistant', content: 'hi' }]), '');
});

test('summarises goal, applied changes, reads and commands', () => {
  const messages = [
    { role: 'user', content: '[Workspace]\nroot\n[/Workspace]\nAdd retry logic to the uploader' },
    ...call('read_text_file', { path: 'src/upload.js' }, { path: 'src/upload.js', content: 'x' }),
    ...call('propose_plan', { summary: 'retry', operations: [{ op: 'patch_text_file', target: 'src/upload.js' }, { op: 'write_text_file', target: 'test/upload.test.js' }] }, { status: 'applied' }),
    ...call('run_command', { command: 'npm test' }, { status: 'ok', exit_code: 0 }),
    { role: 'user', content: 'now also log each retry' }
  ];
  const s = buildMissionState(messages);
  assert.ok(s.includes('Goal: Add retry logic to the uploader'));
  assert.ok(!s.includes('[Workspace]'));
  assert.ok(s.includes('Latest request: now also log each retry'));
  assert.ok(s.includes('src/upload.js (patched)'));
  assert.ok(s.includes('test/upload.test.js (written)'));
  assert.ok(s.includes('Recently read: src/upload.js'));
  assert.ok(s.includes('npm test` -> exit 0'));
  assert.ok(!s.includes('Open problems'));
});

test('failed plans and commands are open problems until a later success clears them', () => {
  const failing = [
    { role: 'user', content: 'fix it' },
    ...call('propose_plan', { summary: 'edit', operations: [{ op: 'patch_text_file', target: 'a.js' }] }, { status: 'validation_failed', errors: [{ message: 'find text not unique' }] }),
    ...call('run_command', { command: 'npm test' }, { status: 'ok', exit_code: 1 })
  ];
  const s = buildMissionState(failing);
  assert.ok(s.includes('Open problems'));
  assert.ok(s.includes('validation_failed: find text not unique'));
  assert.ok(s.includes('exit 1'));
  assert.ok(!s.includes('Applied changes'));

  const fixed = [
    ...failing,
    ...call('propose_plan', { summary: 'edit again', operations: [{ op: 'patch_text_file', target: 'a.js' }] }, { status: 'applied' }),
    ...call('run_command', { command: 'npm test' }, { status: 'ok', exit_code: 0 })
  ];
  const s2 = buildMissionState(fixed);
  assert.ok(!s2.includes('Open problems'));
  assert.ok(s2.includes('a.js (patched)'));
});

test('survives compacted, non-JSON and invalid tool results, and respects the byte budget', () => {
  const messages = [
    { role: 'user', content: 'goal '.repeat(200) },
    { role: 'assistant', content: null, tool_calls: [{ id: 'bad1', function: { name: '__invalid_tool_json__', arguments: '{}' } }] },
    { role: 'tool', tool_call_id: 'bad1', content: 'not json at all' },
    { role: 'assistant', content: null, tool_calls: [{ id: 'x1', function: { name: 'search_text', arguments: '{oops' } }] },
    { role: 'tool', tool_call_id: 'x1', content: '{"compacted":true}' }
  ];
  for (let i = 0; i < 40; i++) {
    messages.push(...call('propose_plan', { summary: 's', operations: [{ op: 'write_text_file', target: `src/file-number-${i}.js` }] }, { status: 'applied' }));
  }
  const s = buildMissionState(messages, { maxBytes: 600 });
  assert.ok(s.length > 0);
  assert.ok(Buffer.byteLength(s, 'utf8') <= 603);
});
