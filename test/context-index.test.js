'use strict';

const { test } = require('node:test');
const assert = require('node:assert');
const fs = require('fs');
const os = require('os');
const path = require('path');
const { retrieveContext, tokenize } = require('../src/agent/context-index');
const { prepackWorkspaceContextForPrompt } = require('../src/agent/token-saver');

function makeWorkspace() {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'ctx-index-'));
  fs.mkdirSync(path.join(root, 'src'));
  fs.mkdirSync(path.join(root, 'node_modules', 'dep'), { recursive: true });
  for (let i = 0; i < 12; i++) {
    const body = Array.from({ length: 30 }, (_, j) => `  const v${j} = helper${i}_${j}();`).join('\n');
    fs.writeFileSync(path.join(root, 'src', `filler${i}.js`), `function filler${i}() {\n${body}\n}\n`);
  }
  fs.writeFileSync(path.join(root, 'src', 'billing.js'), [
    'const TAX = 0.12;',
    '',
    'function computeInvoiceTotal(items) {',
    '  const subtotal = items.reduce((sum, item) => sum + item.price * item.qty, 0);',
    '  return Math.round(subtotal * (1 + TAX) * 100) / 100;',
    '}',
    '',
    'module.exports = { computeInvoiceTotal };'
  ].join('\n'));
  fs.writeFileSync(
    path.join(root, 'node_modules', 'dep', 'index.js'),
    `function computeInvoiceTotal() {\n  return 'vendored';\n}\n`
  );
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

test('tokenize splits camelCase and snake_case but keeps the whole identifier', () => {
  const t = tokenize('computeInvoiceTotal seeded_view_key');
  for (const want of ['computeinvoicetotal', 'compute', 'invoice', 'total', 'seeded_view_key', 'seeded', 'view', 'key']) {
    assert.ok(t.includes(want), `missing token ${want}`);
  }
});

test('retrieves the chunk that defines an identifier and ignores node_modules', () => {
  withWorkspace((root) => {
    const hits = retrieveContext(root, 'fix computeInvoiceTotal rounding');
    assert.ok(hits.section.includes('src/billing.js'));
    assert.ok(hits.section.includes('function computeInvoiceTotal'));
    assert.ok(!hits.section.includes('vendored'));
    assert.ok(hits.bytes > 0 && hits.files.length >= 1);
  });
});

test('plain-words query matches camelCase identifiers', () => {
  withWorkspace((root) => {
    const hits = retrieveContext(root, 'invoice total');
    assert.ok(hits.section.includes('src/billing.js'));
  });
});

test('stop-word-only queries retrieve nothing', () => {
  withWorkspace((root) => {
    assert.strictEqual(retrieveContext(root, 'please proceed').section, '');
  });
});

test('respects the byte budget', () => {
  withWorkspace((root) => {
    assert.strictEqual(retrieveContext(root, 'computeInvoiceTotal', { maxBytes: 100 }).section, '');
    const hits = retrieveContext(root, 'computeInvoiceTotal', { maxBytes: 4500 });
    assert.ok(hits.bytes <= 4500);
  });
});

test('picks up new files after a refresh', () => {
  withWorkspace((root) => {
    assert.strictEqual(retrieveContext(root, 'estimateShippingZone', { refreshMs: 0 }).section, '');
    fs.writeFileSync(path.join(root, 'src', 'shipping.js'), 'function estimateShippingZone(zip) {\n  return zip.slice(0, 3);\n}\n');
    const hits = retrieveContext(root, 'estimateShippingZone', { refreshMs: 0 });
    assert.ok(hits.section.includes('src/shipping.js'));
  });
});

test('prepack adds retrieved code for identifiers that are not file names', () => {
  withWorkspace((root) => {
    const fileList = Array.from({ length: 14 }, (_, i) => `x${i}.dat`);
    const out = prepackWorkspaceContextForPrompt(root, 'the rounding bug in computeInvoiceTotal', fileList);
    assert.ok(out.promptSection.includes('Relevant code'));
    assert.ok(out.promptSection.includes('src/billing.js'));
    assert.ok(Array.isArray(out.retrieved) && out.retrieved.length >= 1);
    const off = prepackWorkspaceContextForPrompt(root, 'the rounding bug in computeInvoiceTotal', fileList, { retrieval: false });
    assert.ok(!off.promptSection.includes('Relevant code'));
  });
});
