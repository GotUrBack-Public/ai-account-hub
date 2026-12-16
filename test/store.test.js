'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const initSqlJs = require('sql.js');

const {
  AccountStore,
  parseBulkAccountsInput,
  parseDetectedResetTime
} = require('../src/store');
const {
  getDefaultFirefoxRoots,
  applyWalFrames,
  discoverFirefoxSessions,
  extractProfileCookiesAndEmail,
  findDefaultReleaseFirefoxProfile,
  importCookiesIntoElectronSession,
  listFirefoxProfiles
} = require('../src/firefox-importer');
const {
  buildGoogleSignInUrl,
  buildSignInUrls,
  buildProviderAppUrl,
  shouldHandOffGoogleAuthToFirefox
} = require('../src/browser-auth');
const {
  ContextEngine,
  extractPartialToolJsonFields
} = require('../src/context-engine');
const {
  PROMPT_RETRY_COOLDOWN_MS,
  SILENT_STALL_RETRY_COOLDOWN_MS,
  isGooglePopupRetryPromptText,
  evaluateSsoStepAttempt
} = require('../src/sso-helper');
const {
  isLayoutReadyForActiveView,
  resolveFocusTarget,
  matchAppShortcut
} = require('../src/view-focus');

let nodeSqlite = null;
try {
  nodeSqlite = require('node:sqlite');
} catch (_) {}

let testSqlJsPromise = null;
function getTestSqlJs() {
  if (!testSqlJsPromise) {
    const wasmBinary = fs.readFileSync(require.resolve('sql.js/dist/sql-wasm.wasm'));
    testSqlJsPromise = initSqlJs({ wasmBinary });
  }
  return testSqlJsPromise;
}

async function writeSqliteFile(filePath, statements) {
  if (nodeSqlite && nodeSqlite.DatabaseSync) {
    const db = new nodeSqlite.DatabaseSync(filePath);
    try {
      for (const stmt of statements) {
        db.exec(stmt);
      }
    } finally {
      db.close();
    }
    return;
  }

  const SQL = await getTestSqlJs();
  const db = new SQL.Database();
  try {
    for (const stmt of statements) {
      db.run(stmt);
    }
    fs.writeFileSync(filePath, Buffer.from(db.export()));
  } finally {
    db.close();
  }
}

function buildWalBufferForUpdatedPage(dbBuffer, pageNumber, updatedPage) {
  const pageSize = dbBuffer.readUInt16BE(16) || 4096;
  const dbSizePages = Math.ceil(dbBuffer.length / pageSize);
  const wal = Buffer.alloc(32 + 24 + pageSize);
  const salt1 = 0x11223344;
  const salt2 = 0x55667788;

  const checksum = (buf, start, end, s0, s1) => {
    for (let i = start; i + 8 <= end; i += 8) {
      const x0 = buf.readUInt32BE(i);
      const x1 = buf.readUInt32BE(i + 4);
      s0 = (s0 + x0 + s1) >>> 0;
      s1 = (s1 + x1 + s0) >>> 0;
    }
    return [s0, s1];
  };

  wal.writeUInt32BE(0x377f0683, 0);
  wal.writeUInt32BE(3007000, 4);
  wal.writeUInt32BE(pageSize, 8);
  wal.writeUInt32BE(0, 12);
  wal.writeUInt32BE(salt1, 16);
  wal.writeUInt32BE(salt2, 20);
  let [s0, s1] = checksum(wal, 0, 24, 0, 0);
  wal.writeUInt32BE(s0, 24);
  wal.writeUInt32BE(s1, 28);

  const frameOff = 32;
  wal.writeUInt32BE(pageNumber, frameOff);
  wal.writeUInt32BE(dbSizePages, frameOff + 4);
  wal.writeUInt32BE(salt1, frameOff + 8);
  wal.writeUInt32BE(salt2, frameOff + 12);
  updatedPage.copy(wal, frameOff + 24, 0, pageSize);

  [s0, s1] = checksum(wal, frameOff, frameOff + 8, s0, s1);
  [s0, s1] = checksum(wal, frameOff + 24, frameOff + 24 + pageSize, s0, s1);
  wal.writeUInt32BE(s0, frameOff + 16);
  wal.writeUInt32BE(s1, frameOff + 20);

  return wal;
}

function createTempStore() {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'ai-hub-test-'));
  const file = path.join(dir, 'state.json');
  return { store: new AccountStore(file), dir, file };
}

test('bulk email parser extracts emails, labels, and deduplicates', () => {
  const input = `
    1. alpha@gmail.com
    2) Work Team <beta@gmail.com>
    gamma@outlook.com - Backup
    alpha@gmail.com
    Custom Slot Without Email
  `;
  const parsed = parseBulkAccountsInput(input);
  assert.equal(parsed.length, 4);
  assert.deepEqual(parsed[0], { label: 'alpha@gmail.com', email: 'alpha@gmail.com' });
  assert.equal(parsed[1].email, 'beta@gmail.com');
  assert.match(parsed[1].label, /Work Team/);
  assert.equal(parsed[2].email, 'gamma@outlook.com');
  assert.deepEqual(parsed[3], { label: 'Custom Slot Without Email', email: '' });
});

test('smart next-available rotation skips used and cooldown accounts within AI limit window', () => {
  const { store } = createTempStore();
  const baseNow = 1_700_000_000_000;

  const { added } = store.addBulkAccounts('a1@gmail.com\na2@gmail.com\na3@gmail.com\na4@gmail.com');
  assert.equal(added.length, 4);
  assert.equal(store.getAccounts().length, 4);

  const [a1, a2, a3, a4] = store.getAccounts();
  store.setActiveProvider('claude');
  store.setActiveAccount(a1.id, 'claude');

  store.recordMessageSent(a1.id, 'claude', baseNow);
  store.markCooldown(a2.id, 'claude', { now: baseNow });

  const res1 = store.switchToNextAvailable('claude', { now: baseNow + 10_000 });
  assert.equal(res1.tier, 'fresh');
  assert.equal(res1.account.id, a3.id);

  store.recordMessageSent(a3.id, 'claude', baseNow + 20_000);
  const res2 = store.switchToNextAvailable('claude', { now: baseNow + 30_000 });
  assert.equal(res2.tier, 'fresh');
  assert.equal(res2.account.id, a4.id);

  store.setActiveProvider('gpt');
  store.setActiveAccount(a1.id, 'gpt');
  assert.equal(store.computeProviderStatus(a1, 'gpt', baseNow + 30_000).status, 'fresh');
  assert.equal(store.computeProviderStatus(a2, 'gpt', baseNow + 30_000).status, 'fresh');

  const afterFiveHours = baseNow + 5 * 3600 * 1000 + 60_000;
  assert.equal(store.computeProviderStatus(a1, 'claude', afterFiveHours).status, 'fresh');
  assert.equal(store.computeProviderStatus(a2, 'claude', afterFiveHours).status, 'fresh');
});

test('parseDetectedResetTime parses relative and clock reset banners', () => {
  const now = new Date('2026-12-14T13:10:00').getTime();
  const rel = parseDetectedResetTime('Limit reached. Try again in 2 hours 30 minutes.', now);
  assert.equal(rel, now + (2 * 3600 + 30 * 60) * 1000);

  const clock = parseDetectedResetTime('You reached your limit. Resets at 4:15 PM.', now);
  const expectedClock = new Date('2026-12-14T16:15:00').getTime();
  assert.equal(clock, expectedClock);
});

test('discoverFirefoxSessions extracts default profile and Multi-Account Container sessions', async () => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'ai-hub-ffroot-'));
  const profDir = path.join(root, 'abcd1234.default-release');
  fs.mkdirSync(profDir, { recursive: true });

  fs.writeFileSync(path.join(profDir, 'containers.json'), JSON.stringify({
    identities: [
      { userContextId: 1, public: true, name: 'Personal Alt' },
      { userContextId: 2, public: true, name: 'Work Pro' }
    ]
  }));

  const dbPath = path.join(profDir, 'cookies.sqlite');
  const future = 2000000000;
  await writeSqliteFile(dbPath, [
    `CREATE TABLE moz_cookies (
      name TEXT, value TEXT, host TEXT, path TEXT,
      expiry INTEGER, isSecure INTEGER, isHttpOnly INTEGER,
      sameSite INTEGER, originAttributes TEXT
    )`,
    `INSERT INTO moz_cookies VALUES
      ('SID', 'g_tok_default', '.google.com', '/', ${future}, 1, 1, 0, ''),
      ('sessionKey', 'claude_tok_c1', '.claude.ai', '/', ${future}, 1, 1, 2, '^userContextId=1'),
      ('__Secure-next-auth.session-token', 'gpt_tok_c2', '.chatgpt.com', '/', ${future}, 1, 1, 2, '^userContextId=2'),
      ('SID', 'ignored_private', '.google.com', '/', ${future}, 1, 1, 0, '^privateBrowsingId=1')`
  ]);

  const found = await discoverFirefoxSessions([root]);
  assert.equal(found.length, 3);
  assert.equal(found[0].label, 'Firefox (default-release)');
  assert.equal(found[0].auth.google, true);
  assert.equal(found[1].label, 'Firefox - Personal Alt');
  assert.equal(found[1].auth.claude, true);
  assert.equal(found[2].label, 'Firefox - Work Pro');
  assert.equal(found[2].auth.gpt, true);

  fs.rmSync(root, { recursive: true, force: true });
});

test('UI contract: every getElementById in renderer.js exists in index.html', () => {
  const html = fs.readFileSync(path.join(__dirname, '..', 'src', 'ui', 'index.html'), 'utf8');
  const js = fs.readFileSync(path.join(__dirname, '..', 'src', 'ui', 'renderer.js'), 'utf8');

  const htmlIds = new Set([...html.matchAll(/\bid="([^"]+)"/g)].map((m) => m[1]));
  // Matches document.getElementById('x') and the renderer's $('x') shorthand
  const referencedIds = [...js.matchAll(/(?:getElementById|\$)\(['"]([^'"]+)['"]\)/g)].map((m) => m[1]);

  assert.ok(referencedIds.length >= 25, 'Expected renderer.js to reference UI element IDs');
  for (const id of referencedIds) {
    assert.ok(htmlIds.has(id), `Missing id="${id}" in src/ui/index.html`);
  }
});

test('Firefox WAL cookie sync normalizes ms expiry, SameSite, skips cf_clearance, and detects email', async () => {
  const profDir = fs.mkdtempSync(path.join(os.tmpdir(), 'ai-hub-wal-'));
  const dbPath = path.join(profDir, 'cookies.sqlite');
  const webappsPath = path.join(profDir, 'webappsstore.sqlite');
  const futureMs = 2100000000000;

  if (nodeSqlite && nodeSqlite.DatabaseSync) {
    await writeSqliteFile(dbPath, [
      'PRAGMA journal_mode=WAL',
      `CREATE TABLE moz_cookies (
        name TEXT, value TEXT, host TEXT, path TEXT,
        expiry INTEGER, isSecure INTEGER, isHttpOnly INTEGER,
        sameSite INTEGER, originAttributes TEXT
      )`,
      `INSERT INTO moz_cookies VALUES
        ('__Secure-3PSID', 'g_val', '.google.com', '/', ${futureMs}, 1, 1, 0, ''),
        ('sessionKey', 'c_val', '.claude.ai', '/', ${futureMs}, 1, 1, 1, ''),
        ('cf_clearance', 'skip_me', '.claude.ai', '/', ${futureMs}, 1, 1, 0, '')`
    ]);
  } else {
    await writeSqliteFile(dbPath, [
      `CREATE TABLE moz_cookies (
        name TEXT, value TEXT, host TEXT, path TEXT,
        expiry INTEGER, isSecure INTEGER, isHttpOnly INTEGER,
        sameSite INTEGER, originAttributes TEXT
      )`,
      `INSERT INTO moz_cookies VALUES
        ('__Secure-3PSID', 'g_val', '.google.com', '/', ${futureMs}, 1, 1, 0, ''),
        ('sessionKey', 'c_val', '.claude.ai', '/', ${futureMs}, 1, 1, 1, ''),
        ('cf_clearance', 'skip_me', '.claude.ai', '/', ${futureMs}, 1, 1, 0, '')`
    ]);
  }

  await writeSqliteFile(webappsPath, [
    'CREATE TABLE webappsstore2 (originKey TEXT, key TEXT, value TEXT)',
    `INSERT INTO webappsstore2 VALUES ('ia.edualc.:https:443', 'user', '{"email":"claire.pro@gmail.com"}')`
  ]);

  const { cookies, detectedEmail } = await extractProfileCookiesAndEmail(profDir);
  assert.equal(detectedEmail, 'claire.pro@gmail.com');
  assert.equal(cookies.length, 3);

  const imported = [];
  const mockSession = {
    cookies: {
      set: async (details) => imported.push(details),
      flushStore: async () => {}
    }
  };

  const count = await importCookiesIntoElectronSession(mockSession, cookies);
  assert.equal(count, 2);
  const googleCookie = imported.find((c) => c.name === '__Secure-3PSID');
  assert.equal(googleCookie.sameSite, 'no_restriction');
  assert.equal(googleCookie.expirationDate, 2100000000);

  const claudeCookie = imported.find((c) => c.name === 'sessionKey');
  assert.equal(claudeCookie.sameSite, 'lax');

  const urls = buildSignInUrls({ account: { email: 'claire.pro@gmail.com' }, mode: 'all' });
  assert.equal(urls.length, 3);
  assert.match(buildGoogleSignInUrl('claire.pro@gmail.com'), /login_hint=claire\.pro%40gmail\.com/);

  fs.rmSync(profDir, { recursive: true, force: true });
});

test('applyWalFrames replays committed WAL pages onto main database buffer', () => {
  const pageSize = 4096;
  const db = Buffer.alloc(pageSize * 2);
  db.writeUInt16BE(pageSize, 16);
  const updatedPage2 = Buffer.alloc(pageSize, 0xab);
  const wal = buildWalBufferForUpdatedPage(db, 2, updatedPage2);

  const merged = applyWalFrames(db, wal);
  assert.equal(merged.length, pageSize * 2);
  assert.equal(merged[pageSize], 0xab);
  assert.equal(merged[pageSize + 100], 0xab);
});

test('listFirefoxProfiles parses profiles.ini and resolves cross-platform Firefox roots', async () => {
  const winRoots = getDefaultFirefoxRoots('win32');
  assert.ok(winRoots.some((r) => r.endsWith(path.join('Mozilla', 'Firefox'))));
  const macRoots = getDefaultFirefoxRoots('darwin');
  assert.ok(macRoots.some((r) => r.endsWith(path.join('Application Support', 'Firefox'))));
  const linuxRoots = getDefaultFirefoxRoots('linux');
  assert.ok(linuxRoots.some((r) => r.endsWith(path.join('.mozilla', 'firefox'))));

  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'ai-hub-3prof-'));
  const externalRoot = fs.mkdtempSync(path.join(os.tmpdir(), 'ai-hub-extprof-'));

  const p1Dir = path.join(root, '1111.default-release');
  const p2Dir = path.join(externalRoot, '2222.WorkProfile');
  const p3Dir = path.join(root, '3333.ThirdAccount');
  fs.mkdirSync(p1Dir, { recursive: true });
  fs.mkdirSync(p2Dir, { recursive: true });
  fs.mkdirSync(p3Dir, { recursive: true });

  let canTestLockSymlink = false;
  if (process.platform !== 'win32') {
    fs.symlinkSync(`127.0.1.1:+${process.pid}`, path.join(p3Dir, 'lock'));
    canTestLockSymlink = true;
  }

  fs.writeFileSync(path.join(root, 'profiles.ini'), [
    '[Install4F96D1932A9F858E]',
    'Default=1111.default-release',
    'Locked=1',
    '',
    '[Profile0]',
    'Name=Main Personal',
    'IsRelative=1',
    'Path=1111.default-release',
    '',
    '[Profile1]',
    'Name=Work Account',
    'IsRelative=0',
    `Path=${p2Dir}`,
    '',
    '[Profile2]',
    'Name=Third Profile',
    'IsRelative=1',
    'Path=3333.ThirdAccount',
    ''
  ].join('\n'));

  await writeSqliteFile(path.join(p1Dir, 'cookies.sqlite'), [
    'CREATE TABLE moz_cookies (name TEXT, value TEXT, host TEXT, path TEXT, expiry INTEGER, isSecure INTEGER, isHttpOnly INTEGER, sameSite INTEGER, originAttributes TEXT)',
    `INSERT INTO moz_cookies VALUES ('SID', 'tok', '.google.com', '/', 2000000000, 1, 1, 1, '')`
  ]);
  await writeSqliteFile(path.join(p2Dir, 'cookies.sqlite'), [
    'CREATE TABLE moz_cookies (name TEXT, value TEXT, host TEXT, path TEXT, expiry INTEGER, isSecure INTEGER, isHttpOnly INTEGER, sameSite INTEGER, originAttributes TEXT)',
    `INSERT INTO moz_cookies VALUES ('sessionKey', 'tok', '.claude.ai', '/', 2000000000, 1, 1, 1, '')`
  ]);

  const profiles = await listFirefoxProfiles([root]);
  assert.equal(profiles.length, 3);

  assert.equal(profiles[0].iniName, 'Main Personal');
  assert.equal(profiles[0].isDefault, true);
  assert.equal(profiles[0].auth.google, true);
  assert.equal(profiles[0].isRunning, false);

  assert.equal(profiles[1].iniName, 'Work Account');
  assert.equal(profiles[1].auth.claude, true);

  assert.equal(profiles[2].iniName, 'Third Profile');
  assert.equal(profiles[2].auth.any, false);
  if (canTestLockSymlink) {
    assert.equal(profiles[2].isRunning, true);
  }

  fs.rmSync(root, { recursive: true, force: true });
  fs.rmSync(externalRoot, { recursive: true, force: true });
});

test('extractPartialToolJsonFields recovers truncated mid-stream Python script when rate limit cuts off tool_use JSON', () => {
  const truncatedJson = '{"command":"create","path":"scripts/process_metrics.py","language":"python","file_text":"import csv\\nimport statistics\\n\\ndef summarize(rows):\\n    totals = [float(r[\\"amount\\"]) for r in rows]\\n    return sum(totals)';

  const parsed = extractPartialToolJsonFields(truncatedJson, 'create_file');
  assert.equal(parsed.isTruncatedJson, true);
  assert.equal(parsed.title, 'scripts/process_metrics.py');
  assert.equal(parsed.language, 'python');
  assert.match(parsed.inputScript, /import csv\nimport statistics/);
  assert.match(parsed.inputScript, /totals = \[float\(r\["amount"\]\) for r in rows\]/);
  assert.match(parsed.inputScript, /return sum\(totals\)/);
});

test('ContextEngine persists interrupted tool calls on rate-limit cutoff and resumes cleanly on next account or AI', () => {
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'ai-hub-ctx-int-'));
  const engine = new ContextEngine(tmpDir);

  engine.recordUserTurn({
    providerId: 'claude',
    accountId: 'acct_1',
    text: 'Build an HTML dashboard and a Python script export_data.py to compute weekly revenue. Never use external CSS frameworks.'
  });

  engine.updateInFlightStream({
    providerId: 'claude',
    accountId: 'acct_1',
    partialText: 'I created the base layout and started writing the revenue aggregation script:\n```html index.html\n<!DOCTYPE html>\n<html><body><main id="app">Dashboard</main></body></html>\n```',
    toolCalls: [
      {
        id: 'toolu_01',
        toolName: 'repl',
        title: 'export_data.py',
        language: 'python',
        inputScript: 'import json\nfrom pathlib import Path\n\ndef export_weekly(records):\n    grouped = {}\n    for rec in records:',
        status: 'interrupted'
      }
    ]
  });

  engine.markInFlightInterrupted({
    providerId: 'claude',
    accountId: 'acct_1',
    reason: 'HTTP 429 rate limit reached'
  });

  const snap = engine.getSnapshot();
  assert.equal(snap.unsavedEphemeral.hasData, true);
  assert.equal(snap.activeContext.artifactCount, 2);
  assert.ok(snap.activeContext.lastInterruptedTurn, 'Expected lastInterruptedTurn to be recorded');
  assert.equal(snap.activeContext.lastInterruptedTurn.partialToolCalls.length, 1);

  const handoff = engine.compileHandoffForView({
    providerId: 'gpt',
    accountId: 'acct_2',
    userPrompt: 'Finish export_data.py and wire the JSON output into index.html'
  });

  assert.equal(handoff.needed, true);
  assert.equal(handoff.isDelta, false);
  assert.match(handoff.handoffText, /INTERRUPTED STATE/);
  assert.match(handoff.handoffText, /def export_weekly\(records\):/);
  assert.match(handoff.handoffText, /<main id="app">Dashboard<\/main>/);
  assert.match(handoff.handoffText, /Never use external CSS frameworks/);

  fs.rmSync(tmpDir, { recursive: true, force: true });
});

test('Smart Context Compiler deduplicates artifact revisions, skips already-synced views, sends deltas, and compacts unreferenced files', () => {
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'ai-hub-ctx-smart-'));
  const engine = new ContextEngine(tmpDir);

  engine.createProject({
    name: 'Portfolio App',
    objective: 'Build a responsive portfolio site with a Python static generator'
  });

  engine.recordUserTurn({ providerId: 'claude', accountId: 'acct_1', text: 'Create initial index.html, styles.css, and build.py' });
  const bigCss = Array.from({ length: 140 }, (_, i) => `.card-${i} { padding: 12px; color: #e4e4e7; background: #18181b; }`).join('\n');
  engine.recordAssistantTurn({
    providerId: 'claude',
    accountId: 'acct_1',
    text: [
      'Sure! I would be happy to help you with that!',
      '```html index.html',
      '<!DOCTYPE html>\n<html><body><h1>Draft v1</h1></body></html>',
      '```',
      '```css styles.css',
      bigCss,
      '```',
      '```python build.py',
      'import os\nimport pathlib\n\ndef build_site():\n    print("building v1")\n',
      '```',
      'Let me know if you have any questions!'
    ].join('\n')
  });

  engine.recordUserTurn({ providerId: 'claude', accountId: 'acct_1', text: 'Update index.html heading to v2 Production' });
  engine.recordAssistantTurn({
    providerId: 'claude',
    accountId: 'acct_1',
    text: '```html index.html\n<!DOCTYPE html>\n<html>\n<body>\n  <h1>v2 Production</h1>\n</body>\n</html>\n```'
  });

  const sameViewHandoff = engine.compileHandoffForView({
    providerId: 'claude',
    accountId: 'acct_1',
    userPrompt: 'Add a footer'
  });
  assert.equal(sameViewHandoff.needed, false);

  const ctx = engine.getActiveContext();
  assert.equal(ctx.artifacts['index.html'].version, 2);
  assert.doesNotMatch(ctx.artifacts['index.html'].content, /Draft v1/);

  const geminiHandoff = engine.compileHandoffForView({
    providerId: 'gemini',
    accountId: 'acct_2',
    userPrompt: 'Modify build.py so build_site writes output to dist/'
  });
  assert.equal(geminiHandoff.needed, true);
  assert.doesNotMatch(geminiHandoff.handoffText, /Draft v1/);
  assert.match(geminiHandoff.handoffText, /def build_site\(\):/);
  engine.markViewSynced('gemini', 'acct_2');

  engine.recordUserTurn({ providerId: 'gemini', accountId: 'acct_2', text: 'Modify build.py to output to dist/' });
  engine.recordAssistantTurn({
    providerId: 'gemini',
    accountId: 'acct_2',
    text: '```python build.py\nimport pathlib\n\ndef build_site():\n    out = pathlib.Path("dist")\n    out.mkdir(exist_ok=True)\n```'
  });

  const deltaBackToClaude = engine.compileHandoffForView({
    providerId: 'claude',
    accountId: 'acct_1',
    userPrompt: 'Now add sitemap generation'
  });
  assert.equal(deltaBackToClaude.needed, true);
  assert.equal(deltaBackToClaude.isDelta, true);
  assert.match(deltaBackToClaude.handoffText, /Context Update/);
  assert.match(deltaBackToClaude.handoffText, /pathlib\.Path\("dist"\)/);
  assert.doesNotMatch(deltaBackToClaude.handoffText, /\.card-0/);

  fs.rmSync(tmpDir, { recursive: true, force: true });
});

test('Unsaved ephemeral session warns on data presence, promotes cleanly to a Project, or resets on explicit discard', () => {
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'ai-hub-ctx-eph-'));
  const engine = new ContextEngine(tmpDir);

  assert.equal(engine.hasUnsavedEphemeralData(), false);

  engine.recordUserTurn({ providerId: 'claude', accountId: 'a1', text: 'Draft landing.html' });
  engine.recordAsset({
    filename: 'data.csv',
    mimeType: 'text/csv',
    textContent: 'id,name\n1,Alpha\n2,Beta\n',
    providerId: 'claude',
    accountId: 'a1'
  });

  assert.equal(engine.hasUnsavedEphemeralData(), true);
  assert.equal(engine.getUnsavedEphemeralSummary().assetCount, 1);

  const proj = engine.createProject({
    name: 'Saved Landing Project',
    adoptCurrentEphemeral: true
  });
  assert.equal(engine.state.activeMode, 'project');
  assert.equal(engine.state.activeProjectId, proj.id);
  assert.equal(proj.assets.length, 1);
  assert.equal(engine.hasUnsavedEphemeralData(), false);

  engine.activateEphemeralSession({ resetEphemeral: false });
  engine.recordUserTurn({ providerId: 'gpt', accountId: 'a2', text: 'Scratchpad calculation' });
  assert.equal(engine.hasUnsavedEphemeralData(), true);

  engine.activateEphemeralSession({ resetEphemeral: true });
  assert.equal(engine.hasUnsavedEphemeralData(), false);
  assert.equal(engine.getProjectById(proj.id).assets.length, 1);

  fs.rmSync(tmpDir, { recursive: true, force: true });
});

test('Signed-out accounts never show as out of messages and are skipped when switching', () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'ai-hub-signedout-'));
  const store = new AccountStore(path.join(dir, 'state.json'));
  const a1 = store.state.accounts[0];
  const { account: a2 } = store.addAccount({ label: 'Second', activate: false });
  const { account: a3 } = store.addAccount({ label: 'Third', activate: false });
  const now = Date.now();

  // Old bug: a "limit" on an account that was never signed in
  store.markCooldown(a1.id, 'claude', { now });
  assert.equal(store.clearCooldownsForSignedOutAccounts(), true);
  assert.equal(store.computeProviderStatus(a1, 'claude', now).status, 'fresh');
  assert.equal(store.computeProviderStatus(a1, 'claude', now).signedIn, false);

  // With some accounts signed in, switching only rotates between those
  store.updateAccount(a1.id, { authStatus: { claude: true } });
  store.updateAccount(a3.id, { authStatus: { claude: true } });
  store.setActiveAccount(a1.id, 'claude');
  const res = store.findNextAvailableAccount('claude', { currentAccountId: a1.id, now });
  assert.equal(res.account.id, a3.id);
  assert.notEqual(res.account.id, a2.id);

  // Gemini counts as signed in through Google
  store.updateAccount(a2.id, { authStatus: { google: true } });
  const snap = store.getSnapshot(now);
  assert.equal(snap.providerSummaries.gemini.signedInCount, 1);
  assert.equal(snap.providerSummaries.claude.readyCount, 2);
});

test('Linux: finds normal, Snap and Flatpak browsers', () => {
  const { findLinuxBrowser } = require('../src/linux-browsers');
  const firefox = { id: 'firefox', linux: ['firefox'] };
  const deps = ({ which = {}, files = [], heads = {} }) => ({
    home: '/home/sam',
    which: (cmd) => which[cmd] || null,
    exists: (p) => files.includes(p),
    readHead: (p) => heads[p] || ''
  });

  assert.deepEqual(
    findLinuxBrowser(firefox, deps({ which: { firefox: '/usr/bin/firefox' } })),
    { path: '/usr/bin/firefox', sandbox: null }
  );
  // Ubuntu: /usr/bin/firefox is only a wrapper script for the snap
  const wrapper = { '/usr/bin/firefox': '#!/bin/sh\nexec /snap/bin/firefox "$@"\n' };
  assert.deepEqual(
    findLinuxBrowser(firefox, deps({ which: { firefox: '/usr/bin/firefox' }, files: ['/snap/bin/firefox'], heads: wrapper })),
    { path: '/snap/bin/firefox', sandbox: { kind: 'snap', id: 'firefox' } }
  );
  // Wrapper is there but the snap was never installed
  assert.equal(findLinuxBrowser(firefox, deps({ which: { firefox: '/usr/bin/firefox' }, heads: wrapper })), null);
  // /snap/bin is not on PATH
  assert.deepEqual(
    findLinuxBrowser(firefox, deps({ files: ['/snap/bin/firefox'] })),
    { path: '/snap/bin/firefox', sandbox: { kind: 'snap', id: 'firefox' } }
  );
  const flatpakPath = '/home/sam/.local/share/flatpak/exports/bin/com.brave.Browser';
  assert.deepEqual(
    findLinuxBrowser({ id: 'brave', linux: ['brave-browser'] }, deps({ files: [flatpakPath] })),
    { path: flatpakPath, sandbox: { kind: 'flatpak', id: 'com.brave.Browser' } }
  );
  assert.equal(findLinuxBrowser(firefox, deps({})), null);
});

test('Linux: sandboxed browsers get a sign-in folder they are allowed to use', () => {
  const { sandboxProfileRoot } = require('../src/linux-browsers');
  const dataDir = '/home/sam/.config/ai-account-hub';
  assert.match(
    sandboxProfileRoot({ kind: 'snap', id: 'chromium' }, dataDir, '/home/sam'),
    /^\/home\/sam\/snap\/chromium\/common\/ai-account-hub-signin\/[0-9a-f]{10}$/
  );
  assert.match(
    sandboxProfileRoot({ kind: 'flatpak', id: 'com.google.Chrome' }, dataDir, '/home/sam'),
    /^\/home\/sam\/\.var\/app\/com\.google\.Chrome\/ai-account-hub-signin\/[0-9a-f]{10}$/
  );
});

test('Linux: closing targets the browser itself, not launchers, helpers or other accounts', () => {
  const { findProfilePids } = require('../src/linux-browsers');
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'aihub-proc-'));
  const dir = '/home/sam/.var/app/x/acct_1';
  const add = (pid, comm, args) => {
    fs.mkdirSync(path.join(root, String(pid)));
    fs.writeFileSync(path.join(root, String(pid), 'comm'), comm + '\n');
    fs.writeFileSync(path.join(root, String(pid), 'cmdline'), args.join('\0') + '\0');
  };
  add(10, 'bwrap', ['bwrap', 'chrome', `--user-data-dir=${dir}`]);
  add(11, 'chrome', ['/app/chrome', `--user-data-dir=${dir}`, '--new-window']);
  add(12, 'chrome', ['/app/chrome', '--type=renderer', `--user-data-dir=${dir}`]);
  add(13, 'chrome', ['/app/chrome', `--user-data-dir=${dir}2`]);
  add(14, 'firefox', ['firefox', '--profile', dir]);
  add(15, 'Web Content', ['firefox', '-contentproc', '-profile', dir]);
  add(16, 'chrome', ['/usr/bin/chrome']);
  try {
    assert.deepEqual(findProfilePids(dir, root).sort(), [11, 14]);
  } finally {
    fs.rmSync(root, { recursive: true, force: true });
  }
});

test('findDefaultReleaseFirefoxProfile selects default-release over legacy default and custom profiles', () => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'ai-hub-defrel-'));
  const legacyDir = path.join(root, 'aaaa1111.default');
  const releaseDir = path.join(root, 'bbbb2222.default-release');
  const customDir = path.join(root, 'cccc3333.Work');
  fs.mkdirSync(legacyDir, { recursive: true });
  fs.mkdirSync(releaseDir, { recursive: true });
  fs.mkdirSync(customDir, { recursive: true });

  fs.writeFileSync(path.join(root, 'profiles.ini'), [
    '[Install4F96D1932A9F858E]',
    'Default=bbbb2222.default-release',
    'Locked=1',
    '',
    '[Profile0]',
    'Name=default',
    'IsRelative=1',
    'Path=aaaa1111.default',
    'Default=1',
    '',
    '[Profile1]',
    'Name=default-release',
    'IsRelative=1',
    'Path=bbbb2222.default-release',
    '',
    '[Profile2]',
    'Name=Work',
    'IsRelative=1',
    'Path=cccc3333.Work',
    ''
  ].join('\n'));

  const resolved = findDefaultReleaseFirefoxProfile([root]);
  assert.ok(resolved, 'Expected default-release profile to be resolved');
  assert.equal(resolved.name, 'default-release');
  assert.equal(resolved.hasExplicitIniName, true);
  assert.equal(resolved.dir, fs.realpathSync(releaseDir));

  // Also verify refreshed default-release-1 folder detection without profiles.ini
  const rootRefreshed = fs.mkdtempSync(path.join(os.tmpdir(), 'ai-hub-defrel1-'));
  const refreshedDir = path.join(rootRefreshed, 'dddd4444.default-release-1');
  fs.mkdirSync(refreshedDir, { recursive: true });
  fs.writeFileSync(path.join(refreshedDir, 'prefs.js'), '');

  const resolvedRefreshed = findDefaultReleaseFirefoxProfile([rootRefreshed]);
  assert.ok(resolvedRefreshed);
  assert.equal(resolvedRefreshed.dir, fs.realpathSync(refreshedDir));
  assert.equal(resolvedRefreshed.hasExplicitIniName, false);

  fs.rmSync(root, { recursive: true, force: true });
  fs.rmSync(rootRefreshed, { recursive: true, force: true });
});

test('shouldHandOffGoogleAuthToFirefox allows Gemini passive redirects and in-app OAuth Account Chooser when Google cookies exist', () => {
  // 1. Passive Gemini SSO handshakes must NEVER be aborted (prevents Gemini about:blank white screen + Firefox loop)
  assert.equal(
    shouldHandOffGoogleAuthToFirefox(
      'https://accounts.google.com/ServiceLogin?passive=1209600&continue=https%3A%2F%2Fgemini.google.com%2Fapp',
      { hasGoogleCookies: false }
    ),
    false
  );
  assert.equal(
    shouldHandOffGoogleAuthToFirefox(
      'https://accounts.google.com/CheckCookie?continue=https%3A%2F%2Fgemini.google.com%2Fapp',
      { hasGoogleCookies: true }
    ),
    false
  );

  // 2. When Google SSO cookies are synced, Claude/ChatGPT "Continue with Google" OAuth popups stay inside Electron
  assert.equal(
    shouldHandOffGoogleAuthToFirefox(
      'https://accounts.google.com/o/oauth2/v2/auth?client_id=claude&redirect_uri=https%3A%2F%2Fclaude.ai',
      { hasGoogleCookies: true }
    ),
    false
  );

  // 3. When NO Google cookies exist yet, interactive sign-in hands off to Firefox
  assert.equal(
    shouldHandOffGoogleAuthToFirefox(
      'https://accounts.google.com/v3/signin/identifier?flowName=GlifWebSignIn',
      { hasGoogleCookies: false }
    ),
    true
  );

  // 4. Explicit embedded-browser rejection always falls back to Firefox
  assert.equal(
    shouldHandOffGoogleAuthToFirefox(
      'https://accounts.google.com/v3/signin/rejected?epv=1',
      { hasGoogleCookies: true }
    ),
    true
  );

  // 5. Gemini URL routes multi-account Google cookie jars by account email (?authuser=)
  assert.equal(
    buildProviderAppUrl('gemini', 'https://gemini.google.com/app', { email: 'second.acct@gmail.com' }),
    'https://gemini.google.com/app?authuser=second.acct%40gmail.com'
  );
  assert.equal(
    buildProviderAppUrl('claude', 'https://claude.ai/new', { email: 'second.acct@gmail.com' }),
    'https://claude.ai/new'
  );
});

test('SSO popup retry helper detects "Google didn\'t open" banners and bounds retries', () => {
  assert.equal(
    isGooglePopupRetryPromptText("Google didn't open. Press Continue with Google again."),
    true
  );
  assert.equal(
    isGooglePopupRetryPromptText('Google didn’t open. Press Continue with Google again.'),
    true
  );
  assert.equal(
    isGooglePopupRetryPromptText('google didnt open. press continue with google again.'),
    true
  );
  assert.equal(
    isGooglePopupRetryPromptText('Continue with Google or sign in with email'),
    false
  );

  // 1. Initial attempt always clicks
  const first = evaluateSsoStepAttempt(undefined, {
    now: 1000,
    allowPopupRetry: true,
    retryPromptVisible: false
  });
  assert.deepEqual(first, {
    shouldClick: true,
    isRetry: false,
    markPromptRetried: false
  });

  // 2. Non-popup steps never retry
  const afterSingleStep = { count: 1, lastClickedAt: 1000, retriedForPrompt: false, exhausted: false };
  assert.deepEqual(
    evaluateSsoStepAttempt(afterSingleStep, {
      now: 9000,
      allowPopupRetry: false,
      retryPromptVisible: true
    }),
    { shouldClick: false }
  );

  // 3. When "Google didn't open" banner appears, waits for cooldown and retries ONCE without looping
  assert.deepEqual(
    evaluateSsoStepAttempt(afterSingleStep, {
      now: 1000 + PROMPT_RETRY_COOLDOWN_MS - 100,
      allowPopupRetry: true,
      retryPromptVisible: true
    }),
    { shouldClick: false }
  );
  const promptRetry = evaluateSsoStepAttempt(afterSingleStep, {
    now: 1000 + PROMPT_RETRY_COOLDOWN_MS,
    allowPopupRetry: true,
    retryPromptVisible: true
  });
  assert.deepEqual(promptRetry, {
    shouldClick: true,
    isRetry: true,
    markPromptRetried: true
  });

  const afterPromptRetry = {
    count: 2,
    lastClickedAt: 3000,
    retriedForPrompt: true,
    exhausted: false
  };
  assert.deepEqual(
    evaluateSsoStepAttempt(afterPromptRetry, {
      now: 15000,
      allowPopupRetry: true,
      retryPromptVisible: true
    }),
    { shouldClick: false }
  );

  // 4. Silent pre-hydration stall retries once after 4.5s, and can still perform 1 prompt retry if needed
  const silentRetry = evaluateSsoStepAttempt(afterSingleStep, {
    now: 1000 + SILENT_STALL_RETRY_COOLDOWN_MS,
    allowPopupRetry: true,
    retryPromptVisible: false
  });
  assert.deepEqual(silentRetry, {
    shouldClick: true,
    isRetry: true,
    markPromptRetried: false
  });

  const afterSilentRetry = {
    count: 2,
    lastClickedAt: 6000,
    retriedForPrompt: false,
    exhausted: false
  };
  assert.deepEqual(
    evaluateSsoStepAttempt(afterSilentRetry, {
      now: 15000,
      allowPopupRetry: true,
      retryPromptVisible: false
    }),
    { shouldClick: false }
  );
  const finalPromptRetry = evaluateSsoStepAttempt(afterSilentRetry, {
    now: 6000 + PROMPT_RETRY_COOLDOWN_MS,
    allowPopupRetry: true,
    retryPromptVisible: true
  });
  assert.deepEqual(finalPromptRetry, {
    shouldClick: true,
    isRetry: true,
    markPromptRetried: true
  });

  // 5. Exhausted state (popup already opened previously) never retries
  assert.deepEqual(
    evaluateSsoStepAttempt(
      { count: 1, lastClickedAt: 1000, retriedForPrompt: false, exhausted: true },
      { now: 9000, allowPopupRetry: true, retryPromptVisible: true }
    ),
    { shouldClick: false }
  );
});

test('view-focus keeps keyboard shortcuts working across consecutive AI view switches and navigations', () => {
  assert.equal(isLayoutReadyForActiveView({ overlayOpen: false, width: 900, height: 640 }), true);
  assert.equal(isLayoutReadyForActiveView({ overlayOpen: true, width: 900, height: 640 }), false);
  assert.equal(isLayoutReadyForActiveView({ overlayOpen: false, width: 8, height: 640 }), false);

  // 1. User clicked inside AI view, then pressed Ctrl+Tab: previous view hid, so transfer focus to the new active view
  assert.equal(
    resolveFocusTarget({
      windowFocused: true,
      activeViewVisible: true,
      hasActiveView: true,
      shellFocused: false,
      activeViewFocused: false,
      preferActiveView: true
    }),
    'active-view'
  );

  // 2. Cold navigation commit or background prewarm dropped focus while window is active: restore to active view
  assert.equal(
    resolveFocusTarget({
      windowFocused: true,
      activeViewVisible: true,
      hasActiveView: true,
      shellFocused: false,
      activeViewFocused: false,
      preferActiveView: false
    }),
    'active-view'
  );

  // 3. User is focused in sidebar (e.g. search bar or account list): keep shell focus untouched
  assert.equal(
    resolveFocusTarget({
      windowFocused: true,
      activeViewVisible: true,
      hasActiveView: true,
      shellFocused: true,
      activeViewFocused: false,
      preferActiveView: false
    }),
    'none'
  );

  // 4. Modal overlay hides active view while AI view had focus: hand focus to shell so Escape and shortcuts work
  assert.equal(
    resolveFocusTarget({
      windowFocused: true,
      activeViewVisible: false,
      hasActiveView: true,
      shellFocused: false,
      activeViewFocused: false,
      preferActiveView: false
    }),
    'shell'
  );

  // 5. External sign-in browser or child OAuth popup has OS focus: never steal focus during background loads
  assert.equal(
    resolveFocusTarget({
      windowFocused: false,
      activeViewVisible: true,
      hasActiveView: true,
      shellFocused: false,
      activeViewFocused: false,
      preferActiveView: false
    }),
    'none'
  );

  // 6. Shortcut matcher handles Ctrl+Tab, Ctrl+Shift+Tab (including Linux XKB ISO_Left_Tab), Alt shortcuts, and F11
  assert.equal(
    matchAppShortcut({ type: 'keyDown', control: true, shift: false, alt: false, meta: false, key: 'Tab', code: 'Tab' }),
    'next-account'
  );
  assert.equal(
    matchAppShortcut({ type: 'keyDown', control: true, shift: true, alt: false, meta: false, key: 'ISO_Left_Tab', code: 'Tab' }),
    'previous-account'
  );
  assert.equal(
    matchAppShortcut({ type: 'keyDown', control: false, shift: false, alt: true, meta: false, key: 'l', code: 'KeyL' }),
    'limit-switch'
  );
  assert.equal(
    matchAppShortcut({ type: 'keyDown', control: false, shift: false, alt: true, meta: false, key: '2', code: 'Digit2' }),
    'provider-gpt'
  );
  assert.equal(
    matchAppShortcut({ type: 'keyDown', control: false, shift: false, alt: false, meta: false, key: 'F11', code: 'F11' }),
    'toggle-fullscreen'
  );
  assert.equal(
    matchAppShortcut({ type: 'keyUp', control: true, shift: false, alt: false, meta: false, key: 'Tab', code: 'Tab' }),
    null
  );
});

test('UI contract: account search input preserves left icon padding above generic text input rule', () => {
  const css = fs.readFileSync(path.join(__dirname, '..', 'src', 'ui', 'styles.css'), 'utf8');

  const searchRuleMatch = css.match(/\.search-wrap\s+input\[type="text"\]\s*\{([^}]*)\}/);
  assert.ok(searchRuleMatch, 'Expected .search-wrap input[type="text"] rule so generic input[type="text"] cannot override it');

  const paddingMatch = searchRuleMatch[1].match(/padding:\s*0\s+\d+px\s+0\s+(\d+)px/);
  assert.ok(paddingMatch, 'Expected explicit 4-value padding on .search-wrap input[type="text"]');
  assert.ok(Number(paddingMatch[1]) >= 30, `Expected left padding >= 30px to clear search icon, got ${paddingMatch[1]}px`);

  assert.match(css, /#sidebar\.collapsed\s+\.search-wrap\b/, 'Expected collapsed sidebar to hide .search-wrap');
});
