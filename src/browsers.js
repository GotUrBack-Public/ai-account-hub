'use strict';

/**
 * Finds the web browsers installed on this computer so sign-in can happen in
 * whatever browser the user already has (Chrome, Edge, Brave, Vivaldi, Firefox...).
 */

const fs = require('fs');
const os = require('os');
const path = require('path');
const { execFileSync } = require('child_process');
const { findLinuxBrowser } = require('./linux-browsers');

const BROWSER_DEFS = [
  {
    id: 'chrome',
    name: 'Google Chrome',
    engine: 'chromium',
    win: ['%PROGRAMFILES%\\Google\\Chrome\\Application\\chrome.exe', '%PROGRAMFILES(X86)%\\Google\\Chrome\\Application\\chrome.exe', '%LOCALAPPDATA%\\Google\\Chrome\\Application\\chrome.exe'],
    mac: ['/Applications/Google Chrome.app/Contents/MacOS/Google Chrome'],
    linux: ['google-chrome', 'google-chrome-stable']
  },
  {
    id: 'edge',
    name: 'Microsoft Edge',
    engine: 'chromium',
    win: ['%PROGRAMFILES(X86)%\\Microsoft\\Edge\\Application\\msedge.exe', '%PROGRAMFILES%\\Microsoft\\Edge\\Application\\msedge.exe', '%LOCALAPPDATA%\\Microsoft\\Edge\\Application\\msedge.exe'],
    mac: ['/Applications/Microsoft Edge.app/Contents/MacOS/Microsoft Edge'],
    linux: ['microsoft-edge', 'microsoft-edge-stable']
  },
  {
    id: 'brave',
    name: 'Brave',
    engine: 'chromium',
    win: ['%PROGRAMFILES%\\BraveSoftware\\Brave-Browser\\Application\\brave.exe', '%PROGRAMFILES(X86)%\\BraveSoftware\\Brave-Browser\\Application\\brave.exe', '%LOCALAPPDATA%\\BraveSoftware\\Brave-Browser\\Application\\brave.exe'],
    mac: ['/Applications/Brave Browser.app/Contents/MacOS/Brave Browser'],
    linux: ['brave-browser', 'brave']
  },
  {
    id: 'vivaldi',
    name: 'Vivaldi',
    engine: 'chromium',
    win: ['%LOCALAPPDATA%\\Vivaldi\\Application\\vivaldi.exe', '%PROGRAMFILES%\\Vivaldi\\Application\\vivaldi.exe'],
    mac: ['/Applications/Vivaldi.app/Contents/MacOS/Vivaldi'],
    linux: ['vivaldi', 'vivaldi-stable']
  },
  {
    id: 'chromium',
    name: 'Chromium',
    engine: 'chromium',
    win: ['%LOCALAPPDATA%\\Chromium\\Application\\chrome.exe'],
    mac: ['/Applications/Chromium.app/Contents/MacOS/Chromium'],
    linux: ['chromium', 'chromium-browser']
  },
  {
    id: 'firefox',
    name: 'Firefox',
    engine: 'firefox',
    win: ['%PROGRAMFILES%\\Mozilla Firefox\\firefox.exe', '%PROGRAMFILES(X86)%\\Mozilla Firefox\\firefox.exe', '%LOCALAPPDATA%\\Mozilla Firefox\\firefox.exe'],
    mac: ['/Applications/Firefox.app/Contents/MacOS/firefox'],
    linux: ['firefox']
  }
];

// Windows "default browser" ProgId prefixes
const WIN_PROGID_MAP = [
  ['ChromeHTML', 'chrome'],
  ['ChromeBHTML', 'chrome'],
  ['ChromeDHTML', 'chrome'],
  ['ChromeSSHTM', 'chrome'],
  ['MSEdgeHTM', 'edge'],
  ['MSEdgeBHTML', 'edge'],
  ['MSEdgeDHTML', 'edge'],
  ['BraveHTML', 'brave'],
  ['BraveBHTML', 'brave'],
  ['BraveSSHTM', 'brave'],
  ['VivaldiHTM', 'vivaldi'],
  ['ChromiumHTM', 'chromium'],
  ['FirefoxURL', 'firefox'],
  ['FirefoxHTML', 'firefox']
];

// Browsers people use that this app can't drive for sign-in, so we can say so plainly
const WIN_PROGID_NAMES = [
  ['Opera', 'Opera'],
  ['IE.', 'Internet Explorer'],
  ['AppX', 'Microsoft Edge (old version)'],
  ['Yandex', 'Yandex Browser'],
  ['Arc', 'Arc'],
  ['Waterfox', 'Waterfox'],
  ['LibreWolf', 'LibreWolf'],
  ['Thorium', 'Thorium'],
  ['Floorp', 'Floorp'],
  ['Zen', 'Zen Browser']
];

function expandWinPath(p) {
  const fallbacks = {
    PROGRAMFILES: 'C:\\Program Files',
    'PROGRAMFILES(X86)': 'C:\\Program Files (x86)',
    LOCALAPPDATA: path.join(os.homedir(), 'AppData', 'Local')
  };
  return p.replace(/%([^%]+)%/g, (_m, name) => process.env[name] || fallbacks[name.toUpperCase()] || '');
}

function resolveBrowserPath(def, platform = process.platform) {
  if (platform === 'win32') {
    for (const raw of def.win || []) {
      const p = expandWinPath(raw);
      if (p && fs.existsSync(p)) return p;
    }
    return null;
  }
  if (platform === 'darwin') {
    const candidates = [];
    for (const p of def.mac || []) {
      candidates.push(p, path.join(os.homedir(), p));
    }
    return candidates.find((p) => fs.existsSync(p)) || null;
  }
  const hit = findLinuxBrowser(def);
  return hit ? hit.path : null;
}

function readWinProgId(protocol, keyName) {
  try {
    const out = execFileSync('reg', [
      'query',
      `HKCU\\Software\\Microsoft\\Windows\\Shell\\Associations\\UrlAssociations\\${protocol}\\${keyName}`,
      '/v',
      'ProgId'
    ], { encoding: 'utf8', stdio: ['ignore', 'pipe', 'ignore'], windowsHide: true, timeout: 4000 });
    const m = out.match(/ProgId\s+REG_SZ\s+(\S+)/i);
    return m ? m[1] : null;
  } catch (_) {
    return null;
  }
}

/**
 * The ProgId Windows uses to open web links.
 * Newer Windows 11 keeps the real choice in UserChoiceLatest\ProgId; the older UserChoice key
 * can still hold a stale browser from before the user changed it, so it is only a fallback.
 */
function readWinDefaultProgId() {
  for (const keyName of ['UserChoiceLatest\\ProgId', 'UserChoiceLatest', 'UserChoice']) {
    for (const protocol of ['https', 'http']) {
      const progId = readWinProgId(protocol, keyName);
      if (progId) return progId;
    }
  }
  return null;
}

/**
 * The system default browser: { id, name }.
 * id is null when the default is a browser this app can't use (name then says which one),
 * and both are null when it can't be read at all.
 */
function detectDefaultBrowser(platform = process.platform) {
  if (platform === 'win32') {
    const progId = readWinDefaultProgId();
    if (!progId) return { id: null, name: null };
    const hit = WIN_PROGID_MAP.find(([prefix]) => progId.toLowerCase().startsWith(prefix.toLowerCase()));
    if (hit) {
      const def = BROWSER_DEFS.find((d) => d.id === hit[1]);
      return { id: hit[1], name: def ? def.name : hit[1] };
    }
    const named = WIN_PROGID_NAMES.find(([prefix]) => progId.toLowerCase().startsWith(prefix.toLowerCase()));
    return { id: null, name: named ? named[1] : null };
  }
  const id = detectDefaultBrowserId(platform);
  const def = id ? BROWSER_DEFS.find((d) => d.id === id) : null;
  return { id, name: def ? def.name : null };
}

function detectDefaultBrowserId(platform = process.platform) {
  try {
    if (platform === 'win32') {
      return detectDefaultBrowser(platform).id;
    } else if (platform === 'linux') {
      const out = execFileSync('xdg-settings', ['get', 'default-web-browser'], {
        encoding: 'utf8',
        stdio: ['ignore', 'pipe', 'ignore']
      }).toLowerCase();
      if (out.includes('chrome') && !out.includes('chromium')) return 'chrome';
      if (out.includes('edge')) return 'edge';
      if (out.includes('brave')) return 'brave';
      if (out.includes('vivaldi')) return 'vivaldi';
      if (out.includes('chromium')) return 'chromium';
      if (out.includes('firefox')) return 'firefox';
    }
  } catch (_) {}
  return null;
}

let cache = null;
let cacheAt = 0;

/**
 * Returns installed browsers: [{ id, name, engine, path, isSystemDefault }]
 * with the system default browser first.
 */
function detectInstalledBrowsers({ force = false } = {}) {
  if (!force && cache && Date.now() - cacheAt < 60_000) return cache;

  let defaultId = null;
  try {
    defaultId = detectDefaultBrowserId();
  } catch (_) {}
  const found = [];
  for (const def of BROWSER_DEFS) {
    let exe = null;
    let sandbox = null;
    try {
      if (process.platform === 'linux') {
        const hit = findLinuxBrowser(def);
        if (hit) ({ path: exe, sandbox } = hit);
      } else {
        exe = resolveBrowserPath(def);
      }
    } catch (_) {}
    if (!exe) continue;
    found.push({
      id: def.id,
      name: def.name,
      engine: def.engine,
      path: exe,
      sandbox,
      isSystemDefault: def.id === defaultId
    });
  }
  found.sort((a, b) => Number(b.isSystemDefault) - Number(a.isSystemDefault));

  cache = found;
  cacheAt = Date.now();
  return found;
}

/**
 * Pick the browser to use for sign-in.
 * preferredId: a browser id, or 'auto' / null to use the system default (or the first one found).
 */
function pickSignInBrowser(preferredId = 'auto') {
  return resolveSignInBrowser(preferredId).browser;
}

/**
 * Same as pickSignInBrowser, but also says why:
 *  { browser, preferredMissing, preferredName, systemDefault: { id, name, installed } }
 * preferredMissing: the user picked a browser that is no longer on this computer.
 * A browser whose program file vanished since the last scan is re-checked, never returned.
 */
function resolveSignInBrowser(preferredId = 'auto') {
  let list = detectInstalledBrowsers();
  if (list.some((b) => !fs.existsSync(b.path))) {
    list = detectInstalledBrowsers({ force: true });
  }

  let systemDefault = { id: null, name: null };
  try {
    systemDefault = detectDefaultBrowser();
  } catch (_) {}
  const sysInstalled = Boolean(systemDefault.id && list.some((b) => b.id === systemDefault.id));

  const wantsSpecific = Boolean(preferredId && preferredId !== 'auto');
  const preferredDef = wantsSpecific ? BROWSER_DEFS.find((d) => d.id === preferredId) : null;
  const hit = wantsSpecific ? list.find((b) => b.id === preferredId) : null;

  // Automatic follows whatever the default is right now (it can change any time),
  // not what it was when the list was last cached
  const currentDefault = sysInstalled ? list.find((b) => b.id === systemDefault.id) : null;
  list = list.map((b) => ({ ...b, isSystemDefault: Boolean(currentDefault && b.id === currentDefault.id) }));

  return {
    browser: (hit && list.find((b) => b.id === hit.id)) || currentDefault || list[0] || null,
    preferredMissing: wantsSpecific && !hit,
    preferredName: preferredDef ? preferredDef.name : null,
    systemDefault: { ...systemDefault, installed: sysInstalled }
  };
}

module.exports = {
  BROWSER_DEFS,
  detectInstalledBrowsers,
  detectDefaultBrowserId,
  detectDefaultBrowser,
  pickSignInBrowser,
  resolveSignInBrowser
};
