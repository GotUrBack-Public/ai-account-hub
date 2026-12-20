'use strict';

const { test } = require('node:test');
const assert = require('node:assert');
const fs = require('fs');
const os = require('os');
const path = require('path');
const { retrieveContext, searchCode } = require('../src/agent/context-index');
const { prepackWorkspaceContextForPrompt } = require('../src/agent/token-saver');
const { TOOLS, TOOL_DEFINITIONS } = require('../src/agent/tool-schemas');

function makeWorkspace() {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'search-code-'));
  fs.mkdirSync(path.join(root, 'src'));
  for (let i = 0; i < 10; i++) {
    const body = Array.from({ length: 24 }, (_, j) => `  const v${j} = helper${i}_${j}();`).join('\n');
    fs.writeFileSync(path.join(root, 'src', `filler${i}.js`), `function filler${i}() {\n${body}\n}\n`);
  }
  const pad = Array.from({ length: 24 }, (_, j) => `  const w${j} = ${j};`).join('\n');
  fs.writeFileSync(path.join(root, 'src', 'define.js'), `function seedView(key) {\n${pad}\n}\n`);
  fs.writeFileSync(path.join(root, 'src', 'caller.js'), `function runAll() {\n  seedView(1);\n  seedView(2);\n${pad}\n}\n`);
  fs.writeFileSync(path.join(root, 'src', 'billing.js'), 'function computeInvoiceTotal(items) {\n  return items.length;\n}\n');
  return root;
}

function withWorkspace(fn) {
  const root = makeWorkspace();
  try {
    return fn(root);
  } finally {
    fs.rmSync(root, { recursive: true, force: true });
  }
}

test('the chunk that declares a name outranks chunks that only call it', () => {
  withWorkspace((root) => {
    const hits = retrieveContext(root, 'seedView');
    assert.ok(hits.files.length >= 1);
    assert.strictEqual(hits.files[0].path, 'src/define.js');
  });
});

test('searchCode returns ranked snippets as JSON', () => {
  withWorkspace((root) => {
    const out = JSON.parse(searchCode(root, 'computeInvoiceTotal'));
    assert.strictEqual(out.status, 'ok');
    assert.strictEqual(out.results[0].path, 'src/billing.js');
    assert.ok(out.snippets.includes('function computeInvoiceTotal'));
  });
});

test('searchCode reports no_matches with a hint, and rejects an empty query', () => {
  withWorkspace((root) => {
    const none = JSON.parse(searchCode(root, 'zzqxnonexistentterm'));
    assert.strictEqual(none.status, 'no_matches');
    assert.ok(none.hint);
    assert.strictEqual(JSON.parse(searchCode(root, '  ')).status, 'error');
  });
});

test('a vague prompt borrows the retrieval hint, but a specific one ignores it', () => {
  withWorkspace((root) => {
    const fileList = Array.from({ length: 14 }, (_, i) => `x${i}.dat`);
    const vague = prepackWorkspaceContextForPrompt(root, 'proceed', fileList, { retrievalHint: 'earlier we fixed computeInvoiceTotal' });
    assert.ok(vague.promptSection.includes('src/billing.js'));
    const none = prepackWorkspaceContextForPrompt(root, 'proceed', fileList);
    assert.ok(!none.promptSection.includes('Relevant code'));
    const specific = prepackWorkspaceContextForPrompt(root, 'explain seedView please', fileList, { retrievalHint: 'computeInvoiceTotal' });
    assert.ok(specific.promptSection.includes('src/define.js'));
    assert.ok(!specific.promptSection.includes('src/billing.js'));
  });
});

test('search_code is registered as a tool', () => {
  assert.strictEqual(TOOLS.SEARCH_CODE, 'search_code');
  const def = TOOL_DEFINITIONS.find((t) => t.function.name === 'search_code');
  assert.ok(def);
  assert.deepStrictEqual(def.function.parameters.required, ['query']);
});
