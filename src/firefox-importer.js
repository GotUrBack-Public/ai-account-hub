'use strict';

const fs = require('fs');
const os = require('os');
const path = require('path');
const initSqlJs = require('sql.js');

const WAL_HEADER_SIZE = 32;
const WAL_FRAME_HEADER_SIZE = 24;
const WAL_MAGIC_LE = 0x377f0682;
const WAL_MAGIC_BE = 0x377f0683;

let sqlJsPromise = null;

function getSqlJs() {
  if (!sqlJsPromise) {
    const wasmPath = require.resolve('sql.js/dist/sql-wasm.wasm');
    const wasmBinary = fs.readFileSync(wasmPath);
    sqlJsPromise = initSqlJs({ wasmBinary });
  }
  return sqlJsPromise;
}

function getDefaultFirefoxRoots(platform = process.platform) {
  if (platform === 'win32') {
    const appData = process.env.APPDATA || path.join(os.homedir(), 'AppData', 'Roaming');
    return [path.join(appData, 'Mozilla', 'Firefox')];
  }
  if (platform === 'darwin') {
    return [path.join(os.homedir(), 'Library', 'Application Support', 'Firefox')];
  }
  return [
    path.join(os.homedir(), '.mozilla', 'firefox'),
    path.join(os.homedir(), 'snap', 'firefox', 'common', '.mozilla', 'firefox'),
    path.join(os.homedir(), '.var', 'app', 'org.mozilla.firefox', '.mozilla', 'firefox')
  ];
}

const FIREFOX_ROOT_CANDIDATES = getDefaultFirefoxRoots();

function walChecksum(buf, start, end, bigEndian, s0, s1) {
  for (let i = start; i + 8 <= end; i += 8) {
    const x0 = bigEndian ? buf.readUInt32BE(i) : buf.readUInt32LE(i);
    const x1 = bigEndian ? buf.readUInt32BE(i + 4) : buf.readUInt32LE(i + 4);
    s0 = (s0 + x0 + s1) >>> 0;
    s1 = (s1 + x1 + s0) >>> 0;
  }
  return [s0, s1];
}

/**
 * Replay committed frames from a SQLite -wal buffer onto the main database buffer
 * so in-memory SQLite readers (like sql.js) see uncommitted WAL writes from a live Firefox session.
 */
function applyWalFrames(dbBuffer, walBuffer) {
  if (!walBuffer || walBuffer.length < WAL_HEADER_SIZE) {
    return dbBuffer;
  }

  const magic = walBuffer.readUInt32BE(0);
  if (magic !== WAL_MAGIC_LE && magic !== WAL_MAGIC_BE) {
    return dbBuffer;
  }
  const bigEndian = magic === WAL_MAGIC_BE;
  const formatVersion = walBuffer.readUInt32BE(4);
  const pageSize = walBuffer.readUInt32BE(8);
  if (formatVersion !== 3007000 || pageSize < 512 || pageSize > 65536 || (pageSize & (pageSize - 1)) !== 0) {
    return dbBuffer;
  }

  const salt1 = walBuffer.readUInt32BE(16);
  const salt2 = walBuffer.readUInt32BE(20);
  const hdrSum1 = walBuffer.readUInt32BE(24);
  const hdrSum2 = walBuffer.readUInt32BE(28);

  let [s0, s1] = walChecksum(walBuffer, 0, 24, bigEndian, 0, 0);
  if (s0 !== hdrSum1 || s1 !== hdrSum2) {
    return dbBuffer;
  }

  const frameStride = WAL_FRAME_HEADER_SIZE + pageSize;
  const committedFrames = [];
  let pendingFrames = [];
  let committedDbSize = 0;

  for (let off = WAL_HEADER_SIZE; off + frameStride <= walBuffer.length; off += frameStride) {
    const pageNumber = walBuffer.readUInt32BE(off);
    const dbSizePages = walBuffer.readUInt32BE(off + 4);
    const fSalt1 = walBuffer.readUInt32BE(off + 8);
    const fSalt2 = walBuffer.readUInt32BE(off + 12);
    const fSum1 = walBuffer.readUInt32BE(off + 16);
    const fSum2 = walBuffer.readUInt32BE(off + 20);

    if (pageNumber === 0 || fSalt1 !== salt1 || fSalt2 !== salt2) {
      break;
    }

    const pageOff = off + WAL_FRAME_HEADER_SIZE;
    [s0, s1] = walChecksum(walBuffer, off, off + 8, bigEndian, s0, s1);
    [s0, s1] = walChecksum(walBuffer, pageOff, pageOff + pageSize, bigEndian, s0, s1);
    if (s0 !== fSum1 || s1 !== fSum2) {
      break;
    }

    pendingFrames.push({ pageNumber, pageOff });
    if (dbSizePages > 0) {
      committedFrames.push(...pendingFrames);
      pendingFrames = [];
      committedDbSize = dbSizePages;
    }
  }

  if (committedFrames.length === 0 || committedDbSize === 0) {
    return dbBuffer;
  }

  const targetSize = committedDbSize * pageSize;
  const merged = Buffer.alloc(targetSize);
  dbBuffer.copy(merged, 0, 0, Math.min(dbBuffer.length, targetSize));

  for (const frame of committedFrames) {
    const destOff = (frame.pageNumber - 1) * pageSize;
    if (destOff + pageSize <= targetSize) {
      walBuffer.copy(merged, destOff, frame.pageOff, frame.pageOff + pageSize);
    }
  }
  return merged;
}

const LOCK_ERROR_CODES = new Set(['EBUSY', 'EACCES', 'EPERM']);

/**
 * Read a file that Firefox may be holding open. On Windows a read can fail
 * briefly with EBUSY/EACCES/EPERM, so retry a few times before giving up.
 */
function readFileWithRetry(filePath, attempts = 4, delayMs = 60) {
  for (let i = 0; ; i++) {
    try {
      return fs.readFileSync(filePath);
    } catch (err) {
      if (!err || !LOCK_ERROR_CODES.has(err.code) || i >= attempts - 1) throw err;
      Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, delayMs);
    }
  }
}

function readSqliteBufferWithWal(dbPath) {
  if (!dbPath || !fs.existsSync(dbPath)) return null;
  const dbBuf = readFileWithRetry(dbPath);
  const walPath = `${dbPath}-wal`;
  if (!fs.existsSync(walPath)) return dbBuf;
  try {
    const walBuf = readFileWithRetry(walPath);
    return applyWalFrames(dbBuf, walBuf);
  } catch (_) {
    return dbBuf;
  }
}

/**
 * Parse Firefox's profiles.ini to extract profile names, paths,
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
    const isInstallDefault = installDefaults.has(resolvedDir);
    const isDefault = sec.props.Default === '1' || isInstallDefault;

    entries.push({
      iniName,
      hasExplicitIniName: Boolean(sec.props.Name),
      folderName,
      dir: resolvedDir,
      isInstallDefault,
      isDefault
    });
  }

  return { entries, installDefaults };
}

/**
 * Check whether a Firefox profile is currently open.
 * Returns { running, pid }. pid is null when the profile is not open or the
 * PID cannot be determined (Windows only exposes an exclusive lock on parent.lock).
 * - Linux/macOS: `lock` symlink (`127.0.1.1:+<PID>`)
 * - Windows: `parent.lock` held exclusively by Firefox (open throws EBUSY/EACCES/EPERM)
 */
function inspectFirefoxProfileLock(profileDir) {
  try {
    const target = fs.readlinkSync(path.join(profileDir, 'lock'));
    const m = String(target).match(/\+(\d+)$/);
    if (m) {
      const pid = parseInt(m[1], 10);
      if (pid > 0) {
        process.kill(pid, 0);
        return { running: true, pid };
      }
    }
  } catch (_) {}

  if (process.platform === 'win32') {
    const parentLock = path.join(profileDir, 'parent.lock');
    if (fs.existsSync(parentLock)) {
      let fd = null;
      try {
        fd = fs.openSync(parentLock, 'r+');
      } catch (err) {
        if (err && (err.code === 'EBUSY' || err.code === 'EACCES' || err.code === 'EPERM')) {
          return { running: true, pid: null };
        }
      } finally {
        if (fd !== null) {
          try {
            fs.closeSync(fd);
          } catch (_) {}
        }
      }
    }
  }

  return { running: false, pid: null };
}

function findFirefoxProfiles(roots = getDefaultFirefoxRoots()) {
  const profiles = [];
  const seenDirs = new Set();

  const addProfile = ({ iniName, hasExplicitIniName = false, folderName, dir, isInstallDefault = false, isDefault = false }) => {
    if (!fs.existsSync(dir)) return;
    let realDir = dir;
    try {
      realDir = fs.realpathSync(dir);
    } catch (_) {}
    if (seenDirs.has(realDir)) return;
    seenDirs.add(realDir);

    profiles.push({
      iniName: iniName || folderName.replace(/^[a-z0-9]+\./i, '') || folderName,
      hasExplicitIniName: Boolean(hasExplicitIniName),
      folderName,
      dir: realDir,
      isInstallDefault: Boolean(isInstallDefault),
      isDefault,
      cookiesDb: path.join(realDir, 'cookies.sqlite'),
      containersFile: path.join(realDir, 'containers.json')
    });
  };

  for (const root of roots) {
    if (!fs.existsSync(root)) continue;

    const iniFile = path.join(root, 'profiles.ini');
    if (fs.existsSync(iniFile)) {
      const { entries } = parseProfilesIni(iniFile);
      for (const ent of entries) {
        addProfile(ent);
      }
    }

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

function isDefaultReleaseProfileEntry(profile) {
  if (!profile) return false;
  const ini = String(profile.iniName || '').trim().toLowerCase();
  const folder = String(profile.folderName || '').trim().toLowerCase();
  return (
    ini === 'default-release' ||
    /^default-release-\d+$/.test(ini) ||
    /(?:^|\.)default-release(?:-\d+)?$/.test(folder)
  );
}

/**
 * Resolve Firefox's `default-release` profile directly so auth flows open it immediately
 * without prompting a profile picker dialog.
 */
function findDefaultReleaseFirefoxProfile(roots = getDefaultFirefoxRoots()) {
  const profiles = findFirefoxProfiles(roots);
  if (profiles.length === 0) return null;

  const chosen =
    profiles.find((p) => isDefaultReleaseProfileEntry(p) && p.isInstallDefault) ||
    profiles.find((p) => isDefaultReleaseProfileEntry(p) && p.isDefault) ||
    profiles.find((p) => isDefaultReleaseProfileEntry(p)) ||
    profiles.find((p) => p.isInstallDefault) ||
    profiles.find((p) => p.isDefault) ||
    profiles[0];

  if (!chosen) return null;
  return {
    name: chosen.iniName,
    hasExplicitIniName: Boolean(chosen.hasExplicitIniName),
    dir: chosen.dir,
    folderName: chosen.folderName,
    isDefault: Boolean(chosen.isDefault)
  };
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
    name.startsWith('oai-client-auth-session') ||
    name === '__Secure-oai-sc'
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
    // Only sessionKey is a login; lastActiveOrg outlives sign-out and failed sign-ins
    if (host.endsWith('claude.ai') && name === 'sessionKey') {
      claude = true;
    }
    if ((host.endsWith('chatgpt.com') || host.endsWith('openai.com')) && isGptAuthCookieName(name)) {
      gpt = true;
    }
  }
  return { google, gemini: google, claude, gpt, any: google || claude || gpt };
}

function queryRowsAsObjects(db, sql) {
  const stmt = db.prepare(sql);
  const rows = [];
  while (stmt.step()) {
    rows.push(stmt.getAsObject());
  }
  stmt.free();
  return rows;
}

async function extractProfileCookiesAndEmail(profileDir) {
  const cookiesDb = path.join(profileDir, 'cookies.sqlite');
  const webappsDb = path.join(profileDir, 'webappsstore.sqlite');
  if (!fs.existsSync(cookiesDb) && !fs.existsSync(webappsDb)) {
    return { cookies: [], detectedEmail: '' };
  }

  const SQL = await getSqlJs();
  let cookies = [];
  const cookiesBuf = readSqliteBufferWithWal(cookiesDb);
  if (cookiesBuf) {
    const db = new SQL.Database(cookiesBuf);
    try {
      cookies = queryRowsAsObjects(
        db,
        `SELECT name, value, host, path, expiry, isSecure, isHttpOnly, sameSite, originAttributes
         FROM moz_cookies
         WHERE host LIKE '%claude.ai'
            OR host LIKE '%anthropic.com'
            OR host LIKE '%chatgpt.com'
            OR host LIKE '%openai.com'
            OR host LIKE '%google.com'`
      );
    } finally {
      db.close();
    }
  }

  let detectedEmail = '';
  const webappsBuf = readSqliteBufferWithWal(webappsDb);
  if (webappsBuf) {
    const wdb = new SQL.Database(webappsBuf);
    try {
      const rows = queryRowsAsObjects(
        wdb,
        `SELECT value FROM webappsstore2
         WHERE (originKey LIKE '%ia.edualc%' OR originKey LIKE '%moc.tpgtahc%' OR originKey LIKE '%moc.elgoog%')
           AND value LIKE '%@%'
         LIMIT 40`
      );
      const emailRe = /([a-zA-Z0-9._%+-]+@[a-zA-Z0-9.-]+\.[a-zA-Z]{2,})/g;
      for (const row of rows) {
        if (typeof row.value !== 'string') continue;
        const matches = row.value.match(emailRe) || [];
        for (const m of matches) {
          const low = m.toLowerCase();
          if (!low.endsWith('@anthropic.com') && !low.endsWith('@openai.com') && !low.endsWith('@example.com') && !low.endsWith('@sentry.io') && !low.endsWith('@google.com')) {
            detectedEmail = low;
            break;
          }
        }
        if (detectedEmail) break;
      }
    } catch (_) {
    } finally {
      wdb.close();
    }
  }

  return { cookies, detectedEmail };
}

/**
 * List all Firefox profiles on the system, including profiles without AI cookies.
 */
async function listFirefoxProfiles(customRoots = getDefaultFirefoxRoots()) {
  const profiles = findFirefoxProfiles(customRoots);
  const items = [];

  for (const prof of profiles) {
    let rows = [];
    let detectedEmail = '';
    try {
      const extracted = await extractProfileCookiesAndEmail(prof.dir);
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
    const lock = inspectFirefoxProfileLock(prof.dir);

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
        label: `${prof.iniName} (${cName})`,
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
      isRunning: lock.running,
      runningPid: lock.pid,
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
 * Return flattened authenticated sessions across default profiles and containers.
 */
async function discoverFirefoxSessions(customRoots = getDefaultFirefoxRoots()) {
  const allProfiles = await listFirefoxProfiles(customRoots);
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
        if (rawExp > 1e14) {
          expirySec = Math.floor(rawExp / 1e6);
        } else if (rawExp > 1e11) {
          expirySec = Math.floor(rawExp / 1e3);
        } else {
          expirySec = Math.floor(rawExp);
        }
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
  getDefaultFirefoxRoots,
  FIREFOX_ROOT_CANDIDATES,
  applyWalFrames,
  parseProfilesIni,
  inspectFirefoxProfileLock,
  findDefaultReleaseFirefoxProfile,
  listFirefoxProfiles,
  discoverFirefoxSessions,
  extractProfileCookiesAndEmail,
  hasAuthenticatedProviderCookies,
  importCookiesIntoElectronSession,
  isGptAuthCookieName
};
