'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const vm = require('node:vm');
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
  classifyUploadedAssetIntent,
  extractPartialToolJsonFields,
  isFileInputAcceptCompatible
} = require('../src/context-engine');
const {
  inferMimeTypeFromFilename
} = require('../src/stream-parsing');
const {
  PROMPT_RETRY_COOLDOWN_MS,
  SILENT_STALL_RETRY_COOLDOWN_MS,
  POPUP_CLOSE_IPC_GRACE_MS,
  isGooglePopupRetryPromptText,
  evaluateSsoStepAttempt,
  classifyOAuthPopupNavigation,
  shouldReloadProviderViewAfterOAuth
} = require('../src/sso-helper');
const {
  isLayoutReadyForActiveView,
  resolveFocusTarget,
  matchAppShortcut
} = require('../src/view-focus');
const {
  classifyNetworkFailure,
  classifyFetchConnectivityError,
  buildLoadFailureHtml
} = require('../src/connectivity-helper');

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

test('an account named with an email address signs in with that address', () => {
  const { store } = createTempStore();
  const { account: named } = store.addAccount({ label: 'Me@Example.org' });
  assert.equal(named.email, 'me@example.org');

  const { account: plain } = store.addAccount({ label: 'Work' });
  assert.equal(plain.email, '');
  store.updateAccount(plain.id, { label: 'work@example.org' });
  assert.equal(store.getAccountById(plain.id).email, 'work@example.org');

  // A known email is never replaced by a rename
  store.updateAccount(named.id, { label: 'other@example.org' });
  assert.equal(store.getAccountById(named.id).email, 'me@example.org');
});

test('the Chromium sign-in window runs with device-bound Google sessions turned off', () => {
  const { chromiumPlatformFlags } = require('../src/chromium-cookies');
  for (const platform of ['win32', 'darwin', 'linux']) {
    const flags = chromiumPlatformFlags(platform);
    assert.ok(flags.includes('--disable-features=EnableBoundSessionCredentials,DeviceBoundSessions'), platform);
  }
  assert.ok(chromiumPlatformFlags('linux').includes('--password-store=basic'));
});

test('a device-bound Google session in an app sign-in profile is cleared, other cookies kept', async () => {
  const { clearDeviceBoundGoogleSession } = require('../src/chromium-cookies');
  const SQL = await initSqlJs();
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'aihub-dbsc-'));
  const net = path.join(dir, 'Default', 'Network');
  fs.mkdirSync(net, { recursive: true });

  const cookies = new SQL.Database();
  cookies.run('CREATE TABLE cookies (host_key TEXT, name TEXT)');
  for (const [h, n] of [['.google.com', 'SID'], ['accounts.google.com', 'LSID'], ['.google.com.ph', 'NID'], ['.claude.ai', 'sessionKey']]) {
    cookies.run('INSERT INTO cookies VALUES (?, ?)', [h, n]);
  }
  fs.writeFileSync(path.join(net, 'Cookies'), Buffer.from(cookies.export()));
  cookies.close();

  // Nothing bound yet: nothing changes
  assert.equal(await clearDeviceBoundGoogleSession(dir), false);

  const dbsc = new SQL.Database();
  dbsc.run('CREATE TABLE dbsc_session_tbl (key TEXT, proto BLOB)');
  dbsc.run("INSERT INTO dbsc_session_tbl VALUES ('google.com', x'00')");
  fs.writeFileSync(path.join(net, 'Device Bound Sessions'), Buffer.from(dbsc.export()));
  dbsc.close();

  assert.equal(await clearDeviceBoundGoogleSession(dir), true);
  assert.equal(fs.existsSync(path.join(net, 'Device Bound Sessions')), false);
  const after = new SQL.Database(fs.readFileSync(path.join(net, 'Cookies')));
  assert.deepEqual(after.exec('SELECT host_key FROM cookies')[0].values.flat(), ['.claude.ai']);
  after.close();
  fs.rmSync(dir, { recursive: true, force: true });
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
  const composerStart = html.indexOf('<div class="agent-composer-box">');
  const composerEnd = html.indexOf('</section>', composerStart);
  const composerMarkup = html.slice(composerStart, composerEnd);
  assert.ok(composerMarkup.includes('id="sel-agent-composer-permission"'));
  // The Agent on/off switch is for website chats, so it lives in the top bar, not in Agent chat
  assert.ok(!composerMarkup.includes('btn-agent-composer-mode'));
  assert.ok(html.includes('id="btn-agent-top-toggle"'));
  // Permission choices are shown in words, not as a bare icon
  assert.match(composerMarkup, /class="agent-perm-label"/);
  assert.match(composerMarkup, /M12 19V5M5 12l7-7 7 7/);
});

test('UI contract: all Agent Undo actions require confirmation before reversing changes', () => {
  const renderer = fs.readFileSync(path.join(__dirname, '..', 'src', 'ui', 'renderer.js'), 'utf8');
  const start = renderer.indexOf('function confirmAgentUndo(');
  const end = renderer.indexOf('\n\n  async function requestAgentUndo(', start);
  assert.ok(start >= 0 && end > start);

  let prompt = '';
  const confirmAgentUndo = vm.runInNewContext(`(${renderer.slice(start, end)})`, {
    agentState: {
      recentTransactions: [{ id: 'tx-1', summary: 'Update application config', doneCount: 2 }]
    },
    agentDiffState: null,
    window: { confirm: (message) => { prompt = message; return false; } }
  });

  assert.equal(confirmAgentUndo('tx-1'), false, 'declining the confirmation cancels Undo');
  assert.match(prompt, /Update application config/);
  assert.match(prompt, /2 completed operations/);
  assert.match(prompt, /Files may be restored or removed/);
  assert.equal(confirmAgentUndo(''), false);

  assert.equal((renderer.match(/agentUndoTransaction\(/g) || []).length, 1, 'Undo API calls must go through the confirmed helper');
  assert.equal((renderer.match(/requestAgentUndo\(txId\)/g) || []).length, 3);
  assert.match(renderer, /await requestAgentUndo\(undoEl\.dataset\.agentUndoTx\)/);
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

test('single-provider sign-in opens only the selected AI login page', () => {
  const account = { email: 'person@example.com' };
  assert.deepEqual(buildSignInUrls({ account, targetProvider: 'claude', mode: 'single' }), [
    'https://claude.ai/login'
  ]);
  assert.deepEqual(buildSignInUrls({ account, targetProvider: 'gpt', mode: 'single' }), [
    'https://chatgpt.com/auth/login'
  ]);
  assert.deepEqual(buildSignInUrls({ account, targetProvider: 'gemini', mode: 'single' }), [
    buildGoogleSignInUrl(account.email)
  ]);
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

  // A Google cookie alone is not a Gemini sign-in; Gemini needs its own confirmed status
  store.updateAccount(a2.id, { authStatus: { google: true } });
  assert.equal(store.getSnapshot(now).providerSummaries.gemini.signedInCount, 0);
  store.updateAccount(a2.id, { authStatus: { gemini: true } });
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

test('UI contract: modal dialogs stay centered and scroll within the viewport', () => {
  const css = fs.readFileSync(path.join(__dirname, '..', 'src', 'ui', 'styles.css'), 'utf8');
  const backdrop = css.match(/\.overlay-backdrop\s*\{([^}]*)\}/);
  const modal = css.match(/\.modal-card\s*\{([^}]*)\}/);

  assert.ok(backdrop);
  assert.match(backdrop[1], /align-items:\s*safe center/);
  assert.match(backdrop[1], /overflow-y:\s*auto/);
  assert.ok(modal);
  assert.match(modal[1], /max-height:\s*min\(88vh,\s*calc\(100dvh - 24px\)\)/);
});

test('UI contract: split AI view stays wide enough for provider dialogs', () => {
  const css = fs.readFileSync(path.join(__dirname, '..', 'src', 'ui', 'styles.css'), 'utf8');
  const renderer = fs.readFileSync(path.join(__dirname, '..', 'src', 'ui', 'renderer.js'), 'utf8');
  const splitView = css.match(/\.stage-split\.split-mode #webview-stage\s*\{([^}]*)\}/);

  assert.ok(splitView);
  assert.match(splitView[1], /min-width:\s*320px/);
  assert.match(renderer, /const MIN_SPLIT_PCT = 35/);
});

test('UI contract: user chat bubbles use rounded neutral colors', () => {
  const css = fs.readFileSync(path.join(__dirname, '..', 'src', 'ui', 'modern.css'), 'utf8');
  const userBubble = css.match(/\.agent-msg\.user\s*\{([^}]*)\}/);

  assert.ok(userBubble);
  assert.match(userBubble[1], /background:\s*var\(--bg-base\)/);
  assert.match(userBubble[1], /border:\s*1px solid var\(--border-subtle\)/);
  assert.match(userBubble[1], /border-radius:\s*18px/);
});

test('UI contract: conversation feed is centered in a narrower column', () => {
  const css = fs.readFileSync(path.join(__dirname, '..', 'src', 'ui', 'modern.css'), 'utf8');
  const feed = css.match(/\.agent-chat-feed\s*\{([^}]*)\}/);

  assert.ok(feed);
  assert.match(feed[1], /width:\s*min\(100%,\s*780px\)/);
  assert.match(feed[1], /align-self:\s*center/);
});

test('UI contract: empty Agent starter cards fit narrow panes', () => {
  const css = fs.readFileSync(path.join(__dirname, '..', 'src', 'ui', 'modern.css'), 'utf8');
  const emptyState = css.match(/\.agent-empty-state\s*\{([^}]*)\}/);
  const starterGrid = css.match(/\.agent-starter-grid\s*\{([^}]*)\}/);

  assert.ok(emptyState);
  assert.match(emptyState[1], /flex-direction:\s*column/);
  assert.match(emptyState[1], /align-items:\s*center/);
  assert.ok(starterGrid);
  assert.match(starterGrid[1], /repeat\(auto-fit,\s*minmax\(min\(100%,\s*220px\),\s*1fr\)\)/);
});

test('UI contract: sidebar avoids duplicate folder and transport cards but retains their actions', () => {
  const html = fs.readFileSync(path.join(__dirname, '..', 'src', 'ui', 'index.html'), 'utf8');
  const renderer = fs.readFileSync(path.join(__dirname, '..', 'src', 'ui', 'renderer.js'), 'utf8');
  const css = fs.readFileSync(path.join(__dirname, '..', 'src', 'ui', 'modern.css'), 'utf8');

  assert.doesNotMatch(html, /id="agent-(?:folder|engine)-card"/);
  assert.doesNotMatch(renderer, /data-agent-(?:transport|layout)=/);
  assert.match(html, /id="btn-agent-configure-api"/);
  assert.match(html, /id="btn-agent-use-web-ai"/);
  assert.match(renderer, /data-agent-action="close-dir">Close folder/);
  assert.match(css, /\.agent-mini-action\s*\{[^}]*background:\s*transparent/);
});

test('UI contract: Agent sidebar tab selection does not depend on project context loading', () => {
  const renderer = fs.readFileSync(path.join(__dirname, '..', 'src', 'ui', 'renderer.js'), 'utf8');
  const start = renderer.indexOf('function renderProjectsTab() {');
  const end = renderer.indexOf('\n  function ', start + 1);
  const renderProjectsTab = renderer.slice(start, end);
  const tabSync = renderProjectsTab.indexOf("sidebarPaneAgent.classList.toggle('hidden'");
  const contextGuard = renderProjectsTab.indexOf('if (!ctxSnap) return;');

  assert.ok(start >= 0);
  assert.ok(tabSync >= 0 && tabSync < contextGuard);
});

test('UI contract: Agent controls sit before the conditional update action and toggle direct-chat Agent mode', () => {
  const html = fs.readFileSync(path.join(__dirname, '..', 'src', 'ui', 'index.html'), 'utf8');
  const renderer = fs.readFileSync(path.join(__dirname, '..', 'src', 'ui', 'renderer.js'), 'utf8');
  const handlerStart = renderer.indexOf("agentChatModeToggleBtn.addEventListener('click'");
  const topbarRightStart = html.indexOf('<div class="topbar-right">');
  const updateButtonIndex = html.indexOf('id="top-app-update"', topbarRightStart);
  const windowControlsIndex = html.indexOf('<div class="window-controls">', topbarRightStart);
  const topbarRight = html.slice(topbarRightStart, windowControlsIndex);

  assert.ok(topbarRightStart >= 0 && windowControlsIndex > topbarRightStart);
  assert.ok(topbarRight.indexOf('id="btn-agent-top-toggle"') >= 0);
  assert.ok(topbarRight.indexOf('id="btn-agent-chat-mode-toggle"') >= 0);
  assert.ok(updateButtonIndex >= topbarRightStart);
  assert.ok(topbarRight.indexOf('id="btn-agent-chat-mode-toggle"') < updateButtonIndex - topbarRightStart);
  assert.match(html, /id="top-app-update"[^>]*class="[^"]*hidden/);
  assert.match(html, /id="btn-agent-chat-mode-toggle"[^>]*aria-label="Switch to Agent chat"/);
  assert.match(renderer, /const showDirectModeControls = Boolean\(agentState\)[\s\S]*activeSidebarTab === 'agent'[\s\S]*agentState\.transport !== 'api'[\s\S]*!vis\.showWorkspace/);
  assert.match(renderer, /btnAgentTopToggle\.setAttribute\('aria-pressed', String\(isDirectAgentEnabled\)\)/);
  assert.ok(handlerStart >= 0);
  assert.ok(renderer.indexOf("agentUpdateConfig({ layoutMode: 'split' })", handlerStart) > handlerStart);
  assert.match(renderer, /agentUpdateConfig\(\{ directAgentEnabled: nextEnabled \}\)/);
});

test('UI contract: provider readiness strip is absent from the Direct Message layout', () => {
  const html = fs.readFileSync(path.join(__dirname, '..', 'src', 'ui', 'index.html'), 'utf8');
  const renderer = fs.readFileSync(path.join(__dirname, '..', 'src', 'ui', 'renderer.js'), 'utf8');

  assert.doesNotMatch(html, /agent-roster-(?:bar|pills)/);
  assert.doesNotMatch(renderer, /agentRosterBarEl|agentRosterPillsEl|rosterGroup\('Ready:'|rosterGroup\('Signed out:'/);
});

test('UI contract: composer aligns with the conversation column', () => {
  const css = fs.readFileSync(path.join(__dirname, '..', 'src', 'ui', 'modern.css'), 'utf8');
  const composer = css.match(/\.agent-composer-wrap\s*\{([^}]*)\}/);
  const composerBox = css.match(/\.agent-composer-box\s*\{([^}]*)\}/);
  const feedScroll = css.match(/\.agent-feed-scroll\s*\{([^}]*)\}/);

  assert.ok(composer);
  assert.match(composer[1], /width:\s*min\(calc\(100% - 16px\),\s*780px\)/);
  assert.match(composer[1], /align-self:\s*center/);
  assert.match(composer[1], /margin:\s*0 8px 8px/);
  assert.match(composer[1], /border-radius:\s*24px/);
  assert.ok(composerBox);
  assert.match(composerBox[1], /border-radius:\s*22px/);
  assert.ok(feedScroll);
  assert.match(feedScroll[1], /display:\s*flex/);
});

test('UI contract: conversation scrollbar sits at the pane edge with rounded ends', () => {
  const css = fs.readFileSync(path.join(__dirname, '..', 'src', 'ui', 'modern.css'), 'utf8');
  const renderer = fs.readFileSync(path.join(__dirname, '..', 'src', 'ui', 'renderer.js'), 'utf8');
  const html = fs.readFileSync(path.join(__dirname, '..', 'src', 'ui', 'index.html'), 'utf8');
  const scrollWrap = css.match(/\.agent-feed-scroll\s*\{([^}]*)\}/);
  const feed = css.match(/\.agent-chat-feed\s*\{([^}]*)\}/);
  const scrollbarThumb = css.match(/\.agent-feed-scroll::-webkit-scrollbar-thumb\s*\{([^}]*)\}/);

  assert.ok(scrollWrap);
  assert.match(scrollWrap[1], /overflow-y:\s*auto/);
  assert.ok(feed);
  assert.match(feed[1], /overflow:\s*visible/);
  assert.ok(scrollbarThumb);
  assert.match(scrollbarThumb[1], /border-radius:\s*999px/);
  assert.match(html, /<div class="agent-feed-scroll">\s*<div id="agent-chat-feed" class="agent-chat-feed">/);
  assert.match(renderer, /const agentFeedScrollEl = agentChatFeedEl\.parentElement/);
  assert.match(renderer, /agentFeedScrollEl\.addEventListener\('scroll'/);
  assert.doesNotMatch(renderer, /agentChatFeedEl\.scrollTop/);
});

test('UI contract: viewport canvas uses the near-black background', () => {
  const css = fs.readFileSync(path.join(__dirname, '..', 'src', 'ui', 'modern.css'), 'utf8');
  assert.match(css, /--bg-viewport:\s*#09090b/);
});

test('UI contract: account switch control uses a white surface with dark text', () => {
  const css = fs.readFileSync(path.join(__dirname, '..', 'src', 'ui', 'modern.css'), 'utf8');
  const switchButton = css.match(/\.btn-primary-switch\s*\{\s*min-height:\s*42px;([^}]*)\}/);
  const switchLabel = css.match(/\.switch-main\s*\{([^}]*)\}/);

  assert.ok(switchButton);
  assert.match(switchButton[1], /background:\s*#fff/);
  assert.match(switchButton[1], /color:\s*#111214/);
  assert.match(switchButton[1], /border:\s*1px solid rgba\(17,\s*18,\s*20,\s*0\.22\)/);
  assert.ok(switchLabel);
  assert.match(switchLabel[1], /color:\s*#111214/);
});

test('UI contract: four-dot thinking indicator uses a neutral color', () => {
  const css = fs.readFileSync(path.join(__dirname, '..', 'src', 'ui', 'modern.css'), 'utf8');
  const thinkingDots = css.match(/\.agent-thinking-mark i\s*\{([^}]*)\}/);

  assert.ok(thinkingDots);
  assert.match(thinkingDots[1], /background:\s*var\(--text-secondary\)/);
});

test('UI renderer suppresses empty fenced code blocks', () => {
  const renderer = fs.readFileSync(path.join(__dirname, '..', 'src', 'ui', 'renderer.js'), 'utf8');
  const start = renderer.indexOf('function renderCodeBlock(');
  const end = renderer.indexOf('\nfunction renderRichMessage(', start);
  assert.ok(start >= 0 && end > start);
  const renderCodeBlock = vm.runInNewContext(`(${renderer.slice(start, end)})`);

  assert.equal(renderCodeBlock('text', ' \n ', true), '');
  assert.equal(renderCodeBlock('agent_tool', '', true), '');
});

test('classifyOAuthPopupNavigation tracks Google GIS transform, provider callbacks, and aborted flows', () => {
  assert.equal(POPUP_CLOSE_IPC_GRACE_MS, 450);

  // 1. GIS gis_transform flow: Account Chooser -> /gsi/transform (stays on accounts.google.com)
  let state = classifyOAuthPopupNavigation(
    'https://accounts.google.com/o/oauth2/v2/auth?redirect_uri=gis_transform&client_id=123'
  );
  assert.equal(state.visitedGoogle, true);
  assert.equal(state.completedTrip, false);
  assert.equal(state.host, 'accounts.google.com');

  state = classifyOAuthPopupNavigation('https://accounts.google.com/gsi/transform', state);
  assert.equal(state.visitedGoogle, true);
  assert.equal(state.completedTrip, true);
  assert.equal(state.pathname, '/gsi/transform');

  // Sub-path under /gsi/transform/ also counts as completedTrip
  const subPathState = classifyOAuthPopupNavigation('https://accounts.google.com/gsi/transform/callback', {
    visitedGoogle: false,
    completedTrip: false
  });
  assert.equal(subPathState.visitedGoogle, true);
  assert.equal(subPathState.completedTrip, true);

  // 2. Traditional redirect callback flow: Google -> Claude /login/popup-google-auth
  let redirectState = classifyOAuthPopupNavigation('https://accounts.google.com/v3/signin/accountchooser');
  assert.equal(redirectState.visitedGoogle, true);
  assert.equal(redirectState.completedTrip, false);

  redirectState = classifyOAuthPopupNavigation('https://claude.ai/login/popup-google-auth?code=abc', redirectState);
  assert.equal(redirectState.visitedGoogle, true);
  assert.equal(redirectState.completedTrip, true);
  assert.equal(redirectState.host, 'claude.ai');
  assert.equal(redirectState.pathname, '/login/popup-google-auth');

  // Subsequent navigation after completion preserves completedTrip
  redirectState = classifyOAuthPopupNavigation('about:blank', redirectState);
  assert.equal(redirectState.visitedGoogle, true);
  assert.equal(redirectState.completedTrip, true);

  // 3. Aborted chooser flow: user closes popup while still on Google Account Chooser / Consent
  let abortedState = classifyOAuthPopupNavigation('https://accounts.google.com/o/oauth2/v2/auth?client_id=123');
  abortedState = classifyOAuthPopupNavigation('https://accounts.google.com/signin/oauth/consent?part=xyz', abortedState);
  assert.equal(abortedState.visitedGoogle, true);
  assert.equal(abortedState.completedTrip, false);

  // 4. Provider domain navigation without ever visiting Google does not count as completedTrip
  const directProvider = classifyOAuthPopupNavigation('https://claude.ai/login');
  assert.equal(directProvider.visitedGoogle, false);
  assert.equal(directProvider.completedTrip, false);
});

test('shouldReloadProviderViewAfterOAuth skips reloading Claude views already past /login', () => {
  // Claude views already navigated past /login should not be interrupted
  assert.equal(shouldReloadProviderViewAfterOAuth('claude', 'https://claude.ai/new'), false);
  assert.equal(shouldReloadProviderViewAfterOAuth('claude', 'https://claude.ai/onboarding'), false);
  assert.equal(shouldReloadProviderViewAfterOAuth('claude', 'https://claude.ai/chat/1234'), false);

  // Claude views still on login, root, or blank/external pages should reload
  assert.equal(shouldReloadProviderViewAfterOAuth('claude', 'https://claude.ai/login?from=logout'), true);
  assert.equal(shouldReloadProviderViewAfterOAuth('claude', 'https://claude.ai/'), true);
  assert.equal(shouldReloadProviderViewAfterOAuth('claude', 'https://claude.ai'), true);
  assert.equal(shouldReloadProviderViewAfterOAuth('claude', 'about:blank'), true);
  assert.equal(shouldReloadProviderViewAfterOAuth('claude', ''), true);

  // Other providers still reload unconditionally
  assert.equal(shouldReloadProviderViewAfterOAuth('gpt', 'https://chatgpt.com/'), true);
  assert.equal(shouldReloadProviderViewAfterOAuth('gpt', 'https://chatgpt.com/c/123'), true);
});

test('connectivity-helper classifies offline, DNS, timeout, SSL, blank render, and crashes clearly', () => {
  // -3 (ERR_ABORTED) is ignored so normal redirects do not show error pages
  assert.deepEqual(
    classifyNetworkFailure({ providerName: 'Claude', url: 'https://claude.ai/', errorCode: -3 }),
    { ignored: true }
  );

  // Offline / ERR_INTERNET_DISCONNECTED
  const offline = classifyNetworkFailure({
    providerName: 'Claude',
    url: 'https://claude.ai/login',
    errorCode: -106,
    errorDescription: 'ERR_INTERNET_DISCONNECTED',
    online: false
  });
  assert.equal(offline.ignored, false);
  assert.equal(offline.kind, 'offline');
  assert.match(offline.title, /No internet connection/i);
  assert.match(offline.codeLabel, /-106/);

  // DNS failure
  const dns = classifyNetworkFailure({
    providerName: 'ChatGPT',
    url: 'https://chatgpt.com/',
    errorCode: -105,
    errorDescription: 'ERR_NAME_NOT_RESOLVED',
    online: true
  });
  assert.equal(dns.kind, 'dns');
  assert.equal(dns.host, 'chatgpt.com');
  assert.match(dns.message, /DNS|resolved/i);

  // Timeout on OAuth popup
  const popupTimeout = classifyNetworkFailure({
    providerName: 'Claude',
    url: 'https://accounts.google.com/o/oauth2/v2/auth',
    isTimeout: true,
    isPopup: true
  });
  assert.equal(popupTimeout.kind, 'timeout');
  assert.match(popupTimeout.title, /Google sign-in/i);

  // SSL / Captive portal
  const ssl = classifyNetworkFailure({
    providerName: 'Gemini',
    url: 'https://gemini.google.com/app',
    errorCode: -202,
    errorDescription: 'ERR_CERT_AUTHORITY_INVALID'
  });
  assert.equal(ssl.kind, 'ssl');
  assert.match(ssl.message, /Wi-Fi|certificate/i);

  // Blank shell after navigation
  const blank = classifyNetworkFailure({
    providerName: 'Claude',
    url: 'https://claude.ai/new',
    isBlankRender: true,
    online: true
  });
  assert.equal(blank.kind, 'blank-page');
  assert.match(blank.title, /blank page/i);

  // Renderer crash
  const crash = classifyNetworkFailure({
    providerName: 'ChatGPT',
    url: 'https://chatgpt.com/',
    isCrash: true,
    errorDescription: 'oom'
  });
  assert.equal(crash.kind, 'crash');
  assert.match(crash.title, /stopped unexpectedly/i);

  // Fetch connectivity errors during login automation
  const fetchOffline = classifyFetchConnectivityError(new TypeError('Failed to fetch'), { online: false });
  assert.equal(fetchOffline.isConnectivity, true);
  assert.equal(fetchOffline.kind, 'offline');

  const fetchNet = classifyFetchConnectivityError(new TypeError('Failed to fetch'), { online: true });
  assert.equal(fetchNet.isConnectivity, true);
  assert.equal(fetchNet.kind, 'network');

  const nonNet = classifyFetchConnectivityError(new SyntaxError('Unexpected token <'), { online: true });
  assert.equal(nonNet.isConnectivity, false);

  // Generated failure HTML includes title, code pill, and escaped retry URL
  const html = buildLoadFailureHtml({
    providerName: 'Claude',
    retryUrl: 'https://claude.ai/login?from=test&a="1"',
    failure: offline
  });
  assert.match(html, /No internet connection/);
  assert.match(html, /ERR_INTERNET_DISCONNECTED \(-106\)/);
  assert.match(html, /href="https:\/\/claude\.ai\/login\?from=test&amp;a=&quot;1&quot;"/);
});

test('Rate-limit handoff packages all generated artifacts and assets without duplicates and validates file input accept rules', () => {
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'ai-hub-ctx-attach-'));
  const engine = new ContextEngine(tmpDir);

  // Previous account generated multiple files (small, large, overflow, and generated image) before hitting rate limit
  engine.recordUserTurn({ providerId: 'claude', accountId: 'acct_1', text: 'Build a dashboard and chart' });
  const largeHelpers = Array.from({ length: 180 }, (_, i) => `export function helper${i}() { return ${i}; }`).join('\n');
  const mediumScript = Array.from({ length: 45 }, (_, i) => `print("step ${i}")`).join('\n');

  engine.recordAssistantTurn({
    providerId: 'claude',
    accountId: 'acct_1',
    text: [
      '```javascript helpers.js',
      largeHelpers,
      '```',
      '```python analyze.py',
      mediumScript,
      '```',
      '```html index.html',
      '<!DOCTYPE html>\n<html><body><main id="app">Dashboard</main></body></html>',
      '```'
    ].join('\n')
  });

  // Also capture a generated PNG asset and a generated CSV asset
  engine.recordAsset({
    filename: 'chart-output.png',
    mimeType: 'image/png',
    base64Data: 'data:image/png;base64,iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mNk+M9QDwADhgGAWjR9awAAAABJRU5ErkJggg==',
    kind: 'generated',
    providerId: 'claude',
    accountId: 'acct_1'
  });
  engine.recordAsset({
    filename: 'results.csv',
    mimeType: 'text/csv',
    textContent: 'id,score\n1,98\n2,95\n',
    kind: 'generated',
    providerId: 'claude',
    accountId: 'acct_1'
  });

  // User starts another prompt on account 1 and immediately hits HTTP 429 rate limit
  engine.recordUserTurn({ providerId: 'claude', accountId: 'acct_1', text: 'Now add export to PDF' });
  engine.markInFlightInterrupted({ providerId: 'claude', accountId: 'acct_1', reason: 'HTTP 429 rate limit' });

  // Handoff to next account (acct_2)
  const handoff = engine.compileHandoffForView({
    providerId: 'claude',
    accountId: 'acct_2',
    resumeInterrupted: true
  });

  const filenames = handoff.attachments.map((a) => a.filename);
  assert.ok(filenames.includes('helpers.js'), 'Expected large generated file to be attached');
  assert.ok(filenames.includes('analyze.py'), 'Expected medium generated file to be attached');
  assert.ok(filenames.includes('index.html'), 'Expected small generated file to be attached');
  assert.ok(filenames.includes('chart-output.png'), 'Expected generated image asset to be attached');
  assert.ok(filenames.includes('results.csv'), 'Expected generated CSV asset to be attached');
  assert.equal(new Set(filenames).size, filenames.length, 'Expected no duplicate attachment filenames');

  const pngAtt = handoff.attachments.find((a) => a.filename === 'chart-output.png');
  assert.ok(pngAtt && pngAtt.base64Data, 'Expected generated PNG attachment to be hydrated from disk');

  // Even if acct_2 was marked synced before retrying resumeInterrupted, files are still included
  engine.markViewSynced('claude', 'acct_2');
  const retryHandoff = engine.compileHandoffForView({
    providerId: 'claude',
    accountId: 'acct_2',
    resumeInterrupted: true
  });
  const retryNames = retryHandoff.attachments.map((a) => a.filename);
  assert.ok(retryNames.includes('helpers.js'));
  assert.ok(retryNames.includes('chart-output.png'));

  // File input compatibility checks: reject image-only input when attaching code files
  assert.equal(isFileInputAcceptCompatible('image/*', [{ name: 'helpers.js', type: 'text/plain' }]), false);
  assert.equal(isFileInputAcceptCompatible('image/*', [{ name: 'chart.png', type: 'image/png' }]), true);
  assert.equal(isFileInputAcceptCompatible('', [{ name: 'helpers.js', type: 'text/plain' }]), true);
  assert.equal(isFileInputAcceptCompatible('.py,.js,.html', [{ name: 'helpers.js', type: 'text/plain' }]), true);

  fs.rmSync(tmpDir, { recursive: true, force: true });
});

test('ContextEngine extracts Claude antArtifact blocks, recovers incomplete flushed turns & pending prompts on limit, and resets view sync on new chat', () => {
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'ai-hub-ctx-ant-'));
  const engine = new ContextEngine(tmpDir);

  engine.createProject({ name: 'Bakery Site', objective: 'Create bakery landing page' });

  // 1. Assistant emits a closed <antArtifact> and an unclosed <antArtifact> cut off mid-stream
  engine.recordUserTurn({ providerId: 'claude', accountId: 'acct_1', text: 'Create index.html and styles.css' });
  engine.recordAssistantTurn({
    providerId: 'claude',
    accountId: 'acct_1',
    status: 'complete',
    text: [
      '<antArtifact identifier="page" type="text/html" title="index.html">',
      '<!DOCTYPE html><html><body><h1>Bakery</h1></body></html>',
      '</antArtifact>',
      'Now writing styles:',
      '<antArtifact identifier="css" type="text/css" title="styles.css">',
      'body {\n  background: #111;'
    ].join('\n')
  });

  // Even if assistant turn was flushed as "complete" by DOM settle timer before limit banner appeared,
  // markInFlightInterrupted detects the incomplete trailing output and sets lastInterruptedTurn!
  engine.markInFlightInterrupted({
    providerId: 'claude',
    accountId: 'acct_1',
    reason: "You've reached the limit"
  });

  const snap = engine.getSnapshot();
  assert.equal(snap.activeContext.artifactCount, 2);
  assert.ok(snap.activeContext.lastInterruptedTurn, 'Incomplete flushed turn should still create lastInterruptedTurn');

  // Calling markInFlightInterrupted again (e.g. duplicate 429 + DOM signal) should not bump revision
  const revBefore = engine.getActiveContext().revision;
  engine.markInFlightInterrupted({ providerId: 'claude', accountId: 'acct_1', reason: 'HTTP 429' });
  assert.equal(engine.getActiveContext().revision, revBefore);

  // Handoff to acct_2 shares both created files and interrupted state
  const handoff = engine.compileHandoffForView({
    providerId: 'claude',
    accountId: 'acct_2',
    resumeInterrupted: true
  });
  assert.equal(handoff.needed, true);
  assert.match(handoff.handoffText, /<h1>Bakery<\/h1>/);
  assert.match(handoff.handoffText, /background: #111/);
  assert.ok(handoff.attachments.some((a) => a.filename === 'index.html'));
  assert.ok(handoff.attachments.some((a) => a.filename === 'styles.css'));

  // Marking acct_2 synced skips handoff, until resetViewSync (e.g. New Chat in Project) clears it
  engine.markViewSynced('claude', 'acct_2');
  assert.equal(engine.compileHandoffForView({ providerId: 'claude', accountId: 'acct_2', userPrompt: 'Next' }).needed, false);
  engine.resetViewSync('claude', 'acct_2');
  const afterNewChat = engine.compileHandoffForView({ providerId: 'claude', accountId: 'acct_2', userPrompt: 'Next' });
  assert.equal(afterNewChat.needed, true);
  assert.match(afterNewChat.handoffText, /index\.html/);

  // Pending composer text blocked client-side before fetch is captured on limit
  engine.markInFlightInterrupted({
    providerId: 'claude',
    accountId: 'acct_2',
    reason: 'Limit reached',
    pendingUserPrompt: 'Add a contact form to index.html'
  });
  assert.equal(engine.getActiveContext().lastInterruptedTurn.userPrompt, 'Add a contact form to index.html');

  fs.rmSync(tmpDir, { recursive: true, force: true });
});

test('Project handoff interrupted by closing the app recovers on reopen; ephemeral sessions do not', () => {
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'ai-hub-ctx-reopen-'));

  // 1. Project flow: limit hit -> handoff submitted -> app closes before target account replies
  let engine = new ContextEngine(tmpDir);
  const proj = engine.createProject({ name: 'Bakery App', objective: 'Build bakery storefront' });
  engine.recordUserTurn({ providerId: 'claude', accountId: 'acct_1', text: 'Write index.html and menu.js' });
  engine.updateInFlightStream({
    providerId: 'claude',
    accountId: 'acct_1',
    partialText: '```html index.html\n<!DOCTYPE html><html><body><h1>Bakery</h1>'
  });
  engine.markInFlightInterrupted({
    providerId: 'claude',
    accountId: 'acct_1',
    reason: "You've reached your limit"
  });
  engine.beginPendingHandoff({
    sourceProviderId: 'claude',
    sourceAccountId: 'acct_1',
    targetProviderId: 'claude',
    targetAccountId: 'acct_2',
    reason: "You've reached your limit"
  });

  // Handoff prompt submitted to acct_2; live UI hides banner while acct_2 is replying,
  // but disk still preserves lastInterruptedTurn & pendingHandoff.
  engine.markHandoffSubmitted({ providerId: 'claude', accountId: 'acct_2' });
  assert.equal(engine.getSnapshot().activeContext.lastInterruptedTurn, null);
  assert.equal(engine.getActiveContext().pendingHandoff.status, 'submitted');

  // Simulate user closing app right after acct_2 received prompt (before any streamed reply)
  engine.recordUserTurn({
    providerId: 'claude',
    accountId: 'acct_2',
    text: 'Continue and finish the interrupted task from the exact point it stopped.'
  });
  engine.flushPendingHandoffsOnClose();

  // Reopen app: project still active, interrupted handoff recovered & ready to continue
  engine = new ContextEngine(tmpDir);
  let snap = engine.getSnapshot();
  assert.equal(snap.activeMode, 'project');
  assert.equal(snap.activeProjectId, proj.id);
  assert.ok(snap.activeContext.lastInterruptedTurn);
  assert.equal(snap.activeContext.lastInterruptedTurn.userPrompt, 'Write index.html and menu.js');
  assert.match(snap.activeContext.lastInterruptedTurn.partialText, /index\.html/);
  assert.ok(snap.activeContext.artifacts.some((a) => a.filename === 'index.html' && /<h1>Bakery<\/h1>/.test(a.content)));
  assert.ok(snap.activeContext.pendingHandoff);
  assert.equal(snap.activeContext.pendingHandoff.status, 'pending');
  assert.equal(snap.activeContext.pendingHandoff.interruptedByAppClose, true);
  assert.equal(snap.projects[0].hasPendingHandoff, true);

  // Target view sync was reset so both explicit resume AND manual prompt carry full project handoff
  const manualHandoff = engine.compileHandoffForView({
    providerId: 'claude',
    accountId: 'acct_2',
    userPrompt: 'Finish the menu',
    resumeInterrupted: false
  });
  assert.equal(manualHandoff.needed, true);
  assert.match(manualHandoff.handoffText, /<h1>Bakery<\/h1>/);

  // Simulate unclean crash while handoff was in 'submitted' state + partial stream saved on close
  engine.markHandoffSubmitted({ providerId: 'claude', accountId: 'acct_2' });
  engine = new ContextEngine(tmpDir); // Reopen without flushPendingHandoffsOnClose
  snap = engine.getSnapshot();
  assert.equal(snap.activeContext.pendingHandoff.status, 'pending');
  assert.equal(snap.activeContext.pendingHandoff.interruptedByAppClose, true);
  assert.ok(snap.activeContext.lastInterruptedTurn);

  // Simulate partial streaming output on acct_2 before graceful close
  engine.recordUserTurn({ providerId: 'claude', accountId: 'acct_2', text: 'Continue and finish' });
  engine.updateInFlightStream({
    providerId: 'claude',
    accountId: 'acct_2',
    partialText: '```javascript menu.js\nexport const items = ["Croissant", "Brioche"];'
  });
  engine.flushPendingHandoffsOnClose();

  engine = new ContextEngine(tmpDir);
  snap = engine.getSnapshot();
  assert.ok(snap.activeContext.artifacts.some((a) => a.filename === 'menu.js' && /Croissant/.test(a.content)));
  assert.match(snap.activeContext.lastInterruptedTurn.partialText, /menu\.js/);

  // Completing the assistant turn on reopen clears both lastInterruptedTurn and pendingHandoff
  engine.recordAssistantTurn({
    providerId: 'claude',
    accountId: 'acct_2',
    text: '```javascript menu.js\nexport const items = ["Croissant", "Brioche"];\n```',
    status: 'complete'
  });
  snap = engine.getSnapshot();
  assert.equal(snap.activeContext.lastInterruptedTurn, null);
  assert.equal(snap.activeContext.pendingHandoff, null);
  assert.equal(snap.projects[0].hasPendingHandoff, false);

  // 2. Ephemeral flow ("this only applies to projects"): interrupted handoffs never survive reopen
  engine.activateEphemeralSession({ resetEphemeral: true });
  engine.recordUserTurn({ providerId: 'claude', accountId: 'acct_1', text: 'Quick one-off question' });
  engine.recordAsset({
    filename: 'temp-note.txt',
    mimeType: 'text/plain',
    textContent: 'temporary data',
    providerId: 'claude',
    accountId: 'acct_1'
  });
  engine.markInFlightInterrupted({
    providerId: 'claude',
    accountId: 'acct_1',
    reason: 'Rate limit reached'
  });
  assert.equal(engine.beginPendingHandoff({ sourceProviderId: 'claude', sourceAccountId: 'acct_1' }), null);
  assert.ok(engine.getSnapshot().activeContext.lastInterruptedTurn);
  engine.flushPendingHandoffsOnClose();

  // Reopen app in ephemeral mode: must start fresh with no interrupted turn or pending handoff
  engine = new ContextEngine(tmpDir);
  snap = engine.getSnapshot();
  assert.equal(snap.activeMode, 'ephemeral');
  assert.equal(snap.activeContext.lastInterruptedTurn, null);
  assert.equal(snap.activeContext.pendingHandoff, null);
  assert.equal(snap.activeContext.turnCount, 0);
  assert.equal(engine.hasUnsavedEphemeralData(), false);

  // And the saved project is still completely intact
  const savedProj = engine.getProjectById(proj.id);
  assert.ok(savedProj);
  assert.ok(savedProj.artifacts['menu.js']);

  fs.rmSync(tmpDir, { recursive: true, force: true });
});

test('Intelligent handoff tracks uploaded file intents, omits served uploads, and re-includes on explicit reference', () => {
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'ai-hub-ctx-intent-'));
  const engine = new ContextEngine(tmpDir);
  engine.createProject({ name: 'Intelligent Handoff', objective: 'Build landing page from mockup' });

  // 1. One-off inspection upload (uploaded before user hits send) -> answered cleanly -> served
  engine.recordAsset({
    filename: 'error_screenshot.png',
    mimeType: 'image/png',
    base64Data: 'data:image/png;base64,iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mNk+M9QDwADhgGAWjR9awAAAABJRU5ErkJggg==',
    kind: 'uploaded',
    providerId: 'claude',
    accountId: 'acct_1',
    now: 1000
  });
  engine.recordUserTurn({
    providerId: 'claude',
    accountId: 'acct_1',
    text: 'Explain what this error means in error_screenshot.png',
    now: 2000
  });
  engine.recordAssistantTurn({
    providerId: 'claude',
    accountId: 'acct_1',
    text: 'That error indicates a missing semicolon on line 12.',
    status: 'complete',
    now: 3000
  });

  // 2. Transform-source upload + uploaded code file -> converted into index.html & modern_api.py -> served
  engine.recordAsset({
    filename: 'mockup.png',
    mimeType: 'image/png',
    base64Data: 'data:image/png;base64,iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mNk+M9QDwADhgGAWjR9awAAAABJRU5ErkJggg==',
    kind: 'uploaded',
    providerId: 'claude',
    accountId: 'acct_1',
    now: 4000
  });
  engine.recordAsset({
    filename: 'legacy_utils.py',
    mimeType: 'text/x-python',
    textContent: 'def old_helper():\n    return 1\n',
    kind: 'uploaded',
    providerId: 'claude',
    accountId: 'acct_1',
    now: 4100
  });
  engine.recordUserTurn({
    providerId: 'claude',
    accountId: 'acct_1',
    text: 'Convert mockup.png into index.html and refactor legacy_utils.py into modern_api.py',
    now: 5000
  });
  engine.recordAssistantTurn({
    providerId: 'claude',
    accountId: 'acct_1',
    text: [
      '```html index.html',
      '<!DOCTYPE html><html><body><main>Hero</main></body></html>',
      '```',
      '```python modern_api.py',
      'async def new_helper() -> int:\n    return 1\n',
      '```'
    ].join('\n'),
    status: 'complete',
    now: 6000
  });

  // 3. Persistent reference upload -> stays active across turns
  engine.recordAsset({
    filename: 'brand_guide.md',
    mimeType: 'text/markdown',
    textContent: '# Brand Guide\nPrimary color: #5E6AD2\n',
    kind: 'uploaded',
    providerId: 'claude',
    accountId: 'acct_1',
    now: 7000
  });
  engine.recordUserTurn({
    providerId: 'claude',
    accountId: 'acct_1',
    text: 'Always follow brand_guide.md across all pages we build',
    now: 7500
  });
  engine.recordAssistantTurn({
    providerId: 'claude',
    accountId: 'acct_1',
    text: 'Understood, I will keep following brand_guide.md.',
    status: 'complete',
    now: 8000
  });

  // 4. Unfulfilled upload whose turn hits rate limit before completing -> must stay active
  engine.recordAsset({
    filename: 'new_spec.txt',
    mimeType: 'text/plain',
    textContent: 'Add pricing tier Pro at $29/mo',
    kind: 'uploaded',
    providerId: 'claude',
    accountId: 'acct_1',
    now: 9000
  });
  engine.recordUserTurn({
    providerId: 'claude',
    accountId: 'acct_1',
    text: 'Implement the pricing tier from new_spec.txt into index.html',
    now: 9500
  });
  engine.markInFlightInterrupted({
    providerId: 'claude',
    accountId: 'acct_1',
    reason: 'HTTP 429 rate limit',
    now: 10000
  });

  const ctx = engine.getActiveContext();
  const byName = Object.fromEntries(ctx.assets.map((a) => [a.filename, a]));
  assert.equal(byName['error_screenshot.png'].intentCategory, 'one_off_inspect');
  assert.equal(byName['error_screenshot.png'].purposeStatus, 'served');
  assert.equal(byName['mockup.png'].intentCategory, 'transform_source');
  assert.equal(byName['mockup.png'].purposeStatus, 'served');
  assert.equal(byName['legacy_utils.py'].purposeStatus, 'served');
  assert.equal(byName['brand_guide.md'].intentCategory, 'persistent_reference');
  assert.equal(byName['brand_guide.md'].purposeStatus, 'active');
  assert.equal(byName['new_spec.txt'].purposeStatus, 'active');

  // Handoff to acct_2 omits served uploads while keeping unfulfilled new_spec.txt, persistent brand_guide.md, and index.html
  const handoff = engine.compileHandoffForView({
    providerId: 'claude',
    accountId: 'acct_2',
    userPrompt: 'Update index.html using the pricing spec and brand guide',
    resumeInterrupted: true
  });
  const attNames = handoff.attachments.map((a) => a.filename);
  assert.ok(!attNames.includes('error_screenshot.png'), 'Served one-off screenshot should be omitted');
  assert.ok(!attNames.includes('mockup.png'), 'Served mockup image should be omitted');
  assert.ok(!attNames.includes('legacy_utils.py'), 'Served uploaded source file should be omitted');
  assert.ok(attNames.includes('new_spec.txt'), 'Unfulfilled upload must be included');
  assert.ok(attNames.includes('brand_guide.md'), 'Persistent reference matching query must be included');
  assert.ok(attNames.includes('index.html'), 'Target artifact must be included');
  assert.ok(handoff.stats.omittedServedAssetCount >= 3);

  // Explicit back-reference re-includes mockup.png on demand
  const explicitHandoff = engine.compileHandoffForView({
    providerId: 'claude',
    accountId: 'acct_2',
    userPrompt: 'Compare index.html against mockup.png again'
  });
  assert.ok(explicitHandoff.attachments.some((a) => a.filename === 'mockup.png'));

  const directClassify = classifyUploadedAssetIntent({
    filename: 'data.csv',
    mimeType: 'text/csv',
    promptText: 'Summarize the anomalies in data.csv'
  });
  assert.equal(directClassify.intentCategory, 'one_off_inspect');

  fs.rmSync(tmpDir, { recursive: true, force: true });
});

test('Intelligent handoff filters out unrelated older artifacts and prioritizes newly created attachments from previous account', () => {
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'ai-hub-ctx-prio-'));
  const engine = new ContextEngine(tmpDir);
  engine.createProject({ name: 'Analytics Suite', objective: 'Build analytics dashboard' });

  // Older phase on acct_0: create several unrelated prototype files + many filler modules
  engine.recordUserTurn({ providerId: 'claude', accountId: 'acct_0', text: 'Create initial prototypes', now: 1000 });
  const oldFiles = [
    '```python old_prototype.py\nprint("old prototype")\n```',
    '```markdown scratch_notes.md\n# Old Scratch Notes\nTodo items\n```',
    '```javascript legacy_helper.js\nexport function oldCalc() { return 42; }\n```'
  ];
  for (let i = 0; i < 14; i++) {
    oldFiles.push(`\`\`\`javascript module_${i}.js\nexport const mod${i} = ${i};\n\`\`\``);
  }
  engine.recordAssistantTurn({
    providerId: 'claude',
    accountId: 'acct_0',
    text: oldFiles.join('\n'),
    status: 'complete',
    now: 2000
  });

  // Several intermediate turns so older files fall out of recent window
  for (let t = 1; t <= 4; t++) {
    engine.recordUserTurn({ providerId: 'claude', accountId: 'acct_1', text: `Iteration ${t} planning`, now: 3000 + t * 200 });
    engine.recordAssistantTurn({ providerId: 'claude', accountId: 'acct_1', text: `Planned iteration ${t}.`, status: 'complete', now: 3100 + t * 200 });
  }

  // Previous account (acct_1) creates dashboard.html (which links dashboard.css) + two generated attachments
  engine.recordUserTurn({ providerId: 'claude', accountId: 'acct_1', text: 'Build dashboard.html with dashboard.css and generate chart + report', now: 6000 });
  engine.recordAssistantTurn({
    providerId: 'claude',
    accountId: 'acct_1',
    text: [
      '```html dashboard.html',
      '<!DOCTYPE html><html><head><link rel="stylesheet" href="dashboard.css"></head><body><main>Metrics</main></body></html>',
      '```',
      '```css dashboard.css',
      'body { background: #0f172a; color: #f8fafc; }\nmain { padding: 24px; }\n',
      '```'
    ].join('\n'),
    status: 'complete',
    now: 7000
  });
  engine.recordAsset({
    filename: 'sales_chart.png',
    mimeType: 'image/png',
    base64Data: 'data:image/png;base64,iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mNk+M9QDwADhgGAWjR9awAAAABJRU5ErkJggg==',
    kind: 'generated',
    providerId: 'claude',
    accountId: 'acct_1',
    now: 7100
  });
  engine.recordAsset({
    filename: 'final_report.csv',
    mimeType: 'text/csv',
    textContent: 'month,revenue\nJan,12000\nFeb,15400\n',
    kind: 'generated',
    providerId: 'claude',
    accountId: 'acct_1',
    now: 7200
  });

  engine.recordUserTurn({ providerId: 'claude', accountId: 'acct_1', text: 'Polish dashboard.html layout', now: 8000 });
  engine.markInFlightInterrupted({ providerId: 'claude', accountId: 'acct_1', reason: 'HTTP 429', now: 8100 });

  const handoff = engine.compileHandoffForView({
    providerId: 'claude',
    accountId: 'acct_2',
    userPrompt: 'Polish dashboard.html layout',
    resumeInterrupted: true
  });

  const attNames = handoff.attachments.map((a) => a.filename);
  // Newly created attachments from acct_1 must be prioritized at the very front and never dropped
  assert.ok(attNames.indexOf('sales_chart.png') >= 0 && attNames.indexOf('sales_chart.png') <= 2);
  assert.ok(attNames.indexOf('final_report.csv') >= 0 && attNames.indexOf('final_report.csv') <= 2);
  assert.equal(handoff.attachments[0].priority, 'high');
  assert.equal(handoff.attachments[0].isNewFromPreviousAccount, true);
  assert.match(handoff.handoffText, /Newly Created Attachments from Previous Account/);

  // Relevant files and their dependencies are included; unrelated old files are NOT attached/inlined
  assert.ok(attNames.includes('dashboard.html'));
  assert.ok(attNames.includes('dashboard.css'));
  assert.ok(!attNames.includes('old_prototype.py'), 'Unrelated old file should not be attached');
  assert.ok(!attNames.includes('scratch_notes.md'), 'Unrelated old notes should not be attached');
  assert.ok(!attNames.includes('legacy_helper.js'), 'Unrelated old helper should not be attached');
  assert.doesNotMatch(handoff.handoffText, /function oldCalc/);
  assert.match(handoff.handoffText, /Other Project Files[\s\S]*old_prototype\.py/);

  fs.rmSync(tmpDir, { recursive: true, force: true });
});

test('Partial files interrupted mid-creation are saved to disk, preserve prior complete versions, and resume from cutoff', () => {
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'ai-hub-ctx-partial-'));
  let engine = new ContextEngine(tmpDir);
  engine.createProject({ name: 'Partial Recovery', objective: 'Build app.js and report_builder.py' });

  // 1. Complete v1 of app.js exists
  engine.recordUserTurn({ providerId: 'claude', accountId: 'acct_1', text: 'Create app.js v1' });
  engine.recordAssistantTurn({
    providerId: 'claude',
    accountId: 'acct_1',
    text: '```javascript app.js\nexport function init() {\n  return "v1";\n}\nexport function shutdown() {\n  return true;\n}\n```',
    status: 'complete'
  });

  // 2. acct_1 starts rewriting app.js v2 AND gets interrupted mid-file + mid-tool-call (canmore/canvas truncated JSON)
  engine.recordUserTurn({ providerId: 'claude', accountId: 'acct_1', text: 'Rewrite app.js with config support and create chart_helper.py' });
  engine.updateInFlightStream({
    providerId: 'claude',
    accountId: 'acct_1',
    partialText: '```javascript app.js\nexport const CONFIG = { retries: 3 };\nexport function init() {\n  console.log("starting");',
    toolCalls: [
      {
        id: 'tc_canmore_1',
        toolName: 'canmore.create_textdoc',
        ...extractPartialToolJsonFields('{"name":"chart_helper.py","type":"code/python","content":"import math\\ndef plot_bar(vals):', 'canmore.create_textdoc'),
        status: 'interrupted'
      }
    ]
  });
  engine.markInFlightInterrupted({
    providerId: 'claude',
    accountId: 'acct_1',
    reason: 'Rate limit reached mid-file'
  });

  const ctx = engine.getActiveContext();
  const partialApp = ctx.artifacts['app.js'];
  assert.equal(partialApp.status, 'interrupted');
  assert.equal(partialApp.isPartial, true);
  assert.equal(partialApp.continuationLine, 3);
  assert.ok(partialApp.previousComplete, 'Previous complete v1 must be preserved when partial v2 is interrupted');
  assert.match(partialApp.previousComplete.content, /shutdown/);
  assert.ok(partialApp.partialDiskFile, 'Partial file should be persisted to partials directory');
  assert.ok(fs.existsSync(path.join(engine.partialsDir, partialApp.partialDiskFile)));

  const partialPy = ctx.artifacts['chart_helper.py'];
  assert.ok(partialPy, 'Truncated tool call with <5 lines should still save as partial artifact');
  assert.equal(partialPy.status, 'interrupted');
  assert.match(partialPy.content, /def plot_bar\(vals\):/);

  // 3. Verify handoff places partial files at front with clear continuation instructions
  const handoff = engine.compileHandoffForView({
    providerId: 'claude',
    accountId: 'acct_2',
    resumeInterrupted: true
  });
  assert.equal(handoff.attachments[0].isPartial, true);
  assert.match(handoff.handoffText, /PARTIAL\/INTERRUPTED at line/);
  assert.match(handoff.handoffText, /Continue (?:app\.js|chart_helper\.py) from line \d+ below/);

  // 4. App close while acct_2 is actively streaming a new partial file (report_builder.py) without rate-limit banner
  engine.recordUserTurn({ providerId: 'claude', accountId: 'acct_2', text: 'Create report_builder.py' });
  engine.updateInFlightStream({
    providerId: 'claude',
    accountId: 'acct_2',
    partialText: '```python report_builder.py\nimport csv\n\ndef build_report(rows):\n    out = []'
  });
  engine.flushPendingHandoffsOnClose();

  engine = new ContextEngine(tmpDir);
  const reopenedCtx = engine.getActiveContext();
  assert.equal(reopenedCtx.artifacts['report_builder.py'].status, 'interrupted');
  assert.match(reopenedCtx.artifacts['report_builder.py'].content, /def build_report\(rows\):/);

  // 5. Completing app.js cleans up partial state, previousComplete, and partialDiskFile
  const stalePartialFile = reopenedCtx.artifacts['app.js'].partialDiskFile;
  engine.recordAssistantTurn({
    providerId: 'claude',
    accountId: 'acct_2',
    text: '```javascript app.js\nexport const CONFIG = { retries: 3 };\nexport function init() {\n  return "v2";\n}\n```',
    status: 'complete'
  });
  const finishedApp = engine.getActiveContext().artifacts['app.js'];
  assert.equal(finishedApp.status, 'complete');
  assert.equal(finishedApp.isPartial, false);
  assert.equal(finishedApp.previousComplete, null);
  assert.equal(finishedApp.partialDiskFile, null);
  assert.equal(fs.existsSync(path.join(engine.partialsDir, stalePartialFile)), false);

  fs.rmSync(tmpDir, { recursive: true, force: true });
});

test('An old "out of messages" notice still on the page does not restart the timer after "Ready now"', () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'ai-hub-notice-'));
  const store = new AccountStore(path.join(dir, 'state.json'));
  const a1 = store.state.accounts[0];
  store.updateAccount(a1.id, { authStatus: { claude: true } });
  const t0 = 1_700_000_000_000;
  const notice = "You've reached your usage limit";

  // First sighting is news; the same text read again a minute later is not
  assert.equal(store.isRepeatLimitNotice(a1.id, 'claude', notice), false);
  store.noteLimitNotice(a1.id, 'claude', notice, t0);
  assert.equal(store.isRepeatLimitNotice(a1.id, 'claude', notice), true);
  assert.equal(store.isRepeatLimitNotice(a1.id, 'claude', 'Some other notice'), false);

  // "Ready now" keeps it a repeat: nothing new has been sent
  store.markCooldown(a1.id, 'claude', { now: t0 });
  store.clearCooldown(a1.id, 'claude', { byUser: true, now: t0 + 60_000 });
  assert.equal(store.isRepeatLimitNotice(a1.id, 'claude', notice), true);
  assert.equal(store.state.accounts[0].usage.claude.markedReadyAt, t0 + 60_000);

  // After a new message is sent, the same notice means the limit was hit again
  store.recordMessageSent(a1.id, 'claude', t0 + 120_000);
  assert.equal(store.isRepeatLimitNotice(a1.id, 'claude', notice), false);
  fs.rmSync(dir, { recursive: true, force: true });
});

test('A vague limit signal never moves a timer that is already running', () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'ai-hub-keep-timer-'));
  const store = new AccountStore(path.join(dir, 'state.json'));
  const a1 = store.state.accounts[0];
  const t0 = 1_700_000_000_000;
  const hour = 3600 * 1000;

  store.markCooldown(a1.id, 'claude', { until: t0 + hour, now: t0 });
  // An estimate (no reset time in the text) keeps the AI's own time
  store.markCooldown(a1.id, 'claude', { resetText: 'HTTP 429 rate limit response received', now: t0 + 10 * 60_000 });
  assert.equal(store.state.accounts[0].usage.claude.cooldownUntil, t0 + hour);
  assert.equal(store.state.accounts[0].usage.claude.cooldownSource, 'provider');

  // A duration the user typed still wins
  store.markCooldown(a1.id, 'claude', { durationHours: 2, now: t0 + 10 * 60_000 });
  assert.equal(store.state.accounts[0].usage.claude.cooldownUntil, t0 + 10 * 60_000 + 2 * hour);
  assert.equal(store.state.accounts[0].usage.claude.cooldownSource, 'user');
  fs.rmSync(dir, { recursive: true, force: true });
});

test('A damaged save file is kept aside instead of being replaced by an empty one', () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'ai-hub-corrupt-'));
  const file = path.join(dir, 'state.json');
  fs.writeFileSync(file, '{"accounts": [ {"id": "abc", "label": "Wor', 'utf8');
  const store = new AccountStore(file);
  assert.equal(store.getAccounts().length, 1);
  const kept = fs.readdirSync(dir).filter((f) => f.startsWith('state.json.corrupt-'));
  assert.equal(kept.length, 1);
  assert.match(fs.readFileSync(path.join(dir, kept[0]), 'utf8'), /"Wor$/);

  // A readable leftover from an interrupted save is used instead of starting over
  const saved = JSON.parse(fs.readFileSync(file, 'utf8'));
  saved.accounts[0].label = 'Recovered';
  fs.writeFileSync(`${file}.tmp`, JSON.stringify(saved), 'utf8');
  fs.writeFileSync(file, 'not json', 'utf8');
  const store2 = new AccountStore(file);
  assert.equal(store2.getAccounts()[0].label, 'Recovered');
  fs.rmSync(dir, { recursive: true, force: true });
});

test('Settings only keep known options, and two accounts cannot share one email', () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'ai-hub-prefs-'));
  const store = new AccountStore(path.join(dir, 'state.json'));
  store.updatePreferences({ autoSwitchOnLimitDetected: 'false', madeUp: 1, autoFillLoginEmail: false });
  assert.equal(store.state.preferences.autoSwitchOnLimitDetected, false);
  assert.equal('madeUp' in store.state.preferences, false);
  assert.equal(store.state.preferences.autoFillLoginEmail, false);

  const a1 = store.state.accounts[0];
  store.updateAccount(a1.id, { email: 'one@example.org' });
  const { account: a2 } = store.addAccount({ label: 'Two', email: 'two@example.org', activate: false });
  store.updateAccount(a2.id, { email: 'ONE@example.org' });
  assert.equal(store.getAccountById(a2.id).email, 'two@example.org');
  fs.rmSync(dir, { recursive: true, force: true });
});

test('Deleting the open project goes back to the scratch session, not into another project', () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'ai-hub-delproj-'));
  const engine = new ContextEngine(dir);
  const keep = engine.createProject({ name: 'Keep me' });
  const open = engine.createProject({ name: '   ' });
  assert.equal(open.name, 'Project 2');
  assert.equal(engine.getActiveContext().id, open.id);
  engine.deleteProject(open.id);
  assert.equal(engine.state.activeMode, 'ephemeral');
  assert.notEqual(engine.getActiveContext().id, keep.id);
  fs.rmSync(dir, { recursive: true, force: true });
});

test('inferMimeTypeFromFilename and isFileInputAcceptCompatible resolve .docx even with empty or generic MIME type', () => {
  const docxMime = inferMimeTypeFromFilename('Quarterly_Report.docx');
  assert.equal(docxMime, 'application/vnd.openxmlformats-officedocument.wordprocessingml.document');
  assert.equal(inferMimeTypeFromFilename('slides.pptx'), 'application/vnd.openxmlformats-officedocument.presentationml.presentation');
  assert.equal(inferMimeTypeFromFilename('unknown.xyzbin', 'application/octet-stream'), 'application/octet-stream');

  // Empty file.type or application/octet-stream must still match accept rules by MIME or extension
  assert.equal(
    isFileInputAcceptCompatible('application/vnd.openxmlformats-officedocument.wordprocessingml.document,application/pdf', [
      { name: 'report.docx', type: '' }
    ]),
    true
  );
  assert.equal(
    isFileInputAcceptCompatible('application/vnd.openxmlformats-officedocument.wordprocessingml.document', [
      { name: 'report.docx', type: 'application/octet-stream' }
    ]),
    true
  );
  assert.equal(
    isFileInputAcceptCompatible('.docx,.pdf', [
      { name: 'report.docx', type: '' }
    ]),
    true
  );
  assert.equal(
    isFileInputAcceptCompatible('image/*', [
      { name: 'report.docx', type: '' }
    ]),
    false
  );
});

test('Binary .docx uploads stay active across Python-only or missing-file turns and survive unsynced recordAsset', () => {
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'ai-hub-docx-handoff-'));
  const engine = new ContextEngine(tmpDir);
  const proj = engine.createProject({ name: 'Docx Handoff Project' });

  const docxB64 = Buffer.from('PK\x03\x04fake-docx-binary-content').toString('base64');
  const uploadedDocx = engine.recordAsset({
    filename: 'Client_Brief.docx',
    mimeType: 'application/octet-stream',
    base64Data: docxB64,
    kind: 'uploaded',
    promptText: 'Update section 2 and fix the formatting',
    providerId: 'claude',
    accountId: 'a1'
  });
  assert.equal(
    uploadedDocx.mimeType,
    'application/vnd.openxmlformats-officedocument.wordprocessingml.document',
    'recordAsset should canonicalize generic octet-stream MIME for .docx'
  );

  engine.recordUserTurn({
    providerId: 'claude',
    accountId: 'a1',
    text: 'Update section 2 and fix the formatting in the attached document'
  });

  // Assistant emits only a Python helper script (no actual downloadable .docx output captured)
  engine.recordAssistantTurn({
    providerId: 'claude',
    accountId: 'a1',
    text: 'Here is a script to update it:\n```python:edit_doc.py\nprint("editing")\n```',
    status: 'complete'
  });

  const ctx = engine.getProjectById(proj.id);
  const storedAsset = ctx.assets.find((a) => a.id === uploadedDocx.id);
  assert.equal(storedAsset.purposeStatus, 'active', 'binary .docx must remain active until generated file asset is captured');

  // Switch to account a2 -> a2 should receive Client_Brief.docx with base64Data
  const handoffToA2 = engine.compileHandoffForView({
    providerId: 'claude',
    accountId: 'a2',
    userPrompt: 'Continue formatting the document'
  });
  assert.equal(handoffToA2.needed, true);
  assert.ok(
    handoffToA2.attachments.some((a) => a.filename === 'Client_Brief.docx' && a.base64Data === docxB64),
    'handoff to a2 must include Client_Brief.docx binary attachment'
  );

  // Now simulate a2 reporting that no files were attached (e.g. a user turn happened on a2 after failed mount)
  engine.recordUserTurn({
    providerId: 'claude',
    accountId: 'a2',
    text: 'Continue formatting'
  });
  engine.recordAssistantTurn({
    providerId: 'claude',
    accountId: 'a2',
    text: 'The uploads and outputs folders are empty. Please re-attach your document so I can inspect it.',
    status: 'complete'
  });
  assert.equal(storedAsset.purposeStatus, 'active', 'missing-files assistant reply must keep asset active');

  // Upload a new file on an UNSYNCED view a3: must NOT advance syncedViews[claude::a3] past older pending state
  assert.equal(ctx.syncedViews['claude::a3'] || 0, 0);
  engine.recordAsset({
    filename: 'Extra_Notes.pdf',
    mimeType: '',
    base64Data: Buffer.from('%PDF-1.4 fake').toString('base64'),
    kind: 'uploaded',
    providerId: 'claude',
    accountId: 'a3'
  });
  assert.equal(ctx.syncedViews['claude::a3'] || 0, 0, 'uploading on an unsynced view must preserve pending handoff');

  const handoffToA3 = engine.compileHandoffForView({
    providerId: 'claude',
    accountId: 'a3',
    userPrompt: 'Check the earlier document copy and apply extra notes'
  });
  assert.equal(handoffToA3.needed, true);
  assert.ok(handoffToA3.attachments.some((a) => a.filename === 'Client_Brief.docx'));
  assert.ok(handoffToA3.attachments.some((a) => a.filename === 'Extra_Notes.pdf'));

  fs.rmSync(tmpDir, { recursive: true, force: true });
});

test('Pending attachment retry tracking via recordViewAttachmentOutcome survives synced revision and clears on success', () => {
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'ai-hub-pending-att-'));
  const engine = new ContextEngine(tmpDir);
  engine.createProject({ name: 'Retry Project' });

  const docxB64 = Buffer.from('PK\x03\x04report-docx').toString('base64');
  const asset = engine.recordAsset({
    filename: 'Board_Deck.pptx',
    mimeType: '',
    base64Data: docxB64,
    kind: 'generated',
    providerId: 'gpt',
    accountId: 'a1'
  });
  engine.recordUserTurn({
    providerId: 'gpt',
    accountId: 'a1',
    text: 'Create Board_Deck.pptx'
  });

  // Target view a2 already has syncedViews at current revision, EXCEPT attachment failed to mount
  engine.markViewSynced('claude', 'a2');
  engine.recordViewAttachmentOutcome({
    providerId: 'claude',
    accountId: 'a2',
    failedAssetIds: [asset.id]
  });

  const retryHandoff = engine.compileHandoffForView({
    providerId: 'claude',
    accountId: 'a2',
    userPrompt: 'Polish the slides'
  });
  assert.equal(retryHandoff.needed, true, 'pending failed attachment must bypass synced revision early return');
  assert.ok(
    retryHandoff.attachments.some((a) => a.assetId === asset.id && a.filename === 'Board_Deck.pptx' && a.base64Data === docxB64),
    'pending failed attachment must be re-selected for retry'
  );

  // Marking the attachment as succeeded clears it from pendingAttachmentsByView
  engine.recordViewAttachmentOutcome({
    providerId: 'claude',
    accountId: 'a2',
    attachedAssetIds: [asset.id]
  });
  const afterClear = engine.compileHandoffForView({
    providerId: 'claude',
    accountId: 'a2',
    userPrompt: 'One more tweak'
  });
  assert.equal(afterClear.needed, false, 'once attachment succeeds and view is synced, handoff is no longer needed');

  fs.rmSync(tmpDir, { recursive: true, force: true });
});

test('Handoff keeps unmodified generated or uploaded main file alongside newly generated images on mid-edit rate limit', () => {
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'ai-hub-parent-parts-'));
  const engine = new ContextEngine(tmpDir);
  engine.createProject({ name: 'Parent With Improved Images' });

  // 1. Account a1 generates main report.docx
  engine.recordUserTurn({ providerId: 'claude', accountId: 'a1', text: 'Create a detailed report.docx with charts' });
  const docxB64 = Buffer.from('PK\x03\x04original-report-docx').toString('base64');
  engine.recordAsset({
    filename: 'report.docx',
    mimeType: 'application/vnd.openxmlformats-officedocument.wordprocessingml.document',
    base64Data: docxB64,
    kind: 'generated',
    providerId: 'claude',
    accountId: 'a1'
  });
  engine.recordAssistantTurn({
    providerId: 'claude',
    accountId: 'a1',
    text: 'I created report.docx for you.',
    status: 'complete'
  });

  // Sync a2 at this point (so a2 is in delta mode when later resumed/handed off)
  engine.markViewSynced('claude', 'a2');

  // 2. User tells a2 to improve some parts of it (images), a2 generates hero_v2.png and hits limit BEFORE modifying report.docx
  engine.recordUserTurn({
    providerId: 'claude',
    accountId: 'a2',
    text: 'Improve some parts of it — regenerate the hero and chart images'
  });
  const imgB64 = Buffer.from('fake-png-bytes').toString('base64');
  engine.recordAsset({
    filename: 'hero_v2.png',
    mimeType: 'image/png',
    base64Data: imgB64,
    kind: 'generated',
    providerId: 'claude',
    accountId: 'a2'
  });
  engine.markInFlightInterrupted({
    providerId: 'claude',
    accountId: 'a2',
    reason: 'HTTP 429 rate limit'
  });

  // Handoff to fresh account a3 (prompt does NOT explicitly name report.docx)
  const toA3 = engine.compileHandoffForView({
    providerId: 'claude',
    accountId: 'a3',
    resumeInterrupted: true
  });
  const a3Files = toA3.attachments.map((a) => a.filename);
  assert.ok(a3Files.includes('hero_v2.png'), 'generated image must be attached');
  assert.ok(a3Files.includes('report.docx'), 'unmodified generated main file must also be attached');

  // Delta handoff back to a1 (which already saw rev 2 when it created report.docx!)
  const backToA1 = engine.compileHandoffForView({
    providerId: 'claude',
    accountId: 'a1',
    userPrompt: 'Attach the image back into it and finish'
  });
  const a1Files = backToA1.attachments.map((a) => a.filename);
  assert.ok(a1Files.includes('hero_v2.png'), 'generated image must be attached on delta handoff');
  assert.ok(a1Files.includes('report.docx'), 'unmodified main file must survive delta handoff so images can be attached back');

  // 3. Also verify uploaded binary document is NOT marked served when only an image is generated
  const engine2 = new ContextEngine(fs.mkdtempSync(path.join(tmpDir, 'sub-')));
  engine2.createProject({ name: 'Uploaded Doc With Image Gen' });
  engine2.recordAsset({
    filename: 'deck.pptx',
    mimeType: '',
    base64Data: docxB64,
    kind: 'uploaded',
    promptText: 'Improve the diagram image in deck.pptx',
    providerId: 'gpt',
    accountId: 'g1'
  });
  engine2.recordUserTurn({ providerId: 'gpt', accountId: 'g1', text: 'Improve the diagram image in it' });
  engine2.recordAsset({
    filename: 'diagram_v2.png',
    mimeType: 'image/png',
    base64Data: imgB64,
    kind: 'generated',
    providerId: 'gpt',
    accountId: 'g1'
  });
  engine2.recordAssistantTurn({
    providerId: 'gpt',
    accountId: 'g1',
    text: 'Here is the updated diagram image.',
    status: 'complete'
  });
  const handoffG2 = engine2.compileHandoffForView({
    providerId: 'gpt',
    accountId: 'g2',
    userPrompt: 'Now put it back into the presentation'
  });
  const g2Files = handoffG2.attachments.map((a) => a.filename);
  assert.ok(g2Files.includes('diagram_v2.png'));
  assert.ok(g2Files.includes('deck.pptx'), 'uploaded deck.pptx must stay active when only an image was generated');

  // 4. Also verify generated HTML artifact older than recent window survives alongside generated images
  const engine3 = new ContextEngine(fs.mkdtempSync(path.join(tmpDir, 'art-')));
  engine3.createProject({ name: 'Artifact With Image Gen' });
  engine3.recordUserTurn({ providerId: 'claude', accountId: 'c1', text: 'Build brochure.html' });
  engine3.recordAssistantTurn({
    providerId: 'claude',
    accountId: 'c1',
    text: '```html brochure.html\n<!DOCTYPE html><html><body><h1>Brochure</h1><img src="hero.png"></body></html>\n```',
    status: 'complete'
  });
  engine3.recordUserTurn({ providerId: 'claude', accountId: 'c1', text: 'Improve the hero image' });
  engine3.recordAsset({
    filename: 'hero_better.png',
    mimeType: 'image/png',
    base64Data: imgB64,
    kind: 'generated',
    providerId: 'claude',
    accountId: 'c1'
  });
  engine3.recordAssistantTurn({
    providerId: 'claude',
    accountId: 'c1',
    text: 'Generated first image candidate.',
    status: 'complete'
  });
  engine3.recordUserTurn({ providerId: 'claude', accountId: 'c1', text: 'Make one more banner image and update it' });
  engine3.recordAsset({
    filename: 'banner_better.png',
    mimeType: 'image/png',
    base64Data: imgB64,
    kind: 'generated',
    providerId: 'claude',
    accountId: 'c1'
  });
  engine3.markInFlightInterrupted({ providerId: 'claude', accountId: 'c1', reason: 'HTTP 429' });
  const handoffC2 = engine3.compileHandoffForView({
    providerId: 'claude',
    accountId: 'c2',
    resumeInterrupted: true
  });
  const c2Files = handoffC2.attachments.map((a) => a.filename);
  assert.ok(c2Files.includes('banner_better.png'));
  assert.ok(c2Files.includes('brochure.html'), 'unmodified generated artifact must be attached alongside generated images');

  fs.rmSync(tmpDir, { recursive: true, force: true });
});

test('A leftover Claude lastActiveOrg cookie is not a Claude login', () => {
  const { hasAuthenticatedProviderCookies } = require('../src/firefox-importer');
  assert.equal(hasAuthenticatedProviderCookies([{ host: '.claude.ai', name: 'lastActiveOrg' }]).claude, false);
  assert.equal(hasAuthenticatedProviderCookies([{ host: '.claude.ai', name: 'sessionKey' }]).claude, true);
});

test('getPreviousAccount remembers the last account so the shortcut can toggle back and forth', () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'ai-hub-prev-'));
  const store = new AccountStore(path.join(dir, 'state.json'));
  const a1 = store.state.accounts[0];
  const { account: a2 } = store.addAccount({ label: 'Second', activate: false });
  const { account: a4 } = store.addAccount({ label: 'Fourth', activate: false });

  store.setActiveAccount(a4.id, 'claude');
  store.setActiveAccount(a1.id, 'claude');
  assert.equal(store.getPreviousAccount('claude').id, a4.id);

  // Going back, then back again, alternates between the same two accounts
  store.setActiveAccount(store.getPreviousAccount('claude').id, 'claude');
  assert.equal(store.getActiveAccount('claude').id, a4.id);
  assert.equal(store.getPreviousAccount('claude').id, a1.id);
  store.setActiveAccount(store.getPreviousAccount('claude').id, 'claude');
  assert.equal(store.getActiveAccount('claude').id, a1.id);

  // Each AI keeps its own history
  assert.equal(store.getPreviousAccount('gpt'), null);
  assert.notEqual(a2.id, store.getPreviousAccount('claude').id);
  fs.rmSync(dir, { recursive: true, force: true });
});

test('AI sidebar collapses by default while the app sidebar stays open by default', () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'ai-hub-sidebar-pref-'));
  try {
    const store = new AccountStore(path.join(dir, 'state.json'));
    assert.equal(store.state.preferences.sidebarCollapsed, false);
    assert.equal(store.state.preferences.collapseAiSidebarByDefault, true);

    store.updatePreferences({ collapseAiSidebarByDefault: false });
    assert.equal(store.state.preferences.collapseAiSidebarByDefault, false);

    // Reload from disk to verify persistence and normalization
    const reloaded = new AccountStore(path.join(dir, 'state.json'));
    assert.equal(reloaded.state.preferences.sidebarCollapsed, false);
    assert.equal(reloaded.state.preferences.collapseAiSidebarByDefault, false);
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test('Project workspace CRUD (Code & files, Scripts, Uploads & history), editable handoff prompt, and first-time no-memory mode', () => {
  const { FRESH_SESSION_PROMPT_PREFIX } = require('../src/context-engine');
  const { buildProviderAppUrl } = require('../src/browser-auth');
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'ai-hub-proj-crud-'));
  try {
    // 1. Default no-memory preference & temporary/private URL builders
    const store = new AccountStore(path.join(dir, 'state.json'));
    assert.equal(store.state.preferences.disableAiMemory, true);
    assert.equal(
      buildProviderAppUrl('gpt', 'https://chatgpt.com/', null, { disableAiMemory: true }),
      'https://chatgpt.com/?temporary-chat=true'
    );
    assert.equal(
      buildProviderAppUrl('gpt', 'https://chatgpt.com/', null, { disableAiMemory: false }),
      'https://chatgpt.com/'
    );
    assert.equal(
      buildProviderAppUrl('grok', 'https://grok.com/', null, { disableAiMemory: true }),
      'https://grok.com/?private=true'
    );

    const engine = new ContextEngine(dir);
    const proj = engine.createProject({
      name: 'Thesis Revision Chapter 3',
      objective: 'Revise Chapter 3 methodology and APA 7th edition citations'
    });
    engine.updateProject(proj.id, {
      pinnedConstraints: ['Use formal academic prose', 'Do not invent citations']
    });

    // Seed metadata alone compiles a valid handoff with first-time memory isolation
    const initialPreview = engine.compileHandoffForView({
      providerId: 'preview',
      accountId: 'preview',
      contextId: proj.id,
      isolateMemory: true,
      ignoreViewSync: true
    });
    assert.equal(initialPreview.needed, true);
    assert.match(initialPreview.handoffText, /Thesis Revision Chapter 3/);
    assert.match(initialPreview.handoffText, /Memory Policy: Treat this as a fresh first-time session/);

    // 2. Code & files: manual add + rename/edit
    const draft = engine.upsertManualArtifact(proj.id, {
      filename: 'chapter3_draft.md',
      content: '# Chapter 3: Methodology\n\nParticipants were recruited across three cohorts.'
    });
    assert.equal(draft.filename, 'chapter3_draft.md');
    const renamed = engine.upsertManualArtifact(proj.id, {
      originalKey: draft.key,
      filename: 'chapter3_v2.md',
      content: '# Chapter 3: Research Design\n\nMixed-methods sequential explanatory design.'
    });
    assert.equal(renamed.filename, 'chapter3_v2.md');
    assert.equal(Boolean(engine.getActiveContext().artifacts['chapter3_draft.md']), false);
    assert.equal(Boolean(engine.getActiveContext().artifacts['chapter3_v2.md']), true);

    // 3. Scripts: add, edit, remove
    const script = engine.upsertManualScript(proj.id, {
      title: 'format_tables.py',
      language: 'python',
      inputScript: 'import docx\nprint("formatting APA tables")',
      output: 'Formatted 4 tables'
    });
    assert.ok(script && script.id);
    assert.equal(engine.getSnapshot().activeContext.toolCallCount, 1);
    engine.upsertManualScript(proj.id, {
      toolCallId: script.id,
      title: 'format_tables.py',
      language: 'python',
      inputScript: 'import docx\nprint("formatting 5 APA tables")',
      output: 'Formatted 5 tables'
    });
    assert.match(engine.getSnapshot().activeContext.toolCalls[0].output, /5 tables/);

    // 4. Uploads & history: upload binary .docx, toggle status, download buffer, remove turn
    const docxB64 = Buffer.from('PK\x03\x04thesis-chapter-3-docx').toString('base64');
    const uploaded = engine.recordAsset({
      contextId: proj.id,
      filename: 'Thesis_Chapter_3.docx',
      mimeType: 'application/vnd.openxmlformats-officedocument.wordprocessingml.document',
      base64Data: docxB64,
      kind: 'uploaded',
      purposeStatus: 'active'
    });
    assert.ok(uploaded && uploaded.id);
    const dl = engine.getAssetBuffer(proj.id, uploaded.id);
    assert.ok(dl && dl.buffer.toString('utf8').includes('thesis-chapter-3-docx'));

    engine.updateAssetStatus(proj.id, uploaded.id, { purposeStatus: 'served' });
    assert.equal(engine.getSnapshot().activeContext.assets[0].purposeStatus, 'served');
    engine.updateAssetStatus(proj.id, uploaded.id, { purposeStatus: 'active' });
    assert.equal(engine.getSnapshot().activeContext.assets[0].purposeStatus, 'active');

    // First-time prefix & custom handoff envelopes are stripped cleanly from recorded user turns
    const t1 = engine.recordUserTurn({
      providerId: 'claude',
      accountId: 'a1',
      text: `${FRESH_SESSION_PROMPT_PREFIX}Tighten section 3.2 sampling justification`
    });
    assert.equal(t1.rawText, 'Tighten section 3.2 sampling justification');

    // 5. Editable handoff prompt overrides handoffText while keeping active file attachments
    engine.markViewSynced('gpt', 'a2', engine.getActiveContext().revision, proj.id);
    engine.setCustomHandoffPrompt(
      proj.id,
      'Custom Thesis Handoff: Act as a doctoral thesis advisor reviewing Chapter 3 strictly from the attached Thesis_Chapter_3.docx and chapter3_v2.md.'
    );
    const customCompiled = engine.compileHandoffForView({
      providerId: 'gpt',
      accountId: 'a2',
      userPrompt: 'Check reliability section 3.4',
      isolateMemory: true
    });
    assert.equal(customCompiled.needed, true);
    assert.equal(customCompiled.isCustomHandoff, true);
    assert.match(customCompiled.handoffText, /^Custom Thesis Handoff:/);
    assert.ok(customCompiled.attachments.some((a) => a.filename === 'Thesis_Chapter_3.docx'));
    assert.equal(
      engine.stripInjectedHandoffEnvelope(customCompiled.combinedPrompt),
      'Check reliability section 3.4'
    );

    // Resetting custom handoff restores auto-compiled handoff
    engine.setCustomHandoffPrompt(proj.id, null);
    const resetCompiled = engine.compileHandoffForView({
      providerId: 'gemini',
      accountId: 'a3',
      userPrompt: 'Continue section 3.5',
      isolateMemory: true
    });
    assert.equal(resetCompiled.isCustomHandoff, false);
    assert.match(resetCompiled.handoffText, /\[Shared Workspace Context \(Project: Thesis Revision Chapter 3/);

    // Cleanup CRUD methods
    assert.equal(engine.removeTurn(proj.id, t1.id), true);
    assert.equal(engine.getSnapshot().activeContext.turnCount, 0);
    assert.equal(engine.removeToolCall(proj.id, script.id), true);
    assert.equal(engine.removeAsset(proj.id, uploaded.id), true);
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test('Projects remember the last active account/provider and conversation URL across app restarts', () => {
  const { classifyProjectViewUrl } = require('../src/context-engine');
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'ai-hub-proj-restore-'));
  try {
    // 1. URL classification across providers: conversation vs blank chat vs ignored auth/data URLs
    assert.equal(classifyProjectViewUrl('claude', 'https://claude.ai/chat/12345678-abcd-ef01-2345-6789abcdef01').kind, 'conversation');
    assert.equal(classifyProjectViewUrl('gpt', 'https://chatgpt.com/c/12345678-abcd-ef01-2345-6789abcdef01').kind, 'conversation');
    assert.equal(classifyProjectViewUrl('gemini', 'https://gemini.google.com/app/abcdef0123456789').kind, 'conversation');
    assert.equal(classifyProjectViewUrl('deepseek', 'https://chat.deepseek.com/a/chat/s/abcdef0123456789').kind, 'conversation');
    assert.equal(classifyProjectViewUrl('qwen', 'https://chat.qwen.ai/c/abcdef0123456789').kind, 'conversation');
    assert.equal(classifyProjectViewUrl('grok', 'https://grok.com/c/abcdef0123456789').kind, 'conversation');

    assert.equal(classifyProjectViewUrl('claude', 'https://claude.ai/new').kind, 'blank-chat');
    assert.equal(classifyProjectViewUrl('gpt', 'https://chatgpt.com/?temporary-chat=true').kind, 'blank-chat');
    assert.equal(classifyProjectViewUrl('gemini', 'https://gemini.google.com/u/1/app').kind, 'blank-chat');
    assert.equal(classifyProjectViewUrl('claude', 'https://claude.ai/login').kind, 'ignore');
    assert.equal(classifyProjectViewUrl('claude', 'https://accounts.google.com/v3/signin').kind, 'ignore');
    assert.equal(classifyProjectViewUrl('claude', 'data:text/html,offline').kind, 'ignore');
    assert.equal(classifyProjectViewUrl('claude', 'https://chatgpt.com/c/12345678-abcd-ef01-2345-6789abcdef01').kind, 'ignore');

    // 2. Project persistence of lastView and per-view conversation URLs across restart
    const engine = new ContextEngine(dir);
    const projA = engine.createProject({ name: 'Project A' });
    const projB = engine.createProject({ name: 'Project B' });

    engine.selectProject(projA.id);
    assert.equal(engine.setProjectLastView('claude', 'acct_2'), true);
    assert.equal(engine.setProjectLastView('claude', 'acct_2'), false); // no-op when unchanged
    assert.equal(
      engine.setProjectViewUrl('claude', 'acct_2', 'https://claude.ai/chat/11111111-2222-3333-4444-555555555555'),
      true
    );
    assert.equal(
      engine.setProjectViewUrl('gpt', 'acct_1', 'https://chatgpt.com/c/aaaaaaaa-bbbb-cccc-dddd-eeeeeeeeeeee'),
      true
    );

    // Ignored URLs (login, OAuth, error pages) must never overwrite saved conversation URL
    assert.equal(engine.setProjectViewUrl('claude', 'acct_2', 'https://claude.ai/login', { clearOnBlankChat: true }), false);
    assert.equal(engine.setProjectViewUrl('claude', 'acct_2', 'data:text/html,err', { clearOnBlankChat: true }), false);
    assert.equal(
      engine.getProjectViewUrl('claude', 'acct_2'),
      'https://claude.ai/chat/11111111-2222-3333-4444-555555555555'
    );

    // Project B keeps its own independent lastView & URL
    engine.selectProject(projB.id);
    engine.setProjectLastView('gemini', 'acct_3');
    engine.setProjectViewUrl('gemini', 'acct_3', 'https://gemini.google.com/app/9988776655443322');

    // Switch back to Project A and simulate closing & reopening the app
    engine.selectProject(projA.id);
    const reopened = new ContextEngine(dir);
    assert.equal(reopened.state.activeMode, 'project');
    assert.equal(reopened.state.activeProjectId, projA.id);
    assert.deepEqual(reopened.getProjectLastView(), { providerId: 'claude', accountId: 'acct_2' });
    assert.equal(
      reopened.getProjectViewUrl('claude', 'acct_2'),
      'https://claude.ai/chat/11111111-2222-3333-4444-555555555555'
    );
    assert.equal(
      reopened.getProjectViewUrl('gpt', 'acct_1'),
      'https://chatgpt.com/c/aaaaaaaa-bbbb-cccc-dddd-eeeeeeeeeeee'
    );
    assert.deepEqual(reopened.getProjectLastView(projB.id), { providerId: 'gemini', accountId: 'acct_3' });
    assert.equal(reopened.getProjectViewUrl('gemini', 'acct_3', projB.id), 'https://gemini.google.com/app/9988776655443322');

    // Blank chat navigation clears only when clearOnBlankChat is true
    assert.equal(reopened.setProjectViewUrl('claude', 'acct_2', 'https://claude.ai/new', { clearOnBlankChat: false }), false);
    assert.ok(reopened.getProjectViewUrl('claude', 'acct_2'));
    assert.equal(reopened.setProjectViewUrl('claude', 'acct_2', 'https://claude.ai/new', { clearOnBlankChat: true }), true);
    assert.equal(reopened.getProjectViewUrl('claude', 'acct_2'), null);

    // Ephemeral mode never persists view/URL state
    reopened.activateEphemeralSession({ resetEphemeral: true });
    assert.equal(reopened.setProjectLastView('claude', 'acct_1'), false);
    assert.equal(reopened.setProjectViewUrl('claude', 'acct_1', 'https://claude.ai/chat/12345678-abcd-ef01-2345-6789abcdef01'), false);

    // Deleting an account purges stale pointers across projects
    assert.equal(reopened.purgeAccountReferences('acct_3'), true);
    assert.equal(reopened.getProjectLastView(projB.id), null);
    assert.equal(reopened.getProjectViewUrl('gemini', 'acct_3', projB.id), null);
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test('ContextEngine project edits, turn/artifact cleanup, interrupted recovery, and disk cleanup', () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'ai-hub-ctx-crud-'));
  try {
    const engine = new ContextEngine(dir);
    const proj = engine.createProject({ name: 'Initial Name', objective: 'Initial objective' });

    // updateProject handles name, objective, color, and customHandoffText
    const updated = engine.updateProject(proj.id, {
      name: 'Renamed Project',
      objective: 'Updated objective',
      color: '#10B981',
      customHandoffText: '  Custom brief  '
    });
    assert.equal(updated.name, 'Renamed Project');
    assert.equal(updated.objective, 'Updated objective');
    assert.equal(updated.color, '#10B981');
    assert.equal(updated.customHandoffText, 'Custom brief');

    engine.updateProject(proj.id, { customHandoffText: '   ' });
    assert.equal(updated.customHandoffText, null);

    // Record a user turn with a code block, verify 6s deduplication, and test unanswered 429 recovery
    const now = 1_700_000_000_000;
    const t1 = engine.recordUserTurn({
      providerId: 'claude',
      accountId: 'a1',
      text: 'Build helper:\n```js:helper.js\nexport const x = 1;\nexport const y = 2;\nexport const z = 3;\n```',
      now
    });
    const t1Dup = engine.recordUserTurn({
      providerId: 'claude',
      accountId: 'a1',
      text: 'Build helper:\n```js:helper.js\nexport const x = 1;\nexport const y = 2;\nexport const z = 3;\n```',
      now: now + 1000
    });
    assert.equal(t1Dup.id, t1.id);
    assert.ok(engine.getActiveContext().artifacts['helper.js']);

    // Unanswered user prompt followed by immediate rate limit
    const rateLimited = engine.markInFlightInterrupted({
      providerId: 'claude',
      accountId: 'a1',
      reason: 'Rate limited before stream',
      now: now + 2000
    });
    assert.ok(rateLimited && rateLimited.status === 'interrupted');
    assert.ok(engine.getActiveContext().pendingHandoff);

    // Calling markInFlightInterrupted again updates reason on existing lastInterruptedTurn
    engine.markInFlightInterrupted({
      providerId: 'claude',
      accountId: 'a1',
      reason: 'Updated limit reason',
      now: now + 3000
    });
    assert.equal(engine.getActiveContext().lastInterruptedTurn.reason, 'Updated limit reason');

    engine.clearInterruptedBanner();
    assert.equal(engine.getActiveContext().lastInterruptedTurn, null);
    assert.equal(engine.getActiveContext().pendingHandoff, null);

    // Flushed incomplete assistant turn + duplicate interrupted signal merge
    engine.updateInFlightStream({
      providerId: 'gpt',
      accountId: 'a2',
      partialText: '```python:broken.py\ndef step():\n    return 1',
      now: now + 4000
    });
    const aTurn = engine.recordAssistantTurn({
      providerId: 'gpt',
      accountId: 'a2',
      text: '```python:broken.py\ndef step():\n    return 1',
      status: 'interrupted',
      interruptReason: 'SSE cutoff',
      now: now + 5000
    });
    engine.recordAssistantTurn({
      providerId: 'gpt',
      accountId: 'a2',
      text: '```python:broken.py\ndef step():\n    return 1\n    # extra',
      status: 'interrupted',
      interruptReason: 'DOM banner',
      now: now + 6000
    });
    const lastTurn = engine.getActiveContext().turns.slice(-1)[0];
    assert.equal(lastTurn.id, aTurn.id);
    assert.equal(lastTurn.interruptReason, 'DOM banner');

    // Re-marking interrupted on flushed incomplete assistant turn preserves partial artifact
    engine.clearInterruptedBanner();
    const flushedCheck = engine.markInFlightInterrupted({
      providerId: 'gpt',
      accountId: 'a2',
      reason: 'Post-flush limit',
      now: now + 7000
    });
    assert.equal(flushedCheck.id, aTurn.id);

    // Pending attachment failure clears on markViewSynced
    engine.recordViewAttachmentOutcome({
      providerId: 'gpt',
      accountId: 'a2',
      failedAssetIds: ['asset_missing']
    });
    assert.deepEqual(engine.getActiveContext().pendingAttachmentsByView['gpt::a2'], ['asset_missing']);
    engine.markViewSynced('gpt', 'a2');
    assert.equal(engine.getActiveContext().pendingAttachmentsByView['gpt::a2'], undefined);

    // Text preview fallback in getAssetBuffer when disk file is absent
    const asset = engine.recordAsset({
      contextId: proj.id,
      filename: 'notes.txt',
      mimeType: 'text/plain',
      base64Data: Buffer.from('disk notes').toString('base64'),
      kind: 'uploaded'
    });
    fs.unlinkSync(path.join(engine.assetsDir, asset.diskFile));
    const fallbackBuf = engine.getAssetBuffer(proj.id, asset.id);
    assert.equal(fallbackBuf.buffer.toString('utf8'), 'disk notes');

    // removeArtifact, clearTurns, and deleteProject cleanup
    assert.equal(engine.removeArtifact(proj.id, 'broken.py'), true);
    assert.equal(engine.removeArtifact(proj.id, 'nonexistent.py'), false);
    assert.equal(engine.clearTurns(proj.id), true);
    assert.equal(engine.getActiveContext().turns.length, 0);

    const diskAsset = engine.recordAsset({
      contextId: proj.id,
      filename: 'cleanup.bin',
      mimeType: 'application/octet-stream',
      base64Data: Buffer.from('cleanup-bytes').toString('base64'),
      kind: 'uploaded'
    });
    const diskPath = path.join(engine.assetsDir, diskAsset.diskFile);
    assert.equal(fs.existsSync(diskPath), true);
    assert.equal(engine.deleteProject(proj.id), true);
    assert.equal(fs.existsSync(diskPath), false);
    assert.equal(engine.state.activeMode, 'ephemeral');
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test('AccountStore bulk import, dedup, cooldown cleanup, and failover tiers', () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'ai-hub-store-tiers-'));
  try {
    const store = new AccountStore(dir);
    assert.deepEqual(store.addBulkAccounts('   '), { added: [], skippedCount: 0 });

    // Bulk import drops untouched default placeholder; second import skips existing duplicates
    const bulk = store.addBulkAccounts(
      'Alice <alice@example.com>\nBob\nCarol <carol@example.com>'
    );
    assert.equal(bulk.added.length, 3);
    assert.equal(bulk.skippedCount, 0);
    const bulkDup = store.addBulkAccounts('Alice Dup <alice@example.com>\nbob');
    assert.equal(bulkDup.added.length, 0);
    assert.equal(bulkDup.skippedCount, 2);

    const [alice, bob, carol] = bulk.added;
    // addAccount dedups by firefoxProfile.dir and by email
    const ffRes = store.addAccount({
      email: 'alice@example.com',
      firefoxProfile: { dir: '/tmp/ff-alice', name: 'default-release' }
    });
    assert.equal(ffRes.created, false);
    assert.equal(ffRes.account.id, alice.id);

    const ffDup = store.addAccount({
      firefoxProfile: { dir: '/tmp/ff-alice', name: 'default-release' }
    });
    assert.equal(ffDup.created, false);
    assert.equal(ffDup.account.id, alice.id);

    // updateAccount & updateProviderSettings
    store.updateAccount(bob.id, {
      color: '#3B82F6',
      enabledProviders: { claude: true, gpt: true },
      authStatus: { claude: true },
      firefoxProfile: null
    });
    store.updateAccount(alice.id, { authStatus: { claude: true } });
    store.updateAccount(carol.id, { authStatus: { claude: true } });
    store.updateProviderSettings('claude', { limitHours: 4, messageBudget: 25 });
    assert.equal(store.state.providerSettings.claude.messageBudget, 25);

    // clearCooldownsForSignedOutAccounts clears stale cooldown on signed-out provider
    store.markCooldown(bob.id, 'gpt', { reason: 'stale', now: 1_000_000 });
    assert.equal(store.clearCooldownsForSignedOutAccounts(), true);
    assert.equal(bob.usage.gpt.cooldownUntil, null);

    // Failover tiers: least_used -> already_on_only_available -> all_cooldown
    const now = 2_000_000;
    store.setActiveAccount(alice.id, 'claude');
    store.recordMessageSent(alice.id, 'claude', now);
    store.recordMessageSent(bob.id, 'claude', now + 2000);
    store.recordMessageSent(bob.id, 'claude', now + 4000);
    store.markCooldown(carol.id, 'claude', { reason: 'limit', now: now + 5000 });

    const tierLeast = store.findNextAvailableAccount('claude', { currentAccountId: alice.id, now: now + 6000 });
    assert.equal(tierLeast.tier, 'least_used');
    assert.equal(tierLeast.account.id, bob.id);

    // Switch and mark current hit limit so only bob remains available
    const switched = store.switchToNextAvailable('claude', {
      markCurrentLimitHit: true,
      reason: '429',
      now: now + 7000
    });
    assert.equal(switched.account.id, bob.id);

    const onlySelf = store.findNextAvailableAccount('claude', { currentAccountId: bob.id, now: now + 8000 });
    assert.equal(onlySelf.tier, 'already_on_only_available');
    assert.equal(onlySelf.account.id, bob.id);

    // Put bob on cooldown too -> all_cooldown
    store.markCooldown(bob.id, 'claude', { reason: 'limit', now: now + 9000 });
    const allCooling = store.findNextAvailableAccount('claude', { currentAccountId: bob.id, now: now + 10_000 });
    assert.equal(allCooling.tier, 'all_cooldown');
    assert.equal(allCooling.account, null);
    assert.ok(allCooling.soonestAccount);

    // Removing all accounts auto-recreates Account 1
    for (const acct of [...store.getAccounts()]) {
      store.removeAccount(acct.id);
    }
    assert.equal(store.getAccounts().length, 1);
    assert.equal(store.getAccounts()[0].label, 'Account 1');
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test('stream-parsing, safe-json, connectivity, and web-security helpers cover edge variants', () => {
  const { keepDamagedFile } = require('../src/safe-json');
  const { applyProviderPermissionPolicy, applyShellPermissionPolicy } = require('../src/web-security');

  // Complete tool JSON & language resolution variants
  const completeJs = extractPartialToolJsonFields(
    JSON.stringify({ path: 'app.jsx', type: 'application/react', code: 'const a = "hi\\n\\t\\\\";' }),
    'artifact'
  );
  assert.equal(completeJs.isTruncatedJson, false);
  assert.equal(completeJs.language, 'javascript');
  assert.equal(completeJs.title, 'app.jsx');

  const partialEscapes = extractPartialToolJsonFields(
    '{"path":"notes.md","language":"markdown","content":"line1\\nline2\\r\\t\\"quoted\\"\\\\/\\u0041',
    'bash'
  );
  assert.equal(partialEscapes.isTruncatedJson, true);
  assert.equal(partialEscapes.language, 'markdown');
  assert.equal(partialEscapes.inputScript, 'line1\nline2\r\t"quoted"\\/A');

  // keepDamagedFile renames unreadable save file
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'ai-hub-safe-json-'));
  try {
    const filePath = path.join(dir, 'bad.json');
    fs.writeFileSync(filePath, '{"broken":', 'utf8');
    const backup = keepDamagedFile(filePath);
    assert.ok(backup && fs.existsSync(backup));
    assert.equal(keepDamagedFile(path.join(dir, 'missing.json')), null);
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }

  // Proxy / SSL / connection / fallback network error classification
  assert.equal(classifyNetworkFailure({ errorCode: -130, errorDescription: 'ERR_PROXY_CONNECTION_FAILED', validatedURL: 'https://claude.ai' }).kind, 'proxy');
  assert.equal(classifyNetworkFailure({ errorCode: -202, errorDescription: 'ERR_CERT_AUTHORITY_INVALID', validatedURL: 'https://chatgpt.com' }).kind, 'ssl');
  assert.equal(classifyNetworkFailure({ errorCode: -102, errorDescription: 'ERR_CONNECTION_REFUSED', validatedURL: 'https://gemini.google.com' }).kind, 'connection');
  assert.equal(classifyNetworkFailure({ errorCode: -999, errorDescription: 'ERR_FAILED', validatedURL: 'https://grok.com' }).kind, 'network');

  // Permission policy wiring on mock Electron session
  let reqHandler = null;
  let checkHandler = null;
  const mockSess = {
    setPermissionRequestHandler: (fn) => { reqHandler = fn; },
    setPermissionCheckHandler: (fn) => { checkHandler = fn; }
  };
  applyProviderPermissionPolicy(mockSess);
  let decision = null;
  reqHandler({ isDestroyed: () => false, getURL: () => 'https://claude.ai/new' }, 'clipboard-sanitized-write', (ok) => { decision = ok; }, {});
  assert.equal(decision, true);
  assert.equal(checkHandler(null, 'geolocation', 'https://claude.ai', {}), false);

  applyShellPermissionPolicy(mockSess);
  reqHandler(null, 'fullscreen', (ok) => { decision = ok; });
  assert.equal(decision, true);
  assert.equal(checkHandler(null, 'media'), false);
});
