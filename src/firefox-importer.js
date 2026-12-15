'use strict';

const fs = require('fs');
const os = require('os');
const path = require('path');
const { execFileSync } = require('child_process');

const FIREFOX_ROOT_CANDIDATES = [
  path.join(os.homedir(), '.mozilla', 'firefox'),
  path.join(os.homedir(), 'snap', 'firefox', 'common', '.mozilla', 'firefox'),
  path.join(os.homedir(), '.var', 'app', 'org.mozilla.firefox', '.mozilla', 'firefox')
];

// Opens our private temp copy in normal read-write mode so SQLite automatically replays any active -wal journal!
const PYTHON_COOKIE_EXTRACTOR = `
import json, os, re, sqlite3, sys

db_path = sys.argv[1]
webapps_path = sys.argv[2] if len(sys.argv) > 2 else ""

rows = []
if os.path.exists(db_path):
    conn = sqlite3.connect(db_path)
    conn.row_factory = sqlite3.Row
    cur = conn.cursor()
    cur.execute("""
      SELECT name, value, host, path, expiry, isSecure, isHttpOnly, sameSite, originAttributes
      FROM moz_cookies
      WHERE host LIKE '%claude.ai'
         OR host LIKE '%anthropic.com'
         OR host LIKE '%chatgpt.com'
         OR host LIKE '%openai.com'
         OR host LIKE '%google.com'
    """)
    rows = [dict(r) for r in cur.fetchall()]
    conn.close()

detected_email = ""
if webapps_path and os.path.exists(webapps_path):
    try:
        wconn = sqlite3.connect(webapps_path)
        wcur = wconn.cursor()
        wcur.execute("""
          SELECT value FROM webappsstore2
          WHERE (originKey LIKE '%ia.edualc%' OR originKey LIKE '%moc.tpgtahc%' OR originKey LIKE '%moc.elgoog%')
            AND value LIKE '%@%'
          LIMIT 40
        """)
        email_re = re.compile(r'([a-zA-Z0-9._%+-]+@[a-zA-Z0-9.-]+\\.[a-zA-Z]{2,})')
        for (val,) in wcur.fetchall():
            if not isinstance(val, str):
                continue
            for m in email_re.findall(val):
                low = m.lower()
                if not low.endswith(('@anthropic.com', '@openai.com', '@example.com', '@sentry.io', '@google.com')):
                    detected_email = low
                    break
            if detected_email:
                break
        wconn.close()
    except Exception:
        pass

print(json.dumps({"cookies": rows, "detectedEmail": detected_email}))
`;

/**
 * Parse Firefox's profiles.ini to extract exact user-configured profile names, paths,
 * IsRelative=0/1 support, and Default markers matching `firefox -P` / `about:profiles`.
 */
function parseProfilesIni(iniPath) {
  const rootDir = path.dirname(iniPath);
  let text = '';
  try {
    text = fs.readFileSync(iniPath, 'utf8');
  } catch (_) {
    return { entries: [], installDefaults: new Set() };
  }

  const sections = [];
  let current = null;

  for (const rawLine of text.split(/\r?\n/)) {
    const line = rawLine.trim();
    if (!line || line.startsWith(';') || line.startsWith('#')) continue;
    const secMatch = line.match(/^\[([^\]]+)\]$/);
    if (secMatch) {
      current = { header: secMatch[1], props: {} };
      sections.push(current);
      continue;
    }
    if (!current) continue;
    const eqIdx = line.indexOf('=');
    if (eqIdx === -1) continue;
    const k = line.slice(0, eqIdx).trim();
    const v = line.slice(eqIdx + 1).trim();
    current.props[k] = v;
  }

  const installDefaults = new Set();
  for (const sec of sections) {
    if (/^Install/i.test(sec.header) && sec.props.Default) {
      installDefaults.add(path.resolve(rootDir, sec.props.Default));
    }
  }

  const entries = [];
  for (const sec of sections) {
    if (!/^Profile\d+$/i.test(sec.header)) continue;
    const rawPath = sec.props.Path;
    if (!rawPath) continue;
    const isRel = sec.props.IsRelative !== '0';
    const resolvedDir = isRel ? path.resolve(rootDir, rawPath) : path.resolve(rawPath);
    const folderName = path.basename(resolvedDir);
    const iniName = sec.props.Name || folderName.replace(/^[a-z0-9]+\./i, '') || folderName;
    const isDefault = sec.props.Default === '1' || installDefaults.has(resolvedDir);

    entries.push({
      iniName,
      folderName,
      dir: resolvedDir,
      isDefault
    });
  }

  return { entries, installDefaults };
}

/**
 * Check if a Firefox profile is currently running on Linux by inspecting its `lock` symlink (`127.0.1.1:+<PID>`).
 */
function getRunningFirefoxPid(profileDir) {
  try {
    const target = fs.readlinkSync(path.join(profileDir, 'lock'));
    const m = String(target).match(/\+(\d+)$/);
    if (!m) return null;
    const pid = parseInt(m[1], 10);
    if (pid > 0) {
      process.kill(pid, 0);
      return pid;
    }
  } catch (_) {}
  return null;
}

function findFirefoxProfiles(roots = FIREFOX_ROOT_CANDIDATES) {
  const profiles = [];
  const seenDirs = new Set();

  const addProfile = ({ iniName, folderName, dir, isDefault = false }) => {
    if (!fs.existsSync(dir)) return;
    let realDir = dir;
    try {
      realDir = fs.realpathSync(dir);
    } catch (_) {}
    if (seenDirs.has(realDir)) return;
    seenDirs.add(realDir);

    profiles.push({
      iniName: iniName || folderName.replace(/^[a-z0-9]+\./i, '') || folderName,
      folderName,
      dir: realDir,
      isDefault,
      cookiesDb: path.join(realDir, 'cookies.sqlite'),
      containersFile: path.join(realDir, 'containers.json')
    });
  };

  for (const root of roots) {
    if (!fs.existsSync(root)) continue;

    // 1. Authoritative profiles.ini order & exact user-chosen profile names!
    const iniFile = path.join(root, 'profiles.ini');
    if (fs.existsSync(iniFile)) {
      const { entries } = parseProfilesIni(iniFile);
      for (const ent of entries) {
        addProfile(ent);
      }
    }

    // 2. Fallback directory scan for any profile folder not registered in profiles.ini
    let dirEntries = [];
    try {
      dirEntries = fs.readdirSync(root, { withFileTypes: true });
    } catch (_) {
      continue;
    }
    for (const ent of dirEntries) {
      if (!ent.isDirectory()) continue;
      if (ent.name === 'Crash Reports' || ent.name === 'Pending Pings' || ent.name === 'Profile Groups') {
        continue;
      }
      const candidateDir = path.join(root, ent.name);
      const looksLikeProfile =
        fs.existsSync(path.join(candidateDir, 'prefs.js')) ||
        fs.existsSync(path.join(candidateDir, 'cookies.sqlite')) ||
        fs.existsSync(path.join(candidateDir, 'times.json'));
      if (looksLikeProfile) {
        addProfile({
          iniName: ent.name.replace(/^[a-z0-9]+\./i, '') || ent.name,
          folderName: ent.name,
          dir: candidateDir,
          isDefault: false
        });
      }
    }
  }

  return profiles;
}

function readContainerMap(containersFile) {
  const map = new Map();
  try {
    if (fs.existsSync(containersFile)) {
      const data = JSON.parse(fs.readFileSync(containersFile, 'utf8'));
      for (const ident of data.identities || []) {
        if (ident.public && ident.userContextId != null) {
          map.set(String(ident.userContextId), ident.name || `Container ${ident.userContextId}`);
        }
      }
    }
  } catch (_) {}
  return map;
}

function parseUserContextId(originAttributes) {
  if (!originAttributes) return '0';
  if (originAttributes.includes('privateBrowsingId=')) return null;
  const m = originAttributes.match(/userContextId=(\d+)/);
  return m ? m[1] : '0';
}

function isGptAuthCookieName(name) {
  if (!name) return false;
  return (
    name.startsWith('__Secure-next-auth.session-token') ||
    name.startsWith('next-auth.session-token') ||
    name.startsWith('__Secure-oai-client-auth-session') ||
    name.startsWith('oai-client-auth-session')
  );
}

function hasAuthenticatedProviderCookies(cookies) {
  let google = false;
  let claude = false;
  let gpt = false;

  for (const c of cookies) {
    const host = (c.host || c.domain || '').toLowerCase();
    const name = c.name || '';
    if (host.endsWith('google.com') && (name === 'SID' || name === '__Secure-1PSID' || name === '__Secure-3PSID')) {
      google = true;
    }
    if (host.endsWith('claude.ai') && (name === 'sessionKey' || name === 'lastActiveOrg')) {
      claude = true;
    }
    if ((host.endsWith('chatgpt.com') || host.endsWith('openai.com')) && isGptAuthCookieName(name)) {
      gpt = true;
    }
  }
  return { google, gemini: google, claude, gpt, any: google || claude || gpt };
}

function extractProfileCookiesAndEmail(profileDir) {
  const cookiesDb = path.join(profileDir, 'cookies.sqlite');
  const webappsDb = path.join(profileDir, 'webappsstore.sqlite');
  if (!fs.existsSync(cookiesDb) && !fs.existsSync(webappsDb)) {
    return { cookies: [], detectedEmail: '' };
  }

  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'ai-hub-ff-'));
  try {
    let tmpDb = '';
    if (fs.existsSync(cookiesDb)) {
      tmpDb = path.join(tmpDir, 'cookies.sqlite');
      fs.copyFileSync(cookiesDb, tmpDb);
      for (const suffix of ['-wal', '-shm']) {
        const srcSidecar = `${cookiesDb}${suffix}`;
        if (fs.existsSync(srcSidecar)) {
          fs.copyFileSync(srcSidecar, `${tmpDb}${suffix}`);
        }
      }
    }

    let tmpWebapps = '';
    if (fs.existsSync(webappsDb)) {
      tmpWebapps = path.join(tmpDir, 'webappsstore.sqlite');
      fs.copyFileSync(webappsDb, tmpWebapps);
      for (const suffix of ['-wal', '-shm']) {
        const srcSidecar = `${webappsDb}${suffix}`;
        if (fs.existsSync(srcSidecar)) {
          fs.copyFileSync(srcSidecar, `${tmpWebapps}${suffix}`);
        }
      }
    }

    const stdout = execFileSync('python3', ['-c', PYTHON_COOKIE_EXTRACTOR, tmpDb, tmpWebapps], {
      encoding: 'utf8',
      timeout: 8000,
      maxBuffer: 16 * 1024 * 1024
    });
    const parsed = JSON.parse(stdout || '{"cookies":[],"detectedEmail":""}');
    return {
      cookies: Array.isArray(parsed.cookies) ? parsed.cookies : [],
      detectedEmail: parsed.detectedEmail || ''
    };
  } finally {
    try {
      fs.rmSync(tmpDir, { recursive: true, force: true });
    } catch (_) {}
  }
}

/**
 * List ALL Firefox profiles on the system (including profiles with 0 AI cookies so the user
 * always sees all 3 of their Firefox profiles and can select any of them to sync or sign in!).
 */
function listFirefoxProfiles(customRoots = FIREFOX_ROOT_CANDIDATES) {
  const profiles = findFirefoxProfiles(customRoots);
  const items = [];

  for (const prof of profiles) {
    let rows = [];
    let detectedEmail = '';
    try {
      const extracted = extractProfileCookiesAndEmail(prof.dir);
      rows = extracted.cookies;
      detectedEmail = extracted.detectedEmail;
    } catch (err) {
      console.warn(`Warning inspecting Firefox profile ${prof.iniName}:`, err.message);
    }

    const containerMap = readContainerMap(prof.containersFile);
    const byContainer = new Map();
    for (const row of rows) {
      const ctxId = parseUserContextId(row.originAttributes || '');
      if (ctxId === null) continue;
      if (!byContainer.has(ctxId)) byContainer.set(ctxId, []);
      byContainer.get(ctxId).push(row);
    }

    const defaultCookies = byContainer.get('0') || [];
    const defaultAuth = hasAuthenticatedProviderCookies(defaultCookies);
    const runningPid = getRunningFirefoxPid(prof.dir);

    const containers = [];
    for (const [ctxId, cCookies] of byContainer.entries()) {
      if (ctxId === '0') continue;
      const cAuth = hasAuthenticatedProviderCookies(cCookies);
      if (!cAuth.any) continue;
      const cName = containerMap.get(ctxId) || `Container ${ctxId}`;
      containers.push({
        key: `${prof.dir}::ctx_${ctxId}`,
        ctxId,
        name: cName,
        label: `${prof.iniName} · ${cName}`,
        auth: cAuth,
        cookies: cCookies,
        cookieCount: cCookies.length
      });
    }

    items.push({
      key: `${prof.dir}::0`,
      iniName: prof.iniName,
      folderName: prof.folderName,
      dir: prof.dir,
      isDefault: prof.isDefault,
      isRunning: runningPid !== null,
      runningPid,
      email: detectedEmail,
      label: detectedEmail ? `${prof.iniName} (${detectedEmail})` : prof.iniName,
      auth: defaultAuth,
      cookies: defaultCookies,
      cookieCount: defaultCookies.length,
      containers
    });
  }

  return items;
}

/**
 * Legacy helper returning flattened authenticated sessions (default + containers with active AI cookies).
 */
function discoverFirefoxSessions(customRoots = FIREFOX_ROOT_CANDIDATES) {
  const allProfiles = listFirefoxProfiles(customRoots);
  const discovered = [];

  for (const p of allProfiles) {
    if (p.auth.any) {
      discovered.push({
        key: `${p.folderName}::0`,
        label: p.email || `Firefox (${p.iniName})`,
        email: p.email || '',
        profileName: p.iniName,
        profileDir: p.dir,
        containerLabel: 'Default',
        auth: p.auth,
        cookies: p.cookies
      });
    }
    for (const c of p.containers) {
      discovered.push({
        key: `${p.folderName}::${c.ctxId}`,
        label: `Firefox - ${c.name}`,
        email: '',
        profileName: p.iniName,
        profileDir: p.dir,
        containerLabel: c.name,
        auth: c.auth,
        cookies: c.cookies
      });
    }
  }

  return discovered;
}

async function importCookiesIntoElectronSession(electronSession, cookies) {
  const nowSec = Math.floor(Date.now() / 1000);
  let importedCount = 0;

  for (const c of cookies) {
    try {
      if (!c || !c.name) continue;
      if (c.name === 'cf_clearance' || c.name === '__cf_bm') {
        continue;
      }

      let expirySec = 0;
      if (c.expiry && Number(c.expiry) > 0) {
        const rawExp = Number(c.expiry);
        expirySec = rawExp > 1e11 ? Math.floor(rawExp / 1000) : Math.floor(rawExp);
        if (expirySec < nowSec) {
          continue;
        }
      }

      const rawHost = String(c.host || '').trim();
      if (!rawHost) continue;
      const cleanHost = rawHost.replace(/^\./, '');
      const cookiePath = c.path || '/';
      const isHostPrefix = c.name.startsWith('__Host-');
      const isSecurePrefix = c.name.startsWith('__Secure-');
      const secure = Boolean(c.isSecure || isHostPrefix || isSecurePrefix);

      const url = `${secure ? 'https' : 'http'}://${cleanHost}${cookiePath.startsWith('/') ? cookiePath : `/${cookiePath}`}`;

      // Mozilla nsICookie.idl SameSite constants: 0 = NONE, 1 = LAX, 2 = STRICT, 256 = UNSET
      let sameSite = 'unspecified';
      if (c.sameSite === 2) sameSite = 'strict';
      else if (c.sameSite === 1) sameSite = 'lax';
      else if (c.sameSite === 0 && secure) sameSite = 'no_restriction';

      const details = {
        url,
        name: c.name,
        value: c.value,
        path: isHostPrefix ? '/' : cookiePath,
        secure,
        httpOnly: Boolean(c.isHttpOnly),
        sameSite
      };

      if (!isHostPrefix && rawHost.startsWith('.')) {
        details.domain = rawHost;
      }
      if (expirySec > nowSec) {
        details.expirationDate = expirySec;
      }

      await electronSession.cookies.set(details);
      importedCount++;
    } catch (_) {}
  }

  try {
    await electronSession.cookies.flushStore();
  } catch (_) {}

  return importedCount;
}

module.exports = {
  parseProfilesIni,
  getRunningFirefoxPid,
  listFirefoxProfiles,
  discoverFirefoxSessions,
  extractProfileCookiesAndEmail,
  hasAuthenticatedProviderCookies,
  importCookiesIntoElectronSession,
  isGptAuthCookieName
};
