'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const { COMMANDS, filterCommands } = require('../src/ui/slash-menu');
const { listCodeAssistCommands } = require('../src/agent/code-assist');

const names = (value) => filterCommands(value).map((c) => c.name);

test('a lone slash lists every command', () => {
  assert.deepEqual(names('/'), ['generate', 'refactor', 'fix', 'explain', 'review', 'test', 'swarm']);
});

test('typing filters by command name or alias', () => {
  assert.deepEqual(names('/re'), ['refactor', 'review']);
  assert.deepEqual(names('/te'), ['test']);
  assert.deepEqual(names('/w'), ['generate']);
  assert.deepEqual(names('/RE'), ['refactor', 'review']);
});

test('the menu stays closed for paths, sentences and finished commands', () => {
  assert.deepEqual(names('/etc/hosts'), []);
  assert.deepEqual(names('hello /review'), []);
  assert.deepEqual(names('/review '), []);
  assert.deepEqual(names('/review src/main.js'), []);
  assert.deepEqual(names('/nothing'), []);
  assert.deepEqual(names(''), []);
});

test('the picker stays in sync with the code assist modes', () => {
  const modes = listCodeAssistCommands();
  assert.deepEqual(COMMANDS.map((c) => c.id), modes.map((m) => m.id));
  for (const mode of modes) {
    const entry = COMMANDS.find((c) => c.id === mode.id);
    assert.equal('/' + entry.name, mode.command);
    assert.equal(entry.description, mode.summary);
    assert.equal(entry.readOnly, mode.readOnly);
  }
});
