'use strict';

/**
 * Linux-specific browser handling.
 *
 * Snap and Flatpak browsers run in a sandbox: they can't read the app's normal data folder
 * (~/.config/...), so their sign-in profile has to live in a folder they own. They also
 * start through a launcher program, so closing them means finding the real browser process.
 *
 * Everything takes its filesystem roots as options so it can be tested on any OS.
 */

const fs = require('fs');
const os = require('os');
const crypto = require('crypto');
const posix = require('path').posix;
const { execFileSync } = require('child_process');

const FLATPAK_IDS = {
  chrome: ['com.google.Chrome'],
  edge: ['com.microsoft.Edge'],
  brave: ['com.brave.Browser'],
  vivaldi: ['com.vivaldi.Vivaldi'],
  chromium: ['org.chromium.Chromium', 'io.github.ungoogled_software.ungoogled_chromium'],
  firefox: ['org.mozilla.firefox']
};

const SNAP_BIN_DIRS = ['/snap/bin', '/var/lib/snapd/snap/bin'];
const PROFILE_FOLDER = 'ai-account-hub-signin';

function whichSync(cmd) {
  try {
    const out = execFileSync('which', [cmd], { encoding: 'utf8', stdio: ['ignore', 'pipe', 'ignore'] }).trim();
    return out || null;
  } catch (_) {
    return null;
  }
}

function readHead(file) {
  let fd = null;
  try {
    fd = fs.openSync(file, 'r');
    const buf = Buffer.alloc(4096);
    const n = fs.readSync(fd, buf, 0, buf.length, 0);
    return buf.toString('utf8', 0, n);
  } catch (_) {
    return '';
  } finally {
    if (fd !== null) fs.closeSync(fd);
  }
}

/** If this command is a Snap (directly, or a distro wrapper script for one), return the snap's name */
function snapNameFor(binPath, head) {
  for (const dir of SNAP_BIN_DIRS) {
    if (binPath.startsWith(dir + '/')) return posix.basename(binPath).split('.')[0];
  }
  if (head.startsWith('#!')) {
    const m = head.match(/\/snap\/bin\/([a-z0-9][a-z0-9-]*)/);
    if (m) return m[1];
  }
  return null;
}

/**
 * Find a browser on Linux. Returns { path, sandbox } or null.
 * sandbox is null for a normal install, or { kind: 'snap' | 'flatpak', id }.
 * A normal install wins over Snap, and Snap over Flatpak.
 */
function findLinuxBrowser(def, deps = {}) {
  const which = deps.which || whichSync;
  const exists = deps.exists || fs.existsSync;
  const head = deps.readHead || readHead;
  const home = deps.home || os.homedir();

  let snapHit = null;
  const takeSnap = (name, fallbackPath) => {
    // Ubuntu ships wrapper scripts even when the snap itself isn't installed
    const real = SNAP_BIN_DIRS.map((d) => posix.join(d, name)).find((p) => exists(p));
    if (real && !snapHit) snapHit = { path: real, sandbox: { kind: 'snap', id: name } };
    else if (!real && fallbackPath && SNAP_BIN_DIRS.some((d) => fallbackPath.startsWith(d + '/')) && !snapHit) {
      snapHit = { path: fallbackPath, sandbox: { kind: 'snap', id: name } };
    }
  };

  for (const cmd of def.linux || []) {
    const found = which(cmd);
    if (found) {
      const snap = snapNameFor(found, head(found));
      if (!snap) return { path: found, sandbox: null };
      takeSnap(snap, found);
    }
    takeSnap(cmd, null);
  }
  if (snapHit) return snapHit;

  const exportDirs = [
    posix.join(home, '.local/share/flatpak/exports/bin'),
    '/var/lib/flatpak/exports/bin'
  ];
  for (const id of FLATPAK_IDS[def.id] || []) {
    for (const dir of exportDirs) {
      const p = posix.join(dir, id);
      if (exists(p)) return { path: p, sandbox: { kind: 'flatpak', id } };
    }
  }
  return null;
}

function dataDirTag(dataDir) {
  return crypto.createHash('sha256').update(String(dataDir)).digest('hex').slice(0, 10);
}

/** Folder for this app's sign-in profiles that the sandboxed browser is allowed to read and write */
function sandboxProfileRoot(sandbox, dataDir, home = os.homedir()) {
  const base = sandbox.kind === 'snap'
    ? posix.join(home, 'snap', sandbox.id, 'common')
    : posix.join(home, '.var', 'app', sandbox.id);
  return posix.join(base, PROFILE_FOLDER, dataDirTag(dataDir));
}

/** Every place a sandboxed sign-in profile for this account could be (used when removing the account) */
function sandboxAccountDirs(accountId, dataDir, home = os.homedir()) {
  const dirs = [];
  const list = (dir) => {
    try {
      return fs.readdirSync(dir);
    } catch (_) {
      return [];
    }
  };
  const bases = [
    ...list(posix.join(home, 'snap')).map((n) => posix.join(home, 'snap', n, 'common')),
    ...list(posix.join(home, '.var', 'app')).map((n) => posix.join(home, '.var', 'app', n))
  ];
  for (const base of bases) {
    const root = posix.join(base, PROFILE_FOLDER, dataDirTag(dataDir));
    for (const browserId of list(root)) {
      dirs.push(posix.join(root, browserId, `acct_${accountId}`));
    }
  }
  return dirs;
}

// Programs that only start the browser. Signalling them would kill the browser
// before it has saved the login, or not reach it at all.
const LAUNCHER_NAMES = new Set(['bwrap', 'flatpak', 'snap', 'snap-confine', 'snap-exec', 'sh', 'bash', 'dash']);

/** PIDs of the main browser process(es) using this profile folder */
function findProfilePids(profileDir, procRoot = '/proc') {
  let entries;
  try {
    entries = fs.readdirSync(procRoot);
  } catch (_) {
    return [];
  }
  const pids = [];
  for (const entry of entries) {
    if (!/^\d+$/.test(entry)) continue;
    let cmd, comm;
    try {
      cmd = fs.readFileSync(`${procRoot}/${entry}/cmdline`, 'utf8').replace(/\0/g, ' ').trim();
      comm = fs.readFileSync(`${procRoot}/${entry}/comm`, 'utf8').trim();
    } catch (_) {
      continue; // the process ended while we were looking
    }
    const at = cmd.indexOf(profileDir);
    if (at < 0) continue;
    const after = cmd[at + profileDir.length];
    if (after !== undefined && after !== ' ') continue; // acct_1 must not match acct_12
    if (LAUNCHER_NAMES.has(comm)) continue;
    if (/(^| )(--type=|-contentproc)/.test(cmd)) continue; // helper processes
    pids.push(Number(entry));
  }
  return pids;
}

function signalPids(pids, signal) {
  for (const pid of pids) {
    try {
      process.kill(pid, signal);
    } catch (_) {}
  }
}

module.exports = {
  findLinuxBrowser,
  sandboxProfileRoot,
  sandboxAccountDirs,
  findProfilePids,
  signalPids
};
