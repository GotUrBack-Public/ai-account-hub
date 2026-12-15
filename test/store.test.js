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
  importCookiesIntoElectronSession,
  listFirefoxProfiles
} = require('../src/firefox-importer');
const {
  buildGoogleSignInUrl,
  buildSignInUrls
} = require('../src/browser-auth');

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
  const referencedIds = [...js.matchAll(/getElementById\(['"]([^'"]+)['"]\)/g)].map((m) => m[1]);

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
