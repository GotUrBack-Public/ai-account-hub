'use strict';

const fs = require('fs');
const os = require('os');
const path = require('path');
const { spawn, execFileSync } = require('child_process');
const { readChromiumCookies, chromiumPlatformFlags, clearDeviceBoundGoogleSession } = require('./chromium-cookies');
const {
  sandboxProfileRoot,
  sandboxAccountDirs,
  findProfilePids,
  signalPids
} = require('./linux-browsers');
const {
  extractProfileCookiesAndEmail,
  inspectFirefoxProfileLock,
  hasAuthenticatedProviderCookies,
  importCookiesIntoElectronSession
} = require('./firefox-importer');

const FIREFOX_PREFS = `
// AI Account Hub: isolated sign-in helper profile (app-managed)
user_pref("browser.shell.checkDefaultBrowser", false);
user_pref("browser.startup.homepage_override.mstone", "ignore");
user_pref("browser.startup.firstrunSkipsHomepage", true);
user_pref("browser.aboutwelcome.enabled", false);
user_pref("trailhead.firstrun.didSeeAboutWelcome", true);
user_pref("datareporting.policy.dataSubmissionPolicyBypassNotification", true);
user_pref("datareporting.healthreport.uploadEnabled", false);
user_pref("toolkit.telemetry.reportingpolicy.firstRun", false);
user_pref("browser.tabs.warnOnClose", false);
user_pref("browser.tabs.warnOnCloseOtherTabs", false);
user_pref("browser.warnOnQuit", false);
user_pref("browser.warnOnQuitShortcut", false);
user_pref("browser.sessionstore.resume_from_crash", false);
user_pref("signon.rememberSignons", false);
user_pref("extensions.pocket.enabled", false);
user_pref("browser.toolbars.bookmarks.visibility", "never");
user_pref("browser.discovery.enabled", false);
user_pref("browser.messaging-system.whatsNewPanel.enabled", false);
`.trim() + '\n';

function resolveFirefoxBinary(platform = process.platform) {
  const candidates = [];

  if (platform === 'win32') {
    const programFiles = process.env.PROGRAMFILES || 'C:\\Program Files';
    const programFilesX86 = process.env['PROGRAMFILES(X86)'] || 'C:\\Program Files (x86)';
    const localAppData = process.env.LOCALAPPDATA || path.join(os.homedir(), 'AppData', 'Local');
    candidates.push(
      path.join(programFiles, 'Mozilla Firefox', 'firefox.exe'),
      path.join(programFilesX86, 'Mozilla Firefox', 'firefox.exe'),
      path.join(localAppData, 'Mozilla Firefox', 'firefox.exe'),
      path.join(programFiles, 'Firefox Developer Edition', 'firefox.exe'),
      path.join(programFiles, 'Firefox Nightly', 'firefox.exe')
    );
  } else if (platform === 'darwin') {
    candidates.push(
      '/Applications/Firefox.app/Contents/MacOS/firefox',
      path.join(os.homedir(), 'Applications', 'Firefox.app', 'Contents', 'MacOS', 'firefox')
    );
  } else {
    candidates.push('/usr/bin/firefox', '/usr/local/bin/firefox', '/snap/bin/firefox');
  }

  for (const bin of candidates) {
    if (bin && fs.existsSync(bin)) return bin;
  }

  try {
    if (platform === 'win32') {
      const out = execFileSync('where.exe', ['firefox.exe'], { encoding: 'utf8' });
      const lines = out.split(/\r?\n/).map((s) => s.trim()).filter(Boolean);
      const match = lines.find((p) => !p.includes('WindowsApps') && fs.existsSync(p));
      if (match) return match;
    } else {
      const out = execFileSync('which', ['firefox'], { encoding: 'utf8' }).trim();
      if (out) return out;
    }
  } catch (_) {}

  return null;
}

function buildGoogleSignInUrl(email = '') {
  const base = 'https://accounts.google.com/ServiceLogin?hl=en&continue=https%3A%2F%2Fgemini.google.com%2Fapp';
  const clean = String(email || '').trim();
  if (!clean) return base;
  const enc = encodeURIComponent(clean);
  return `${base}&Email=${enc}&login_hint=${enc}`;
}

function buildSignInUrls({ account, targetProvider = 'gemini', mode = 'all' }) {
  const googleUrl = buildGoogleSignInUrl(account?.email || '');
  if (mode === 'all') {
    return [
      googleUrl,
      'https://claude.ai/login',
      'https://chatgpt.com/auth/login'
    ];
  }
  if (targetProvider === 'claude') {
    return ['https://claude.ai/login'];
  }
  if (targetProvider === 'gpt') {
    return ['https://chatgpt.com/auth/login'];
  }
  return [googleUrl];
}

/**
 * Stop Chrome/Edge from staying alive in the background after its window is closed,
 * so closing the window really ends it and its saved logins can be read.
 */
function disableBackgroundMode(userDataDir) {
  const file = path.join(userDataDir, 'Local State');
  try {
    let state = {};
    if (fs.existsSync(file)) {
      state = JSON.parse(fs.readFileSync(file, 'utf8'));
    }
    if (state.background_mode && state.background_mode.enabled === false) return;
    state.background_mode = { ...(state.background_mode || {}), enabled: false };
    fs.writeFileSync(file, JSON.stringify(state), 'utf8');
  } catch (_) {}
}

/**
 * Wait until the browser process has really started. Rejects with a plain message when the
 * program is missing or can't start (for example it was uninstalled after we looked for it).
 */
function waitForSpawn(proc, browserName) {
  return new Promise((resolve, reject) => {
    const onSpawn = () => {
      proc.removeListener('error', onError);
      resolve();
    };
    const onError = (err) => {
      proc.removeListener('spawn', onSpawn);
      const missing = err && (err.code === 'ENOENT' || err.code === 'EACCES' || err.code === 'EPERM');
      const e = new Error(missing
        ? `${browserName} couldn't be started. It may have been removed from this computer.`
        : `${browserName} couldn't be started.`);
      e.code = missing ? 'BROWSER_MISSING' : 'BROWSER_FAILED';
      reject(e);
    };
    proc.once('spawn', onSpawn);
    proc.once('error', onError);
  });
}

/** True while some browser process still has this profile folder open */
function isChromiumProfileInUse(userDataDir) {
  // On Linux look for the process itself: a Flatpak browser's lock file holds a PID
  // from inside its sandbox, which means nothing out here
  if (process.platform === 'linux') return findProfilePids(userDataDir).length > 0;
  if (process.platform === 'win32') {
    try {
      const fd = fs.openSync(path.join(userDataDir, 'lockfile'), 'r+');
      fs.closeSync(fd);
      return false;
    } catch (err) {
      return err.code === 'EBUSY' || err.code === 'EPERM' || err.code === 'EACCES';
    }
  }
  // macOS/Linux: SingletonLock is a symlink "<host>-<pid>"
  try {
    const target = fs.readlinkSync(path.join(userDataDir, 'SingletonLock'));
    const pid = parseInt(String(target).split('-').pop(), 10);
    if (!pid) return false;
    process.kill(pid, 0);
    return true;
  } catch (_) {
    return false;
  }
}

function buildProviderAppUrl(providerId, baseProviderUrl, account = null, options = {}) {
  const disableAiMemory = Boolean(options && options.disableAiMemory);
  if (providerId === 'gemini' && account && account.email) {
    const cleanEmail = String(account.email).trim();
    if (cleanEmail.includes('@')) {
      return `https://gemini.google.com/app?authuser=${encodeURIComponent(cleanEmail)}`;
    }
  }
  if (disableAiMemory) {
    if (providerId === 'gpt') {
      try {
        const u = new URL(baseProviderUrl);
        u.searchParams.set('temporary-chat', 'true');
        return u.toString();
      } catch (_) {
        return 'https://chatgpt.com/?temporary-chat=true';
      }
    }
    if (providerId === 'grok') {
      try {
        const u = new URL(baseProviderUrl);
        u.searchParams.set('private', 'true');
        return u.toString();
      } catch (_) {
        return 'https://grok.com/?private=true';
      }
    }
  }
  return baseProviderUrl;
}

/**
 * Determine whether an embedded navigation/popup to `accounts.google.com` must be delegated
 * out-of-band to the external sign-in browser:
 * - Never block passive SSO handshakes (`ServiceLogin?passive=...`, `CheckCookie`, `CookieMismatch`),
 *   which Gemini uses to establish its session cookie.
 * - When Google SSO cookies are ALREADY present in the account's partition (`hasGoogleCookies: true`),
 *   allow Gemini handshakes and Claude/ChatGPT 1-click "Continue with Google" Account Chooser popups
 *   to complete directly inside Electron — only falling back to an external browser if Google explicitly
 *   rejects an embedded password challenge (`/rejected`).
 */
function shouldHandOffGoogleAuthToFirefox(rawUrl, { hasGoogleCookies = false } = {}) {
  if (!rawUrl) return false;
  try {
    const u = new URL(rawUrl);
    if (u.hostname.toLowerCase() !== 'accounts.google.com') return false;
    const p = u.pathname.toLowerCase();

    if (p.includes('/rejected') || p.includes('disallowed_useragent')) {
      return true;
    }

    const passivePaths = [
      'rotatecookies',
      'checkconnection',
      'listaccounts',
      'checkcookie',
      'cookiemismatch',
      'setsid',
      'signoutoptions',
      'logout'
    ];
    if (passivePaths.some((seg) => p.includes(seg))) {
      return false;
    }

    const passiveParam = u.searchParams.get('passive');
    if (passiveParam !== null && passiveParam.toLowerCase() !== 'false' && passiveParam !== '0') {
      return false;
    }

    if (hasGoogleCookies) {
      return false;
    }

    return true;
  } catch (_) {
    return false;
  }
}

class BrowserAuthManager {
  constructor({ dataDir, getElectronSession, onSync, onStateChange }) {
    this.dataDir = dataDir;
    this.authRootDir = path.join(dataDir, 'firefox-auth');
    this.getElectronSession = getElectronSession;
    this.onSync = onSync;
    this.onStateChange = onStateChange;
    this.activeJob = null;
    this._switchingAccounts = false;
  }

  getProfileDir(accountId) {
    return path.join(this.authRootDir, `acct_${accountId}`);
  }

  /** Where the sign-in profile for this account and browser lives */
  getBrowserProfileDir(accountId, browser) {
    if (browser && browser.sandbox) {
      return path.join(sandboxProfileRoot(browser.sandbox, this.dataDir), browser.id, `acct_${accountId}`);
    }
    if (browser && browser.engine === 'chromium') {
      return path.join(this.authRootDir, browser.id, `acct_${accountId}`);
    }
    return this.getProfileDir(accountId);
  }

  ensureCleanManagedProfile(accountId, browser = null) {
    const dir = this.getBrowserProfileDir(accountId, browser);
    fs.mkdirSync(dir, { recursive: true });
    fs.writeFileSync(path.join(dir, 'user.js'), FIREFOX_PREFS, 'utf8');
    return dir;
  }

  isRunning() {
    if (!this.activeJob || this.activeJob.closed) return false;
    if (this.activeJob.ownsProcess) {
      return Boolean(this.activeJob.proc && this.activeJob.proc.exitCode === null);
    }
    return true;
  }

  getActiveStatus() {
    if (!this.activeJob || this.activeJob.closed) return { active: false };
    return {
      active: true,
      accountId: this.activeJob.accountId,
      accountLabel: this.activeJob.accountLabel,
      profileName: this.activeJob.profileName,
      browserName: this.activeJob.browserName || 'Firefox',
      engine: this.activeJob.engine || 'firefox',
      problem: this.activeJob.problem || null,
      ownsProcess: this.activeJob.ownsProcess,
      mode: this.activeJob.mode,
      targetProvider: this.activeJob.targetProvider,
      auth: this.activeJob.latestAuth || { google: false, claude: false, gpt: false }
    };
  }

  /**
   * Immediately sync existing cookies & discovered email from a specific Firefox profile directory
   * into an account's Electron session without needing to launch a Firefox window.
   */
  async syncProfileCookiesOnly({ account, profileDir }) {
    const { cookies, detectedEmail } = await extractProfileCookiesAndEmail(profileDir);
    const auth = hasAuthenticatedProviderCookies(cookies);
    const electronSession = this.getElectronSession(account.partition);
    let importedCount = 0;
    if (electronSession && cookies.length > 0) {
      importedCount = await importCookiesIntoElectronSession(electronSession, cookies);
    }
    if (this.onSync) {
      await this.onSync({
        accountId: account.id,
        auth,
        detectedEmail,
        importedCount,
        mode: 'sync-only',
        targetProvider: null,
        isFinal: true
      });
    }
    return { auth, detectedEmail, importedCount };
  }

  /**
   * Launch Firefox for sign-in using either:
   * - customFirefoxProfile: { name, dir } (one of the user's real Firefox profiles!), OR
   * - null (a dedicated isolated blank profile managed by AI Account Hub).
   */
  async launchSignIn({ account, targetProvider = 'gemini', mode = 'all', customFirefoxProfile = null, browser = null }) {
    if (browser && browser.engine === 'chromium') {
      return this._launchChromiumSignIn({ account, targetProvider, mode, browser });
    }
    const firefoxBin = (browser && browser.path) || resolveFirefoxBinary();
    if (!firefoxBin || !fs.existsSync(firefoxBin)) {
      const e = new Error('Firefox was not found on this computer.');
      e.code = 'BROWSER_MISSING';
      throw e;
    }

    const chosenProfile = customFirefoxProfile || account.firefoxProfile || null;
    const isUserProfile = Boolean(chosenProfile && chosenProfile.dir && fs.existsSync(chosenProfile.dir));
    const profileDir = isUserProfile
      ? chosenProfile.dir
      : this.ensureCleanManagedProfile(account.id, browser);
    const profileName = isUserProfile
      ? (chosenProfile.name || path.basename(chosenProfile.dir))
      : `Isolated (${account.label})`;

    if (this.isRunning() && this.activeJob.accountId === account.id && this.activeJob.profileDir === profileDir) {
      return this.getActiveStatus();
    }

    if (this.isRunning()) {
      this._switchingAccounts = true;
      try {
        await this.finishActiveSignIn({ closeBrowser: true });
      } finally {
        this._switchingAccounts = false;
      }
    }

    const urls = buildSignInUrls({ account, targetProvider, mode });
    let profileLock = { running: false, pid: null };

    if (isUserProfile) {
      profileLock = inspectFirefoxProfileLock(profileDir);
    } else {
      // Remove stale crash lock files on app-managed blank profiles
      for (const lockName of ['lock', '.parentlock', 'parent.lock']) {
        const lockFile = path.join(profileDir, lockName);
        try {
          if (fs.lstatSync(lockFile)) fs.unlinkSync(lockFile);
        } catch (_) {}
      }
    }

    const ownsProcess = !profileLock.running;
    let proc = null;

    if (ownsProcess) {
      const env = {
        ...process.env,
        MOZ_NO_REMOTE: '1',
        MOZ_DISABLE_AUTO_SAFE_MODE: '1'
      };
      proc = spawn(
        firefoxBin,
        [
          // On Windows firefox.exe is a launcher that otherwise exits at once, long before sign-in is done
          ...(process.platform === 'win32' ? ['--wait-for-browser'] : []),
          '--new-instance', '--profile', profileDir, '--window-size', '1060,780', ...urls
        ],
        { env, stdio: 'ignore', detached: false }
      );
    } else {
      // Profile is ALREADY open on user's desktop: open sign-in tabs inside that running profile instance!
      const useNamedFlag = Boolean(chosenProfile.name && chosenProfile.hasExplicitIniName !== false);
      const args = useNamedFlag
        ? ['-P', chosenProfile.name, ...urls]
        : ['--profile', profileDir, ...urls];
      proc = spawn(firefoxBin, args, {
        env: { ...process.env },
        stdio: 'ignore',
        detached: false
      });
    }
    await waitForSpawn(proc, 'Firefox');

    const job = {
      engine: 'firefox',
      browserName: 'Firefox',
      accountId: account.id,
      accountLabel: account.label,
      partition: account.partition,
      profileDir,
      profileName,
      isUserProfile,
      ownsProcess,
      externalPid: profileLock.pid,
      initialAuth: { ...(account.authStatus || {}) },
      latestAuth: { ...(account.authStatus || {}) },
      mode,
      targetProvider,
      proc,
      pollTimer: null,
      syncing: false,
      closed: false,
      autoCloseScheduled: false
    };

    this.activeJob = job;
    this._emitState();

    // Immediately pull any cookies already present in the selected Firefox profile!
    this._syncFromProfile(job, { isFinal: false, isInitialSeed: true });

    job.pollTimer = setInterval(() => {
      // If attached to an already-open Firefox that the user later closed, finish cleanly
      if (!job.ownsProcess && !inspectFirefoxProfileLock(job.profileDir).running) {
        this.finishActiveSignIn({ closeBrowser: false });
        return;
      }
      this._syncFromProfile(job, { isFinal: false, isInitialSeed: false });
    }, 1800);

    if (ownsProcess) {
      proc.on('close', async () => {
        if (job.closed) return;
        if (job.pollTimer) {
          clearInterval(job.pollTimer);
          job.pollTimer = null;
        }
        job.closed = true;
        await this._syncFromProfile(job, { isFinal: true });
        if (this.activeJob === job) {
          this.activeJob = null;
          this._emitState();
        }
      });
    }

    proc.on('error', (err) => {
      console.error('Firefox Auth Helper error:', err);
      if (job.pollTimer) clearInterval(job.pollTimer);
      job.closed = true;
      if (this.activeJob === job) {
        this.activeJob = null;
        this._emitState();
      }
    });

    return this.getActiveStatus();
  }

  async _launchChromiumSignIn({ account, targetProvider, mode, browser }) {
    const userDataDir = this.getBrowserProfileDir(account.id, browser);

    if (this.isRunning() && this.activeJob.accountId === account.id && this.activeJob.profileDir === userDataDir) {
      return this.getActiveStatus();
    }
    if (this.isRunning()) {
      this._switchingAccounts = true;
      try {
        await this.finishActiveSignIn({ closeBrowser: true });
      } finally {
        this._switchingAccounts = false;
      }
    }

    if (!browser.path || !fs.existsSync(browser.path)) {
      const e = new Error(`${browser.name} was not found on this computer.`);
      e.code = 'BROWSER_MISSING';
      throw e;
    }

    fs.mkdirSync(userDataDir, { recursive: true });
    disableBackgroundMode(userDataDir);
    if (!isChromiumProfileInUse(userDataDir)) {
      try {
        await clearDeviceBoundGoogleSession(userDataDir);
      } catch (err) {
        console.warn('Could not clear a device-bound Google session:', err.message);
      }
    }

    // Launched completely normally (no remote control), so Google and Cloudflare accept it
    const urls = buildSignInUrls({ account, targetProvider, mode });
    const proc = spawn(browser.path, [
      `--user-data-dir=${userDataDir}`,
      '--no-first-run',
      '--no-default-browser-check',
      '--new-window',
      ...chromiumPlatformFlags(),
      ...urls
    ], { stdio: 'ignore', detached: false });
    await waitForSpawn(proc, browser.name);

    const job = {
      engine: 'chromium',
      browserId: browser.id,
      browserName: browser.name,
      accountId: account.id,
      accountLabel: account.label,
      partition: account.partition,
      profileDir: userDataDir,
      profileName: browser.name,
      isUserProfile: false,
      ownsProcess: true,
      externalPid: null,
      initialAuth: { ...(account.authStatus || {}) },
      latestAuth: { ...(account.authStatus || {}) },
      mode,
      targetProvider,
      proc,
      lastCookies: [],
      problem: null,
      pollTimer: null,
      syncing: false,
      closed: false,
      autoCloseScheduled: false
    };
    this.activeJob = job;
    this._emitState();

    // While the browser is open its cookie file is often locked; we read it whenever we can,
    // and always once more after the window is closed.
    job.pollTimer = setInterval(() => {
      this._syncFromProfile(job, { isFinal: false, isInitialSeed: false });
    }, 2000);

    proc.on('close', async () => {
      if (job.closed && this.activeJob !== job) return;
      if (job.pollTimer) {
        clearInterval(job.pollTimer);
        job.pollTimer = null;
      }
      // The browser sometimes restarts itself (updates, first run): if its profile is
      // still in use, keep waiting for that new window instead of stopping here.
      while (!job.closed && isChromiumProfileInUse(job.profileDir)) {
        await new Promise((r) => setTimeout(r, 2000));
        if (!job.closed) await this._syncFromProfile(job, { isFinal: false });
      }
      job.closed = true;
      // The file can stay locked for a moment after the window closes
      for (let i = 0; i < 6; i++) {
        await this._syncFromProfile(job, { isFinal: true });
        if (!job.lastReadLocked) break;
        await new Promise((r) => setTimeout(r, 500));
      }
      if (this.activeJob === job) {
        this.activeJob = null;
        this._emitState();
      }
    });

    proc.on('error', (err) => {
      console.error('Sign-in browser error:', err);
      if (job.pollTimer) clearInterval(job.pollTimer);
      job.closed = true;
      if (this.activeJob === job) {
        this.activeJob = null;
        this._emitState();
      }
    });

    return this.getActiveStatus();
  }

  async _readJobCookies(job) {
    if (job.engine !== 'chromium') {
      return extractProfileCookiesAndEmail(job.profileDir);
    }
    try {
      const res = await readChromiumCookies(job.profileDir, { browserId: job.browserId });
      job.lastReadLocked = res.locked;
      if (!res.locked) job.lastCookies = res.cookies;
      if (res.appBound) job.problem = 'app-bound';
    } catch (err) {
      job.lastReadLocked = false;
      console.warn('Could not read sign-in browser cookies:', err.message);
    }
    return { cookies: job.lastCookies || [], detectedEmail: '' };
  }

  /** Close a Chromium browser politely so it saves its cookies, then force it if needed */
  async _closeChromium(job) {
    const proc = job.proc;
    // On Linux, signal the browser itself: proc may only be a Snap or Flatpak launcher
    const linuxPids = process.platform === 'linux' ? findProfilePids(job.profileDir) : [];
    if (linuxPids.length > 0) {
      signalPids(linuxPids, 'SIGTERM');
      for (let waited = 0; waited < 7000; waited += 250) {
        if (findProfilePids(job.profileDir).length === 0) return;
        await new Promise((r) => setTimeout(r, 250));
      }
      signalPids(findProfilePids(job.profileDir), 'SIGKILL');
      return;
    }
    if (!proc || proc.exitCode !== null) {
      // Our process is gone (the browser restarted itself): stop waiting for it
      job.closed = true;
      return;
    }
    await new Promise((resolve) => {
      let done = false;
      const finish = () => {
        if (done) return;
        done = true;
        resolve();
      };
      proc.once('close', finish);
      try {
        if (process.platform === 'win32') {
          // Without /F this asks the windows to close, like clicking X
          spawn('taskkill', ['/PID', String(proc.pid)], { stdio: 'ignore', windowsHide: true });
        } else {
          proc.kill('SIGTERM');
        }
      } catch (_) {}
      setTimeout(() => {
        try {
          if (proc.exitCode === null) {
            if (process.platform === 'win32') {
              spawn('taskkill', ['/PID', String(proc.pid), '/T', '/F'], { stdio: 'ignore', windowsHide: true });
            } else {
              proc.kill('SIGKILL');
            }
          }
        } catch (_) {}
        setTimeout(finish, 1500);
      }, 7000);
    });
  }

  async _syncFromProfile(job, { isFinal = false, isInitialSeed = false } = {}) {
    if (job.syncing && !isFinal) return;
    job.syncing = true;

    try {
      const { cookies, detectedEmail } = await this._readJobCookies(job);
      if (cookies.length === 0 && !detectedEmail && !isFinal) {
        return;
      }

      const auth = hasAuthenticatedProviderCookies(cookies);
      const electronSession = this.getElectronSession(job.partition);
      let importedCount = 0;
      if (electronSession && cookies.length > 0) {
        importedCount = await importCookiesIntoElectronSession(electronSession, cookies);
      }

      job.latestAuth = {
        google: auth.google || Boolean(job.latestAuth.google),
        gemini: auth.google || Boolean(job.latestAuth.gemini),
        claude: auth.claude || Boolean(job.latestAuth.claude),
        gpt: auth.gpt || Boolean(job.latestAuth.gpt)
      };

      if (this.onSync) {
        await this.onSync({
          accountId: job.accountId,
          auth: job.latestAuth,
          detectedEmail,
          importedCount,
          mode: job.mode,
          targetProvider: job.targetProvider,
          isFinal
        });
      }

      this._emitState();

      // Auto-complete single-provider sign-in only when the target provider NEWLY transitions to authenticated
      if (!isInitialSeed && !isFinal && !job.closed && !job.autoCloseScheduled && job.mode === 'single') {
        const targetKey = job.targetProvider === 'gemini' ? 'google' : job.targetProvider;
        if (!job.initialAuth[targetKey] && auth[targetKey]) {
          job.autoCloseScheduled = true;
          setTimeout(() => {
            if (this.activeJob === job && !job.closed) {
              this.finishActiveSignIn({ closeBrowser: job.ownsProcess });
            }
          }, 1600);
        }
      }
    } catch (err) {
      if (isFinal) {
        console.warn('Final profile cookie sync warning:', err.message);
      }
    } finally {
      job.syncing = false;
    }
  }

  async finishActiveSignIn({ closeBrowser = true } = {}) {
    const job = this.activeJob;
    if (!job || job.closed) return;

    if (job.pollTimer) {
      clearInterval(job.pollTimer);
      job.pollTimer = null;
    }

    if (job.engine === 'chromium') {
      if (closeBrowser) {
        // The 'close' handler reads the cookies once the browser has saved them
        await this._closeChromium(job);
        return;
      }
      job.closed = true;
      await this._syncFromProfile(job, { isFinal: true });
      if (this.activeJob === job) {
        this.activeJob = null;
        this._emitState();
      }
      return;
    }

    // Never terminate a Firefox process we did not spawn
    const shouldTerminateProcess = Boolean(closeBrowser && job.ownsProcess && job.proc && job.proc.exitCode === null);

    if (shouldTerminateProcess) {
      const linuxPids = () => (process.platform === 'linux' ? findProfilePids(job.profileDir) : []);
      await new Promise((resolve) => {
        const timeout = setTimeout(() => {
          try {
            signalPids(linuxPids(), 'SIGKILL');
            if (job.proc.exitCode === null) {
              if (process.platform === 'win32') {
                spawn('taskkill', ['/PID', String(job.proc.pid), '/T', '/F'], { stdio: 'ignore', windowsHide: true });
              } else {
                job.proc.kill('SIGKILL');
              }
            }
          } catch (_) {}
          resolve();
        }, process.platform === 'darwin' ? 2400 : 6000);

        job.proc.once('close', () => {
          clearTimeout(timeout);
          resolve();
        });

        try {
          const pids = linuxPids();
          if (process.platform === 'win32') {
            // Ask the launcher's whole tree to close, like clicking X, so Firefox saves the login
            spawn('taskkill', ['/PID', String(job.proc.pid), '/T'], { stdio: 'ignore', windowsHide: true });
          } else if (pids.length > 0) {
            signalPids(pids, 'SIGTERM');
          } else {
            job.proc.kill('SIGTERM');
          }
        } catch (_) {
          clearTimeout(timeout);
          resolve();
        }
      });
    } else {
      job.closed = true;
      await this._syncFromProfile(job, { isFinal: true });
      if (this.activeJob === job) {
        this.activeJob = null;
        this._emitState();
      }
    }
  }

  removeAccountProfile(accountId) {
    // Only removes app-managed blank profiles under firefox-auth/acct_<id>, never user Firefox profiles
    if (!/^[\w-]+$/.test(String(accountId || ''))) return;
    const dirs = [this.getProfileDir(accountId), ...sandboxAccountDirs(accountId, this.dataDir)];
    try {
      for (const ent of fs.readdirSync(this.authRootDir, { withFileTypes: true })) {
        if (ent.isDirectory() && !ent.name.startsWith('acct_')) {
          dirs.push(path.join(this.authRootDir, ent.name, `acct_${accountId}`));
        }
      }
    } catch (_) {}
    for (const dir of dirs) {
      try {
        if (fs.existsSync(dir)) {
          fs.rmSync(dir, { recursive: true, force: true });
        }
      } catch (_) {}
    }
  }

  _emitState() {
    if (this._switchingAccounts && !this.activeJob) return;
    if (this.onStateChange) {
      this.onStateChange(this.getActiveStatus());
    }
  }
}

module.exports = {
  BrowserAuthManager,
  resolveFirefoxBinary,
  buildGoogleSignInUrl,
  buildSignInUrls,
  buildProviderAppUrl,
  shouldHandOffGoogleAuthToFirefox
};
