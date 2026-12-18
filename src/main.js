'use strict';

const {
  app,
  BrowserWindow,
  WebContentsView,
  ipcMain,
  session,
  shell,
  dialog,
  safeStorage
} = require('electron');
const fs = require('fs');
const path = require('path');

const {
  PROVIDERS,
  PROVIDER_IDS,
  AccountStore,
  isSignedIn
} = require('./store');
const {
  detectInstalledBrowsers,
  resolveSignInBrowser
} = require('./browsers');
const {
  findDefaultReleaseFirefoxProfile,
  extractProfileCookiesAndEmail,
  hasAuthenticatedProviderCookies,
  listFirefoxProfiles,
  importCookiesIntoElectronSession,
  isGptAuthCookieName
} = require('./firefox-importer');
const {
  BrowserAuthManager,
  buildProviderAppUrl,
  shouldHandOffGoogleAuthToFirefox
} = require('./browser-auth');
const {
  ContextEngine
} = require('./context-engine');
const {
  isLayoutReadyForActiveView,
  resolveFocusTarget,
  matchAppShortcut
} = require('./view-focus');
const {
  AgentController
} = require('./agent/agent-controller');

const IS_TEST_SMOKE = process.argv.includes('--smoke-test');
const CLI_DATA_DIR_ARG = process.argv.find((a) => a.startsWith('--data-dir='));
const DATA_DIR = CLI_DATA_DIR_ARG
  ? CLI_DATA_DIR_ARG.slice('--data-dir='.length)
  : (process.env.AI_HUB_DATA_DIR || path.join(app.getPath('appData'), 'ai-account-hub'));

fs.mkdirSync(DATA_DIR, { recursive: true });
app.setPath('userData', path.join(DATA_DIR, 'chromium-data'));

// Use clean standard Chromium token without custom app wrapper strings
const cleanUserAgent = app.userAgentFallback
  .replace(/\s+Electron\/[\d.]+/gi, '')
  .replace(/\s+[a-z0-9_-]+\/[\d.]+\s+(?=Chrome\/)/gi, ' ');
app.userAgentFallback = cleanUserAgent;

const MAX_WARM_VIEWS = 8;

let store = null;
let contextEngine = null;
let agentController = null;
let mainWindow = null;
let browserAuth = null;
let restoreFullscreenAfterAuth = false;
const pendingAgentSendAcks = new Map();

// Map<"providerId::accountId", { view: WebContentsView, providerId, accountId, lastTouched: number }>
const viewPool = new Map();
const configuredPartitions = new Set();
let activeViewKey = null;

let layoutMetrics = {
  x: 328,
  y: 52,
  width: 1000,
  height: 720,
  overlayOpen: false
};

let lastFirefoxProfilesCache = [];
const lastAutoAuthHandoffByAccount = new Map();
const liveVerifiedAuthByAccount = new Map();

let ssoBatchRunner = {
  active: false,
  steps: [], // [{ accountId, providerId }]
  index: 0,
  pausedReason: null,
  stepTimer: null
};

function broadcastSsoBatchState() {
  if (!ssoBatchRunner.active) {
    broadcast('hub:sso-batch-state', { active: false });
    return;
  }
  const step = ssoBatchRunner.steps[ssoBatchRunner.index] || null;
  const acct = step && store ? store.getAccountById(step.accountId) : null;
  broadcast('hub:sso-batch-state', {
    active: true,
    stepNumber: Math.min(ssoBatchRunner.steps.length, ssoBatchRunner.index + 1),
    totalSteps: ssoBatchRunner.steps.length,
    accountId: step ? step.accountId : null,
    accountLabel: acct ? acct.label : '',
    providerId: step ? step.providerId : null,
    providerName: step ? PROVIDERS[step.providerId].name : '',
    pausedReason: ssoBatchRunner.pausedReason || null
  });
}

function stopSsoBatchRunner(toastMessage = null) {
  if (ssoBatchRunner.stepTimer) {
    clearTimeout(ssoBatchRunner.stepTimer);
    ssoBatchRunner.stepTimer = null;
  }
  ssoBatchRunner = {
    active: false,
    steps: [],
    index: 0,
    pausedReason: null,
    stepTimer: null
  };
  broadcastSsoBatchState();
  if (toastMessage) sendToast(toastMessage, 'info');
}

function runCurrentSsoBatchStep() {
  if (!ssoBatchRunner.active) return;
  if (ssoBatchRunner.stepTimer) {
    clearTimeout(ssoBatchRunner.stepTimer);
    ssoBatchRunner.stepTimer = null;
  }

  // Skip any steps that already became authenticated
  while (ssoBatchRunner.index < ssoBatchRunner.steps.length) {
    const candidate = ssoBatchRunner.steps[ssoBatchRunner.index];
    const acct = store.getAccountById(candidate.accountId);
    if (!acct || (acct.authStatus && acct.authStatus[candidate.providerId])) {
      ssoBatchRunner.index++;
      continue;
    }
    break;
  }

  if (ssoBatchRunner.index >= ssoBatchRunner.steps.length) {
    stopSsoBatchRunner('Completed Google SSO sign-in across Claude and ChatGPT');
    return;
  }

  ssoBatchRunner.pausedReason = null;
  const step = ssoBatchRunner.steps[ssoBatchRunner.index];
  store.setActiveProvider(step.providerId);
  store.setActiveAccount(step.accountId, step.providerId);
  showActiveProviderAccount({ initialUrl: PROVIDERS[step.providerId].loginUrl });
  broadcastSnapshot();
  broadcastSsoBatchState();

  // If automatic SSO hasn't completed within 16s (e.g. first-time account registration form), surface manual pause hint
  ssoBatchRunner.stepTimer = setTimeout(() => {
    if (!ssoBatchRunner.active) return;
    const cur = ssoBatchRunner.steps[ssoBatchRunner.index];
    if (cur && cur.accountId === step.accountId && cur.providerId === step.providerId && !ssoBatchRunner.pausedReason) {
      ssoBatchRunner.pausedReason = 'Waiting for on-screen confirmation or first-time profile setup';
      broadcastSsoBatchState();
    }
  }, 16_000);
}

function getProviderUrlForAccount(providerId, account = null) {
  const acct = account || (store ? store.getActiveAccount(providerId) : null);
  return buildProviderAppUrl(providerId, PROVIDERS[providerId].url, acct);
}

function buildDarkAuthWaitingDataUrl(providerName, accountLabel) {
  const html = `<!DOCTYPE html><html><head><meta charset="utf-8"><style>
    html,body{margin:0;height:100%;background:#111214;color:#f2f3f5;font-family:system-ui,-apple-system,sans-serif;display:flex;align-items:center;justify-content:center}
    .box{max-width:420px;padding:24px 28px;border-radius:10px;background:#1b1c20;border:1px solid rgba(255,255,255,0.08);text-align:center}
    h3{margin:0 0 8px;font-size:15px;font-weight:600}
    p{margin:0;font-size:13px;color:#a1a5b0;line-height:1.5}
  </style></head><body><div class="box">
    <h3>Completing ${providerName} Sign-In in Firefox</h3>
    <p>Sign into Google for <strong>${accountLabel}</strong> in the opened Firefox window, then click <strong>Sync &amp; Return</strong> in the banner above.</p>
  </div></body></html>`;
  return `data:text/html;charset=utf-8,${encodeURIComponent(html)}`;
}

function broadcast(channel, payload) {
  if (mainWindow && !mainWindow.isDestroyed()) {
    mainWindow.webContents.send(channel, payload);
  }
}

function syncViewContextMeta(webContents, providerId, accountId) {
  if (!contextEngine || !webContents || webContents.isDestroyed() || !providerId || !accountId) return;
  const ctx = contextEngine.getActiveContext();
  const viewKey = `${providerId}::${accountId}`;
  const syncedRevision = (ctx.syncedViews && ctx.syncedViews[viewKey]) || 0;
  const needsHandoff = ctx.revision > 0 && syncedRevision < ctx.revision;
  const interceptInPageNewChat =
    contextEngine.state.activeMode === 'ephemeral' && contextEngine.hasUnsavedEphemeralData();

  webContents.send('ai-view:context-sync', {
    contextId: ctx.id,
    contextName: ctx.name,
    contextType: ctx.type,
    revision: ctx.revision,
    syncedRevision,
    needsHandoff,
    interceptInPageNewChat
  });
}

function syncAllViewsContextMeta() {
  for (const entry of viewPool.values()) {
    syncViewContextMeta(entry.view.webContents, entry.providerId, entry.accountId);
  }
}

function broadcastSnapshot() {
  if (!store) return;
  syncAllViewsContextMeta();
  broadcast('hub:snapshot', store.getSnapshot());
}

function sendToast(message, type = 'info') {
  broadcast('hub:toast', { message, type, timestamp: Date.now() });
}

function shouldDelegateGoogleUrlForAccount(rawUrl, accountId) {
  const liveAcct = store ? store.getAccountById(accountId) : null;
  const hasGoogleCookies = Boolean(liveAcct && liveAcct.authStatus && liveAcct.authStatus.google);
  return shouldHandOffGoogleAuthToFirefox(rawUrl, { hasGoogleCookies });
}

function triggerAutoFirefoxHandoff({ accountId, providerId, viewWebContents = null }) {
  const now = Date.now();
  const prevAt = lastAutoAuthHandoffByAccount.get(accountId) || 0;
  if (viewWebContents && !viewWebContents.isDestroyed()) {
    const curUrl = viewWebContents.getURL();
    if (!curUrl || curUrl === 'about:blank') {
      const liveAcct = store ? store.getAccountById(accountId) : null;
      viewWebContents.loadURL(
        buildDarkAuthWaitingDataUrl(PROVIDERS[providerId].name, liveAcct ? liveAcct.label : 'Account')
      );
    }
  }
  if (now - prevAt < 6500) {
    return;
  }
  lastAutoAuthHandoffByAccount.set(accountId, now);
  startBrowserSignIn({
    accountId,
    targetProvider: providerId,
    mode: 'single'
  });
}

function isOAuthOrAppPopupUrl(rawUrl) {
  if (!rawUrl || rawUrl === 'about:blank') return true;
  try {
    const u = new URL(rawUrl);
    const h = u.hostname.toLowerCase();
    const allowedDomains = [
      'accounts.google.com',
      'claude.ai',
      'anthropic.com',
      'chatgpt.com',
      'openai.com',
      'auth.openai.com',
      'auth0.openai.com',
      'login.microsoftonline.com',
      'login.live.com',
      'appleid.apple.com',
      'github.com'
    ];
    return allowedDomains.some((d) => h === d || h.endsWith(`.${d}`));
  } catch (_) {
    return false;
  }
}

function detectMessageOrRateLimitFromRequest(details) {
  if (details.method !== 'POST') return null;
  const url = details.url || '';

  let providerId = null;
  if (/^https:\/\/claude\.ai\/api\/organizations\/[^/]+\/chat_conversations\/[^/]+\/(?:completion|retry_completion)/i.test(url)) {
    providerId = 'claude';
  } else if (/^https:\/\/chatgpt\.com\/backend-(?:api|anon)\/(?:f\/)?conversation(?:\?|$)/i.test(url)) {
    providerId = 'gpt';
  } else if (/^https:\/\/gemini\.google\.com\/_\/BardChatUi\/data\/assistant\.lamda\.BardFrontendService\/StreamGenerate/i.test(url)) {
    providerId = 'gemini';
  }

  if (!providerId) return null;
  return {
    providerId,
    isRateLimited: details.statusCode === 429,
    isSuccess: details.statusCode >= 200 && details.statusCode < 300
  };
}

async function refreshAccountAuthStatus(accountId) {
  if (!store) return null;
  const acct = store.getAccountById(accountId);
  if (!acct) return null;

  try {
    const sess = session.fromPartition(acct.partition);
    const cookies = await sess.cookies.get({});

    let google = false;
    let claude = false;
    let gpt = false;

    for (const c of cookies) {
      const domain = (c.domain || '').toLowerCase();
      if (domain.endsWith('google.com') && (c.name === 'SID' || c.name === '__Secure-1PSID' || c.name === '__Secure-3PSID')) {
        google = true;
      }
      if (domain.endsWith('claude.ai') && (c.name === 'sessionKey' || c.name === 'lastActiveOrg')) {
        claude = true;
      }
      if ((domain.endsWith('chatgpt.com') || domain.endsWith('openai.com')) && isGptAuthCookieName(c.name)) {
        gpt = true;
      }
    }

    const liveVerified = liveVerifiedAuthByAccount.get(accountId) || {};
    const prev = acct.authStatus || {};
    const next = {
      google,
      gemini: google || Boolean(liveVerified.gemini),
      claude: claude || Boolean(liveVerified.claude),
      gpt: gpt || Boolean(liveVerified.gpt)
    };

    const changed =
      prev.google !== next.google ||
      prev.gemini !== next.gemini ||
      prev.claude !== next.claude ||
      prev.gpt !== next.gpt;

    if (changed) {
      store.updateAccount(accountId, { authStatus: next });
      store.clearCooldownsForSignedOutAccounts();
      for (const entry of viewPool.values()) {
        if (entry.accountId === accountId) {
          sendAccountConfigToView(entry.view.webContents, store.getAccountById(accountId), entry.providerId);
        }
      }
      broadcast('hub:auth-changed', {
        accountId,
        previous: prev,
        current: next
      });
      broadcastSnapshot();

      if (ssoBatchRunner.active) {
        const curStep = ssoBatchRunner.steps[ssoBatchRunner.index];
        if (curStep && curStep.accountId === accountId && next[curStep.providerId]) {
          ssoBatchRunner.index++;
          setTimeout(() => {
            if (ssoBatchRunner.active) runCurrentSsoBatchStep();
          }, 850);
        }
      }
    }
    return { prev, next, changed };
  } catch (err) {
    console.warn('Auth check error:', err.message);
    return { prev: acct.authStatus, next: acct.authStatus, changed: false };
  }
}

async function startBrowserSignIn({ accountId, targetProvider = null, mode = 'all', customFirefoxProfile = undefined, browserId = null }) {
  const pid = targetProvider || store.getActiveProvider();
  const acct = store.getAccountById(accountId) || store.getActiveAccount(pid);
  if (!acct || !browserAuth) return null;

  const savedPref = store.state.preferences.signInBrowser || 'auto';
  const choice = resolveSignInBrowser(browserId || savedPref);
  const browser = choice.browser;
  if (!browser) {
    sendToast('Google sign-in needs a web browser like Chrome, Edge or Firefox, and none was found. You can still sign in to Claude and ChatGPT with your email.', 'warning');
    return null;
  }
  if (choice.preferredMissing) {
    // The saved browser was uninstalled: stop asking for it and use one that exists
    if (!browserId || browserId === savedPref) {
      store.updatePreferences({ signInBrowser: 'auto' });
    }
    sendToast(`${choice.preferredName || 'The browser you picked'} isn't on this computer anymore, so ${browser.name} is used instead.`, 'info');
  }

  const chosenProfile = browser.engine === 'firefox'
    ? (customFirefoxProfile !== undefined
      ? customFirefoxProfile
      : (acct.firefoxProfile || findDefaultReleaseFirefoxProfile() || null))
    : null;

  // Exit fullscreen temporarily so the Firefox window opens visibly above the hub
  if (mainWindow && !mainWindow.isDestroyed()) {
    if (!browserAuth.isRunning()) {
      restoreFullscreenAfterAuth = mainWindow.isFullScreen();
    }
    if (mainWindow.isFullScreen()) {
      mainWindow.setFullScreen(false);
      mainWindow.maximize();
    }
  }

  try {
    const status = await browserAuth.launchSignIn({
      account: acct,
      targetProvider: pid,
      mode,
      customFirefoxProfile: chosenProfile,
      browser
    });
    sendToast(browser.engine === 'chromium'
      ? `${browser.name} opened. Sign in there, then close that window.`
      : `${browser.name} opened. Sign in there, and you'll be signed in here too.`, 'info');
    return status;
  } catch (err) {
    console.warn('Sign-in browser failed to start:', err);
    if (err && err.code === 'BROWSER_MISSING') {
      detectInstalledBrowsers({ force: true });
      sendToast(`${err.message} Pick another browser in Settings and try again.`, 'warning');
    } else {
      sendToast(`${browser.name} couldn't be opened. Close it if it's stuck, or pick another browser in Settings.`, 'warning');
    }
    restoreFullscreenIfNeeded();
    return null;
  }
}

function restoreFullscreenIfNeeded() {
  if (restoreFullscreenAfterAuth && mainWindow && !mainWindow.isDestroyed() && !(browserAuth && browserAuth.isRunning())) {
    restoreFullscreenAfterAuth = false;
    mainWindow.setFullScreen(true);
  }
}

/**
 * After an in-app "Continue with Google" popup closes, make sure the page behind it really signs in.
 * The popup can finish and set the login cookie while the opener page never hears back (the
 * hand-over between the two windows is not always delivered inside Electron). In that case the
 * login is already in this account's session, so reloading the provider page picks it up.
 * If no login arrived at all, fall back to the external sign-in browser, which is known to work.
 */
async function reconcileAfterOAuthPopup({ accountId, providerId, view, completedTrip }) {
  if (providerId === 'gemini') {
    refreshAccountAuthStatus(accountId);
    return;
  }
  const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));
  const delays = [500, 1500, 3000, 4500];
  for (const wait of delays) {
    await sleep(wait);
    const acct = store ? store.getAccountById(accountId) : null;
    if (!acct) return;
    await refreshAccountAuthStatus(accountId);
    const live = store.getAccountById(accountId);
    if (live && live.authStatus && live.authStatus[providerId]) {
      const wc = view && view.webContents;
      if (wc && !wc.isDestroyed()) {
        wc.loadURL(getProviderUrlForAccount(providerId, live));
      }
      return;
    }
  }

  const acct = store ? store.getAccountById(accountId) : null;
  if (!acct) return;
  console.warn(`[sso-popup:${providerId}] popup closed but no ${providerId} login cookie arrived (completedTrip=${completedTrip})`);
  // Only step in when the popup went all the way through; a popup the user just closed stays closed
  if (completedTrip && !(browserAuth && browserAuth.isRunning())) {
    sendToast(`${PROVIDERS[providerId].name} didn't accept the in-app Google sign-in. Finishing it in your browser instead.`, 'warning');
    triggerAutoFirefoxHandoff({ accountId, providerId });
  }
}

function reloadAuthenticatedViewsForAccount(accountId, { newlyAuthedProviders = [], forceActive = false } = {}) {
  const liveAcct = store ? store.getAccountById(accountId) : null;
  for (const entry of viewPool.values()) {
    if (entry.accountId !== accountId) continue;
    const shouldReload =
      newlyAuthedProviders.includes(entry.providerId) ||
      (forceActive && activeViewKey === `${entry.providerId}::${entry.accountId}`);
    if (shouldReload && !entry.view.webContents.isDestroyed()) {
      entry.view.webContents.loadURL(getProviderUrlForAccount(entry.providerId, liveAcct));
    }
  }
}

function ensurePartitionConfigured(account) {
  if (configuredPartitions.has(account.partition)) return;
  configuredPartitions.add(account.partition);

  const sess = session.fromPartition(account.partition);
  sess.setUserAgent(cleanUserAgent);

  sess.webRequest.onCompleted((details) => {
    const hit = detectMessageOrRateLimitFromRequest(details);
    if (!hit) return;

    if (hit.isRateLimited) {
      handleDetectedRateLimit({
        accountId: account.id,
        providerId: hit.providerId,
        bannerText: 'HTTP 429 rate limit response received'
      });
    } else if (hit.isSuccess) {
      store.recordMessageSent(account.id, hit.providerId);
      broadcastSnapshot();
    }
  });

  let cookieTimer = null;
  sess.cookies.on('changed', (_event, cookie) => {
    const d = (cookie && cookie.domain) || '';
    if (!d.includes('google.com') && !d.includes('claude.ai') && !d.includes('chatgpt.com') && !d.includes('openai.com')) {
      return;
    }
    if (cookieTimer) clearTimeout(cookieTimer);
    cookieTimer = setTimeout(() => {
      refreshAccountAuthStatus(account.id);
    }, 600);
  });
}

function attachShortcutHandler(webContents) {
  webContents.on('before-input-event', (event, input) => {
    const action = matchAppShortcut(input);
    if (!action) return;

    event.preventDefault();
    if (action === 'toggle-fullscreen') {
      if (mainWindow && !mainWindow.isDestroyed()) {
        mainWindow.setFullScreen(!mainWindow.isFullScreen());
      }
    } else if (action === 'previous-account') {
      switchToPreviousAccount();
    } else if (action === 'next-account') {
      performSmartSwitch({ markCurrentLimitHit: false });
    } else if (action === 'limit-switch') {
      performSmartSwitch({ markCurrentLimitHit: true, reason: 'Marked via Alt+L shortcut' });
    } else if (action === 'provider-claude') {
      switchProviderAndShow('claude');
    } else if (action === 'provider-gpt') {
      switchProviderAndShow('gpt');
    } else if (action === 'provider-gemini') {
      switchProviderAndShow('gemini');
    } else if (action === 'toggle-sidebar') {
      const nextCollapsed = !store.state.preferences.sidebarCollapsed;
      store.updatePreferences({ sidebarCollapsed: nextCollapsed });
      broadcastSnapshot();
    }
  });
}

function sendAccountConfigToView(webContents, account, providerId = null) {
  if (!webContents || webContents.isDestroyed() || !account) return;
  const liveAcct = (store && store.getAccountById(account.id)) || account;
  webContents.send('ai-view:config', {
    accountId: liveAcct.id,
    email: liveAcct.email || '',
    autoFillLoginEmail: Boolean(store.state.preferences.autoFillLoginEmail),
    hasGoogleSso: Boolean(liveAcct.authStatus && liveAcct.authStatus.google),
    isProviderAuthed: Boolean(providerId && liveAcct.authStatus && liveAcct.authStatus[providerId]),
    autoConnectSso: Boolean(store.state.preferences.autoConnectSso !== false)
  });
  if (providerId) {
    syncViewContextMeta(webContents, providerId, liveAcct.id);
    syncDirectAgentConfigToView(webContents, providerId, liveAcct.id);
  }
}

function syncDirectAgentConfigToView(webContents, providerId, accountId) {
  if (!webContents || webContents.isDestroyed() || !agentController || !providerId || !accountId) return;
  const viewKey = `${providerId}::${accountId}`;
  webContents.send('ai-view:agent-direct-config', {
    enabled: agentController.isDirectAgentArmed(),
    seeded: agentController.isViewSeeded(viewKey),
    viewKey,
    workspaceName: agentController.config.workspaceDir ? path.basename(agentController.config.workspaceDir) : null
  });
}

function syncAllDirectAgentConfigs() {
  if (!agentController) return;
  for (const entry of viewPool.values()) {
    if (entry.view && !entry.view.webContents.isDestroyed()) {
      syncDirectAgentConfigToView(entry.view.webContents, entry.providerId, entry.accountId);
    }
  }
}

/** Show a plain "can't open" message instead of an empty page when a site fails to load */
function attachLoadFailurePage(webContents, providerId) {
  const SLOW_LOAD_LIMIT_MS = 25000;
  let timer = null;
  const clear = () => {
    clearTimeout(timer);
    timer = null;
  };
  const show = (url) => {
    clear();
    if (webContents.isDestroyed() || !/^https?:/i.test(url || '')) return;
    const name = PROVIDERS[providerId].name;
    const href = url.replace(/&/g, '&amp;').replace(/"/g, '&quot;').replace(/</g, '&lt;');
    const html = `<!DOCTYPE html><meta charset="utf-8"><title>Can't open ${name}</title>
<style>
body{margin:0;height:100vh;display:flex;align-items:center;justify-content:center;background:#16171a;color:#e7e7ea;font:15px/1.6 system-ui,sans-serif;text-align:center}
div{max-width:420px;padding:24px}
h1{font-size:20px;margin:0 0 10px}
p{color:#a1a1aa;margin:0 0 22px}
a{display:inline-block;padding:9px 20px;border-radius:8px;background:#3b82f6;color:#fff;font-weight:600;text-decoration:none}
</style>
<div><h1>Can't open ${name} right now</h1>
<p>The website didn't answer. Check your internet, or try another Wi-Fi, mobile data or a VPN.</p>
<a href="${href}">Try again</a></div>`;
    webContents.loadURL('data:text/html;charset=utf-8,' + encodeURIComponent(html)).catch(() => {});
  };

  webContents.on('did-start-navigation', (details, legacyUrl, legacyInPlace, legacyMainFrame) => {
    const url = details.url || legacyUrl;
    const isMainFrame = details.isMainFrame ?? legacyMainFrame;
    const isSameDocument = details.isSameDocument ?? legacyInPlace;
    if (!isMainFrame || isSameDocument) return;
    clear();
    if (!/^https?:/i.test(url)) return;
    timer = setTimeout(() => {
      if (webContents.isDestroyed()) return;
      webContents.stop();
      show(url);
    }, SLOW_LOAD_LIMIT_MS);
  });
  webContents.on('did-navigate', clear);
  webContents.on('destroyed', clear);
  webContents.on('did-fail-load', (_e, errorCode, _desc, validatedURL, isMainFrame) => {
    // -3 = the load was cancelled (a redirect or a newer click), not a real failure
    if (!isMainFrame || errorCode === -3) return;
    show(validatedURL);
  });
}

function getOrCreateView(providerId, account, initialUrl = null) {
  const key = `${providerId}::${account.id}`;
  if (viewPool.has(key)) {
    const entry = viewPool.get(key);
    entry.lastTouched = Date.now();
    if (initialUrl) {
      if (entry.popupState) {
        entry.popupState.lastPopupCreatedAt = 0;
      }
      entry.view.webContents.loadURL(initialUrl);
    }
    sendAccountConfigToView(entry.view.webContents, account, providerId);
    return entry;
  }

  ensurePartitionConfigured(account);

  if (viewPool.size >= MAX_WARM_VIEWS) {
    let oldestKey = null;
    let oldestTs = Infinity;
    for (const [k, entry] of viewPool.entries()) {
      if (k === activeViewKey) continue;
      if (entry.lastTouched < oldestTs) {
        oldestTs = entry.lastTouched;
        oldestKey = k;
      }
    }
    if (oldestKey) {
      destroyViewByKey(oldestKey);
    }
  }

  const liveInitialAcct = store.getAccountById(account.id) || account;
  const buildPreloadArgs = (acctSnap) => [
    `--ai-hub-account-id=${acctSnap.id}`,
    `--ai-hub-provider-id=${providerId}`,
    `--ai-hub-account-email=${acctSnap.email || ''}`,
    `--ai-hub-has-google-sso=${acctSnap.authStatus && acctSnap.authStatus.google ? '1' : '0'}`,
    `--ai-hub-autoconnect-sso=${store.state.preferences.autoConnectSso !== false ? '1' : '0'}`
  ];

  const view = new WebContentsView({
    webPreferences: {
      partition: account.partition,
      preload: path.join(__dirname, 'preload-ai.js'),
      contextIsolation: true,
      nodeIntegration: false,
      sandbox: false,
      spellcheck: true,
      additionalArguments: buildPreloadArgs(liveInitialAcct)
    }
  });

  // Dark background so a page that is still loading never flashes white
  try {
    view.setBackgroundColor('#16171a');
  } catch (_) {}
  view.webContents.setUserAgent(cleanUserAgent);
  attachShortcutHandler(view.webContents);
  attachLoadFailurePage(view.webContents, providerId);

  // Only hand off to Firefox when Google requires an unauthenticated password login or rejects an embedded flow
  const interceptGoogleAuth = (event, url) => {
    if (shouldDelegateGoogleUrlForAccount(url, account.id)) {
      event.preventDefault();
      triggerAutoFirefoxHandoff({
        accountId: account.id,
        providerId,
        viewWebContents: view.webContents
      });
    }
  };
  view.webContents.on('will-navigate', interceptGoogleAuth);
  view.webContents.on('will-redirect', interceptGoogleAuth);

  const popupState = {
    openPopups: new Set(),
    lastPopupCreatedAt: 0
  };

  // Allow 1-click Google OAuth Account Chooser popups inside Electron when Google cookies are already synced
  view.webContents.setWindowOpenHandler(({ url }) => {
    if (shouldDelegateGoogleUrlForAccount(url, account.id)) {
      popupState.lastPopupCreatedAt = Date.now();
      triggerAutoFirefoxHandoff({
        accountId: account.id,
        providerId
      });
      return { action: 'deny' };
    }

    if (isOAuthOrAppPopupUrl(url)) {
      const liveAcct = store.getAccountById(account.id) || account;
      return {
        action: 'allow',
        overrideBrowserWindowOptions: {
          width: 540,
          height: 700,
          parent: mainWindow,
          modal: false,
          autoHideMenuBar: true,
          backgroundColor: '#111214',
          title: `Sign in: ${liveAcct.label}`,
          webPreferences: {
            partition: account.partition,
            preload: path.join(__dirname, 'preload-ai.js'),
            contextIsolation: true,
            nodeIntegration: false,
            sandbox: false,
            additionalArguments: buildPreloadArgs(liveAcct)
          }
        }
      };
    }

    if (url && /^https?:\/\//i.test(url)) {
      shell.openExternal(url);
    }
    return { action: 'deny' };
  });

  // Watch child OAuth popups (e.g. if Google rejects an expired session inside the popup)
  view.webContents.on('did-create-window', (popupWin) => {
    popupState.openPopups.add(popupWin);
    popupState.lastPopupCreatedAt = Date.now();
    popupWin.webContents.setUserAgent(cleanUserAgent);
    if (!popupWin.isDestroyed()) {
      popupWin.focus();
    }
    const interceptPopupGoogle = (event, url) => {
      if (shouldDelegateGoogleUrlForAccount(url, account.id)) {
        event.preventDefault();
        if (!popupWin.isDestroyed()) popupWin.close();
        triggerAutoFirefoxHandoff({
          accountId: account.id,
          providerId
        });
      }
    };
    popupWin.webContents.on('will-navigate', interceptPopupGoogle);
    popupWin.webContents.on('will-redirect', interceptPopupGoogle);
    popupWin.webContents.on('dom-ready', () => {
      sendAccountConfigToView(popupWin.webContents, account, providerId);
    });
    popupWin.webContents.on('did-finish-load', () => {
      sendAccountConfigToView(popupWin.webContents, account, providerId);
      refreshAccountAuthStatus(account.id);
    });

    // Remember how far the popup got, so a popup that finished its trip but left the page signed out
    // can be told apart from one the user simply closed
    let visitedGoogle = false;
    let reachedProviderAfterGoogle = false;
    popupWin.webContents.on('did-navigate', (_e, navUrl) => {
      try {
        const u = new URL(navUrl);
        const h = u.hostname.toLowerCase();
        console.log(`[sso-popup:${providerId}] ${h}${u.pathname}`);
        if (h === 'accounts.google.com') visitedGoogle = true;
        else if (visitedGoogle && /(^|\.)(claude\.ai|anthropic\.com|chatgpt\.com|openai\.com)$/.test(h)) {
          reachedProviderAfterGoogle = true;
        }
      } catch (_) {}
    });
    popupWin.on('closed', () => {
      popupState.openPopups.delete(popupWin);
      reconcileAfterOAuthPopup({
        accountId: account.id,
        providerId,
        view,
        completedTrip: reachedProviderAfterGoogle
      });
    });
  });

  view.webContents.on('did-start-loading', () => {
    if (activeViewKey === key) {
      broadcast('hub:view-loading', { loading: true, url: view.webContents.getURL() });
    }
  });

  view.webContents.on('did-navigate', () => {
    ensureActiveSurfaceFocused();
  });

  view.webContents.on('dom-ready', () => {
    ensureActiveSurfaceFocused();
  });

  view.webContents.on('did-stop-loading', () => {
    ensureActiveSurfaceFocused();
    sendAccountConfigToView(view.webContents, account, providerId);
    refreshAccountAuthStatus(account.id);
    if (activeViewKey === key) {
      broadcast('hub:view-loading', {
        loading: false,
        url: view.webContents.getURL(),
        canGoBack: view.webContents.navigationHistory
          ? view.webContents.navigationHistory.canGoBack()
          : view.webContents.canGoBack(),
        canGoForward: view.webContents.navigationHistory
          ? view.webContents.navigationHistory.canGoForward()
          : view.webContents.canGoForward()
      });
    }
  });

  mainWindow.contentView.addChildView(view);
  view.setVisible(false);

  const targetUrl = initialUrl || getProviderUrlForAccount(providerId, account);
  view.webContents.loadURL(targetUrl);

  const entry = {
    view,
    providerId,
    accountId: account.id,
    lastTouched: Date.now(),
    popupState
  };
  viewPool.set(key, entry);
  return entry;
}

function destroyViewByKey(key) {
  const entry = viewPool.get(key);
  if (!entry) return;
  const wasFocused = !entry.view.webContents.isDestroyed() && entry.view.webContents.isFocused();
  if (entry.popupState) {
    entry.popupState.openPopups.clear();
  }
  viewPool.delete(key);
  if (activeViewKey === key) activeViewKey = null;
  try {
    if (mainWindow && !mainWindow.isDestroyed()) {
      mainWindow.contentView.removeChildView(entry.view);
    }
    if (!entry.view.webContents.isDestroyed()) {
      entry.view.webContents.close();
    }
  } catch (_) {}
  if (wasFocused) {
    ensureActiveSurfaceFocused();
  }
}

function destroyAllViewsForAccount(accountId) {
  for (const [key, entry] of [...viewPool.entries()]) {
    if (entry.accountId === accountId) {
      destroyViewByKey(key);
    }
  }
}

function ensureActiveSurfaceFocused({ preferActiveView = false } = {}) {
  if (!mainWindow || mainWindow.isDestroyed() || IS_TEST_SMOKE) return;
  const shellWc = mainWindow.webContents;
  if (!shellWc || shellWc.isDestroyed()) return;

  const activeEntry = activeViewKey && viewPool.has(activeViewKey) ? viewPool.get(activeViewKey) : null;
  const activeWc = activeEntry && activeEntry.view && !activeEntry.view.webContents.isDestroyed()
    ? activeEntry.view.webContents
    : null;

  const target = resolveFocusTarget({
    windowFocused: mainWindow.isFocused(),
    activeViewVisible: Boolean(activeEntry && isLayoutReadyForActiveView(layoutMetrics)),
    hasActiveView: Boolean(activeWc),
    shellFocused: shellWc.isFocused(),
    activeViewFocused: Boolean(activeWc && activeWc.isFocused()),
    preferActiveView
  });

  if (target === 'active-view' && activeWc) {
    activeWc.focus();
  } else if (target === 'shell') {
    shellWc.focus();
  }
}

function applyActiveViewBounds() {
  if (!activeViewKey || !viewPool.has(activeViewKey)) return;
  const { view } = viewPool.get(activeViewKey);
  if (!isLayoutReadyForActiveView(layoutMetrics)) {
    const wasViewFocused = !view.webContents.isDestroyed() && view.webContents.isFocused();
    view.setVisible(false);
    if (wasViewFocused) {
      ensureActiveSurfaceFocused();
    }
    return;
  }
  view.setBounds({
    x: Math.round(layoutMetrics.x),
    y: Math.round(layoutMetrics.y),
    width: Math.max(100, Math.round(layoutMetrics.width)),
    height: Math.max(100, Math.round(layoutMetrics.height))
  });
  view.setVisible(true);
}

function showActiveProviderAccount({ initialUrl = null } = {}) {
  if (!mainWindow || mainWindow.isDestroyed() || IS_TEST_SMOKE) return;
  const providerId = store.getActiveProvider();
  const account = store.getActiveAccount(providerId);
  if (!account) return;

  const nextKey = `${providerId}::${account.id}`;
  const prevKey = activeViewKey;
  const prevEntry = prevKey && viewPool.has(prevKey) ? viewPool.get(prevKey) : null;
  const prevViewWasFocused = Boolean(
    prevEntry &&
    prevKey !== nextKey &&
    !prevEntry.view.webContents.isDestroyed() &&
    prevEntry.view.webContents.isFocused()
  );

  const entry = getOrCreateView(providerId, account, initialUrl);
  activeViewKey = nextKey;
  // Show the new page first, then hide the old one, so there is no blank flash in between
  applyActiveViewBounds();
  if (prevKey && prevKey !== nextKey && viewPool.has(prevKey)) {
    viewPool.get(prevKey).view.setVisible(false);
  }
  ensureActiveSurfaceFocused({ preferActiveView: prevViewWasFocused });
  setImmediate(() => {
    ensureActiveSurfaceFocused();
  });

  broadcast('hub:view-loading', {
    loading: entry.view.webContents.isLoading(),
    url: entry.view.webContents.getURL() || initialUrl || getProviderUrlForAccount(providerId, account)
  });

  schedulePrewarm();
}

/**
 * Quietly load the account that "Switch account" would pick next, in the background,
 * so the switch itself is instant.
 */
let prewarmTimer = null;
function schedulePrewarm() {
  if (prewarmTimer) clearTimeout(prewarmTimer);
  prewarmTimer = setTimeout(prewarmNextAccount, 3500);
}

function prewarmNextAccount() {
  prewarmTimer = null;
  if (!mainWindow || mainWindow.isDestroyed() || IS_TEST_SMOKE) return;
  const pid = store.getActiveProvider();
  const current = store.getActiveAccount(pid);
  const next = store.findNextAvailableAccount(pid, { currentAccountId: current ? current.id : null });
  if (!next.account || (current && next.account.id === current.id)) return;
  if (!isSignedIn(next.account, pid)) return;
  const key = `${pid}::${next.account.id}`;
  if (viewPool.has(key) || viewPool.size >= MAX_WARM_VIEWS - 1) return;
  getOrCreateView(pid, next.account);
}

function switchProviderAndShow(providerId) {
  if (!store.setActiveProvider(providerId)) return;
  showActiveProviderAccount();
  broadcastSnapshot();
}

function performSmartSwitch({ providerId = null, markCurrentLimitHit = false, resetText = null, reason = 'Limit reached' } = {}) {
  const pid = providerId || store.getActiveProvider();
  const prevAccount = store.getActiveAccount(pid);
  const providerName = PROVIDERS[pid].name;

  // An account that isn't signed in can't have run out of messages
  if (markCurrentLimitHit && prevAccount && !isSignedIn(prevAccount, pid)) {
    sendToast(`${prevAccount.label} isn't signed in to ${providerName} yet, so it can't be out of messages. Sign in first.`, 'warning');
    return { tier: 'not_signed_in', account: null, snapshot: store.getSnapshot() };
  }

  if (markCurrentLimitHit && prevAccount && contextEngine) {
    contextEngine.markInFlightInterrupted({
      providerId: pid,
      accountId: prevAccount.id,
      reason: resetText || reason || 'Limit reached'
    });
  }
  const result = store.switchToNextAvailable(pid, {
    markCurrentLimitHit,
    resetText,
    reason
  });

  if (result.account && (!prevAccount || result.account.id !== prevAccount.id)) {
    showActiveProviderAccount();
    broadcastSnapshot();
    sendToast(`Now using ${result.account.label} on ${providerName}`, 'success');
  } else if (result.tier === 'already_on_only_available' || result.tier === 'empty') {
    broadcastSnapshot();
    sendToast(`No other ${providerName} account to switch to. Add another account first.`, 'warning');
  } else if (result.tier === 'all_cooldown') {
    broadcastSnapshot();
    const mins = Math.max(1, Math.ceil((result.resetsInMs || 0) / 60000));
    const wait = mins >= 60 ? `${Math.floor(mins / 60)}h ${mins % 60}m` : `${mins} min`;
    const who = result.soonestAccount ? result.soonestAccount.label : 'Your next account';
    sendToast(`All your ${providerName} accounts are out of messages. ${who} can be used again in about ${wait}.`, 'warning');
  }

  return {
    ...result,
    snapshot: store.getSnapshot()
  };
}

/** Step back to the previous signed-in account in the list (wraps around) */
function switchToPreviousAccount() {
  const pid = store.getActiveProvider();
  const accounts = store.getAccounts().filter((a) => a.enabledProviders[pid] !== false);
  const signedIn = accounts.filter((a) => isSignedIn(a, pid));
  const pool = signedIn.length > 1 ? signedIn : accounts;
  if (pool.length < 2) {
    sendToast(`No other ${PROVIDERS[pid].name} account to switch to. Add another account first.`, 'warning');
    return;
  }
  const current = store.getActiveAccount(pid);
  const idx = pool.findIndex((a) => current && a.id === current.id);
  const prev = pool[(idx <= 0 ? pool.length : idx) - 1];
  store.setActiveAccount(prev.id, pid);
  showActiveProviderAccount();
  broadcastSnapshot();
  sendToast(`Now using ${prev.label} on ${PROVIDERS[pid].name}`, 'success');
}

function handleDetectedRateLimit({ accountId, providerId, bannerText }) {
  const acct = store.getAccountById(accountId);
  if (!acct || !PROVIDER_IDS.includes(providerId)) return;
  // Ignore "limit" signals from accounts that aren't signed in (e.g. login pages)
  if (!isSignedIn(acct, providerId)) return;

  if (contextEngine) {
    contextEngine.markInFlightInterrupted({
      accountId,
      providerId,
      reason: bannerText || 'Rate limit detected'
    });
  }
  if (agentController) {
    agentController.handleWebViewRateLimit({
      viewKey: `${providerId}::${accountId}`,
      reason: bannerText || 'Rate limit detected'
    });
  }

  if (store.state.preferences.autoSwitchOnLimitDetected) {
    store.markCooldown(accountId, providerId, {
      resetText: bannerText,
      reason: bannerText || 'Auto-detected rate limit'
    });
    if (store.getActiveProvider() === providerId && store.getActiveAccount(providerId)?.id === accountId) {
      performSmartSwitch({ providerId, markCurrentLimitHit: false });
    } else {
      broadcastSnapshot();
    }
  } else {
    broadcast('hub:limit-alert', {
      accountId,
      accountLabel: acct.label,
      providerId,
      providerName: PROVIDERS[providerId].name,
      bannerText
    });
  }
}

function initBrowserAuthManager() {
  browserAuth = new BrowserAuthManager({
    dataDir: DATA_DIR,
    getElectronSession: (partition) => {
      const acct = store.getAccounts().find((a) => a.partition === partition);
      if (acct) ensurePartitionConfigured(acct);
      return session.fromPartition(partition);
    },
    onSync: async ({ accountId, detectedEmail, isFinal }) => {
      if (detectedEmail) {
        const acct = store.getAccountById(accountId);
        if (acct && acct.email !== detectedEmail) {
          store.updateAccount(accountId, { email: detectedEmail });
        }
      }

      const authRes = await refreshAccountAuthStatus(accountId);
      const newlyAuthed = [];
      if (authRes && authRes.changed) {
        for (const pid of PROVIDER_IDS) {
          if (!authRes.prev[pid] && authRes.next[pid]) {
            newlyAuthed.push(pid);
          }
        }
      }

      reloadAuthenticatedViewsForAccount(accountId, {
        newlyAuthedProviders: newlyAuthed,
        forceActive: isFinal
      });
      broadcastSnapshot();
    },
    onStateChange: (status) => {
      broadcast('hub:browser-auth-state', status);
      if (!status.active && mainWindow && !mainWindow.isDestroyed()) {
        if (restoreFullscreenAfterAuth) {
          restoreFullscreenAfterAuth = false;
          mainWindow.setFullScreen(true);
        }
        mainWindow.focus();
      }
    }
  });
}

function registerIpcHandlers() {
  ipcMain.handle('hub:get-snapshot', () => store.getSnapshot());

  ipcMain.handle('hub:select-provider', (_e, providerId) => {
    switchProviderAndShow(providerId);
    return store.getSnapshot();
  });

  ipcMain.handle('hub:select-account', (_e, { accountId, providerId }) => {
    const pid = providerId || store.getActiveProvider();
    store.setActiveAccount(accountId, pid);
    if (pid === store.getActiveProvider()) {
      showActiveProviderAccount();
    }
    broadcastSnapshot();
    return store.getSnapshot();
  });

  ipcMain.handle('hub:switch-next-available', (_e, options = {}) => {
    return performSmartSwitch(options);
  });

  ipcMain.handle('hub:mark-cooldown', (_e, { accountId, providerId, durationHours, resetText, reason }) => {
    const pid = providerId || store.getActiveProvider();
    const aid = accountId || store.getActiveAccount(pid)?.id;
    const acct = aid ? store.getAccountById(aid) : null;
    if (acct && isSignedIn(acct, pid)) {
      store.markCooldown(aid, pid, { durationHours, resetText, reason: reason || 'Marked on cooldown' });
      broadcastSnapshot();
    }
    return store.getSnapshot();
  });

  ipcMain.handle('hub:clear-cooldown', (_e, { accountId, providerId, resetWindowUsage = false }) => {
    const pid = providerId || store.getActiveProvider();
    if (accountId) {
      store.clearCooldown(accountId, pid, { resetWindowUsage });
      broadcastSnapshot();
    }
    return store.getSnapshot();
  });

  ipcMain.handle('hub:add-account', async (_e, { label, email, source = 'manual', openGoogleSso = false, browserId = null, reuseUntouchedFirst = false } = {}) => {
    let account = null;
    let created = false;
    // A brand-new install starts with an empty "Account 1": use it instead of adding "Account 2"
    const first = store.state.accounts.length === 1 ? store.state.accounts[0] : null;
    if (reuseUntouchedFirst && first && store._isUntouchedDefaultPlaceholder(first)) {
      account = first;
      if (label && label.trim()) store.updateAccount(first.id, { label });
      store.setActiveAccount(first.id, store.getActiveProvider());
    } else {
      ({ account, created } = store.addAccount({ label, email, source, activate: true }));
    }
    showActiveProviderAccount();
    broadcastSnapshot();
    if (openGoogleSso) {
      await startBrowserSignIn({
        accountId: account.id,
        targetProvider: store.getActiveProvider(),
        mode: 'all',
        browserId
      });
    }
    return { account, created, snapshot: store.getSnapshot() };
  });

  ipcMain.handle('hub:add-bulk-accounts', (_e, rawText) => {
    const { added, skippedCount } = store.addBulkAccounts(rawText, { source: 'bulk' });
    if (added.length > 0) {
      store.setActiveAccount(added[0].id, store.getActiveProvider());
      showActiveProviderAccount();
    }
    broadcastSnapshot();
    return { addedCount: added.length, skippedCount, added, snapshot: store.getSnapshot() };
  });

  ipcMain.handle('hub:update-account', (_e, { accountId, patch }) => {
    const acct = store.updateAccount(accountId, patch);
    if (acct) {
      for (const entry of viewPool.values()) {
        if (entry.accountId === accountId) {
          sendAccountConfigToView(entry.view.webContents, acct);
        }
      }
      showActiveProviderAccount();
      broadcastSnapshot();
    }
    return store.getSnapshot();
  });

  ipcMain.handle('hub:remove-account', async (_e, accountId) => {
    const acct = store.getAccountById(accountId);
    if (!acct) return store.getSnapshot();
    if (browserAuth && browserAuth.getActiveStatus().accountId === accountId) {
      await browserAuth.finishActiveSignIn({ closeBrowser: true });
    }
    destroyAllViewsForAccount(accountId);
    try {
      const sess = session.fromPartition(acct.partition);
      await sess.clearStorageData();
    } catch (_) {}
    if (browserAuth) {
      browserAuth.removeAccountProfile(accountId);
    }
    store.removeAccount(accountId);
    showActiveProviderAccount();
    broadcastSnapshot();
    return store.getSnapshot();
  });

  ipcMain.handle('hub:open-google-signin', async (_e, payload) => {
    const accountId = typeof payload === 'string' ? payload : payload?.accountId;
    const mode = (typeof payload === 'object' && payload?.mode) ? payload.mode : 'all';
    const browserId = (typeof payload === 'object' && payload?.browserId) ? payload.browserId : null;
    const pid = store.getActiveProvider();
    const targetId = accountId || store.getActiveAccount(pid)?.id;
    if (targetId) {
      store.setActiveAccount(targetId, pid);
      showActiveProviderAccount();
      broadcastSnapshot();
      await startBrowserSignIn({
        accountId: targetId,
        targetProvider: pid,
        mode,
        browserId
      });
    }
    return store.getSnapshot();
  });

  // Email sign-in happens right inside the app: just open the AI's own login page
  ipcMain.handle('hub:open-login-page', (_e, { accountId } = {}) => {
    const pid = store.getActiveProvider();
    const acct = store.getAccountById(accountId) || store.getActiveAccount(pid);
    if (!acct) return store.getSnapshot();
    store.setActiveAccount(acct.id, pid);
    showActiveProviderAccount({ initialUrl: PROVIDERS[pid].loginUrl });
    broadcastSnapshot();
    return store.getSnapshot();
  });

  ipcMain.handle('hub:list-browsers', () => {
    const browsers = detectInstalledBrowsers({ force: true }).map((b) => ({
      id: b.id,
      name: b.name,
      engine: b.engine,
      isSystemDefault: b.isSystemDefault
    }));
    const preference = store.state.preferences.signInBrowser || 'auto';
    const choice = resolveSignInBrowser(preference);
    return {
      browsers,
      preference,
      selectedId: choice.browser ? choice.browser.id : null,
      preferredMissing: choice.preferredMissing,
      preferredName: choice.preferredName,
      systemDefault: choice.systemDefault
    };
  });

  ipcMain.handle('hub:new-chat', () => {
    // In a saved project, keep the project. Otherwise start with a clean memory.
    if (contextEngine && contextEngine.state.activeMode !== 'project') {
      contextEngine.activateEphemeralSession({ resetEphemeral: true });
    }
    if (activeViewKey && viewPool.has(activeViewKey)) {
      if (agentController) agentController.clearSeededView(activeViewKey);
      const { view, providerId, accountId } = viewPool.get(activeViewKey);
      view.webContents.loadURL(getProviderUrlForAccount(providerId, store.getAccountById(accountId)));
    }
    broadcastSnapshot();
    return store.getSnapshot();
  });

  ipcMain.handle('hub:finish-browser-signin', async () => {
    if (browserAuth) {
      await browserAuth.finishActiveSignIn({ closeBrowser: true });
    }
    return store.getSnapshot();
  });

  ipcMain.handle('hub:get-browser-auth-status', () => {
    return browserAuth ? browserAuth.getActiveStatus() : { active: false };
  });

  ipcMain.handle('hub:list-firefox-profiles', async () => {
    lastFirefoxProfilesCache = await listFirefoxProfiles();
    return lastFirefoxProfilesCache.map((p) => ({
      key: p.key,
      iniName: p.iniName,
      folderName: p.folderName,
      dir: p.dir,
      isDefault: p.isDefault,
      isRunning: p.isRunning,
      email: p.email || '',
      label: p.label,
      auth: p.auth,
      cookieCount: p.cookieCount,
      containers: (p.containers || []).map((c) => ({
        key: c.key,
        ctxId: c.ctxId,
        name: c.name,
        label: c.label,
        auth: c.auth,
        cookieCount: c.cookieCount
      }))
    }));
  });

  ipcMain.handle('hub:use-firefox-profile', async (_e, { accountId, profileKey, action = 'open', targetProvider = null, mode = 'all' } = {}) => {
    const pid = targetProvider || store.getActiveProvider();
    const acct = store.getAccountById(accountId) || store.getActiveAccount(pid);
    if (!acct) return { ok: false, snapshot: store.getSnapshot() };

    store.setActiveAccount(acct.id, pid);

    if (profileKey === '__isolated_blank__') {
      store.updateAccount(acct.id, { firefoxProfile: null });
      showActiveProviderAccount();
      broadcastSnapshot();
      await startBrowserSignIn({
        accountId: acct.id,
        targetProvider: pid,
        mode,
        customFirefoxProfile: null
      });
      return { ok: true, action: 'opened-blank', snapshot: store.getSnapshot() };
    }

    if (lastFirefoxProfilesCache.length === 0) {
      lastFirefoxProfilesCache = await listFirefoxProfiles();
    }

    // Check top-level profiles first, then Multi-Account Containers
    let chosenProf = lastFirefoxProfilesCache.find((p) => p.key === profileKey);
    let chosenContainer = null;
    if (!chosenProf) {
      for (const p of lastFirefoxProfilesCache) {
        const c = (p.containers || []).find((ct) => ct.key === profileKey);
        if (c) {
          chosenProf = p;
          chosenContainer = c;
          break;
        }
      }
    }

    if (!chosenProf) {
      return { ok: false, snapshot: store.getSnapshot() };
    }

    const firefoxProfileRef = {
      name: chosenProf.iniName,
      dir: chosenProf.dir
    };

    const labelPatch = {};
    if (/^Account\s+\d+$/i.test(acct.label)) {
      labelPatch.label = chosenContainer
        ? chosenContainer.label
        : (chosenProf.email || chosenProf.iniName);
    }
    if (chosenProf.email && !acct.email && !chosenContainer) {
      labelPatch.email = chosenProf.email;
    }

    store.updateAccount(acct.id, {
      ...labelPatch,
      firefoxProfile: firefoxProfileRef
    });

    if (action === 'sync') {
      ensurePartitionConfigured(acct);
      const sess = session.fromPartition(acct.partition);
      const cookiesToImport = chosenContainer ? chosenContainer.cookies : chosenProf.cookies;
      const importedCount = await importCookiesIntoElectronSession(sess, cookiesToImport);
      await refreshAccountAuthStatus(acct.id);
      reloadAuthenticatedViewsForAccount(acct.id, {
        newlyAuthedProviders: PROVIDER_IDS,
        forceActive: true
      });
      showActiveProviderAccount();
      broadcastSnapshot();
      return {
        ok: true,
        action: 'synced',
        importedCount,
        profileName: chosenContainer ? chosenContainer.label : chosenProf.iniName,
        snapshot: store.getSnapshot()
      };
    }

    showActiveProviderAccount();
    broadcastSnapshot();
    await startBrowserSignIn({
      accountId: acct.id,
      targetProvider: pid,
      mode,
      customFirefoxProfile: firefoxProfileRef
    });

    return {
      ok: true,
      action: 'opened',
      profileName: chosenProf.iniName,
      snapshot: store.getSnapshot()
    };
  });

  ipcMain.handle('hub:import-firefox-profiles', async (_e, selectedKeys = null) => {
    if (lastFirefoxProfilesCache.length === 0) {
      lastFirefoxProfilesCache = await listFirefoxProfiles();
    }

    const flatEntries = [];
    for (const p of lastFirefoxProfilesCache) {
      flatEntries.push({
        key: p.key,
        label: p.email || p.iniName,
        email: p.email || '',
        firefoxProfile: { name: p.iniName, dir: p.dir },
        cookies: p.cookies
      });
      for (const c of p.containers || []) {
        flatEntries.push({
          key: c.key,
          label: c.label,
          email: '',
          firefoxProfile: { name: p.iniName, dir: p.dir },
          cookies: c.cookies
        });
      }
    }

    const chosen = Array.isArray(selectedKeys)
      ? flatEntries.filter((item) => selectedKeys.includes(item.key))
      : flatEntries;

    if (chosen.length > 0 && store.state.accounts.length === 1 && store._isUntouchedDefaultPlaceholder(store.state.accounts[0])) {
      const placeholder = store.state.accounts[0];
      destroyAllViewsForAccount(placeholder.id);
      store.state.accounts = [];
    }

    const importedAccounts = [];
    for (const item of chosen) {
      const { account } = store.addAccount({
        label: item.label,
        email: item.email || '',
        source: 'firefox',
        firefoxProfile: item.firefoxProfile,
        activate: importedAccounts.length === 0
      });
      ensurePartitionConfigured(account);
      if (item.cookies && item.cookies.length > 0) {
        const sess = session.fromPartition(account.partition);
        await importCookiesIntoElectronSession(sess, item.cookies);
        await refreshAccountAuthStatus(account.id);
      }
      importedAccounts.push(account);
    }

    showActiveProviderAccount();
    broadcastSnapshot();
    return {
      importedCount: importedAccounts.length,
      snapshot: store.getSnapshot()
    };
  });

  ipcMain.handle('hub:update-preferences', (_e, patch) => {
    store.updatePreferences(patch);
    for (const entry of viewPool.values()) {
      const acct = store.getAccountById(entry.accountId);
      if (acct) sendAccountConfigToView(entry.view.webContents, acct);
    }
    broadcastSnapshot();
    return store.getSnapshot();
  });

  ipcMain.handle('hub:update-provider-settings', (_e, { providerId, patch }) => {
    store.updateProviderSettings(providerId, patch);
    broadcastSnapshot();
    return store.getSnapshot();
  });

  ipcMain.handle('hub:navigate-view', (_e, action) => {
    if (!activeViewKey || !viewPool.has(activeViewKey)) return;
    const { view, providerId, accountId } = viewPool.get(activeViewKey);
    const wc = view.webContents;
    if (action === 'back') {
      if (wc.navigationHistory ? wc.navigationHistory.canGoBack() : wc.canGoBack()) wc.goBack();
    } else if (action === 'forward') {
      if (wc.navigationHistory ? wc.navigationHistory.canGoForward() : wc.canGoForward()) wc.goForward();
    } else if (action === 'reload') {
      wc.reload();
    } else if (action === 'home' || action === 'new-chat') {
      wc.loadURL(getProviderUrlForAccount(providerId, store.getAccountById(accountId)));
    } else if (action === 'google-sso') {
      startBrowserSignIn({ accountId, targetProvider: providerId, mode: 'all' });
    }
  });

  ipcMain.handle('hub:set-layout-metrics', (_e, metrics) => {
    if (metrics && typeof metrics === 'object') {
      layoutMetrics = { ...layoutMetrics, ...metrics };
      applyActiveViewBounds();
    }
    return true;
  });

  ipcMain.handle('hub:window-control', (_e, action) => {
    if (!mainWindow || mainWindow.isDestroyed()) return false;
    if (action === 'toggle-fullscreen') {
      const next = !mainWindow.isFullScreen();
      mainWindow.setFullScreen(next);
      return next;
    }
    if (action === 'minimize') {
      mainWindow.minimize();
      return true;
    }
    if (action === 'close') {
      mainWindow.close();
      return true;
    }
    // 'state' (or anything else) just reports the current state
    return mainWindow.isFullScreen();
  });

  ipcMain.on('ai-view:ready', (event, { accountId, providerId }) => {
    const acct = store.getAccountById(accountId);
    if (acct) {
      sendAccountConfigToView(event.sender, acct, providerId || store.getActiveProvider());
    }
  });

  ipcMain.on('ai-view:provider-authenticated', async (_e, { accountId, providerId, email }) => {
    if (!accountId || !PROVIDER_IDS.includes(providerId)) return;
    const acct = store.getAccountById(accountId);
    if (!acct) return;

    const prevLive = liveVerifiedAuthByAccount.get(accountId) || {};
    liveVerifiedAuthByAccount.set(accountId, { ...prevLive, [providerId]: true });

    if (email && !acct.email) {
      store.updateAccount(accountId, { email });
    }
    await refreshAccountAuthStatus(accountId);
  });

  ipcMain.on('ai-view:user-turn', (_e, { accountId, providerId, text }) => {
    if (!contextEngine || !accountId || !PROVIDER_IDS.includes(providerId)) return;
    const recorded = contextEngine.recordUserTurn({ providerId, accountId, text });
    if (recorded) {
      broadcastSnapshot();
    }
  });

  ipcMain.on('ai-view:stream-progress', (_e, { accountId, providerId, partialText, toolCalls, artifacts }) => {
    if (!contextEngine || !accountId || !PROVIDER_IDS.includes(providerId)) return;
    contextEngine.updateInFlightStream({
      providerId,
      accountId,
      partialText,
      toolCalls,
      artifacts
    });
  });

  ipcMain.on('ai-view:assistant-turn', (_e, { accountId, providerId, text, toolCalls, artifacts, status, interruptReason }) => {
    if (agentController && accountId && providerId && status !== 'interrupted') {
      agentController.handleDirectChatAssistantTurn({
        providerName: (PROVIDERS[providerId] && PROVIDERS[providerId].name) || providerId,
        text: text || '',
        artifacts: artifacts || []
      });
    }
    if (!contextEngine || !accountId || !PROVIDER_IDS.includes(providerId)) return;
    const recorded = contextEngine.recordAssistantTurn({
      providerId,
      accountId,
      text,
      toolCalls,
      artifacts,
      status: status || 'complete',
      interruptReason: interruptReason || null
    });
    if (recorded) {
      broadcastSnapshot();
    }
  });

  ipcMain.on('ai-view:agent-send-ack', (_e, payload) => {
    const id = payload && payload.requestId;
    if (!id || !pendingAgentSendAcks.has(id)) return;
    const resolve = pendingAgentSendAcks.get(id);
    pendingAgentSendAcks.delete(id);
    resolve(payload);
  });

  ipcMain.on('ai-view:agent-turn-progress', (_e, payload) => {
    if (agentController && payload && payload.requestId) {
      agentController.handleWebViewAgentProgress(payload);
    }
  });

  ipcMain.on('ai-view:agent-turn-done', (_e, payload) => {
    if (!agentController || !payload) return;
    if (payload.isDirectAgent) {
      const viewKey = payload.providerId && payload.accountId ? `${payload.providerId}::${payload.accountId}` : activeViewKey;
      agentController.handleDirectAgentResponse({
        ...payload,
        viewKey,
        providerName: (PROVIDERS[payload.providerId] && PROVIDERS[payload.providerId].name) || payload.providerId || 'AI'
      });
      return;
    }
    if (payload.requestId) {
      agentController.handleWebViewAgentDone(payload);
    }
  });

  ipcMain.handle('ai-view:prepare-direct-agent-prompt', (_e, { accountId, providerId, userPrompt }) => {
    if (!agentController || !accountId || !providerId) return { armed: false, needsWrap: false };
    return agentController.prepareDirectPrompt({
      viewKey: `${providerId}::${accountId}`,
      userPrompt
    });
  });

  ipcMain.on('ai-view:direct-user-sent', (_e, { accountId, providerId, userPrompt }) => {
    if (!agentController || !accountId || !providerId) return;
    agentController.markDirectUserSent({
      viewKey: `${providerId}::${accountId}`,
      userPrompt
    });
  });

  ipcMain.on('ai-view:asset-captured', (_e, payload) => {
    if (!contextEngine || !payload || !payload.filename) return;
    contextEngine.recordAsset(payload);
    broadcastSnapshot();
  });

  // The user clicked "New chat" inside the AI page: start a clean memory, no questions asked
  ipcMain.on('ai-view:new-chat-requested', (_e, payload) => {
    if (agentController && payload && payload.providerId && payload.accountId) {
      agentController.clearSeededView(`${payload.providerId}::${payload.accountId}`);
    }
    if (contextEngine && contextEngine.state.activeMode !== 'project') {
      contextEngine.activateEphemeralSession({ resetEphemeral: true });
      broadcastSnapshot();
    }
  });

  ipcMain.handle('ai-view:compile-handoff', (_e, { accountId, providerId, userPrompt }) => {
    if (!contextEngine) return { needed: false, combinedPrompt: userPrompt, attachments: [] };
    const pid = providerId || store.getActiveProvider();
    const aid = accountId || store.getActiveAccount(pid)?.id;
    const compiled = contextEngine.compileHandoffForView({
      providerId: pid,
      accountId: aid,
      userPrompt
    });
    if (compiled && compiled.needed && pid && aid) {
      contextEngine.markViewSynced(pid, aid);
      broadcastSnapshot();
    }
    return compiled;
  });

  ipcMain.handle('hub:create-project', (_e, { name, objective = '', color = null, adoptCurrentEphemeral = false, startNewChat = false } = {}) => {
    const project = contextEngine.createProject({
      name,
      objective,
      color,
      adoptCurrentEphemeral,
      activate: true
    });
    if (startNewChat && activeViewKey && viewPool.has(activeViewKey)) {
      const { view, providerId, accountId } = viewPool.get(activeViewKey);
      view.webContents.loadURL(getProviderUrlForAccount(providerId, store.getAccountById(accountId)));
    }
    broadcastSnapshot();
    return { project, snapshot: store.getSnapshot() };
  });

  ipcMain.handle('hub:select-project', (_e, { projectId, startNewChat = false } = {}) => {
    const project = contextEngine.selectProject(projectId);
    if (startNewChat && activeViewKey && viewPool.has(activeViewKey)) {
      const { view, providerId, accountId } = viewPool.get(activeViewKey);
      view.webContents.loadURL(getProviderUrlForAccount(providerId, store.getAccountById(accountId)));
    }
    broadcastSnapshot();
    return { project, snapshot: store.getSnapshot() };
  });

  ipcMain.handle('hub:start-ephemeral-session', (_e, { resetEphemeral = false, startNewChat = true } = {}) => {
    contextEngine.activateEphemeralSession({ resetEphemeral });
    if (startNewChat && activeViewKey && viewPool.has(activeViewKey)) {
      const { view, providerId, accountId } = viewPool.get(activeViewKey);
      view.webContents.loadURL(getProviderUrlForAccount(providerId, store.getAccountById(accountId)));
    }
    broadcastSnapshot();
    return { snapshot: store.getSnapshot() };
  });

  ipcMain.handle('hub:update-project', (_e, { projectId, patch }) => {
    const updated = contextEngine.updateProject(projectId, patch);
    broadcastSnapshot();
    return { project: updated, snapshot: store.getSnapshot() };
  });

  ipcMain.handle('hub:delete-project', (_e, projectId) => {
    const deleted = contextEngine.deleteProject(projectId);
    broadcastSnapshot();
    return { deleted, snapshot: store.getSnapshot() };
  });

  ipcMain.handle('hub:remove-context-artifact', (_e, { contextId, artifactKey }) => {
    contextEngine.removeArtifact(contextId, artifactKey);
    broadcastSnapshot();
    return store.getSnapshot();
  });

  ipcMain.handle('hub:preview-context-handoff', (_e, { userPrompt = '', providerId = null, accountId = null } = {}) => {
    const pid = providerId || store.getActiveProvider();
    const aid = accountId || store.getActiveAccount(pid)?.id || '';
    return contextEngine.compileHandoffForView({
      providerId: pid,
      accountId: aid,
      userPrompt
    });
  });

  ipcMain.handle('hub:resume-interrupted-turn', () => {
    if (!contextEngine || !activeViewKey || !viewPool.has(activeViewKey)) {
      return { ok: false, snapshot: store.getSnapshot() };
    }
    const { view, providerId, accountId } = viewPool.get(activeViewKey);
    const compiled = contextEngine.compileHandoffForView({
      providerId,
      accountId,
      resumeInterrupted: true
    });
    if (compiled && compiled.combinedPrompt) {
      contextEngine.markViewSynced(providerId, accountId);
      contextEngine.clearInterruptedBanner();
      broadcastSnapshot();
      view.webContents.send('ai-view:inject-and-send', {
        combinedPrompt: compiled.combinedPrompt,
        attachments: compiled.attachments || [],
        badgeLabel: 'AI Hub: resuming interrupted turn with context'
      });
      return { ok: true, stats: compiled.stats, snapshot: store.getSnapshot() };
    }
    return { ok: false, snapshot: store.getSnapshot() };
  });

  ipcMain.handle('hub:dismiss-interrupted-turn', () => {
    if (contextEngine) {
      contextEngine.clearInterruptedBanner();
      broadcastSnapshot();
    }
    return store.getSnapshot();
  });

  ipcMain.handle('hub:export-project-bundle', (_e, contextId) => {
    if (!contextEngine) return null;
    const ctx = contextId === 'ephemeral_active'
      ? contextEngine.state.ephemeralSession
      : (contextEngine.getProjectById(contextId) || contextEngine.getActiveContext());
    if (!ctx) return null;
    const compiledPreview = contextEngine.compileHandoffForView({
      providerId: 'export',
      accountId: 'preview',
      userPrompt: ''
    });
    return {
      name: ctx.name,
      markdownBrief: compiledPreview.handoffText || '',
      rawContext: ctx
    };
  });

  ipcMain.on('ai-view:detected-email', (_e, { accountId, email }) => {
    if (!accountId || !email) return;
    const acct = store.getAccountById(accountId);
    if (!acct) return;
    if (acct.email !== email) {
      store.updateAccount(accountId, { email });
      broadcastSnapshot();
    }
  });

  ipcMain.on('ai-view:remote-usage', (_e, { accountId, providerId, percent, label }) => {
    if (!accountId || !PROVIDER_IDS.includes(providerId)) return;
    store.updateRemoteUsage(accountId, providerId, { percent, label });
    broadcastSnapshot();
  });

  ipcMain.on('ai-view:limit-detected', (_e, payload) => {
    handleDetectedRateLimit(payload);
  });

  ipcMain.on('ai-view:sso-gate-detected', (_e, { accountId, providerId, reason }) => {
    if (!ssoBatchRunner.active) return;
    const curStep = ssoBatchRunner.steps[ssoBatchRunner.index];
    if (curStep && curStep.accountId === accountId && curStep.providerId === providerId) {
      ssoBatchRunner.pausedReason = reason || 'Complete the verification step on screen to continue';
      broadcastSsoBatchState();
    }
  });

  // Synthesize a trusted mouse click inside the active WebContentsView or child OAuth popup
  // so Chromium grants transient user activation for OAuth `window.open()` popups.
  ipcMain.handle(
    'ai-view:trusted-click',
    async (event, { x, y, canHitPoint = false, isRetry = false, previousClickAt = 0 } = {}) => {
      const wc = event.sender;
      if (!wc || wc.isDestroyed()) return { sent: false };

      let matchedKey = null;
      let matchedEntry = null;
      for (const [k, entry] of viewPool.entries()) {
        if (entry.view && entry.view.webContents === wc) {
          matchedKey = k;
          matchedEntry = entry;
          break;
        }
      }

      if (matchedEntry) {
        if (
          matchedKey !== activeViewKey ||
          layoutMetrics.overlayOpen ||
          layoutMetrics.width <= 10 ||
          layoutMetrics.height <= 10
        ) {
          return { sent: false, skippedHidden: true };
        }
        const ps = matchedEntry.popupState;
        if (ps) {
          if (ps.openPopups.size > 0) {
            return { sent: false, popupAlreadyOpen: true };
          }
          if (isRetry && previousClickAt > 0 && ps.lastPopupCreatedAt >= previousClickAt) {
            return { sent: false, popupAlreadyHandled: true };
          }
        }
      } else {
        const hostWin = BrowserWindow.fromWebContents(wc);
        if (!hostWin || hostWin.isDestroyed() || !hostWin.isVisible()) {
          return { sent: false, skippedHidden: true };
        }
      }

      if (!canHitPoint || !Number.isFinite(x) || !Number.isFinite(y)) {
        return { sent: false, useFallbackGesture: true };
      }

      const px = Math.max(1, Math.round(x));
      const py = Math.max(1, Math.round(y));
      try {
        wc.focus();
        wc.sendInputEvent({ type: 'mouseMove', x: px, y: py });
        wc.sendInputEvent({ type: 'mouseDown', x: px, y: py, button: 'left', clickCount: 1 });
        wc.sendInputEvent({ type: 'mouseUp', x: px, y: py, button: 'left', clickCount: 1 });
        await new Promise((resolve) => setTimeout(resolve, 45));
        const popupOpened = Boolean(
          matchedEntry && matchedEntry.popupState && matchedEntry.popupState.openPopups.size > 0
        );
        return { sent: true, popupOpened };
      } catch (_) {
        return { sent: false, useFallbackGesture: true };
      }
    }
  );

  ipcMain.handle('hub:start-sso-batch', async () => {
    // First, if default-release Firefox profile has Google cookies, seed any un-synced accounts automatically
    const defaultProf = findDefaultReleaseFirefoxProfile();
    if (defaultProf && defaultProf.dir) {
      try {
        const { cookies } = await extractProfileCookiesAndEmail(defaultProf.dir);
        const ffAuth = hasAuthenticatedProviderCookies(cookies);
        if (ffAuth.google && cookies.length > 0) {
          const googleOnlyCookies = cookies.filter((c) => String(c.host || '').toLowerCase().endsWith('google.com'));
          for (const acct of store.getAccounts()) {
            if (!acct.authStatus.google && googleOnlyCookies.length > 0) {
              ensurePartitionConfigured(acct);
              const sess = session.fromPartition(acct.partition);
              await importCookiesIntoElectronSession(sess, googleOnlyCookies);
              await refreshAccountAuthStatus(acct.id);
            }
          }
        }
      } catch (_) {}
    }

    const steps = [];
    for (const acct of store.getAccounts()) {
      if (!acct.authStatus || !acct.authStatus.google) continue;
      for (const pid of ['claude', 'gpt']) {
        if (acct.enabledProviders && acct.enabledProviders[pid] === false) continue;
        if (!acct.authStatus[pid]) {
          steps.push({ accountId: acct.id, providerId: pid });
        }
      }
    }

    if (steps.length === 0) {
      const anyGoogle = store.getAccounts().some((a) => a.authStatus && a.authStatus.google);
      sendToast(
        anyGoogle
          ? 'All Google-synced accounts are already signed into Claude and ChatGPT'
          : 'Sign into Google in Firefox first so accounts have Google SSO cookies',
        anyGoogle ? 'success' : 'warning'
      );
      return { started: false, totalSteps: 0, snapshot: store.getSnapshot() };
    }

    ssoBatchRunner = {
      active: true,
      steps,
      index: 0,
      pausedReason: null,
      stepTimer: null
    };
    runCurrentSsoBatchStep();
    return { started: true, totalSteps: steps.length, snapshot: store.getSnapshot() };
  });

  ipcMain.handle('hub:skip-sso-batch-step', () => {
    if (!ssoBatchRunner.active) return { active: false };
    ssoBatchRunner.index++;
    runCurrentSsoBatchStep();
    return { active: ssoBatchRunner.active };
  });

  ipcMain.handle('hub:stop-sso-batch', () => {
    stopSsoBatchRunner('Stopped SSO auto-connect queue');
    return { active: false };
  });

  /* ---------- Agent (Beta) Workspace IPC ---------- */

  ipcMain.handle('agent:get-state', () => {
    return agentController ? agentController.getState() : null;
  });

  ipcMain.handle('agent:pick-directory', async () => {
    if (!mainWindow || mainWindow.isDestroyed() || !agentController) return { canceled: true };
    const prevOverlay = layoutMetrics.overlayOpen;
    layoutMetrics.overlayOpen = true;
    applyActiveViewBounds();
    try {
      const result = await dialog.showOpenDialog(mainWindow, {
        title: 'Select project folder',
        defaultPath: agentController.config.workspaceDir || undefined,
        properties: ['openDirectory']
      });
      if (result.canceled || !result.filePaths || result.filePaths.length === 0) {
        return { canceled: true, state: agentController.getState() };
      }
      const picked = agentController.selectDirectory(result.filePaths[0]);
      return { canceled: false, ...picked };
    } finally {
      layoutMetrics.overlayOpen = prevOverlay;
      applyActiveViewBounds();
    }
  });

  ipcMain.handle('agent:select-directory', (_e, dirPath) => {
    return agentController ? agentController.selectDirectory(dirPath) : { ok: false };
  });

  ipcMain.handle('agent:remove-recent-dir', (_e, dirPath) => {
    return agentController ? agentController.removeRecentDirectory(dirPath) : null;
  });

  ipcMain.handle('agent:refresh-workspace', () => {
    return agentController ? agentController.refreshWorkspace() : null;
  });

  ipcMain.handle('agent:open-in-explorer', async (_e, targetPath) => {
    if (!agentController) return false;
    const dir = targetPath || agentController.config.workspaceDir;
    if (!dir || !fs.existsSync(dir)) return false;
    await shell.openPath(dir);
    return true;
  });

  ipcMain.handle('agent:update-config', (_e, patch) => {
    return agentController ? agentController.updateConfig(patch) : null;
  });

  ipcMain.handle('agent:list-models', async (_e, override) => {
    if (!agentController) return { ok: false, error: 'Agent not initialized.' };
    try {
      return await agentController.listApiModels(override);
    } catch (err) {
      return { ok: false, error: err.message || 'Could not fetch models.' };
    }
  });

  ipcMain.handle('agent:send', (_e, text) => {
    return agentController ? agentController.sendPrompt(text) : { ok: false, error: 'Agent not initialized.' };
  });

  ipcMain.handle('agent:respond-plan', (_e, { planId, approved }) => {
    return agentController ? agentController.respondToPlan(planId, approved) : { ok: false };
  });

  ipcMain.handle('agent:respond-command', (_e, { cmdId, approved }) => {
    return agentController ? agentController.respondToCommand(cmdId, approved) : { ok: false };
  });

  ipcMain.handle('agent:apply-direct-draft', () => {
    return agentController ? agentController.openDirectDraftForApproval() : { ok: false };
  });

  ipcMain.handle('agent:dismiss-direct-draft', () => {
    return agentController ? agentController.dismissDirectDraft() : null;
  });

  ipcMain.handle('agent:dismiss-activity-cards', () => {
    return agentController ? agentController.dismissActivityCards() : null;
  });

  ipcMain.handle('agent:fresh-chat', () => {
    return agentController ? agentController.startFreshChat() : { ok: false };
  });

  ipcMain.handle('agent:stop', () => {
    return agentController ? agentController.stopRun() : null;
  });

  ipcMain.handle('agent:reset', () => {
    return agentController ? agentController.resetChat() : null;
  });

  ipcMain.handle('agent:undo', (_e, txId) => {
    return agentController ? agentController.undoTransaction(txId) : { ok: false };
  });
}

function createMainWindow() {
  mainWindow = new BrowserWindow({
    title: 'AI Account Hub',
    width: 1440,
    height: 900,
    minWidth: 900,
    minHeight: 600,
    fullscreen: !IS_TEST_SMOKE,
    autoHideMenuBar: true,
    backgroundColor: '#111113',
    icon: path.join(__dirname, '..', 'icon.png'),
    webPreferences: {
      preload: path.join(__dirname, 'preload-shell.js'),
      contextIsolation: true,
      nodeIntegration: false,
      sandbox: false
    }
  });

  mainWindow.setMenuBarVisibility(false);
  attachShortcutHandler(mainWindow.webContents);

  mainWindow.loadFile(path.join(__dirname, 'ui', 'index.html'));

  mainWindow.webContents.on('did-finish-load', async () => {
    broadcastSnapshot();
    showActiveProviderAccount();

    for (const acct of store.getAccounts()) {
      await refreshAccountAuthStatus(acct.id);
    }
    // Clean up any old "out of messages" timers on accounts that were never signed in
    if (store.clearCooldownsForSignedOutAccounts()) {
      broadcastSnapshot();
    }
  });

  // Keep the full-screen button in step with the real window (F11, Esc, sign-in all change it).
  // Windows doesn't always fire the full-screen events, but the window always resizes.
  let lastSentFullscreen = null;
  const sendWindowState = () => {
    if (!mainWindow || mainWindow.isDestroyed()) return;
    const fullscreen = mainWindow.isFullScreen();
    if (fullscreen === lastSentFullscreen) return;
    lastSentFullscreen = fullscreen;
    mainWindow.webContents.send('hub:window-state', { fullscreen });
  };

  mainWindow.on('focus', () => {
    setImmediate(() => {
      ensureActiveSurfaceFocused();
    });
  });
  mainWindow.on('resize', () => {
    applyActiveViewBounds();
    sendWindowState();
  });
  mainWindow.on('enter-full-screen', () => {
    sendWindowState();
    setImmediate(() => {
      ensureActiveSurfaceFocused();
    });
  });
  mainWindow.on('leave-full-screen', () => {
    sendWindowState();
    setImmediate(() => {
      ensureActiveSurfaceFocused();
    });
  });
  mainWindow.webContents.on('did-finish-load', () => {
    lastSentFullscreen = null;
    sendWindowState();
  });
}

function pickReadyAccountForProvider(providerId) {
  if (!store || !PROVIDER_IDS.includes(providerId)) return null;
  const now = Date.now();
  const active = store.getActiveAccount(providerId);
  if (active && isSignedIn(active, providerId)) {
    const st = store.computeProviderStatus(active, providerId, now);
    if (st.status !== 'cooldown') return active;
  }
  const found = store.findNextAvailableAccount(providerId, { currentAccountId: active ? active.id : null, now });
  if (found && found.account && isSignedIn(found.account, providerId)) {
    const st = store.computeProviderStatus(found.account, providerId, now);
    if (st.status !== 'cooldown') return found.account;
  }
  return null;
}

function initAgentController() {
  agentController = new AgentController({
    dataDir: DATA_DIR,
    safeStorage,
    trashItem: (p) => shell.trashItem(p),
    getRoster: () => {
      if (!store) return {};
      const snap = store.getSnapshot();
      const out = {};
      for (const pid of PROVIDER_IDS) {
        const s = snap.providerSummaries[pid];
        if (!s) continue;
        out[pid] = {
          id: pid,
          name: s.name,
          readyCount: s.readyCount || 0,
          restingCount: s.restingCount || 0,
          signedInCount: s.signedInCount || 0
        };
      }
      return out;
    },
    getActiveWebViewLabel: () => {
      if (!store) return 'Active Web AI';
      const pid = store.getActiveProvider();
      const acct = store.getActiveAccount(pid);
      const provName = PROVIDERS[pid] ? PROVIDERS[pid].name : 'AI';
      return acct ? `${provName} (${acct.label})` : provName;
    },
    selectProviderAccountForAgent: ({ providerId = null, accountId = null, ensureReady = false, startNewChat = false, getCurrentOnly = false } = {}) => {
      if (!store) return null;
      const curPid = store.getActiveProvider();
      const curAcct = store.getActiveAccount(curPid);
      if (getCurrentOnly) {
        return { providerId: curPid, accountId: curAcct ? curAcct.id : null };
      }

      const targetPid = providerId && PROVIDER_IDS.includes(providerId) ? providerId : curPid;
      let targetAcct = accountId ? store.getAccountById(accountId) : null;
      if (!targetAcct && ensureReady) {
        targetAcct = pickReadyAccountForProvider(targetPid);
      }
      if (!targetAcct) targetAcct = store.getActiveAccount(targetPid);
      if (!targetAcct) return { switched: false };

      const changed = targetPid !== curPid || !curAcct || targetAcct.id !== curAcct.id;
      store.setActiveProvider(targetPid);
      store.setActiveAccount(targetAcct.id, targetPid);
      const initialUrl = startNewChat ? getProviderUrlForAccount(targetPid, targetAcct) : null;
      showActiveProviderAccount({ initialUrl });
      broadcastSnapshot();
      return {
        switched: changed || startNewChat,
        providerId: targetPid,
        accountId: targetAcct.id,
        accountLabel: targetAcct.label
      };
    },
    sendTurnToWebView: async ({ requestId, providerId = null, startNewChat = false, expectImage = false, attachments = [], buildPrompt }) => {
      const pid = providerId && PROVIDER_IDS.includes(providerId) ? providerId : store.getActiveProvider();
      const acct = pickReadyAccountForProvider(pid) || store.getActiveAccount(pid);
      if (!acct) return { ok: false, error: 'No account available.' };
      if (!isSignedIn(acct, pid)) {
        return { ok: false, error: `${acct.label} is not signed in to ${PROVIDERS[pid].name}. Sign in first, or switch to API mode.` };
      }

      const curPid = store.getActiveProvider();
      const curAcct = store.getActiveAccount(curPid);
      const needsSwitch = pid !== curPid || !curAcct || curAcct.id !== acct.id;

      if (needsSwitch || startNewChat) {
        store.setActiveProvider(pid);
        store.setActiveAccount(acct.id, pid);
        showActiveProviderAccount({
          initialUrl: startNewChat ? getProviderUrlForAccount(pid, acct) : null
        });
        broadcastSnapshot();
      }

      const entry = getOrCreateView(pid, acct);
      const viewKey = `${pid}::${acct.id}`;

      // Wait briefly if view just started loading or navigating to /new
      if (startNewChat || entry.view.webContents.isLoading()) {
        await new Promise((resolve) => {
          let done = false;
          const finish = () => {
            if (done) return;
            done = true;
            clearTimeout(t);
            resolve();
          };
          const t = setTimeout(finish, 5000);
          entry.view.webContents.once('did-stop-loading', () => setTimeout(finish, 600));
        });
      }

      const prompt = buildPrompt(viewKey);

      return new Promise((resolve) => {
        const timer = setTimeout(() => {
          pendingAgentSendAcks.delete(requestId);
          resolve({ ok: false, error: `${PROVIDERS[pid].name} did not respond to prompt injection. Check the AI tab on the left.` });
        }, 9000);
        pendingAgentSendAcks.set(requestId, (ack) => {
          clearTimeout(timer);
          resolve({
            ok: Boolean(ack.ok),
            error: ack.error || null,
            viewKey,
            partition: acct.partition,
            providerId: pid,
            providerName: PROVIDERS[pid].name,
            accountLabel: acct.label
          });
        });
        entry.view.webContents.send('ai-view:agent-send', {
          requestId,
          prompt,
          attachments,
          expectImage,
          badgeLabel: expectImage ? `AI Hub Agent: generating image in ${PROVIDERS[pid].name}` : `AI Hub Agent: step in ${PROVIDERS[pid].name}`
        });
      });
    },
    onDirectConfigChanged: () => {
      syncAllDirectAgentConfigs();
    },
    startFreshActiveChat: async () => {
      if (contextEngine && contextEngine.state.activeMode !== 'project') {
        contextEngine.activateEphemeralSession({ resetEphemeral: true });
      }
      if (activeViewKey && viewPool.has(activeViewKey)) {
        const { view, providerId, accountId } = viewPool.get(activeViewKey);
        const acct = store.getAccountById(accountId);
        if (view && !view.webContents.isDestroyed() && acct) {
          view.webContents.loadURL(getProviderUrlForAccount(providerId, acct));
        }
      }
      broadcastSnapshot();
    },
    injectDirectFollowUp: async ({ viewKey = null, providerId = null, accountId = null, prompt, attachments = [], badgeLabel = 'AI Hub Agent: continuing' }) => {
      let targetEntry = viewKey && viewPool.has(viewKey) ? viewPool.get(viewKey) : null;
      if (!targetEntry && providerId && accountId) {
        const key = `${providerId}::${accountId}`;
        if (viewPool.has(key)) targetEntry = viewPool.get(key);
      }
      if (!targetEntry && activeViewKey && viewPool.has(activeViewKey)) {
        targetEntry = viewPool.get(activeViewKey);
      }
      if (!targetEntry || !targetEntry.view || targetEntry.view.webContents.isDestroyed()) {
        return { ok: false, error: 'Active AI chat tab is unavailable.' };
      }
      const targetPid = targetEntry.providerId;
      const targetKey = `${targetEntry.providerId}::${targetEntry.accountId}`;
      const requestId = `agdir_${Date.now()}_${Math.random().toString(36).slice(2, 7)}`;

      return new Promise((resolve) => {
        const timer = setTimeout(() => {
          pendingAgentSendAcks.delete(requestId);
          resolve({ ok: false, error: 'Timed out returning tool result to AI chat.' });
        }, 9000);
        pendingAgentSendAcks.set(requestId, (ack) => {
          clearTimeout(timer);
          resolve({
            ok: Boolean(ack.ok),
            error: ack.error || null,
            viewKey: targetKey,
            providerId: targetPid,
            providerName: (PROVIDERS[targetPid] && PROVIDERS[targetPid].name) || targetPid
          });
        });
        targetEntry.view.webContents.send('ai-view:agent-send', {
          requestId,
          prompt,
          attachments,
          isDirectAgent: true,
          expectImage: false,
          badgeLabel
        });
      });
    },
    cancelWebViewWatchers: () => {
      for (const entry of viewPool.values()) {
        if (entry.view && !entry.view.webContents.isDestroyed()) {
          entry.view.webContents.send('ai-view:agent-cancel');
        }
      }
    },
    downloadImageFromPartition: async (partition, url) => {
      if (!partition || !url || !/^https?:\/\//i.test(url)) return null;
      try {
        const sess = session.fromPartition(partition);
        const res = await sess.fetch(url);
        if (!res.ok) return null;
        const mimeType = String(res.headers.get('content-type') || 'image/png').split(';')[0].trim();
        const arrBuf = await res.arrayBuffer();
        return { buffer: Buffer.from(arrBuf), mimeType };
      } catch (_) {
        return null;
      }
    },
    rotateActiveWebViewOnLimit: async (reason) => {
      const curPid = store.getActiveProvider();
      const res = performSmartSwitch({ markCurrentLimitHit: true, reason });
      const sameProviderSwitched = Boolean(
        res && res.account && res.tier !== 'already_on_only_available' && res.tier !== 'all_cooldown' && res.tier !== 'not_signed_in'
      );
      if (sameProviderSwitched) {
        await new Promise((r) => setTimeout(r, 900));
        return { switched: true, providerId: curPid };
      }
      // All accounts on this provider are resting: try failing over to another ready provider!
      for (const fallbackPid of ['claude', 'gpt', 'gemini']) {
        if (fallbackPid === curPid) continue;
        const readyAcct = pickReadyAccountForProvider(fallbackPid);
        if (readyAcct) {
          store.setActiveProvider(fallbackPid);
          store.setActiveAccount(readyAcct.id, fallbackPid);
          showActiveProviderAccount();
          broadcastSnapshot();
          sendToast(`All ${PROVIDERS[curPid].name} accounts are resting — continuing Agent on ${PROVIDERS[fallbackPid].name} (${readyAcct.label})`, 'info');
          await new Promise((r) => setTimeout(r, 900));
          return { switched: true, providerId: fallbackPid };
        }
      }
      return { switched: false };
    },
    onStateChange: (state) => {
      broadcast('agent:state', state);
    },
    onAssistantDelta: (delta) => {
      broadcast('agent:delta', delta);
    }
  });
}

app.whenReady().then(() => {
  contextEngine = new ContextEngine(path.join(DATA_DIR, 'context'));
  store = new AccountStore(path.join(DATA_DIR, 'state.json'), contextEngine);
  initBrowserAuthManager();
  initAgentController();
  registerIpcHandlers();
  createMainWindow();

  const ticker = setInterval(() => {
    broadcastSnapshot();
  }, 30_000);
  ticker.unref();

  app.on('activate', () => {
    if (BrowserWindow.getAllWindows().length === 0) {
      createMainWindow();
    }
  });
});

app.on('before-quit', () => {
  if (agentController && agentController.busy) {
    agentController.stopRun();
  }
  if (browserAuth && browserAuth.isRunning()) {
    browserAuth.finishActiveSignIn({ closeBrowser: true });
  }
});

app.on('window-all-closed', () => {
  app.quit();
});
