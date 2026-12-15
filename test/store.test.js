'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');

const {
  AccountStore,
  parseBulkAccountsInput,
  parseDetectedResetTime
} = require('../src/store');
const {
  discoverFirefoxSessions,
  extractProfileCookiesAndEmail,
  importCookiesIntoElectronSession,
  listFirefoxProfiles
} = require('../src/firefox-importer');
const {
  buildGoogleSignInUrl,
  buildSignInUrls
} = require('../src/browser-auth');
const { execFileSync } = require('node:child_process');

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

  // Bulk import 4 accounts (replaces untouched default Account 1)
  const { added } = store.addBulkAccounts('a1@gmail.com\na2@gmail.com\na3@gmail.com\na4@gmail.com');
  assert.equal(added.length, 4);
  assert.equal(store.getAccounts().length, 4);

  const [a1, a2, a3, a4] = store.getAccounts();
  store.setActiveProvider('claude');
  store.setActiveAccount(a1.id, 'claude');

  // Mark a1 used right now, and a2 on cooldown
  store.recordMessageSent(a1.id, 'claude', baseNow);
  store.markCooldown(a2.id, 'claude', { now: baseNow });

  // Switch to next available -> should skip a2 (cooldown) and pick a3 (fresh!)
  const res1 = store.switchToNextAvailable('claude', { now: baseNow + 10_000 });
  assert.equal(res1.tier, 'fresh');
  assert.equal(res1.account.id, a3.id);

  // Use a3, then switch again -> should pick a4 (the remaining fresh account!)
  store.recordMessageSent(a3.id, 'claude', baseNow + 20_000);
  const res2 = store.switchToNextAvailable('claude', { now: baseNow + 30_000 });
  assert.equal(res2.tier, 'fresh');
  assert.equal(res2.account.id, a4.id);

  // Meanwhile on GPT, a1 and a2 were NEVER used -> switching on GPT picks fresh accounts independently!
  store.setActiveProvider('gpt');
  store.setActiveAccount(a1.id, 'gpt');
  assert.equal(store.computeProviderStatus(a1, 'gpt', baseNow + 30_000).status, 'fresh');
  assert.equal(store.computeProviderStatus(a2, 'gpt', baseNow + 30_000).status, 'fresh');

  // Advance past Claude's 5-hour limit window -> a1, a2, a3 all become completely fresh again!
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

test('discoverFirefoxSessions extracts default profile and Multi-Account Container sessions', () => {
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
  execFileSync('python3', ['-c', `
import sqlite3, sys
conn = sqlite3.connect(sys.argv[1])
conn.execute("""
  CREATE TABLE moz_cookies (
    name TEXT, value TEXT, host TEXT, path TEXT,
    expiry INTEGER, isSecure INTEGER, isHttpOnly INTEGER,
    sameSite INTEGER, originAttributes TEXT
  )
""")
future = 2000000000
conn.executemany("INSERT INTO moz_cookies VALUES (?,?,?,?,?,?,?,?,?)", [
  ("SID", "g_tok_default", ".google.com", "/", future, 1, 1, 0, ""),
  ("sessionKey", "claude_tok_c1", ".claude.ai", "/", future, 1, 1, 2, "^userContextId=1"),
  ("__Secure-next-auth.session-token", "gpt_tok_c2", ".chatgpt.com", "/", future, 1, 1, 2, "^userContextId=2"),
  ("SID", "ignored_private", ".google.com", "/", future, 1, 1, 0, "^privateBrowsingId=1")
])
conn.commit()
conn.close()
`, dbPath]);

  const found = discoverFirefoxSessions([root]);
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

  // Create WAL-mode cookies.sqlite + webappsstore.sqlite simulating an actively open Firefox helper window
  execFileSync('python3', ['-c', `
import sqlite3, sys
db_path, webapps_path = sys.argv[1], sys.argv[2]

conn = sqlite3.connect(db_path)
conn.execute("PRAGMA journal_mode=WAL")
conn.execute("""
  CREATE TABLE moz_cookies (
    name TEXT, value TEXT, host TEXT, path TEXT,
    expiry INTEGER, isSecure INTEGER, isHttpOnly INTEGER,
    sameSite INTEGER, originAttributes TEXT
  )
""")
future_ms = 2100000000000  # Modern Firefox millisecond expiry
conn.executemany("INSERT INTO moz_cookies VALUES (?,?,?,?,?,?,?,?,?)", [
  ("__Secure-3PSID", "g_val", ".google.com", "/", future_ms, 1, 1, 0, ""),
  ("sessionKey", "c_val", ".claude.ai", "/", future_ms, 1, 1, 1, ""),
  ("cf_clearance", "skip_me", ".claude.ai", "/", future_ms, 1, 1, 0, "")
])
conn.commit()

wconn = sqlite3.connect(webapps_path)
wconn.execute("CREATE TABLE webappsstore2 (originKey TEXT, key TEXT, value TEXT)")
wconn.execute("INSERT INTO webappsstore2 VALUES ('ia.edualc.:https:443', 'user', '{\\"email\\":\\"claire.pro@gmail.com\\"}')")
wconn.commit()
wconn.close()
`, dbPath, webappsPath]);

  const { cookies, detectedEmail } = extractProfileCookiesAndEmail(profDir);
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
  assert.equal(count, 2); // cf_clearance skipped!
  const googleCookie = imported.find((c) => c.name === '__Secure-3PSID');
  assert.equal(googleCookie.sameSite, 'no_restriction');
  assert.equal(googleCookie.expirationDate, 2100000000); // Normalized to Unix seconds!

  const claudeCookie = imported.find((c) => c.name === 'sessionKey');
  assert.equal(claudeCookie.sameSite, 'lax');

  const urls = buildSignInUrls({ account: { email: 'claire.pro@gmail.com' }, mode: 'all' });
  assert.equal(urls.length, 3);
  assert.match(buildGoogleSignInUrl('claire.pro@gmail.com'), /login_hint=claire\.pro%40gmail\.com/);

  fs.rmSync(profDir, { recursive: true, force: true });
});

test('listFirefoxProfiles parses profiles.ini and lists all 3 profiles including empty and running profiles', () => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'ai-hub-3prof-'));
  const externalRoot = fs.mkdtempSync(path.join(os.tmpdir(), 'ai-hub-extprof-'));

  const p1Dir = path.join(root, '1111.default-release');
  const p2Dir = path.join(externalRoot, '2222.WorkProfile');
  const p3Dir = path.join(root, '3333.ThirdAccount');
  fs.mkdirSync(p1Dir, { recursive: true });
  fs.mkdirSync(p2Dir, { recursive: true });
  fs.mkdirSync(p3Dir, { recursive: true });

  // Simulate Profile 3 currently open in Firefox via Linux lock symlink pointing to current live PID
  fs.symlinkSync(`127.0.1.1:+${process.pid}`, path.join(p3Dir, 'lock'));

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

  // Put Google cookie in Profile 1, Claude cookie in Profile 2, and NO cookies yet in Profile 3
  execFileSync('python3', ['-c', `
import sqlite3, sys
for db_path, host, cname in [(sys.argv[1], ".google.com", "SID"), (sys.argv[2], ".claude.ai", "sessionKey")]:
    conn = sqlite3.connect(db_path)
    conn.execute("CREATE TABLE moz_cookies (name TEXT, value TEXT, host TEXT, path TEXT, expiry INTEGER, isSecure INTEGER, isHttpOnly INTEGER, sameSite INTEGER, originAttributes TEXT)")
    conn.execute("INSERT INTO moz_cookies VALUES (?, 'tok', ?, '/', 2000000000, 1, 1, 1, '')", (cname, host))
    conn.commit()
    conn.close()
`, path.join(p1Dir, 'cookies.sqlite'), path.join(p2Dir, 'cookies.sqlite')]);

  const profiles = listFirefoxProfiles([root]);
  assert.equal(profiles.length, 3);

  assert.equal(profiles[0].iniName, 'Main Personal');
  assert.equal(profiles[0].isDefault, true);
  assert.equal(profiles[0].auth.google, true);
  assert.equal(profiles[0].isRunning, false);

  assert.equal(profiles[1].iniName, 'Work Account');
  assert.equal(profiles[1].auth.claude, true);

  // Profile 3 has 0 AI cookies yet, MUST STILL APPEAR so user can select it!
  assert.equal(profiles[2].iniName, 'Third Profile');
  assert.equal(profiles[2].auth.any, false);
  assert.equal(profiles[2].isRunning, true);

  fs.rmSync(root, { recursive: true, force: true });
  fs.rmSync(externalRoot, { recursive: true, force: true });
});
