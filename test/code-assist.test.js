'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('fs');
const os = require('os');
const path = require('path');
const { detectCodeAssist, expandCodeAssist, listCodeAssistCommands } = require('../src/agent/code-assist');
const { AgentController } = require('../src/agent/agent-controller');

test('slash commands map to modes', () => {
  assert.equal(detectCodeAssist('/review src/main.js').id, 'review');
  assert.equal(detectCodeAssist('/tests src/store.js').id, 'test');
  assert.equal(detectCodeAssist('/fix crash on startup').id, 'fix');
  assert.equal(detectCodeAssist('/explain src/store.js').id, 'explain');
  assert.equal(detectCodeAssist('/refactor src/store.js').id, 'refactor');
  assert.equal(detectCodeAssist('/generate a CSV parser').id, 'generate');
  assert.equal(detectCodeAssist('/swarm add validation to all handlers').id, 'swarm');
  assert.ok(expandCodeAssist('/swarm').error);
});

test('unknown slash commands, paths and normal text are left alone', () => {
  assert.equal(detectCodeAssist('/etc/hosts'), null);
  assert.equal(detectCodeAssist('/unknown thing'), null);
  assert.equal(expandCodeAssist('hello there'), null);
});

test('natural phrases are detected conservatively', () => {
  assert.equal(detectCodeAssist('explain this function').id, 'explain');
  assert.equal(detectCodeAssist('write unit tests for src/store.js').id, 'test');
  assert.equal(detectCodeAssist('fix the crash bug in main.js').id, 'fix');
  assert.equal(detectCodeAssist('fix the typo in the README'), null);
  assert.equal(detectCodeAssist('run the unit tests'), null);
});

test('generate needs a description', () => {
  const result = expandCodeAssist('/generate');
  assert.ok(result.error);
});

test('review and explain are read-only, fix and test can edit', () => {
  const review = expandCodeAssist('/review src/main.js');
  assert.equal(review.readOnly, true);
  assert.match(review.prompt, /Do not modify any files/);
  assert.match(review.prompt, /src\/main\.js/);
  assert.equal(expandCodeAssist('/explain src/store.js').readOnly, true);
  assert.equal(expandCodeAssist('/fix login bug').readOnly, false);
  assert.equal(expandCodeAssist('/test src/store.js').readOnly, false);
});

test('an empty target falls back to the project', () => {
  const result = expandCodeAssist('/review');
  assert.match(result.prompt, /most relevant source files/);
});

test('AgentController expands skill commands and passes their read-only mode to the session', async () => {
  const workspace = fs.mkdtempSync(path.join(os.tmpdir(), 'aihub-code-assist-workspace-'));
  const dataDir = fs.mkdtempSync(path.join(os.tmpdir(), 'aihub-code-assist-data-'));
  try {
    fs.writeFileSync(path.join(workspace, 'example.js'), 'module.exports = 1;\n', 'utf8');
    const controller = new AgentController({ dataDir });
    const selected = controller.selectDirectory(workspace);
    assert.equal(selected.ok, true);

    const sent = [];
    controller._ensureSession = () => ({
      send: async (text, options) => {
        sent.push({ text, options });
        return { replyText: 'Completed.', toolCallsMade: 0 };
      }
    });

    const review = await controller.sendPrompt('/review example.js');
    assert.equal(review.ok, true);
    assert.match(sent[0].text, /^\[Code assist: Code review\]/);
    assert.equal(sent[0].options.readOnly, true);

    const fix = await controller.sendPrompt('/fix example.js');
    assert.equal(fix.ok, true);
    assert.match(sent[1].text, /^\[Code assist: Bug fixing\]/);
    assert.equal(sent[1].options.readOnly, false);
  } finally {
    fs.rmSync(workspace, { recursive: true, force: true });
    fs.rmSync(dataDir, { recursive: true, force: true });
  }
});

test('lists all seven skills', () => {
  const commands = listCodeAssistCommands().map((c) => c.id).sort();
  assert.deepEqual(commands, ['explain', 'fix', 'generate', 'refactor', 'review', 'swarm', 'test']);
});
