'use strict';

const {
  app,
  BrowserWindow,
  WebContentsView,
  ipcMain,
  session,
  shell
} = require('electron');
const fs = require('fs');
const path = require('path');

const {
  PROVIDERS,
  PROVIDER_IDS,
  AccountStore
} = require('./store');
const {
  listFirefoxProfiles,
  importCookiesIntoElectronSession,
  isGptAuthCookieName
} = require('./firefox-importer');
const {
  BrowserAuthManager
} = require('./browser-auth');
const {
  ContextEngine
} = require('./context-engine');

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
let mainWindow = null;
let browserAuth = null;
let restoreFullscreenAfterAuth = false;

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

/**
 * Google blocks interactive password/OAuth sign-in inside embedded browser frameworks
 * ("This browser or app may not be secure"). Intercept accounts.google.com navigation
 * and hand off to Firefox, then sync cookies back.
 */
function isGoogleInteractiveAuthUrl(rawUrl) {
  if (!rawUrl) return false;
  try {
    const u = new URL(rawUrl);
    if (u.hostname.toLowerCase() !== 'accounts.google.com') return false;
    const p = u.pathname.toLowerCase();
    // Ignore silent background cookie-rotation iframes
    if (p.includes('rotatecookies') || p.includes('checkconnection') || p.includes('listaccounts')) {
      return false;
    }
    return true;
  } catch (_) {
    return false;
  }
}

function isOAuthOrAppPopupUrl(rawUrl) {
  if (!rawUrl || rawUrl === 'about:blank') return true;
  try {
    const u = new URL(rawUrl);
    const h = u.hostname.toLowerCase();
    const allowedDomains = [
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

    const prev = acct.authStatus || {};
    const next = {
      google,
      gemini: google,
      claude,
      gpt
    };

    const changed =
      prev.google !== next.google ||
      prev.gemini !== next.gemini ||
      prev.claude !== next.claude ||
      prev.gpt !== next.gpt;

    if (changed) {
      store.updateAccount(accountId, { authStatus: next });
      broadcast('hub:auth-changed', {
        accountId,
        previous: prev,
        current: next
      });
      broadcastSnapshot();
    }
    return { prev, next, changed };
  } catch (err) {
    console.warn('Auth check error:', err.message);
    return { prev: acct.authStatus, next: acct.authStatus, changed: false };
  }
}

async function startBrowserSignIn({ accountId, targetProvider = null, mode = 'all', customFirefoxProfile = undefined }) {
  const pid = targetProvider || store.getActiveProvider();
  const acct = store.getAccountById(accountId) || store.getActiveAccount(pid);
  if (!acct || !browserAuth) return null;

  // Check if user has Firefox profiles so they can choose which profile to use
  if (customFirefoxProfile === undefined && !acct.firefoxProfile) {
    lastFirefoxProfilesCache = await listFirefoxProfiles();
    if (lastFirefoxProfilesCache.length > 0) {
      broadcast('hub:prompt-firefox-profile', {
        accountId: acct.id,
        accountLabel: acct.label,
        targetProvider: pid,
        mode
      });
      return null;
    }
  }

  const chosenProfile = customFirefoxProfile === undefined ? acct.firefoxProfile : customFirefoxProfile;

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
      customFirefoxProfile: chosenProfile
    });
    const profLabel = chosenProfile && chosenProfile.name ? `Firefox (${chosenProfile.name})` : 'isolated Firefox window';
    const modeDesc = mode === 'all'
      ? `Opened ${profLabel}. Sessions sync automatically.`
      : `Completing ${PROVIDERS[pid].name} sign-in in ${profLabel}`;
    sendToast(modeDesc, 'info');
    return status;
  } catch (err) {
    sendToast(`Could not launch Firefox sign-in: ${err.message}`, 'warning');
    return null;
  }
}

function reloadAuthenticatedViewsForAccount(accountId, { newlyAuthedProviders = [], forceActive = false } = {}) {
  for (const entry of viewPool.values()) {
    if (entry.accountId !== accountId) continue;
    const shouldReload =
      newlyAuthedProviders.includes(entry.providerId) ||
      (forceActive && activeViewKey === `${entry.providerId}::${entry.accountId}`);
    if (shouldReload && !entry.view.webContents.isDestroyed()) {
      entry.view.webContents.loadURL(PROVIDERS[entry.providerId].url);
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
    if (input.type !== 'keyDown') return;

    if (input.key === 'F11') {
      event.preventDefault();
      if (mainWindow && !mainWindow.isDestroyed()) {
        mainWindow.setFullScreen(!mainWindow.isFullScreen());
      }
      return;
    }

    if (input.alt && !input.control && !input.meta) {
      const k = input.key.toLowerCase();
      if (k === 'n') {
        event.preventDefault();
        performSmartSwitch({ markCurrentLimitHit: false });
      } else if (k === 'l') {
        event.preventDefault();
        performSmartSwitch({ markCurrentLimitHit: true, reason: 'Marked via Alt+L shortcut' });
      } else if (k === '1') {
        event.preventDefault();
        switchProviderAndShow('claude');
      } else if (k === '2') {
        event.preventDefault();
        switchProviderAndShow('gpt');
      } else if (k === '3') {
        event.preventDefault();
        switchProviderAndShow('gemini');
      } else if (k === 'b') {
        event.preventDefault();
        const nextCollapsed = !store.state.preferences.sidebarCollapsed;
        store.updatePreferences({ sidebarCollapsed: nextCollapsed });
        broadcastSnapshot();
      }
    }
  });
}

function sendAccountConfigToView(webContents, account, providerId = null) {
  if (!webContents || webContents.isDestroyed()) return;
  webContents.send('ai-view:config', {
    accountId: account.id,
    email: account.email || '',
    autoFillLoginEmail: Boolean(store.state.preferences.autoFillLoginEmail)
  });
  if (providerId) {
    syncViewContextMeta(webContents, providerId, account.id);
  }
}

function getOrCreateView(providerId, account, initialUrl = null) {
  const key = `${providerId}::${account.id}`;
  if (viewPool.has(key)) {
    const entry = viewPool.get(key);
    entry.lastTouched = Date.now();
    if (initialUrl) {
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

  const view = new WebContentsView({
    webPreferences: {
      partition: account.partition,
      preload: path.join(__dirname, 'preload-ai.js'),
      contextIsolation: true,
      nodeIntegration: false,
      sandbox: false,
      spellcheck: true,
      additionalArguments: [
        `--ai-hub-account-id=${account.id}`,
        `--ai-hub-provider-id=${providerId}`
      ]
    }
  });

  view.webContents.setUserAgent(cleanUserAgent);
  attachShortcutHandler(view.webContents);

  // Intercept main-frame navigations/redirects to accounts.google.com and hand off to Firefox
  const interceptGoogleAuth = (event, url) => {
    if (isGoogleInteractiveAuthUrl(url)) {
      event.preventDefault();
      startBrowserSignIn({
        accountId: account.id,
        targetProvider: providerId,
        mode: 'single'
      });
    }
  };
  view.webContents.on('will-navigate', interceptGoogleAuth);
  view.webContents.on('will-redirect', interceptGoogleAuth);

  // Intercept Google OAuth popups ("Continue with Google" on Claude / ChatGPT)
  view.webContents.setWindowOpenHandler(({ url }) => {
    if (isGoogleInteractiveAuthUrl(url)) {
      startBrowserSignIn({
        accountId: account.id,
        targetProvider: providerId,
        mode: 'single'
      });
      return { action: 'deny' };
    }

    if (isOAuthOrAppPopupUrl(url)) {
      return {
        action: 'allow',
        overrideBrowserWindowOptions: {
          width: 540,
          height: 700,
          parent: mainWindow,
          modal: false,
          autoHideMenuBar: true,
          title: `Sign in: ${account.label}`,
          webPreferences: {
            partition: account.partition,
            preload: path.join(__dirname, 'preload-ai.js'),
            contextIsolation: true,
            nodeIntegration: false,
            sandbox: false,
            additionalArguments: [
              `--ai-hub-account-id=${account.id}`,
              `--ai-hub-provider-id=${providerId}`
            ]
          }
        }
      };
    }

    if (url && /^https?:\/\//i.test(url)) {
      shell.openExternal(url);
    }
    return { action: 'deny' };
  });

  // Also watch child popups (e.g. about:blank popup that subsequently redirects to accounts.google.com!)
  view.webContents.on('did-create-window', (popupWin) => {
    popupWin.webContents.setUserAgent(cleanUserAgent);
    const interceptPopupGoogle = (event, url) => {
      if (isGoogleInteractiveAuthUrl(url)) {
        event.preventDefault();
        if (!popupWin.isDestroyed()) popupWin.close();
        startBrowserSignIn({
          accountId: account.id,
          targetProvider: providerId,
          mode: 'single'
        });
      }
    };
    popupWin.webContents.on('will-navigate', interceptPopupGoogle);
    popupWin.webContents.on('will-redirect', interceptPopupGoogle);
    popupWin.webContents.on('did-finish-load', () => {
      sendAccountConfigToView(popupWin.webContents, account);
      refreshAccountAuthStatus(account.id);
    });
    popupWin.on('closed', () => {
      refreshAccountAuthStatus(account.id);
    });
  });

  view.webContents.on('did-start-loading', () => {
    if (activeViewKey === key) {
      broadcast('hub:view-loading', { loading: true, url: view.webContents.getURL() });
    }
  });

  view.webContents.on('did-stop-loading', () => {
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

  const targetUrl = initialUrl || PROVIDERS[providerId].url;
  view.webContents.loadURL(targetUrl);

  const entry = {
    view,
    providerId,
    accountId: account.id,
    lastTouched: Date.now()
  };
  viewPool.set(key, entry);
  return entry;
}

function destroyViewByKey(key) {
  const entry = viewPool.get(key);
  if (!entry) return;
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
}

function destroyAllViewsForAccount(accountId) {
  for (const [key, entry] of [...viewPool.entries()]) {
    if (entry.accountId === accountId) {
      destroyViewByKey(key);
    }
  }
}

function applyActiveViewBounds() {
  if (!activeViewKey || !viewPool.has(activeViewKey)) return;
  const { view } = viewPool.get(activeViewKey);
  if (layoutMetrics.overlayOpen || layoutMetrics.width <= 10 || layoutMetrics.height <= 10) {
    view.setVisible(false);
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
  if (activeViewKey && activeViewKey !== nextKey && viewPool.has(activeViewKey)) {
    viewPool.get(activeViewKey).view.setVisible(false);
  }

  const entry = getOrCreateView(providerId, account, initialUrl);
  activeViewKey = nextKey;
  applyActiveViewBounds();

  broadcast('hub:view-loading', {
    loading: entry.view.webContents.isLoading(),
    url: entry.view.webContents.getURL() || initialUrl || PROVIDERS[providerId].url
  });
}

function switchProviderAndShow(providerId) {
  if (!store.setActiveProvider(providerId)) return;
  showActiveProviderAccount();
  broadcastSnapshot();
}

function performSmartSwitch({ providerId = null, markCurrentLimitHit = false, resetText = null, reason = 'Limit reached' } = {}) {
  const pid = providerId || store.getActiveProvider();
  const prevAccount = store.getActiveAccount(pid);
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
    const tierNote = result.tier === 'fresh'
      ? 'unused in current window'
      : `least used (${result.info.windowCount} msgs in window)`;
    sendToast(`Switched ${PROVIDERS[pid].name} to ${result.account.label} (${tierNote})`, 'success');
  } else if (result.tier === 'already_on_only_available') {
    broadcastSnapshot();
    sendToast(`${result.account.label} is currently your only available ${PROVIDERS[pid].name} account`, 'warning');
  } else if (result.tier === 'all_cooldown') {
    broadcastSnapshot();
    const mins = Math.max(1, Math.ceil((result.resetsInMs || 0) / 60000));
    const who = result.soonestAccount ? result.soonestAccount.label : 'Next account';
    sendToast(`All ${PROVIDERS[pid].name} accounts on cooldown. ${who} resets first in ~${mins}m`, 'warning');
  }

  return {
    ...result,
    snapshot: store.getSnapshot()
  };
}

function handleDetectedRateLimit({ accountId, providerId, bannerText }) {
  const acct = store.getAccountById(accountId);
  if (!acct || !PROVIDER_IDS.includes(providerId)) return;

  if (contextEngine) {
    contextEngine.markInFlightInterrupted({
      accountId,
      providerId,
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
    if (aid) {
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

  ipcMain.handle('hub:add-account', async (_e, { label, email, source = 'manual', openGoogleSso = false } = {}) => {
    const { account, created } = store.addAccount({ label, email, source, activate: true });
    showActiveProviderAccount();
    broadcastSnapshot();
    if (openGoogleSso) {
      await startBrowserSignIn({
        accountId: account.id,
        targetProvider: store.getActiveProvider(),
        mode: 'all'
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
    const pid = store.getActiveProvider();
    const targetId = accountId || store.getActiveAccount(pid)?.id;
    if (targetId) {
      store.setActiveAccount(targetId, pid);
      showActiveProviderAccount();
      broadcastSnapshot();
      await startBrowserSignIn({
        accountId: targetId,
        targetProvider: pid,
        mode
      });
    }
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
      wc.loadURL(PROVIDERS[providerId].url);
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
    return mainWindow.isFullScreen();
  });

  ipcMain.on('ai-view:ready', (event, { accountId, providerId }) => {
    const acct = store.getAccountById(accountId);
    if (acct) {
      sendAccountConfigToView(event.sender, acct, providerId || store.getActiveProvider());
    }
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

  ipcMain.on('ai-view:asset-captured', (_e, payload) => {
    if (!contextEngine || !payload || !payload.filename) return;
    contextEngine.recordAsset(payload);
    broadcastSnapshot();
  });

  ipcMain.on('ai-view:new-chat-requested', (_e, payload) => {
    broadcast('hub:open-new-chat-modal', {
      source: 'in-page',
      ...(payload || {})
    });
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
      const { view, providerId } = viewPool.get(activeViewKey);
      view.webContents.loadURL(PROVIDERS[providerId].url);
    }
    broadcastSnapshot();
    return { project, snapshot: store.getSnapshot() };
  });

  ipcMain.handle('hub:select-project', (_e, { projectId, startNewChat = false } = {}) => {
    const project = contextEngine.selectProject(projectId);
    if (startNewChat && activeViewKey && viewPool.has(activeViewKey)) {
      const { view, providerId } = viewPool.get(activeViewKey);
      view.webContents.loadURL(PROVIDERS[providerId].url);
    }
    broadcastSnapshot();
    return { project, snapshot: store.getSnapshot() };
  });

  ipcMain.handle('hub:start-ephemeral-session', (_e, { resetEphemeral = false, startNewChat = true } = {}) => {
    contextEngine.activateEphemeralSession({ resetEphemeral });
    if (startNewChat && activeViewKey && viewPool.has(activeViewKey)) {
      const { view, providerId } = viewPool.get(activeViewKey);
      view.webContents.loadURL(PROVIDERS[providerId].url);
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
  });

  mainWindow.on('resize', () => {
    applyActiveViewBounds();
  });
}

app.whenReady().then(() => {
  contextEngine = new ContextEngine(path.join(DATA_DIR, 'context'));
  store = new AccountStore(path.join(DATA_DIR, 'state.json'), contextEngine);
  initBrowserAuthManager();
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
  if (browserAuth && browserAuth.isRunning()) {
    browserAuth.finishActiveSignIn({ closeBrowser: true });
  }
});

app.on('window-all-closed', () => {
  app.quit();
});
