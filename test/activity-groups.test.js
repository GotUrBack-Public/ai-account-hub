'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const { groupActivityEntries } = require('../src/ui/activity-groups');

test('activity groups preserve order and combine adjacent related steps', () => {
  const entries = [
    { text: 'Reading src/main.js' },
    { text: 'Searching text "AgentSession"' },
    { text: 'Code review...' },
    { text: 'Thinking...' },
    { text: 'Delegating sub-task to gpt...' },
    { text: 'Delegating sub-task to claude...' },
    { text: 'Applying 2 operations...' }
  ];

  assert.deepEqual(groupActivityEntries(entries), [
    { label: 'Exploring the project', entries: entries.slice(0, 2) },
    { label: 'Planning', entries: entries.slice(2, 4) },
    { label: 'AI delegation', entries: entries.slice(4, 6) },
    { label: 'File changes', entries: [entries[6]] }
  ]);
});

test('empty activity history produces no groups', () => {
  assert.deepEqual(groupActivityEntries([]), []);
});
