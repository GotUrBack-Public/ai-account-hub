'use strict';

const fs = require('fs');
const os = require('os');
const path = require('path');
const { spawn, execFileSync } = require('child_process');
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

class BrowserAuthManager {
  constructor({ dataDir, getElectronSession, onSync, onStateChange }) {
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

  ensureCleanManagedProfile(accountId) {
    const dir = this.getProfileDir(accountId);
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
  async launchSignIn({ account, targetProvider = 'gemini', mode = 'all', customFirefoxProfile = null }) {
    const firefoxBin = resolveFirefoxBinary();
    if (!firefoxBin) {
      throw new Error('Mozilla Firefox was not found on this system.');
    }

    const chosenProfile = customFirefoxProfile || account.firefoxProfile || null;
    const isUserProfile = Boolean(chosenProfile && chosenProfile.dir && fs.existsSync(chosenProfile.dir));
    const profileDir = isUserProfile
      ? chosenProfile.dir
      : this.ensureCleanManagedProfile(account.id);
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
        ['--new-instance', '--profile', profileDir, '--window-size', '1060,780', ...urls],
        { env, stdio: 'ignore', detached: false }
      );
    } else {
      // Profile is ALREADY open on user's desktop: open sign-in tabs inside that running profile instance!
      const args = chosenProfile.name
        ? ['-P', chosenProfile.name, ...urls]
        : ['--profile', profileDir, ...urls];
      proc = spawn(firefoxBin, args, {
        env: { ...process.env },
        stdio: 'ignore',
        detached: false
      });
    }

    const job = {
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

  async _syncFromProfile(job, { isFinal = false, isInitialSeed = false } = {}) {
    if (job.syncing && !isFinal) return;
    job.syncing = true;

    try {
      const { cookies, detectedEmail } = await extractProfileCookiesAndEmail(job.profileDir);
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

      // Auto-complete single-provider sign-in once the target provider transitions to authenticated
      if (!isInitialSeed && !isFinal && !job.closed && !job.autoCloseScheduled && job.mode === 'single') {
        const targetKey = job.targetProvider === 'gemini' ? 'google' : job.targetProvider;
        if (auth[targetKey]) {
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

    // Never terminate a Firefox process we did not spawn
    const shouldTerminateProcess = Boolean(closeBrowser && job.ownsProcess && job.proc && job.proc.exitCode === null);

    if (shouldTerminateProcess) {
      await new Promise((resolve) => {
        const timeout = setTimeout(() => {
          try {
            if (job.proc.exitCode === null) {
              job.proc.kill(process.platform === 'win32' ? undefined : 'SIGKILL');
            }
          } catch (_) {}
          resolve();
        }, 2400);

        job.proc.once('close', () => {
          clearTimeout(timeout);
          resolve();
        });

        try {
          job.proc.kill(process.platform === 'win32' ? undefined : 'SIGTERM');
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
    const dir = this.getProfileDir(accountId);
    try {
      if (fs.existsSync(dir)) {
        fs.rmSync(dir, { recursive: true, force: true });
      }
    } catch (_) {}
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
  buildSignInUrls
};
