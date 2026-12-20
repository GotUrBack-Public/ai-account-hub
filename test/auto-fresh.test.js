'use strict';

const { test } = require('node:test');
const assert = require('node:assert');
const { shouldAutoFreshChat, AUTO_FRESH_THREAD_BYTES, HEAVY_THREAD_BYTES } = require('../src/agent/token-saver');
const { WebViewChatClient } = require('../src/agent/chat-client');

test('stays in the same chat until the thread is heavy', () => {
  assert.strictEqual(shouldAutoFreshChat({ threadBytes: 1000 }), false);
  assert.strictEqual(shouldAutoFreshChat({ threadBytes: AUTO_FRESH_THREAD_BYTES - 1 }), false);
  assert.strictEqual(shouldAutoFreshChat({ threadBytes: AUTO_FRESH_THREAD_BYTES }), true);
});

test('the automatic threshold is well above the UI heavy hint', () => {
  assert.ok(AUTO_FRESH_THREAD_BYTES > HEAVY_THREAD_BYTES);
});

test('a cooldown prevents back-to-back fresh chats', () => {
  const base = { threadBytes: AUTO_FRESH_THREAD_BYTES + 5000 };
  assert.strictEqual(shouldAutoFreshChat({ ...base, turnsSinceFresh: 0 }), false);
  assert.strictEqual(shouldAutoFreshChat({ ...base, turnsSinceFresh: 3 }), false);
  assert.strictEqual(shouldAutoFreshChat({ ...base, turnsSinceFresh: 4 }), true);
  assert.strictEqual(shouldAutoFreshChat(base), true);
});

test('never switches chats mid-attachment or when disabled', () => {
  const heavy = { threadBytes: AUTO_FRESH_THREAD_BYTES * 2 };
  assert.strictEqual(shouldAutoFreshChat({ ...heavy, hasAttachments: true }), false);
  assert.strictEqual(shouldAutoFreshChat({ ...heavy, enabled: false }), false);
});

test('threshold and cooldown can be overridden', () => {
  assert.strictEqual(shouldAutoFreshChat({ threadBytes: 5000, thresholdBytes: 4000 }), true);
  assert.strictEqual(shouldAutoFreshChat({ threadBytes: 5000, thresholdBytes: 4000, turnsSinceFresh: 1, cooldownTurns: 2 }), false);
});

test('a fresh-thread prompt clearly preserves the current task above carryover context', () => {
  const client = new WebViewChatClient({ sendPromptToWebView: async () => ({}) });
  const prompt = client._buildWebPrompt([
    { role: 'system', content: 'system' },
    { role: 'user', content: 'proceed' },
    { role: 'assistant', content: 'I read src/multi-ai-router.js.' },
    { role: 'assistant', content: 'I read src/ui/renderer.js.' },
    { role: 'assistant', content: 'I read src/main.js.' },
    { role: 'assistant', content: 'The current provider selection appears sound.' },
    { role: 'assistant', content: 'Need to inspect the workspace changes.' },
    { role: 'assistant', content: 'There is a short carryover summary.' },
    { role: 'assistant', content: 'Continuing from the previous work.' },
    { role: 'user', content: 'Please fix the incorrect fallback selection.' }
  ], true);

  assert.match(prompt, /CURRENT USER REQUEST \(the task to handle now\):\nPlease fix the incorrect fallback selection\./);
  assert.match(prompt, /PRIOR MISSION SUMMARY \(context only\)/);
  assert.match(prompt, /Goal: proceed/);
  assert.match(prompt, /PRIOR CONVERSATION EXCERPTS \(context only\)/);
  assert.ok(
    prompt.indexOf('CURRENT USER REQUEST') < prompt.indexOf('PRIOR MISSION SUMMARY'),
    'the latest user request should precede carryover context'
  );
  assert.doesNotMatch(
    prompt.slice(prompt.indexOf('PRIOR CONVERSATION EXCERPTS')),
    /Please fix the incorrect fallback selection\./,
    'the current request should not be buried in the prior-turn excerpt'
  );
});

test('a continuing thread also labels the latest request as the task', () => {
  const client = new WebViewChatClient({ sendPromptToWebView: async () => ({}) });
  const prompt = client._buildWebPrompt([
    { role: 'system', content: 'system' },
    { role: 'user', content: 'Update the router fallback behavior.' },
    { role: 'assistant', content: 'I inspected the router.' },
    { role: 'user', content: 'Add a regression test for provider fallback.' }
  ], false);

  assert.match(prompt, /CURRENT USER REQUEST \(the task to handle now\):\nAdd a regression test for provider fallback\./);
  assert.doesNotMatch(prompt, /Update the router fallback behavior/);
});
