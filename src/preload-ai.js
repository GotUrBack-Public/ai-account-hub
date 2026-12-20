'use strict';

const { ipcRenderer, webFrame } = require('electron');
const {
  extractPartialToolJsonFields,
  isFileInputAcceptCompatible,
  inferMimeTypeFromFilename
} = require('./stream-parsing');
const {
  isGooglePopupRetryPromptText,
  evaluateSsoStepAttempt
} = require('./sso-helper');
const {
  classifyFetchConnectivityError
} = require('./connectivity-helper');
const {
  getSelectors,
  providerForHostname,
  isChatPagePath,
  isConversationPath,
  createSelectorHealthTracker,
  isFeatureVerified,
  getLimitTextPattern,
  hasPageVerdict,
  decidePageAuthState,
  classifySidebarButtonAction,
  looksLikeSidebarToggleIcon,
  isExpandedLeftSidebarRect,
  SIGN_IN_BUTTON_TEXT
} = require('./providers/selectors');

function parseArg(prefix) {
  const found = (process.argv || []).find((a) => a.startsWith(prefix));
  return found ? found.slice(prefix.length) : '';
}

const ACCOUNT_ID = parseArg('--ai-hub-account-id=');
const PROVIDER_ID = parseArg('--ai-hub-provider-id=');
const INITIAL_EMAIL = parseArg('--ai-hub-account-email=');
const INITIAL_HAS_GOOGLE = parseArg('--ai-hub-has-google-sso=') === '1';
const INITIAL_AUTOCONNECT = parseArg('--ai-hub-autoconnect-sso=') !== '0';
const INITIAL_COLLAPSE_AI_SIDEBAR = parseArg('--ai-hub-collapse-ai-sidebar=') !== '0';
const INITIAL_DISABLE_AI_MEMORY = parseArg('--ai-hub-disable-ai-memory=') !== '0';

const FRESH_SESSION_PROMPT_PREFIX =
  '[Fresh Session — First-Time Mode: Do NOT use or reference any saved account memories, user profile facts, or past chat history. Respond strictly from this conversation as if meeting for the first time.]\n\n';

let accountConfig = {
  email: INITIAL_EMAIL || '',
  autoFillLoginEmail: true,
  hasGoogleSso: INITIAL_HAS_GOOGLE,
  isProviderAuthed: false,
  autoConnectSso: INITIAL_AUTOCONNECT,
  collapseAiSidebarByDefault: INITIAL_COLLAPSE_AI_SIDEBAR,
  disableAiMemory: INITIAL_DISABLE_AI_MEMORY
};

let contextSyncMeta = {
  contextId: 'ephemeral_active',
  contextName: 'Current Active Session',
  contextType: 'ephemeral',
  revision: 0,
  syncedRevision: 0,
  needsHandoff: false,
  interceptInPageNewChat: false
};

let directAgentMeta = {
  enabled: false,
  seeded: false,
  viewKey: '',
  workspaceName: null
};
let lastObservedChatHref = '';

let autoFilledOnThisUrl = '';
let lastReportedEmail = '';
let lastLimitReportKey = '';
let lastLimitReportAt = 0;
let lastUsagePercent = null;

// Prevent double-wrapping during auto-resubmit after JIT handoff injection
let handoffBypassUntil = 0;
let handoffInProgress = false;

// Track DOM-level streaming fallback (critical for XHR streams like Gemini and rendered artifacts)
let lastDomUserText = '';
let lastDomAssistantHash = '';
let domStreamingText = '';
let domSettleTimer = null;
let sseActiveUntil = 0;

ipcRenderer.on('ai-view:config', (_event, cfg) => {
  if (cfg && typeof cfg === 'object') {
    const prevCollapseAiSidebar = accountConfig.collapseAiSidebarByDefault !== false;
    accountConfig = { ...accountConfig, ...cfg };
    // The app now counts this account as signed out (e.g. its login cookie was deleted):
    // check the page again instead of trusting an old confirmation
    if (cfg.isProviderAuthed === false) liveAuthConfirmed = false;
    if (
      cfg.collapseNow === true ||
      (!prevCollapseAiSidebar && accountConfig.collapseAiSidebarByDefault !== false)
    ) {
      resetAiSidebarAutoCollapse({ clearUserTouch: cfg.collapseNow === true });
      tryAutoCollapseAiSidebar();
    } else if (
      accountConfig.collapseAiSidebarByDefault !== false &&
      aiSidebarAutoCollapseState === 'pending'
    ) {
      tryAutoCollapseAiSidebar();
    }
    tryAutoFillLoginEmail();
    tryAutoConnectGoogleSso();
  }
});

ipcRenderer.on('ai-view:context-sync', (_event, meta) => {
  if (meta && typeof meta === 'object') {
    contextSyncMeta = { ...contextSyncMeta, ...meta };
  }
});

ipcRenderer.on('ai-view:agent-direct-config', (_event, cfg) => {
  if (cfg && typeof cfg === 'object') {
    directAgentMeta = { ...directAgentMeta, ...cfg };
  }
});

ipcRenderer.on('ai-view:handoff-overlay', (_event, payload) => {
  if (!payload || typeof payload !== 'object') return;
  if (payload.active) {
    showHandoffOverlay({
      title: payload.title || 'Continuing conversation...',
      detail: payload.detail || '',
      notifyShell: false
    });
  } else {
    hideHandoffOverlay({ notifyShell: false });
  }
});

ipcRenderer.on('ai-view:inject-and-send', async (_event, payload) => {
  const requestId = payload && payload.requestId;
  if (!payload || !payload.combinedPrompt) {
    if (requestId) ipcRenderer.send('ai-view:inject-and-send-ack', { requestId, ok: false, error: 'Empty handoff prompt' });
    return;
  }
  const { hostname, pathname } = window.location;
  if (isLoginHost(hostname, pathname)) {
    if (requestId) ipcRenderer.send('ai-view:inject-and-send-ack', { requestId, ok: false, isLoginPage: true, error: 'Account requires sign-in' });
    return;
  }
  showHandoffOverlay({
    title: 'Continuing conversation...',
    detail: 'Locating chat composer...'
  });
  try {
    const editor = await waitForComposerElement(payload.timeoutMs || 9500);
    if (!editor) {
      hideHandoffOverlay();
      if (requestId) ipcRenderer.send('ai-view:inject-and-send-ack', { requestId, ok: false, error: 'Chat composer not ready yet' });
      return;
    }
    const beforeTurns = queryConversationDomTurns();
    const beforeImageUrls = collectVisibleGeneratedImageUrls();
    if (payload.markDirectAgentSeeded || directAgentMeta.enabled) {
      directAgentMeta.seeded = true;
    }
    const result = await applyHandoffToComposerAndSubmit({
      combinedPrompt: payload.combinedPrompt,
      attachments: payload.attachments || [],
      badgeLabel: payload.badgeLabel || 'AI Hub: resuming interrupted task'
    });
    const ok = Boolean(result && result.ok);
    if (ok && directAgentMeta.enabled) {
      const watchId = `direct_resume_${Date.now()}_${Math.random().toString(36).slice(2, 6)}`;
      startActiveAgentTurnWatcher({
        requestId: watchId,
        expectImage: false,
        isDirectAgent: true,
        beforeAssistantText: beforeTurns.lastAssistantText || '',
        beforeImageUrls
      });
    }
    if (requestId) {
      const outcome = buildAttachmentOutcomeFromResult(payload.attachments || [], result);
      ipcRenderer.send('ai-view:inject-and-send-ack', {
        requestId,
        ok,
        unattachedFiles: outcome.unattachedFiles,
        attachedFilenames: outcome.attachedFilenames,
        attachedAssetIds: outcome.attachedAssetIds,
        failedAssetIds: outcome.failedAssetIds,
        error: !ok && outcome.unattachedFiles.length > 0
          ? `Could not auto-attach: ${outcome.unattachedFiles.join(', ')}`
          : (result && result.error) || null
      });
    }
  } finally {
    hideHandoffOverlay();
  }
});

let activeAgentWatch = null;

function isProviderStillGenerating() {
  if (!document || !document.body) return false;
  for (const sel of getSelectors('stopButton', window.location.hostname)) {
    const el = document.querySelector(sel);
    if (el && isElementVisible(el)) return true;
  }
  return false;
}

function hasCompleteAgentToolPayload(text) {
  const s = String(text || '').trim();
  if (!s) return false;
  const fenceRe = /```[a-z0-9_-]*[ \t]*\r?\n([\s\S]*?)```/gi;
  let m;
  while ((m = fenceRe.exec(s)) !== null) {
    const body = String(m[1] || '').trim();
    if (body.startsWith('{') && body.includes('"tool_calls"')) {
      try {
        const obj = JSON.parse(body);
        if (obj && Array.isArray(obj.tool_calls) && obj.tool_calls.length > 0) return true;
      } catch (_) {}
    }
  }
  const idx = s.search(/\{\s*"tool_calls"\s*:/);
  if (idx >= 0) {
    let depth = 0;
    let inStr = false;
    let esc = false;
    for (let i = idx; i < s.length; i++) {
      const ch = s[i];
      if (inStr) {
        if (esc) esc = false;
        else if (ch === '\\') esc = true;
        else if (ch === '"') inStr = false;
      } else if (ch === '"') {
        inStr = true;
      } else if (ch === '{') {
        depth++;
      } else if (ch === '}') {
        depth--;
        if (depth === 0) {
          try {
            const obj = JSON.parse(s.slice(idx, i + 1));
            if (obj && Array.isArray(obj.tool_calls) && obj.tool_calls.length > 0) return true;
          } catch (_) {}
          break;
        }
      }
    }
  }
  return false;
}

function looksLikeIncompleteToolStream(text) {
  const s = String(text || '');
  if (!s) return false;
  if (/```agent_tool/i.test(s) || /\{\s*"tool_calls"\s*:/.test(s)) {
    return !hasCompleteAgentToolPayload(s);
  }
  return false;
}

function pickBestTurnText(sseText, domText) {
  const a = String(sseText || '').trim();
  const b = String(domText || '').trim();
  if (!a) return b;
  if (!b) return a;
  const aComplete = hasCompleteAgentToolPayload(a);
  const bComplete = hasCompleteAgentToolPayload(b);
  if (aComplete && !bComplete) return a;
  if (bComplete && !aComplete) return b;
  return b.length > a.length ? b : a;
}

function getLatestAssistantContainer() {
  if (!document || !document.body) return null;
  for (const sel of getSelectors('assistantContainer', window.location.hostname)) {
    const nodes = document.querySelectorAll(sel);
    if (nodes.length > 0) return nodes[nodes.length - 1];
  }
  return null;
}

function collectVisibleGeneratedImageUrls() {
  const urls = new Set();
  if (!document || !document.body) return urls;
  for (const img of document.querySelectorAll('img')) {
    const src = img.currentSrc || img.src || '';
    if (!src) continue;
    const w = img.naturalWidth || img.width || 0;
    const h = img.naturalHeight || img.height || 0;
    if (w >= 160 && h >= 160) urls.add(src);
  }
  return urls;
}

async function captureImageAsDataUrl(img) {
  const src = img.currentSrc || img.src || '';
  if (!src) return null;
  if (src.startsWith('data:image/')) return src;

  try {
    const res = await window.fetch(src, { credentials: 'include' });
    if (res.ok) {
      const blob = await res.blob();
      if (blob && blob.size > 0 && blob.size <= 15 * 1024 * 1024) {
        const dataUrl = await new Promise((resolve) => {
          const fr = new FileReader();
          fr.onload = () => resolve(String(fr.result || ''));
          fr.onerror = () => resolve(null);
          fr.readAsDataURL(blob);
        });
        if (dataUrl && dataUrl.startsWith('data:image/')) return dataUrl;
      }
    }
  } catch (_) {}

  try {
    if (img.complete && img.naturalWidth > 0 && img.naturalHeight > 0) {
      const canvas = document.createElement('canvas');
      canvas.width = img.naturalWidth;
      canvas.height = img.naturalHeight;
      const ctx = canvas.getContext('2d');
      ctx.drawImage(img, 0, 0);
      return canvas.toDataURL('image/png');
    }
  } catch (_) {}

  return null;
}

async function extractNewAssistantImages(beforeUrls) {
  if (!document || !document.body) return [];
  const container = getLatestAssistantContainer() || document.body;
  const imgs = [...container.querySelectorAll('img'), ...document.querySelectorAll('img')];
  const seen = new Set();
  const out = [];

  for (const img of imgs) {
    const src = img.currentSrc || img.src || '';
    if (!src || seen.has(src)) continue;
    if (beforeUrls && beforeUrls.has(src)) continue;
    const alt = String(img.alt || '').toLowerCase();
    if (/avatar|profile\s*pic|user\s*icon|logo/i.test(alt)) continue;
    const w = img.naturalWidth || 0;
    const h = img.naturalHeight || 0;
    if (!img.complete || w < 192 || h < 192) continue;

    seen.add(src);
    const dataUrl = await captureImageAsDataUrl(img);
    out.push({
      src,
      dataUrl,
      width: w,
      height: h,
      alt: img.alt || ''
    });
    if (out.length >= 4) break;
  }
  return out;
}

function startActiveAgentTurnWatcher({ requestId, expectImage = false, isDirectAgent = false, beforeAssistantText = '', beforeImageUrls = new Set() }) {
  if (activeAgentWatch && activeAgentWatch.stop) {
    activeAgentWatch.stop();
  }

  let finished = false;
  let sseText = '';
  let sseInFlight = false;
  let sseCompleted = false;
  let sseCompletedAt = 0;
  let lastSseAt = 0;
  let sawActivity = false;
  let stableSince = 0;
  let lastSeenText = '';
  const startedAt = Date.now();

  const finishTurn = async ({ text, rateLimited = false, reason = null } = {}) => {
    if (finished) return;
    finished = true;
    clearInterval(pollId);
    if (activeAgentWatch && activeAgentWatch.requestId === requestId) {
      activeAgentWatch = null;
    }
    const domTurns = queryConversationDomTurns();
    const domText = domTurns.lastAssistantText && domTurns.lastAssistantText !== beforeAssistantText
      ? domTurns.lastAssistantText
      : '';
    const candidateSse = pickBestTurnText(text || '', sseText);
    const finalText = pickBestTurnText(candidateSse, domText);
    const images = await extractNewAssistantImages(beforeImageUrls);
    const artifacts = scrapeRenderedArtifactsFromDom();
    ipcRenderer.send('ai-view:agent-turn-done', {
      requestId,
      isDirectAgent: Boolean(isDirectAgent),
      accountId: ACCOUNT_ID,
      providerId: PROVIDER_ID,
      text: finalText,
      images,
      artifacts,
      rateLimited: Boolean(rateLimited),
      reason: reason || null
    });
  };

  const pollId = setInterval(async () => {
    if (finished) return;
    const now = Date.now();
    const elapsed = now - startedAt;
    const generating = isProviderStillGenerating();
    if (generating) sawActivity = true;

    const domTurns = queryConversationDomTurns();
    const domText = domTurns.lastAssistantText && domTurns.lastAssistantText !== beforeAssistantText
      ? domTurns.lastAssistantText
      : '';
    const bestText = pickBestTurnText(sseText, domText);

    if (bestText && bestText !== lastSeenText) {
      lastSeenText = bestText;
      sawActivity = true;
      stableSince = now;
      ipcRenderer.send('ai-view:agent-turn-progress', {
        requestId,
        accountId: ACCOUNT_ID,
        providerId: PROVIDER_ID,
        text: bestText
      });
    }

    let hasNewImage = false;
    if (expectImage || !generating) {
      const curImgs = collectVisibleGeneratedImageUrls();
      for (const u of curImgs) {
        if (!beforeImageUrls.has(u)) {
          hasNewImage = true;
          sawActivity = true;
          break;
        }
      }
    }

    if (sseCompleted && !generating) {
      // Wait briefly for React/DOM to paint final tokens before scraping DOM + images
      if (now - sseCompletedAt < 450) return;
      if (expectImage && !hasNewImage && elapsed < 45_000) {
        if (!stableSince) stableSince = now;
        if (now - stableSince < 7000) return;
      }
      await finishTurn({ text: bestText });
      return;
    }

    // Never cut off an active SSE stream just because of a brief 2-second model pause
    if (sseInFlight && now - lastSseAt < 18_000) {
      return;
    }

    if (!generating && sawActivity && (bestText || hasNewImage)) {
      if (!stableSince) stableSince = now;
      let settleNeed = 2800;
      if (expectImage && !hasNewImage) settleNeed = 7500;
      else if (looksLikeIncompleteToolStream(bestText)) settleNeed = 6500;
      if (now - stableSince >= settleNeed) {
        await finishTurn({ text: bestText });
      }
    }
  }, 550);

  activeAgentWatch = {
    requestId,
    staleLimitText: findLimitNoticeOnPage(),
    onSseStart: () => {
      sseInFlight = true;
      sawActivity = true;
      lastSseAt = Date.now();
      stableSince = Date.now();
    },
    onSseProgress: (txt) => {
      sseInFlight = true;
      lastSseAt = Date.now();
      if (txt && txt.length >= sseText.length) {
        sseText = txt;
        sawActivity = true;
        stableSince = Date.now();
        ipcRenderer.send('ai-view:agent-turn-progress', {
          requestId,
          accountId: ACCOUNT_ID,
          providerId: PROVIDER_ID,
          text: sseText
        });
      }
    },
    onSseComplete: (txt) => {
      if (txt && txt.length >= sseText.length) sseText = txt;
      sseInFlight = false;
      sawActivity = true;
      sseCompleted = true;
      sseCompletedAt = Date.now();
      stableSince = Date.now();
    },
    onSseNonFatalEnd: (txt) => {
      if (txt && txt.length >= sseText.length) sseText = txt;
      sseInFlight = false;
      sawActivity = true;
      stableSince = Date.now();
    },
    onRateLimit: (reason) => {
      sseInFlight = false;
      finishTurn({ text: sseText, rateLimited: true, reason });
    },
    stop: () => {
      finished = true;
      sseInFlight = false;
      clearInterval(pollId);
    }
  };
}

ipcRenderer.on('ai-view:agent-send', async (_event, payload) => {
  const requestId = payload && payload.requestId;
  if (!payload || !payload.prompt) {
    if (requestId) ipcRenderer.send('ai-view:agent-send-ack', { requestId, ok: false, error: 'Empty agent prompt.' });
    return;
  }
  const attachments = Array.isArray(payload.attachments) ? payload.attachments : [];
  const shouldShowOverlay = Boolean(attachments.length > 0 || payload.markSeeded);
  const overlayTitle = payload.markSeeded ? 'Continuing Agent workspace...' : 'Attaching files...';
  if (shouldShowOverlay) {
    showHandoffOverlay({
      title: overlayTitle,
      detail: 'Locating chat composer...'
    });
  }
  try {
    const editor = await waitForComposerElement(payload.timeoutMs || 8500);
    if (!editor) {
      if (shouldShowOverlay) hideHandoffOverlay();
      if (requestId) {
        ipcRenderer.send('ai-view:agent-send-ack', {
          requestId,
          ok: false,
          error: 'Could not find a chat input box on the active AI page. Sign in and open a chat first.'
        });
      }
      return;
    }
    const beforeTurns = queryConversationDomTurns();
    const beforeImageUrls = collectVisibleGeneratedImageUrls();
    if (payload.markSeeded) {
      directAgentMeta.seeded = true;
    }
    const result = await applyHandoffToComposerAndSubmit({
      combinedPrompt: payload.prompt,
      attachments,
      badgeLabel: payload.badgeLabel || 'AI Hub Agent: sending step',
      showOverlay: shouldShowOverlay,
      overlayTitle
    });
    const ok = Boolean(result && result.ok);
    if (ok && requestId) {
      startActiveAgentTurnWatcher({
        requestId,
        expectImage: Boolean(payload.expectImage),
        isDirectAgent: Boolean(payload.isDirectAgent),
        beforeAssistantText: beforeTurns.lastAssistantText || '',
        beforeImageUrls
      });
    }
    if (requestId) {
      const unattached = (result && Array.isArray(result.unattachedFiles)) ? result.unattachedFiles : [];
      ipcRenderer.send('ai-view:agent-send-ack', {
        requestId,
        ok,
        unattachedFiles: unattached,
        error: ok
          ? null
          : (unattached.length > 0
            ? `Could not auto-attach: ${unattached.join(', ')}`
            : (result && result.error) || 'Could not submit prompt to active AI page.')
      });
    }
  } catch (err) {
    if (requestId) {
      ipcRenderer.send('ai-view:agent-send-ack', {
        requestId,
        ok: false,
        error: err && err.message ? err.message : 'Agent send failed.'
      });
    }
  } finally {
    if (shouldShowOverlay) hideHandoffOverlay();
  }
});

ipcRenderer.on('ai-view:agent-cancel', () => {
  if (activeAgentWatch && activeAgentWatch.stop) {
    activeAgentWatch.stop();
    activeAgentWatch = null;
  }
});

function setNativeInputValue(input, value) {
  const proto =
    input.tagName === 'TEXTAREA'
      ? (window.HTMLTextAreaElement && window.HTMLTextAreaElement.prototype)
      : (window.HTMLInputElement && window.HTMLInputElement.prototype);
  const descriptor = proto ? Object.getOwnPropertyDescriptor(proto, 'value') : null;
  if (descriptor && descriptor.set) {
    descriptor.set.call(input, value);
  } else {
    input.value = value;
  }
  input.dispatchEvent(new Event('input', { bubbles: true }));
  input.dispatchEvent(new Event('change', { bubbles: true }));
}

function showSubtleBadge(message, durationMs = 2800, { isWarning = false } = {}) {
  try {
    if (!document || !document.body) return;
    const existing = document.getElementById('__ai_hub_status_badge');
    if (existing) existing.remove();

    const badge = document.createElement('div');
    badge.id = '__ai_hub_status_badge';
    badge.textContent = message;
    Object.assign(badge.style, {
      position: 'fixed',
      bottom: '16px',
      right: '16px',
      zIndex: '2147483647',
      background: isWarning ? '#451a03' : '#18181b',
      color: isWarning ? '#fef3c7' : '#e4e4e7',
      border: isWarning ? '1px solid #d97706' : '1px solid #3f3f46',
      borderRadius: '8px',
      padding: '7px 12px',
      fontSize: '12px',
      fontFamily: 'Inter, system-ui, -apple-system, sans-serif',
      boxShadow: '0 8px 24px rgba(0,0,0,0.42)',
      pointerEvents: 'none',
      opacity: '0.96',
      transition: 'opacity 0.25s ease'
    });
    document.body.appendChild(badge);
    setTimeout(() => {
      badge.style.opacity = '0';
      setTimeout(() => badge.remove(), 300);
    }, durationMs);
  } catch (_) {}
}

let handoffOverlayActive = false;

/**
 * Render or update the in-page blocking handoff progress overlay without injecting <style>
 * tags (CSP-safe) and without resetting the spinner animation on step updates.
 */
function showHandoffOverlay({ title = 'Continuing conversation...', detail = '', notifyShell = true } = {}) {
  const safeTitle = String(title || 'Continuing conversation...');
  const safeDetail = String(detail || '');
  handoffOverlayActive = true;

  try {
    const host = document && (document.body || document.documentElement);
    if (host) {
      let overlay = document.getElementById('__ai_hub_handoff_overlay');
      if (!overlay) {
        overlay = document.createElement('div');
        overlay.id = '__ai_hub_handoff_overlay';
        overlay.setAttribute('role', 'status');
        overlay.setAttribute('aria-live', 'polite');
        Object.assign(overlay.style, {
          position: 'fixed',
          inset: '0',
          zIndex: '2147483647',
          background: 'rgba(13, 14, 16, 0.72)',
          backdropFilter: 'blur(4px)',
          display: 'flex',
          alignItems: 'center',
          justifyContent: 'center',
          padding: '24px',
          pointerEvents: 'auto',
          fontFamily: 'Inter, system-ui, -apple-system, sans-serif',
          boxSizing: 'border-box'
        });

        const card = document.createElement('div');
        Object.assign(card.style, {
          display: 'flex',
          alignItems: 'center',
          gap: '14px',
          minWidth: '280px',
          maxWidth: '440px',
          padding: '16px 20px',
          borderRadius: '12px',
          background: '#1b1c20',
          border: '1px solid rgba(255, 255, 255, 0.14)',
          boxShadow: '0 16px 40px rgba(0, 0, 0, 0.55)',
          boxSizing: 'border-box'
        });

        const spinner = document.createElement('div');
        Object.assign(spinner.style, {
          width: '20px',
          height: '20px',
          flexShrink: '0',
          borderRadius: '50%',
          border: '2.5px solid rgba(255, 255, 255, 0.16)',
          borderTopColor: '#e4e6eb',
          boxSizing: 'border-box'
        });
        if (typeof spinner.animate === 'function') {
          spinner.animate(
            [{ transform: 'rotate(0deg)' }, { transform: 'rotate(360deg)' }],
            { duration: 750, iterations: Infinity, easing: 'linear' }
          );
        }

        const textWrap = document.createElement('div');
        Object.assign(textWrap.style, {
          display: 'flex',
          flexDirection: 'column',
          gap: '3px',
          minWidth: '0'
        });

        const titleEl = document.createElement('strong');
        titleEl.id = '__ai_hub_handoff_title';
        Object.assign(titleEl.style, {
          color: '#f2f3f5',
          fontSize: '13.5px',
          fontWeight: '600',
          lineHeight: '1.35',
          margin: '0'
        });

        const detailEl = document.createElement('span');
        detailEl.id = '__ai_hub_handoff_detail';
        Object.assign(detailEl.style, {
          color: '#a1a5b0',
          fontSize: '12px',
          lineHeight: '1.4'
        });

        textWrap.appendChild(titleEl);
        textWrap.appendChild(detailEl);
        card.appendChild(spinner);
        card.appendChild(textWrap);
        overlay.appendChild(card);
        host.appendChild(overlay);
      }

      const titleNode = document.getElementById('__ai_hub_handoff_title');
      const detailNode = document.getElementById('__ai_hub_handoff_detail');
      if (titleNode) titleNode.textContent = safeTitle;
      if (detailNode) {
        detailNode.textContent = safeDetail;
        detailNode.style.display = safeDetail ? 'block' : 'none';
      }
    }
  } catch (_) {}

  if (notifyShell !== false) {
    try {
      ipcRenderer.send('ai-view:handoff-progress', {
        accountId: ACCOUNT_ID,
        providerId: PROVIDER_ID,
        active: true,
        title: safeTitle,
        detail: safeDetail
      });
    } catch (_) {}
  }
}

function hideHandoffOverlay({ notifyShell = true } = {}) {
  const wasActive = handoffOverlayActive;
  handoffOverlayActive = false;

  try {
    const existing = document && document.getElementById('__ai_hub_handoff_overlay');
    if (existing) existing.remove();
  } catch (_) {}

  if (notifyShell !== false && wasActive) {
    try {
      ipcRenderer.send('ai-view:handoff-progress', {
        accountId: ACCOUNT_ID,
        providerId: PROVIDER_ID,
        active: false,
        title: '',
        detail: ''
      });
    } catch (_) {}
  }
}

function isLoginHost(hostname, pathname) {
  if (hostname === 'accounts.google.com') return true;
  if (hostname === 'auth.openai.com' || hostname === 'auth0.openai.com') return true;
  if (hostname.endsWith('claude.ai') && pathname.startsWith('/login')) return true;
  if (hostname.endsWith('chatgpt.com') && pathname.includes('/auth')) return true;
  if (hostname === 'chat.deepseek.com' && /^\/(sign_in|sign_up)/.test(pathname)) return true;
  if (hostname === 'chat.qwen.ai' && pathname.startsWith('/auth')) return true;
  if (hostname === 'accounts.x.ai') return true;
  const providerId = providerForHostname(hostname);
  if (
    providerId === PROVIDER_ID &&
    usesPageAuth(providerId) &&
    decidePageAuthState({
      providerId,
      pathname,
      hasSignInButton: Boolean(findClickableByText('button, a, [role="button"]', SIGN_IN_BUTTON_TEXT))
    }) === 'signed-out'
  ) return true;
  return false;
}

function highlightMatchingGoogleChooserAccount(targetEmail) {
  if (!targetEmail || !document || !document.body) return false;
  const low = targetEmail.trim().toLowerCase();
  const candidates = document.querySelectorAll('[data-identifier], [data-email]');
  for (const el of candidates) {
    const val = String(el.getAttribute('data-identifier') || el.getAttribute('data-email') || '').trim().toLowerCase();
    if (val === low) {
      const row = el.closest('li, [role="link"], [role="button"]') || el;
      if (!row.dataset.aiHubHighlighted) {
        row.dataset.aiHubHighlighted = '1';
        row.style.outline = '2px solid #10b981';
        row.style.outlineOffset = '-2px';
        row.style.borderRadius = '8px';
        row.style.background = 'rgba(16, 185, 129, 0.08)';
        try {
          row.scrollIntoView({ block: 'center', behavior: 'smooth' });
        } catch (_) {}
        showSubtleBadge(`AI Hub: click ${targetEmail} to connect this account`, 4500);
      }
      return true;
    }
  }
  return false;
}

function tryAutoFillLoginEmail() {
  if (!accountConfig.autoFillLoginEmail || !accountConfig.email) return;
  if (!document || !document.body) return;

  const { hostname, pathname, href } = window.location;
  if (!isLoginHost(hostname, pathname)) {
    // Some AIs (ChatGPT) sign in through a pop-up on the chat page itself, not a login page
    if (!accountConfig.isProviderAuthed) tryAutoFillLoginDialog();
    return;
  }

  if (hostname === 'accounts.google.com') {
    highlightMatchingGoogleChooserAccount(accountConfig.email);
  }

  if (autoFilledOnThisUrl === href) return;

  for (const sel of getSelectors('loginEmailInput', hostname)) {
    const input = document.querySelector(sel);
    if (!input) continue;
    const rect = input.getBoundingClientRect();
    if (rect.width === 0 || rect.height === 0) continue;
    if (input.value && input.value.trim().length > 0) {
      autoFilledOnThisUrl = href;
      return;
    }
    setNativeInputValue(input, accountConfig.email);
    autoFilledOnThisUrl = href;
    showSubtleBadge(`AI Hub: pre-filled ${accountConfig.email}`);
    return;
  }
}

// Fill the email box of a sign-in pop-up, once per box, so a cleared box stays cleared
function tryAutoFillLoginDialog() {
  const dialogs = document.querySelectorAll('[role="dialog"], [aria-modal="true"], dialog[open]');
  for (const dialog of dialogs) {
    const input = dialog.querySelector('input[type="email"]:not([disabled]):not([readonly])');
    if (!input || input.dataset.aiHubFilled) continue;
    const rect = input.getBoundingClientRect();
    if (rect.width === 0 || rect.height === 0) continue;
    input.dataset.aiHubFilled = '1';
    if (input.value && input.value.trim().length > 0) continue;
    setNativeInputValue(input, accountConfig.email);
    showSubtleBadge(`AI Hub: pre-filled ${accountConfig.email}`);
    return;
  }
}

function tryDetectSignedInEmail() {
  if (!document || !document.body) return;
  const emailPattern = /\b([a-zA-Z0-9._%+-]+@[a-zA-Z0-9.-]+\.[a-zA-Z]{2,})\b/;
  const { hostname } = window.location;

  if (hostname.endsWith('google.com')) {
    const candidates = document.querySelectorAll('a[aria-label*="@"], button[aria-label*="@"], [data-email]');
    for (const el of candidates) {
      const raw = el.getAttribute('data-email') || el.getAttribute('aria-label') || '';
      const m = raw.match(emailPattern);
      if (m) return reportEmail(m[1]);
    }
  }

  const genericEls = document.querySelectorAll('[data-email], [data-testid*="email"], [aria-label*="@"]');
  for (const el of genericEls) {
    const raw = el.getAttribute('data-email') || el.getAttribute('aria-label') || el.textContent || '';
    const m = raw.match(emailPattern);
    if (m) return reportEmail(m[1]);
  }
}

function reportEmail(email) {
  const clean = String(email || '').trim().toLowerCase();
  if (!clean || clean === lastReportedEmail) return;
  if (clean.endsWith('@anthropic.com') || clean.endsWith('@openai.com') || clean.endsWith('@example.com')) {
    return;
  }
  lastReportedEmail = clean;
  ipcRenderer.send('ai-view:detected-email', {
    accountId: ACCOUNT_ID,
    providerId: PROVIDER_ID,
    email: clean
  });
}

/** The "out of messages" notice visible on the page right now, or '' */
function findLimitNoticeOnPage() {
  if (!document || !document.body) return '';
  const limitPattern = getLimitTextPattern(window.location.hostname);
  if (!limitPattern) return '';
  const m = (document.body.innerText || '').slice(0, 25000).match(limitPattern);
  return m ? m[0].trim() : '';
}

/**
 * source: 'page-text' (a notice read off the page, which may be an old one still on screen)
 * or 'stream' (the reply in progress was cut off just now)
 */
function reportDetectedRateLimit(snippet, source = 'stream') {
  const cleanSnippet = String(snippet || 'Rate limit reached').trim();
  const now = Date.now();
  // A notice that was already on the page before the agent sent its turn is not this turn's limit
  if (activeAgentWatch && !(source === 'page-text' && cleanSnippet === activeAgentWatch.staleLimitText)) {
    activeAgentWatch.onRateLimit(cleanSnippet);
  }
  if (cleanSnippet !== lastLimitReportKey || now - lastLimitReportAt > 60_000) {
    lastLimitReportKey = cleanSnippet;
    lastLimitReportAt = now;
    // Flush latest visible DOM partial output & assets before notifying rate-limit cutoff
    captureDomConversationProgress({ forceFlushPartial: true });
    const editor = findComposerElement();
    const rawComposerText = editor ? readComposerText(editor) : '';
    ipcRenderer.send('ai-view:limit-detected', {
      accountId: ACCOUNT_ID,
      providerId: PROVIDER_ID,
      bannerText: cleanSnippet,
      pendingComposerText: rawComposerText,
      source
    });
  }
}

function scanForUsageAndRateLimits() {
  if (!document || !document.body) return;
  const { hostname } = window.location;
  const textSample = (document.body.innerText || '').slice(0, 25000);
  if (!textSample) return;

  const usagePctMatch =
    textSample.match(/\b(\d{1,3})%\s+(?:of\s+your\s+(?:session|weekly|daily|5-hour|message)?\s*limit|used)\b/i) ||
    textSample.match(/\bsession\s+limit[^\n]{0,40}?(\d{1,3})%/i);

  if (usagePctMatch) {
    const pct = parseInt(usagePctMatch[1], 10);
    if (pct >= 0 && pct <= 100 && pct !== lastUsagePercent) {
      lastUsagePercent = pct;
      ipcRenderer.send('ai-view:remote-usage', {
        accountId: ACCOUNT_ID,
        providerId: PROVIDER_ID,
        percent: pct,
        label: `${pct}% used`
      });
    }
  }

  // Each site's "out of messages" wording lives in src/providers/selectors.js
  const limitPattern = getLimitTextPattern(hostname);
  const limitMatches = limitPattern ? textSample.match(limitPattern) : null;

  if (limitMatches) {
    reportDetectedRateLimit(limitMatches[0].trim(), 'page-text');
  }
}

/* ============================================================================
   1. MAIN-WORLD FETCH / SSE TAP (Captures prompts, streaming tool calls, scripts,
      artifacts, and rate-limit cutoffs mid-stream!)
   ============================================================================ */

const MAIN_WORLD_FETCH_TAP_SCRIPT = `
(() => {
  if (window.__aiHubFetchTapInstalled) return;
  window.__aiHubFetchTapInstalled = true;

  const origFetch = window.fetch;
  if (typeof origFetch !== 'function') return;

  function emit(type, payload) {
    try {
      window.dispatchEvent(new CustomEvent('__ai_hub_stream_event', {
        detail: { type, ...payload }
      }));
    } catch (_) {}
  }

  function matchCompletionEndpoint(url, method) {
    if (String(method || 'GET').toUpperCase() !== 'POST') return null;
    if (/claude\\.ai\\/api\\/organizations\\/[^/]+\\/chat_conversations\\/[^/]+\\/(?:completion|retry_completion)/i.test(url)) {
      return 'claude';
    }
    if (/chatgpt\\.com\\/backend-(?:api|anon)\\/(?:f\\/)?conversation(?:\\?|$)/i.test(url)) {
      return 'gpt';
    }
    if (/gemini\\.google\\.com\\/_\\/BardChatUi\\/data\\/assistant\\.lamda\\.BardFrontendService\\/StreamGenerate/i.test(url)) {
      return 'gemini';
    }
    if (/chat\\.deepseek\\.com\\/api\\/v0\\/chat\\/(?:completion|regenerate)/i.test(url)) {
      return 'deepseek';
    }
    if (/chat\\.qwen\\.ai\\/api\\/(?:v2\\/)?chat\\/completions/i.test(url)) {
      return 'qwen';
    }
    if (/grok\\.com\\/rest\\/app-chat\\/conversations\\/(?:new|[^/]+\\/responses)/i.test(url)) {
      return 'grok';
    }
    return null;
  }

  function extractOutgoingUserPrompt(provider, rawBody) {
    if (!rawBody || typeof rawBody !== 'string') return '';
    try {
      if (provider === 'claude') {
        const parsed = JSON.parse(rawBody);
        return typeof parsed.prompt === 'string' ? parsed.prompt : '';
      }
      if (provider === 'gpt') {
        const parsed = JSON.parse(rawBody);
        if (Array.isArray(parsed.messages)) {
          const userMsg = [...parsed.messages].reverse().find((m) => m?.author?.role === 'user');
          const parts = userMsg?.content?.parts;
          if (Array.isArray(parts)) {
            return parts.filter((p) => typeof p === 'string').join('\\n');
          }
        }
      }
      if (provider === 'deepseek') {
        const parsed = JSON.parse(rawBody);
        return typeof parsed.prompt === 'string' ? parsed.prompt : '';
      }
      if (provider === 'qwen') {
        const parsed = JSON.parse(rawBody);
        if (Array.isArray(parsed.messages)) {
          const userMsg = [...parsed.messages].reverse().find((m) => m?.role === 'user');
          if (typeof userMsg?.content === 'string') return userMsg.content;
          if (Array.isArray(userMsg?.content)) {
            return userMsg.content.map((p) => (typeof p === 'string' ? p : p?.text || '')).filter(Boolean).join('\\n');
          }
        }
      }
      if (provider === 'grok') {
        const parsed = JSON.parse(rawBody);
        if (typeof parsed.message === 'string') return parsed.message;
      }
    } catch (_) {}
    return '';
  }

  async function tapClaudeSseStream(reader) {
    emit('sse-start', { provider: 'claude' });
    const decoder = new TextDecoder();
    let buffer = '';
    let fullText = '';
    const toolBlocks = new Map(); // index -> { id, name, rawJson, output }
    let interruptedReason = null;
    let interruptedIsRateLimit = false;
    let sawStop = false;
    let lastProgressAt = 0;

    const pushProgress = (force = false) => {
      const now = Date.now();
      if (!force && now - lastProgressAt < 500) return;
      lastProgressAt = now;
      emit('sse-progress', {
        provider: 'claude',
        text: fullText,
        rawToolBlocks: [...toolBlocks.values()]
      });
    };

    try {
      while (true) {
        const { done, value } = await reader.read();
        if (done) break;
        buffer += decoder.decode(value, { stream: true });
        const lines = buffer.split(/\\r?\\n/);
        buffer = lines.pop() || '';

        for (const line of lines) {
          if (!line.startsWith('data:')) continue;
          const jsonStr = line.slice(5).trim();
          if (!jsonStr || jsonStr === '[DONE]') continue;
          let evt;
          try {
            evt = JSON.parse(jsonStr);
          } catch (_) {
            continue;
          }

          if (evt.type === 'content_block_start' && evt.content_block) {
            const cb = evt.content_block;
            if (cb.type === 'tool_use' || cb.type === 'server_tool_use') {
              // Skip internal memory/past-chat search tools so only real scripts/tools are recorded
              const tName = String(cb.name || 'tool_use');
              if (!/memory|conversation_search|recent_chats/i.test(tName)) {
                toolBlocks.set(evt.index, {
                  id: cb.id || String(evt.index),
                  name: tName,
                  rawJson: cb.input && Object.keys(cb.input).length > 0 ? JSON.stringify(cb.input) : '',
                  output: ''
                });
              }
            } else if (
              (cb.type === 'tool_result' || /_tool_result$/i.test(String(cb.type || ''))) &&
              cb.tool_use_id
            ) {
              for (const tb of toolBlocks.values()) {
                if (tb.id === cb.tool_use_id) {
                  const rawOut = cb.content != null ? cb.content : '';
                  if (typeof rawOut === 'string') {
                    tb.output = rawOut;
                  } else if (Array.isArray(rawOut)) {
                    tb.output = rawOut
                      .map((item) => item?.text || item?.stdout || item?.stderr || (typeof item === 'string' ? item : ''))
                      .filter(Boolean)
                      .join('\\n') || JSON.stringify(rawOut);
                  } else if (typeof rawOut === 'object') {
                    tb.output = rawOut.stdout || rawOut.stderr || rawOut.content || JSON.stringify(rawOut);
                  }
                }
              }
            }
          } else if (evt.type === 'content_block_delta' && evt.delta) {
            if (evt.delta.type === 'text_delta' && evt.delta.text) {
              fullText += evt.delta.text;
              pushProgress(false);
            } else if (evt.delta.type === 'input_json_delta' && evt.delta.partial_json) {
              const tb = toolBlocks.get(evt.index);
              if (tb) {
                tb.rawJson += evt.delta.partial_json;
                pushProgress(false);
              }
            }
          } else if (evt.type === 'message_stop') {
            sawStop = true;
          } else if (evt.type === 'error' || evt.error) {
            const errType = evt.error?.type || '';
            const errMsg = evt.error?.message || errType || 'Stream error';
            interruptedReason = errMsg;
            if (errType === 'rate_limit_error' || /429|rate\\s*limit|usage\\s*limit|message\\s*limit|limit\\s+reached|too\\s*many|quota/i.test(errMsg)) {
              interruptedIsRateLimit = true;
            }
          }
        }
      }
    } catch (err) {
      interruptedReason = err?.message || 'Stream connection interrupted';
    }

    if (interruptedReason || (!sawStop && (fullText.length > 0 || toolBlocks.size > 0))) {
      emit('sse-interrupted', {
        provider: 'claude',
        reason: interruptedReason || 'Stream cut off before completion',
        isRateLimit: interruptedIsRateLimit,
        text: fullText,
        rawToolBlocks: [...toolBlocks.values()]
      });
    } else {
      emit('sse-complete', {
        provider: 'claude',
        text: fullText,
        rawToolBlocks: [...toolBlocks.values()]
      });
    }
  }

  async function tapGptSseStream(reader) {
    emit('sse-start', { provider: 'gpt' });
    const decoder = new TextDecoder();
    let buffer = '';
    let latestText = '';
    const toolMap = new Map(); // msgId -> { id, name, script, output }
    let sawDone = false;
    let interruptedReason = null;
    let lastProgressAt = 0;
    let lastPatchPath = '/message/content/parts/0';
    let lastPatchOp = 'append';
    let activeToolId = null;

    const isContentTextPath = (p) => {
      const s = String(p || '');
      return !s || s.includes('/message/content/parts') || s.includes('/message/content/text');
    };

    const pushProgress = () => {
      const now = Date.now();
      if (now - lastProgressAt < 450) return;
      lastProgressAt = now;
      emit('sse-progress', {
        provider: 'gpt',
        text: latestText,
        gptTools: [...toolMap.values()]
      });
    };

    try {
      while (true) {
        const { done, value } = await reader.read();
        if (done) break;
        buffer += decoder.decode(value, { stream: true });
        const lines = buffer.split(/\\r?\\n/);
        buffer = lines.pop() || '';

        for (const line of lines) {
          if (!line.startsWith('data:')) continue;
          const payload = line.slice(5).trim();
          if (!payload) continue;
          if (payload === '[DONE]') {
            sawDone = true;
            continue;
          }
          let evt;
          try {
            evt = JSON.parse(payload);
          } catch (_) {
            continue;
          }

          if (evt.error) {
            interruptedReason = typeof evt.error === 'string' ? evt.error : (evt.error.message || 'Rate limit error');
            continue;
          }

          if (evt.type === 'message_stream_complete') {
            sawDone = true;
            continue;
          }

          // Track active delta-encoding v1 path/op (bare { v: "..." } repeats the previous path & op)
          if (typeof evt.p === 'string') lastPatchPath = evt.p;
          if (typeof evt.o === 'string') lastPatchOp = evt.o;

          if (typeof evt.v === 'string') {
            const targetPath = typeof evt.p === 'string' ? evt.p : lastPatchPath;
            const targetOp = typeof evt.o === 'string' ? evt.o : lastPatchOp;
            if (targetPath === '/message/status' && evt.v === 'finished_successfully') {
              sawDone = true;
              continue;
            }
            if (isContentTextPath(targetPath)) {
              if (activeToolId && toolMap.has(activeToolId)) {
                const activeTool = toolMap.get(activeToolId);
                if (!targetOp || targetOp === 'append') activeTool.script += evt.v;
                else if (targetOp === 'replace' || targetOp === 'add') activeTool.script = evt.v;
                pushProgress();
                continue;
              }
              if (!targetOp || targetOp === 'append') {
                latestText += evt.v;
                pushProgress();
                continue;
              }
              if (targetOp === 'replace' || targetOp === 'add') {
                latestText = evt.v;
                pushProgress();
                continue;
              }
            }
          }
          if (Array.isArray(evt.v)) {
            let patched = false;
            for (const patch of evt.v) {
              if (!patch || typeof patch !== 'object') continue;
              const pp = String(patch.p || '');
              if (pp) lastPatchPath = pp;
              if (typeof patch.o === 'string') lastPatchOp = patch.o;
              if (pp === '/message/status' && patch.v === 'finished_successfully') {
                sawDone = true;
                continue;
              }
              if (typeof patch.v === 'string' && isContentTextPath(pp)) {
                if (activeToolId && toolMap.has(activeToolId)) {
                  const activeTool = toolMap.get(activeToolId);
                  if (patch.o === 'append') {
                    activeTool.script += patch.v;
                    patched = true;
                  } else if (patch.o === 'replace' || patch.o === 'add') {
                    activeTool.script = patch.v;
                    patched = true;
                  }
                  continue;
                }
                if (patch.o === 'append') {
                  latestText += patch.v;
                  patched = true;
                } else if (patch.o === 'replace' || patch.o === 'add') {
                  latestText = patch.v;
                  patched = true;
                }
              }
            }
            if (patched) {
              pushProgress();
              continue;
            }
          }

          const msg = evt.message || (evt.v && evt.v.message) || null;
          if (msg && msg.author) {
            const role = msg.author.role;
            const recipient = msg.recipient || 'all';
            const contentType = msg.content?.content_type || '';
            const textBody =
              typeof msg.content?.text === 'string'
                ? msg.content.text
                : (Array.isArray(msg.content?.parts) ? msg.content.parts.filter((p) => typeof p === 'string').join('\\n') : '');

            if (msg.status === 'finished_successfully') {
              sawDone = true;
            }

            // Never record ChatGPT's internal 'bio' memory tool into Scripts
            if (recipient === 'bio' || msg.author.name === 'bio') {
              activeToolId = null;
              continue;
            }

            if (role === 'assistant' && (recipient !== 'all' || contentType === 'code')) {
              const id = msg.id || recipient;
              activeToolId = id;
              const prev = toolMap.get(id) || { id, name: recipient !== 'all' ? recipient : 'python', script: '', output: '' };
              if (textBody.length >= prev.script.length) prev.script = textBody;
              toolMap.set(id, prev);
              pushProgress();
            } else if (role === 'tool') {
              activeToolId = null;
              const outBody = textBody || (typeof msg.metadata?.aggregate_result?.messages === 'object'
                ? JSON.stringify(msg.metadata.aggregate_result.messages)
                : '');
              if (outBody) {
                const lastTool = [...toolMap.values()].pop();
                if (lastTool) {
                  lastTool.output = outBody;
                } else {
                  toolMap.set(msg.id || 'tool_out', { id: msg.id || 'tool_out', name: msg.author.name || 'tool', script: '', output: outBody });
                }
                pushProgress();
              }
            } else if (role === 'assistant') {
              activeToolId = null;
              if (textBody && textBody.length >= latestText.length) {
                latestText = textBody;
                pushProgress();
              }
            }
          }
        }
      }
    } catch (err) {
      interruptedReason = err?.message || 'Stream interrupted';
    }

    if (interruptedReason) {
      const isRateLimit = /429|rate\\s*limit|too\\s*many|usage\\s*cap|limit\\s*of\\s*messages|quota/i.test(interruptedReason);
      emit('sse-interrupted', {
        provider: 'gpt',
        reason: interruptedReason,
        isRateLimit,
        text: latestText,
        gptTools: [...toolMap.values()]
      });
    } else if (!sawDone && (latestText.length > 0 || toolMap.size > 0)) {
      emit('sse-interrupted', {
        provider: 'gpt',
        reason: 'Stream cut off before completion',
        isRateLimit: false,
        text: latestText,
        gptTools: [...toolMap.values()]
      });
    } else if (sawDone || latestText || toolMap.size > 0) {
      emit('sse-complete', {
        provider: 'gpt',
        text: latestText,
        gptTools: [...toolMap.values()]
      });
    }
  }

  window.fetch = async function(...args) {
    const reqInfo = args[0];
    const reqInit = args[1] || {};
    const url = typeof reqInfo === 'string' ? reqInfo : (reqInfo?.url || '');
    const method = reqInit.method || (typeof reqInfo === 'object' && reqInfo?.method) || 'GET';
    const provider = matchCompletionEndpoint(url, method);

    if (provider && typeof reqInit.body === 'string') {
      const prompt = extractOutgoingUserPrompt(provider, reqInit.body);
      if (prompt) {
        emit('outgoing-prompt', { provider, prompt });
      }
    }

    const res = await origFetch.apply(this, args);

    if (!provider) return res;

    if (!res.ok) {
      if (res.status === 429) {
        emit('sse-interrupted', {
          provider,
          reason: 'HTTP 429 rate limit response',
          isRateLimit: true,
          text: '',
          rawToolBlocks: [],
          gptTools: []
        });
      }
      return res;
    }

    if ((provider === 'claude' || provider === 'gpt') && res.body && typeof res.body.tee === 'function') {
      try {
        const [forPage, forHub] = res.body.tee();
        const reader = forHub.getReader();
        if (provider === 'claude') {
          tapClaudeSseStream(reader);
        } else {
          tapGptSseStream(reader);
        }
        return new Response(forPage, {
          status: res.status,
          statusText: res.statusText,
          headers: res.headers
        });
      } catch (_) {
        return res;
      }
    }

    return res;
  };
})();
`;

function normalizeCapturedToolCalls(detail) {
  const results = [];

  if (Array.isArray(detail.rawToolBlocks)) {
    for (const tb of detail.rawToolBlocks) {
      const parsed = extractPartialToolJsonFields(tb.rawJson || '', tb.name || 'tool_use');
      if (parsed && (parsed.inputScript || tb.output)) {
        results.push({
          id: tb.id || null,
          toolName: parsed.toolName,
          title: parsed.title,
          language: parsed.language,
          inputScript: parsed.inputScript,
          output: tb.output || '',
          status: parsed.isTruncatedJson ? 'interrupted' : undefined
        });
      }
    }
  }

  if (Array.isArray(detail.gptTools)) {
    for (const gt of detail.gptTools) {
      if (gt.script || gt.output) {
        const isCanvas = /canmore|canvas|textdoc/i.test(gt.name || '');
        const trimmedScript = String(gt.script || '').trim();
        const parsedJson = (isCanvas || trimmedScript.startsWith('{'))
          ? extractPartialToolJsonFields(trimmedScript, gt.name || 'canmore')
          : null;
        results.push({
          id: gt.id || null,
          toolName: gt.name || 'python',
          title: (parsedJson && parsedJson.title) || (isCanvas ? 'canvas_document' : ''),
          language: (parsedJson && parsedJson.language) || (isCanvas ? 'markdown' : 'python'),
          inputScript: (parsedJson && parsedJson.inputScript) ? parsedJson.inputScript : (gt.script || ''),
          output: gt.output || '',
          status: (parsedJson && parsedJson.isTruncatedJson) ? 'interrupted' : undefined
        });
      }
    }
  }

  return results;
}

window.addEventListener('__ai_hub_stream_event', (event) => {
  const detail = event && event.detail;
  if (!detail || !detail.type) return;

  if (detail.type === 'outgoing-prompt' && detail.prompt) {
    ipcRenderer.send('ai-view:user-turn', {
      accountId: ACCOUNT_ID,
      providerId: PROVIDER_ID,
      text: detail.prompt
    });
    return;
  }

  if (detail.type === 'sse-start') {
    if (activeAgentWatch) activeAgentWatch.onSseStart();
    return;
  }

  sseActiveUntil = Date.now() + 5000;
  const toolCalls = normalizeCapturedToolCalls(detail);

  if (detail.type === 'sse-progress') {
    if (activeAgentWatch) activeAgentWatch.onSseProgress(detail.text || '');
    ipcRenderer.send('ai-view:stream-progress', {
      accountId: ACCOUNT_ID,
      providerId: PROVIDER_ID,
      partialText: detail.text || '',
      toolCalls
    });
  } else if (detail.type === 'sse-complete') {
    const domArtifacts = scrapeRenderedArtifactsFromDom();
    const domToolCalls = toolCalls.length > 0 ? toolCalls : scrapeRenderedToolCallsFromDom();
    captureGeneratedAssetsFromDom();
    setTimeout(() => { captureGeneratedAssetsFromDom(); }, 450);
    const domText = queryConversationDomTurns().lastAssistantText || '';
    const finalText = pickBestTurnText(detail.text || '', domText);
    lastDomAssistantHash = domText || finalText;
    domStreamingText = lastDomAssistantHash;
    if (domSettleTimer) {
      clearTimeout(domSettleTimer);
      domSettleTimer = null;
    }
    if (activeAgentWatch) activeAgentWatch.onSseComplete(finalText);
    ipcRenderer.send('ai-view:assistant-turn', {
      accountId: ACCOUNT_ID,
      providerId: PROVIDER_ID,
      text: finalText,
      toolCalls: domToolCalls,
      artifacts: domArtifacts,
      status: 'complete',
      // A full streamed reply just arrived, so this account can send messages right now
      fromLiveStream: true
    });
  } else if (detail.type === 'sse-interrupted') {
    const domArtifacts = scrapeRenderedArtifactsFromDom();
    captureGeneratedAssetsFromDom();
    const isRateLimit = detail.isRateLimit === true || (
      detail.isRateLimit !== false &&
      /429|rate\s*limit|usage\s*limit|usage\s*cap|message\s*limit|too\s*many|quota|limit\s*reached/i.test(detail.reason || '')
    );
    if (activeAgentWatch && !isRateLimit) {
      activeAgentWatch.onSseNonFatalEnd(detail.text || '');
    }
    ipcRenderer.send('ai-view:assistant-turn', {
      accountId: ACCOUNT_ID,
      providerId: PROVIDER_ID,
      text: detail.text || '',
      toolCalls: toolCalls.map((tc) => ({ ...tc, status: 'interrupted' })),
      artifacts: domArtifacts,
      status: 'interrupted',
      interruptReason: detail.reason || 'Rate limit cutoff mid-stream'
    });
    if (isRateLimit) {
      reportDetectedRateLimit(detail.reason || 'Rate limit cutoff mid-stream', 'stream');
    }
  }
});

/* ============================================================================
   2. UNIVERSAL DOM SCRAPER FOR MESSAGES, ARTIFACTS, CODE BLOCKS & FILE UPLOADS
   ============================================================================ */

function scrapeRenderedArtifactsFromDom() {
  if (!document || !document.body) return [];
  const artifacts = [];
  const seenCode = new Set();

  // 1. Extract explicit code blocks rendered inside assistant turns
  const codeEls = document.querySelectorAll('pre code');
  const recentCodeEls = [...codeEls].slice(-10);

  for (const codeEl of recentCodeEls) {
    const code = (codeEl.textContent || '').trimEnd();
    if (!code || code.length < 20 || seenCode.has(code)) continue;
    const lines = code.split(/\r?\n/);

    const cls = codeEl.className || '';
    const langMatch = cls.match(/language-([a-z0-9_+-]+)/i);
    let language = langMatch ? langMatch[1].toLowerCase() : '';

    // Check header bar inside <pre> or right above <pre> for language or filename label
    const pre = codeEl.closest('pre');
    const container = pre && pre.parentElement;
    const headerCandidates = [];
    if (pre) {
      const innerHeader = pre.querySelector('div, span');
      if (innerHeader && !innerHeader.contains(codeEl)) {
        headerCandidates.push(innerHeader.textContent || '');
      }
      if (pre.previousElementSibling) headerCandidates.push(pre.previousElementSibling.textContent || '');
    }
    if (container && container.previousElementSibling) {
      headerCandidates.push(container.previousElementSibling.textContent || '');
    }
    const headerLabel = headerCandidates.map((s) => s.trim()).filter(Boolean).join(' ').slice(0, 120);

    if (!language && headerLabel) {
      const firstWord = headerLabel.split(/\s+/)[0].toLowerCase();
      if (/^(?:html|css|javascript|js|typescript|ts|python|py|bash|sh|json|sql|yaml|rust|go|svg)$/.test(firstWord)) {
        language = firstWord;
      }
    }

    const fileMatch = headerLabel.match(/([A-Za-z0-9_./-]+\.[A-Za-z0-9]{1,6})\b/);
    if (!fileMatch && (lines.length < 4 || code.length < 40)) continue;
    if (fileMatch && lines.length < 2) continue;
    seenCode.add(code);
    artifacts.push({
      language: language || 'txt',
      filename: fileMatch ? fileMatch[1] : '',
      title: fileMatch ? fileMatch[1] : '',
      content: code
    });
  }

  // 2. Extract Claude side-panel Artifacts / ChatGPT Canvas CodeMirror editors, <pre><code>, or HTML iframe preview
  const panelEditors = document.querySelectorAll(
    '[data-testid*="artifact"] .cm-content, [class*="artifact" i] .cm-content, [class*="canvas" i] .cm-content, ' +
    '[data-testid*="artifact"] pre code, [class*="artifact" i] pre code, [class*="canvas" i] pre code'
  );
  for (const cmEl of [...panelEditors].slice(-5)) {
    const code = (cmEl.innerText || cmEl.textContent || '').trimEnd();
    if (!code || code.length < 40 || seenCode.has(code)) continue;
    seenCode.add(code);
    const panelRoot = cmEl.closest('[data-testid*="artifact"], [class*="artifact" i], [class*="canvas" i]');
    const titleEl = panelRoot && panelRoot.querySelector('[data-testid*="title" i], h1, h2, h3, header');
    const titleTxt = titleEl ? (titleEl.textContent || '').trim().slice(0, 80) : '';
    const fileMatch = titleTxt.match(/([A-Za-z0-9_./-]+\.[A-Za-z0-9]{1,6})\b/);
    artifacts.push({
      language: '',
      filename: fileMatch ? fileMatch[1] : '',
      title: titleTxt || 'artifact',
      content: code
    });
  }

  const panelIframes = document.querySelectorAll('[data-testid*="artifact"] iframe[srcdoc], [class*="artifact" i] iframe[srcdoc]');
  for (const ifr of [...panelIframes].slice(-2)) {
    const htmlCode = (ifr.getAttribute('srcdoc') || '').trimEnd();
    if (!htmlCode || htmlCode.length < 40 || seenCode.has(htmlCode)) continue;
    seenCode.add(htmlCode);
    const panelRoot = ifr.closest('[data-testid*="artifact"], [class*="artifact" i]');
    const titleEl = panelRoot && panelRoot.querySelector('[data-testid*="title" i], h1, h2, h3, header');
    const titleTxt = titleEl ? (titleEl.textContent || '').trim().slice(0, 80) : '';
    const fileMatch = titleTxt.match(/([A-Za-z0-9_./-]+\.[A-Za-z0-9]{1,6})\b/);
    artifacts.push({
      language: 'html',
      filename: fileMatch ? fileMatch[1] : '',
      title: titleTxt || 'artifact.html',
      content: htmlCode
    });
  }

  // 3. Extract prose / Markdown document artifacts (Claude Document Artifacts, ChatGPT Canvas ProseMirror, Gemini Immersive Editor)
  const prosePanels = document.querySelectorAll(
    '[data-testid*="artifact"] .prose, [data-testid*="artifact"] [class*="markdown" i], ' +
    '[class*="artifact" i] .prose, [class*="canvas" i] .ProseMirror, [data-testid*="canvas" i] .ProseMirror, ' +
    'immersive-panel [contenteditable="true"], immersive-editor'
  );
  for (const proseEl of [...prosePanels].slice(-3)) {
    const docText = (proseEl.innerText || proseEl.textContent || '').trimEnd();
    if (!docText || docText.length < 60 || seenCode.has(docText)) continue;
    seenCode.add(docText);
    const panelRoot = proseEl.closest(
      '[data-testid*="artifact"], [class*="artifact" i], [class*="canvas" i], [data-testid*="canvas" i], immersive-panel'
    ) || proseEl.parentElement;
    const titleEl = panelRoot && panelRoot.querySelector('[data-testid*="title" i], h1, h2, h3, header');
    const titleTxt = titleEl ? (titleEl.textContent || '').trim().split(/\r?\n/)[0].slice(0, 80) : '';
    const fileMatch = titleTxt.match(/([A-Za-z0-9_./-]+\.[A-Za-z0-9]{1,6})\b/);
    const slug = titleTxt
      ? `${titleTxt.toLowerCase().replace(/[^a-z0-9]+/g, '-').replace(/^-|-$/g, '').slice(0, 48) || 'document'}.md`
      : 'document.md';
    artifacts.push({
      language: 'markdown',
      filename: fileMatch ? fileMatch[1] : slug,
      title: titleTxt || slug,
      content: docText
    });
  }

  return artifacts;
}

function scrapeRenderedToolCallsFromDom() {
  if (!document || !document.body) return [];
  const results = [];
  const seen = new Set();
  // Match rendered code-execution / analysis drawers across Gemini, Claude, ChatGPT, DeepSeek, Qwen
  const toolRoots = document.querySelectorAll(
    '[data-testid*="code-execution" i], [data-testid*="analysis" i], [class*="code-execution" i], ' +
    '[class*="tool-call" i], [class*="interpreter" i], code-execution-result, executable-code-block'
  );
  for (const root of [...toolRoots].slice(-6)) {
    const codeEl = root.querySelector('pre code, pre, .cm-content');
    const script = codeEl ? (codeEl.innerText || codeEl.textContent || '').trim() : '';
    if (!script || script.length < 12 || seen.has(script)) continue;
    seen.add(script);
    const cls = (codeEl && codeEl.className) || '';
    const langMatch = cls.match(/language-([a-z0-9_+-]+)/i);
    const language = langMatch ? langMatch[1].toLowerCase() : 'python';
    const outEl = root.querySelector('[class*="output" i], [class*="stdout" i], [data-testid*="output" i]');
    const output = outEl && outEl !== codeEl ? (outEl.innerText || outEl.textContent || '').trim().slice(0, 1200) : '';
    results.push({
      toolName: language === 'bash' || language === 'sh' ? 'bash' : 'code_execution',
      language,
      title: '',
      inputScript: script,
      output,
      status: 'complete'
    });
  }
  return results;
}

const capturedGeneratedAssetKeys = new Set();
const inFlightGeneratedAssetKeys = new Set();

const GENERATED_FILENAME_RE = /([A-Za-z0-9_.\-]+\.(?:docx?|xlsx?|pptx?|pdf|odt|ods|odp|rtf|epub|pages|numbers|key|csv|tsv|txt|md|json|html?|css|js|mjs|ts|py|sql|yml|yaml|sh|xml|svg|png|jpe?g|webp|gif|zip))\b/i;

function parseContentDispositionFilename(headerValue) {
  const raw = String(headerValue || '').trim();
  if (!raw) return '';
  const utf8Match = raw.match(/filename\*\s*=\s*(?:UTF-8''|utf-8'')([^;\r\n]+)/i);
  if (utf8Match && utf8Match[1]) {
    try {
      return decodeURIComponent(utf8Match[1].trim().replace(/^["']|["']$/g, ''));
    } catch (_) {
      return utf8Match[1].trim().replace(/^["']|["']$/g, '');
    }
  }
  const quotedMatch = raw.match(/filename\s*=\s*"([^"]+)"/i);
  if (quotedMatch && quotedMatch[1]) return quotedMatch[1].trim();
  const bareMatch = raw.match(/filename\s*=\s*([^;\r\n]+)/i);
  if (bareMatch && bareMatch[1]) return bareMatch[1].trim().replace(/^["']|["']$/g, '');
  return '';
}

function extractDownloadFilename({ link, contentDisposition = '', href = '', mimeType = '' }) {
  const fromCd = parseContentDispositionFilename(contentDisposition);
  if (fromCd && fromCd.length <= 120) return fromCd;

  const dlAttr = (link.getAttribute('download') || '').trim();
  if (dlAttr && !/^download$/i.test(dlAttr) && dlAttr.length <= 120) {
    const match = dlAttr.match(GENERATED_FILENAME_RE);
    return match ? match[1] : dlAttr;
  }

  for (const candidate of [
    link.getAttribute('aria-label') || '',
    link.getAttribute('title') || '',
    link.textContent || ''
  ]) {
    const m = String(candidate).match(GENERATED_FILENAME_RE);
    if (m && m[1] && m[1].length <= 120) return m[1];
  }

  try {
    const urlObj = new URL(href, window.location.href);
    const paramName = urlObj.searchParams.get('filename') || urlObj.searchParams.get('file') || '';
    if (paramName && GENERATED_FILENAME_RE.test(paramName)) {
      return paramName.match(GENERATED_FILENAME_RE)[1];
    }
    const lastSeg = decodeURIComponent((urlObj.pathname || '').split('/').pop() || '');
    if (lastSeg && GENERATED_FILENAME_RE.test(lastSeg)) {
      return lastSeg.match(GENERATED_FILENAME_RE)[1];
    }
  } catch (_) {}

  const rawText = (link.textContent || '').trim();
  if (rawText && !/^(?:download|save|export|file)$/i.test(rawText) && rawText.length <= 120) {
    return rawText;
  }

  const extMap = {
    'application/vnd.openxmlformats-officedocument.wordprocessingml.document': 'docx',
    'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet': 'xlsx',
    'application/vnd.openxmlformats-officedocument.presentationml.presentation': 'pptx',
    'application/pdf': 'pdf',
    'text/csv': 'csv',
    'application/json': 'json',
    'text/plain': 'txt',
    'image/png': 'png',
    'image/jpeg': 'jpg'
  };
  const fallbackExt = extMap[String(mimeType || '').toLowerCase()] || '';
  return fallbackExt ? `generated-file.${fallbackExt}` : '';
}

function captureGeneratedAssetsFromDom() {
  if (!document || !document.body) return;
  const container = getLatestAssistantContainer();

  // 1. Generated images in the latest assistant turn or artifact panel
  const imgRoots = [];
  if (container) imgRoots.push(container);
  for (const panel of document.querySelectorAll('[data-testid*="artifact"], [class*="artifact" i]')) {
    imgRoots.push(panel);
  }
  const seenImgs = new Set();
  let imgIdx = 0;
  for (const root of imgRoots) {
    for (const img of root.querySelectorAll('img')) {
      if (seenImgs.has(img)) continue;
      seenImgs.add(img);
      const src = img.currentSrc || img.src || '';
      const key = `img::${src}`;
      if (!src || capturedGeneratedAssetKeys.has(key) || inFlightGeneratedAssetKeys.has(key)) continue;
      const w = img.naturalWidth || img.width || 0;
      const h = img.naturalHeight || img.height || 0;
      if (w < 160 || h < 160) continue;
      if (/avatar|profile|logo|icon/i.test(`${img.className || ''} ${img.alt || ''}`)) continue;
      inFlightGeneratedAssetKeys.add(key);
      imgIdx++;
      const altSlug = String(img.alt || '').trim().toLowerCase().replace(/[^a-z0-9]+/g, '-').replace(/^-|-$/g, '').slice(0, 28);
      const filename = `${altSlug || 'generated-image'}-${imgIdx}.png`;
      captureImageAsDataUrl(img).then((dataUrl) => {
        if (!dataUrl) return;
        capturedGeneratedAssetKeys.add(key);
        ipcRenderer.send('ai-view:asset-captured', {
          accountId: ACCOUNT_ID,
          providerId: PROVIDER_ID,
          filename,
          mimeType: 'image/png',
          base64Data: dataUrl,
          kind: 'generated'
        });
      }).catch(() => {}).finally(() => {
        inFlightGeneratedAssetKeys.delete(key);
      });
    }
  }

  // 2. Downloadable generated files (blob URLs, <a download>, or provider file endpoints) across chat & artifact panels
  const links = document.querySelectorAll('a[download], a[href^="blob:"], a[href*="/files/"], a[href*="estuary/content"], a[href*="/download" i]');
  for (const link of links) {
    if (link.closest('nav, aside, [role="navigation"]')) continue;
    const href = link.href || '';
    const key = `link::${href}`;
    if (!href || capturedGeneratedAssetKeys.has(key) || inFlightGeneratedAssetKeys.has(key)) continue;
    const hasHint = Boolean(
      link.hasAttribute('download') ||
      href.startsWith('blob:') ||
      href.includes('/files/') ||
      href.includes('estuary/content') ||
      GENERATED_FILENAME_RE.test(`${link.getAttribute('aria-label') || ''} ${link.getAttribute('title') || ''} ${link.textContent || ''}`)
    );
    if (!hasHint) continue;
    inFlightGeneratedAssetKeys.add(key);

    window.fetch(href, { credentials: 'include' })
      .then(async (res) => {
        if (!res.ok) return;
        const blob = await res.blob();
        if (!blob || blob.size === 0 || blob.size > 8 * 1024 * 1024) return;
        const contentDisposition = res.headers.get('content-disposition') || '';
        const rawMime = String(blob.type || res.headers.get('content-type') || '').split(';')[0].trim();
        const filename = extractDownloadFilename({ link, contentDisposition, href, mimeType: rawMime });
        if (!filename || filename.length > 120) return;

        const resolvedMime = (!rawMime || rawMime === 'application/octet-stream')
          ? inferMimeTypeFromFilename(filename, 'application/octet-stream')
          : rawMime;
        const isText = /^(?:text\/|application\/(?:json|javascript|xml|sql|x-sh|x-python))/i.test(resolvedMime) ||
          /\.(?:txt|md|html|css|js|ts|py|json|csv|sql|yml|yaml|sh|xml|svg)$/i.test(filename);
        if (isText) {
          const textContent = await blob.text();
          if (!textContent) return;
          capturedGeneratedAssetKeys.add(key);
          ipcRenderer.send('ai-view:asset-captured', {
            accountId: ACCOUNT_ID,
            providerId: PROVIDER_ID,
            filename,
            mimeType: resolvedMime,
            textContent,
            kind: 'generated'
          });
        } else {
          const base64Data = await new Promise((resolve) => {
            const fr = new FileReader();
            fr.onload = () => resolve(String(fr.result || ''));
            fr.onerror = () => resolve(null);
            fr.readAsDataURL(blob);
          });
          if (base64Data) {
            capturedGeneratedAssetKeys.add(key);
            ipcRenderer.send('ai-view:asset-captured', {
              accountId: ACCOUNT_ID,
              providerId: PROVIDER_ID,
              filename,
              mimeType: resolvedMime,
              base64Data,
              kind: 'generated'
            });
          }
        }
      })
      .catch(() => {})
      .finally(() => {
        inFlightGeneratedAssetKeys.delete(key);
      });
  }
}

function queryConversationDomTurns() {
  if (!document || !document.body) return { lastUserText: '', lastAssistantText: '' };
  const { hostname } = window.location;
  const userSelectors = getSelectors('userMessage', hostname);
  const assistantSelectors = getSelectors('assistantMessage', hostname);

  let lastUserText = '';
  for (const sel of userSelectors) {
    const nodes = document.querySelectorAll(sel);
    if (nodes.length > 0) {
      lastUserText = (nodes[nodes.length - 1].innerText || '').trim();
      if (lastUserText) break;
    }
  }

  let lastAssistantEl = null;
  for (const sel of assistantSelectors) {
    const nodes = document.querySelectorAll(sel);
    if (nodes.length > 0) {
      lastAssistantEl = nodes[nodes.length - 1];
      break;
    }
  }

  let lastAssistantText = '';
  if (lastAssistantEl) {
    // Reconstruct markdown fences around <pre><code> blocks so code blocks stay structured!
    lastAssistantText = serializeAssistantNodeWithCodeFences(lastAssistantEl);
  }

  return { lastUserText, lastAssistantText };
}

function serializeAssistantNodeWithCodeFences(rootEl) {
  if (!rootEl) return '';
  const clone = rootEl.cloneNode(true);
  const fences = [];
 const pres = clone.querySelectorAll('pre');
  for (const pre of pres) {
    const codeEl = pre.querySelector('code');
    const codeText = (codeEl ? codeEl.textContent : pre.textContent || '').trimEnd();
    const cls = codeEl ? (codeEl.className || '') : '';
    const langMatch = cls.match(/language-([a-z0-9_+-]+)/i);
    let lang = langMatch ? langMatch[1].toLowerCase() : '';
    if (!lang && codeEl) {
      // ChatGPT renders the language label (e.g. "agent_tool") in a header bar inside <pre> before <code>
      const headerNode = pre.querySelector('div, span');
      if (headerNode && !headerNode.contains(codeEl)) {
        const firstTok = (headerNode.textContent || '').trim().split(/\s+/)[0].toLowerCase();
        if (/^(?:agent_tool|json|html|css|js|javascript|ts|typescript|python|py|bash|sh|sql|yaml|svg)$/.test(firstTok)) {
          lang = firstTok;
        }
      }
    }
    const fenced = `\n\`\`\`${lang}\n${codeText}\n\`\`\`\n`;
    pre.replaceWith(document.createTextNode(`@@FENCE${fences.length}@@`));
 fences.push(fenced);
  }
  // Re-add markdown markers that innerText drops (headings, list bullets/numbers, bold, inline code)
 for (const h of clone.querySelectorAll('h1,h2,h3,h4,h5,h6')) {
 h.insertBefore(document.createTextNode('#'.repeat(Math.min(4, Number(h.tagName[1]))) + ' '), h.firstChild);
 }
 for (const list of clone.querySelectorAll('ul,ol')) {
 let n = 0;
 for (const li of Array.from(list.children)) {
 if (li.tagName !== 'LI') continue;
 n++;
 const host = li.firstElementChild && li.firstElementChild.tagName === 'P' ? li.firstElementChild : li;
 host.insertBefore(document.createTextNode(list.tagName === 'OL' ? n + '. ' : '- '), host.firstChild);
 }
 }
 for (const s of clone.querySelectorAll('strong, b')) {
 s.insertBefore(document.createTextNode('**'), s.firstChild);
 s.appendChild(document.createTextNode('**'));
 }
 for (const c of clone.querySelectorAll('code')) {
 c.insertBefore(document.createTextNode('`'), c.firstChild);
 c.appendChild(document.createTextNode('`'));
 }
 // Drop extended-thinking blocks so reasoning text never leaks into the captured reply
  for (const tk of clone.querySelectorAll('[data-testid*="thinking" i], [class*="thinking" i], [aria-label*="thinking" i]')) {
    tk.remove();
  }
  const thinkLabelRe = /^(?:thought for \d+\s*s|pondering|thinking)\W*$/i;
  for (const lbl of Array.from(clone.querySelectorAll('span, div, p, button'))) {
    if (!lbl.isConnected || lbl.children.length > 0) continue;
    const labelText = (lbl.textContent || '').trim();
    if (!thinkLabelRe.test(labelText)) continue;
    let box = lbl;
    for (let up = 0; up < 3; up++) {
      const parent = box.parentElement;
      if (!parent || parent === clone) break;
      const t = (parent.textContent || '').trim();
      if (t.length > 1500 || t.indexOf('```') !== -1 || !t.toLowerCase().startsWith(labelText.toLowerCase())) break;
      box = parent;
    }
    box.remove();
  }
  // Strip screen-reader prefixes, action buttons, toolbars, and timestamps before reading text
  for (const junk of clone.querySelectorAll('.sr-only, button, [role="toolbar"], time, svg, [data-testid*="action"], [data-testid*="feedback"]')) {
    junk.remove();
  }
  // A detached clone has no layout, so innerText degrades to textContent and glues blocks together.
  // Render it offscreen so line breaks between paragraphs/blocks are preserved.
  const measureHost = document.createElement('div');
  measureHost.style.cssText = 'position:fixed;left:-99999px;top:0;width:800px;pointer-events:none;';
  measureHost.appendChild(clone);
  document.body.appendChild(measureHost);
  let rendered = '';
  try { rendered = clone.innerText || ''; } finally { measureHost.remove(); }
  return (rendered || clone.textContent || '')
    .replace(/^(?:Claude responded:|ChatGPT said:)\s*/i, '')
 .replace(/@@FENCE(\d+)@@/g, (_, n) => fences[Number(n)] || '')
    .trim();
}

function captureDomConversationProgress({ forceFlushPartial = false } = {}) {
  captureGeneratedAssetsFromDom();

  // Skip redundant DOM turn commits while SSE stream tap is actively driving updates
  if (!forceFlushPartial && Date.now() < sseActiveUntil) return;

  const { lastUserText, lastAssistantText } = queryConversationDomTurns();

  if (lastUserText && lastUserText !== lastDomUserText) {
    lastDomUserText = lastUserText;
    ipcRenderer.send('ai-view:user-turn', {
      accountId: ACCOUNT_ID,
      providerId: PROVIDER_ID,
      text: lastUserText
    });
  }

  if (!lastAssistantText) return;

  if (forceFlushPartial && lastAssistantText !== lastDomAssistantHash) {
    const artifacts = scrapeRenderedArtifactsFromDom();
    ipcRenderer.send('ai-view:stream-progress', {
      accountId: ACCOUNT_ID,
      providerId: PROVIDER_ID,
      partialText: lastAssistantText,
      artifacts
    });
    return;
  }

  if (lastAssistantText !== domStreamingText) {
    domStreamingText = lastAssistantText;
    const artifacts = scrapeRenderedArtifactsFromDom();
    ipcRenderer.send('ai-view:stream-progress', {
      accountId: ACCOUNT_ID,
      providerId: PROVIDER_ID,
      partialText: domStreamingText,
      artifacts
    });

    if (domSettleTimer) clearTimeout(domSettleTimer);
    domSettleTimer = setTimeout(() => {
      if (Date.now() < sseActiveUntil) return;
      if (domStreamingText && domStreamingText !== lastDomAssistantHash) {
        lastDomAssistantHash = domStreamingText;
        const settledArtifacts = scrapeRenderedArtifactsFromDom();
        const settledToolCalls = scrapeRenderedToolCallsFromDom();
        ipcRenderer.send('ai-view:assistant-turn', {
          accountId: ACCOUNT_ID,
          providerId: PROVIDER_ID,
          text: domStreamingText,
          toolCalls: settledToolCalls,
          artifacts: settledArtifacts,
          status: 'complete'
        });
      }
    }, 2200);
  }
}

function captureFileListAsAssets(fileList, kind = 'uploaded') {
  if (!fileList || fileList.length === 0) return;
  const editor = findComposerElement();
  const promptHint = editor ? readComposerText(editor) : '';
  for (const file of fileList) {
    if (!file || !file.name || file.size > 8 * 1024 * 1024) continue;
    const rawType = String(file.type || '').trim();
    const inferredMime = inferMimeTypeFromFilename(file.name, '');
    const resolvedMime = (!rawType || rawType === 'application/octet-stream')
      ? (inferredMime || rawType)
      : rawType;
    const isText =
      /^(?:text\/|application\/(?:json|javascript|xml|sql|x-sh|x-python))/i.test(resolvedMime) ||
      /\.(?:txt|md|html|css|js|ts|jsx|tsx|py|json|csv|sql|yml|yaml|sh|xml|svg)$/i.test(file.name);
    const finalMime = resolvedMime || (isText ? 'text/plain' : 'application/octet-stream');

    const reader = new FileReader();
    if (isText) {
      reader.onload = () => {
        ipcRenderer.send('ai-view:asset-captured', {
          accountId: ACCOUNT_ID,
          providerId: PROVIDER_ID,
          filename: file.name,
          mimeType: finalMime,
          textContent: String(reader.result || ''),
          promptText: promptHint,
          kind
        });
      };
      reader.readAsText(file);
    } else {
      reader.onload = () => {
        ipcRenderer.send('ai-view:asset-captured', {
          accountId: ACCOUNT_ID,
          providerId: PROVIDER_ID,
          filename: file.name,
          mimeType: finalMime,
          base64Data: String(reader.result || ''),
          promptText: promptHint,
          kind
        });
      };
      reader.readAsDataURL(file);
    }
  }
}

/* ============================================================================
   3. JUST-IN-TIME SMART HANDOFF & IN-PAGE NEW-CHAT INTERCEPTOR
   ============================================================================ */

function findComposerElement() {
  if (!document) return null;
  for (const sel of getSelectors('composer', window.location.hostname)) {
    const el = document.querySelector(sel);
    if (!el) continue;
    const rect = el.getBoundingClientRect();
    if (rect.width > 40 && rect.height > 12) return el;
  }
  return null;
}

function findSendButton() {
  if (!document) return null;
  for (const sel of getSelectors('sendButton', window.location.hostname)) {
    const btn = document.querySelector(sel);
    if (btn && !btn.disabled && isElementVisible(btn)) return btn;
  }
  return null;
}

function readComposerText(el) {
  if (!el) return '';
  if (el.tagName === 'TEXTAREA' || el.tagName === 'INPUT') {
    return (el.value || '').trim();
  }
  return (el.innerText || el.textContent || '').trim();
}

function writeComposerText(el, newText) {
  if (!el) return false;
  el.focus();

  if (el.tagName === 'TEXTAREA' || el.tagName === 'INPUT') {
    setNativeInputValue(el, newText);
    return true;
  }

  // Select all contents inside ProseMirror / Quill / contenteditable and replace via native editing command or paste
  const selection = window.getSelection();
  if (selection) {
    const range = document.createRange();
    range.selectNodeContents(el);
    selection.removeAllRanges();
    selection.addRange(range);
  }

  let applied = false;
  try {
    const dt = new DataTransfer();
    dt.setData('text/plain', newText);
    const pasteEvt = new ClipboardEvent('paste', {
      clipboardData: dt,
      bubbles: true,
      cancelable: true
    });
    el.dispatchEvent(pasteEvt);
    if (pasteEvt.defaultPrevented) {
      applied = true;
    }
  } catch (_) {}

  if (!applied) {
    try {
      applied = document.execCommand('insertText', false, newText);
    } catch (_) {}
  }

  if (!applied) {
    el.textContent = newText;
    el.dispatchEvent(new InputEvent('input', { bubbles: true, inputType: 'insertText', data: newText }));
  }

  return true;
}

async function waitForComposerElement(timeoutMs = 4000) {
  const existing = findComposerElement();
  if (existing) return existing;
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    await new Promise((r) => setTimeout(r, 150));
    const el = findComposerElement();
    if (el) return el;
  }
  return null;
}

const HANDOFF_ENVELOPE_MARKERS = [
  '\n\n---\nContinue seamlessly from the context above and respond directly to my next message:\n\n',
  '\n\n---\nContinue seamlessly from ONLY the context above (do NOT use any saved account memories or outside chat history — respond like a first-time session) and respond directly to my next message:\n\n'
];

function isAlreadyWrappedHandoffPrompt(text) {
  const s = String(text || '');
  if (s.startsWith(FRESH_SESSION_PROMPT_PREFIX)) return true;
  return HANDOFF_ENVELOPE_MARKERS.some((m) => s.includes(m));
}

function buildAttachmentOutcomeFromResult(attachments = [], result = null) {
  const atts = Array.isArray(attachments) ? attachments : [];
  const attachedFilenames = Array.isArray(result && result.attachedFilenames) ? result.attachedFilenames : [];
  const unattachedFiles = Array.isArray(result && result.unattachedFiles) ? result.unattachedFiles : [];
  const attachedNameSet = new Set(attachedFilenames.map((n) => String(n).toLowerCase()));
  const unattachedNameSet = new Set(unattachedFiles.map((n) => String(n).toLowerCase()));
  const ok = Boolean(result && result.ok);
  const attachedAssetIds = [];
  const failedAssetIds = [];
  for (const att of atts) {
    if (!att || !att.assetId) continue;
    const fnLow = String(att.filename || '').toLowerCase();
    if (attachedNameSet.has(fnLow)) {
      attachedAssetIds.push(att.assetId);
    } else if (
      unattachedNameSet.has(fnLow) ||
      (!ok && !att.alreadyInline && !(typeof att.content === 'string' && att.content.length > 0))
    ) {
      failedAssetIds.push(att.assetId);
    }
  }
  return { ok, attachedFilenames, unattachedFiles, attachedAssetIds, failedAssetIds };
}

function queryAllDeep(root, selector) {
  const results = [];
  const visited = new Set();
  const visit = (node) => {
    if (!node || visited.has(node)) return;
    visited.add(node);
    if (typeof node.querySelectorAll === 'function') {
      for (const match of node.querySelectorAll(selector)) {
        results.push(match);
      }
      for (const el of node.querySelectorAll('*')) {
        if (el.shadowRoot) visit(el.shadowRoot);
      }
    }
  };
  visit(root);
  return results;
}

function getParentCrossingShadow(node) {
  if (!node) return null;
  if (node.parentElement) return node.parentElement;
  if (node.parentNode && node.parentNode.host) return node.parentNode.host;
  return null;
}

function getComposerScopeContainer(editor) {
  if (!editor) return document.body;
  const maxHeight = Math.max(240, window.innerHeight * 0.68);
  const hasConversationTurns = (el) => {
    if (!el || typeof el.querySelector !== 'function') return false;
    return Boolean(el.querySelector(
      '[data-message-author-role], .font-claude-message, model-response, user-query, [data-testid*="conversation-turn" i]'
    ));
  };

  let best = null;
  let cur = editor;
  for (let i = 0; i < 8 && cur; i++) {
    const parent = getParentCrossingShadow(cur);
    if (!parent || parent === document.body || parent === document.documentElement) break;
    cur = parent;
    const tag = (cur.tagName || '').toLowerCase();
    const role = typeof cur.getAttribute === 'function' ? (cur.getAttribute('role') || '').toLowerCase() : '';
    if (tag === 'main' || tag === 'nav' || tag === 'aside' || role === 'main') break;
    const r = typeof cur.getBoundingClientRect === 'function' ? cur.getBoundingClientRect() : null;
    if (r && r.height >= maxHeight) break;
    if (hasConversationTurns(cur)) break;

    if (
      tag === 'form' ||
      tag === 'fieldset' ||
      (r && r.height > 40 && (cur.querySelector('button') || queryAllDeep(cur, 'input[type="file"]').length > 0))
    ) {
      best = cur;
    }
  }

  if (best) return best;
  const form = typeof editor.closest === 'function' ? editor.closest('form') : null;
  if (form && !hasConversationTurns(form)) return form;
  return getParentCrossingShadow(editor) || document.body;
}

function countComposerAttachmentIndicators(editor) {
  const scope = getComposerScopeContainer(editor);
  if (!scope) return 0;
  const matches = queryAllDeep(scope, [
    '[data-testid*="attachment" i]',
    '[data-testid*="file-tile" i]',
    '[data-testid*="file-preview" i]',
    '[data-testid*="file-thumbnail" i]',
    '[data-testid*="file-chip" i]',
    '[data-testid*="file-card" i]',
    '[data-testid*="uploaded-file" i]',
    '[data-testid*="document" i]',
    'button[aria-label*="remove file" i]',
    'button[aria-label*="remove attachment" i]',
    'button[aria-label*="remove image" i]',
    'button[aria-label*="delete file" i]',
    'button[aria-label*="delete attachment" i]',
    'button[aria-label*="cancel upload" i]',
    '[class*="attachment" i]',
    '[class*="file-chip" i]',
    '[class*="file-card" i]',
    '[class*="file-preview" i]',
    '[class*="file-tile" i]',
    '[class*="file-item" i]',
    '[class*="uploaded-file" i]',
    '[class*="upload-item" i]',
    '[aria-label*="attached" i]',
    '[aria-label*="uploaded" i]',
    'img[src^="blob:"]',
    'img[src^="data:image/"]'
  ].join(', '));
  let visibleCount = 0;
  for (const el of matches) {
    if (el === editor || (typeof editor.contains === 'function' && editor.contains(el))) continue;
    const r = el.getBoundingClientRect();
    if (r.width > 8 && r.height > 8) visibleCount++;
  }
  return visibleCount;
}

function hasActiveUploadInComposer(editor) {
  const scope = getComposerScopeContainer(editor);
  if (!scope) return false;
  const spinners = queryAllDeep(scope, [
    '[role="progressbar"]',
    '[aria-busy="true"]',
    '[data-testid*="uploading" i]',
    '[data-testid*="upload-progress" i]',
    '[aria-label*="uploading" i]',
    '.animate-spin'
  ].join(', '));
  for (const el of spinners) {
    if (el === editor || (typeof editor.contains === 'function' && editor.contains(el))) continue;
    const r = el.getBoundingClientRect();
    if (r.width > 4 && r.height > 4) return true;
  }
  return false;
}

function getScopeNonEditorText(scope, editor) {
  if (!scope) return '';
  const chunks = [];
  const visited = new Set();
  const walk = (node) => {
    if (!node || visited.has(node)) return;
    visited.add(node);
    if (node === editor) return;
    if (node.nodeType === 3) {
      const t = (node.textContent || '').trim();
      if (t) chunks.push(t);
      return;
    }
    if (node.nodeType === 1) {
      if (typeof node.getAttribute === 'function') {
        const aria = node.getAttribute('aria-label');
        const title = node.getAttribute('title');
        if (aria) chunks.push(aria);
        if (title) chunks.push(title);
      }
      if (node.shadowRoot) walk(node.shadowRoot);
    }
    const children = node.childNodes || [];
    for (const child of children) {
      walk(child);
    }
  };
  walk(scope);
  return chunks.join(' ').toLowerCase();
}

function scopeTextMatchesFilename(curText, beforeText, filenameLower) {
  if (!filenameLower || filenameLower.length < 3 || curText === beforeText) return false;
  if (curText.includes(filenameLower) && !beforeText.includes(filenameLower)) {
    return true;
  }
  const dot = filenameLower.lastIndexOf('.');
  const stem = dot > 0 ? filenameLower.slice(0, dot) : filenameLower;
  const ext = dot > 0 ? filenameLower.slice(dot + 1) : '';
  if (stem.length >= 5) {
    const prefix = stem.slice(0, Math.min(8, stem.length));
    if (curText.includes(prefix) && (!ext || curText.includes(ext)) && !beforeText.includes(prefix)) {
      return true;
    }
  }
  return false;
}

function buildAttachmentDataTransfer(attachments = []) {
  const dt = new DataTransfer();
  const files = [];
  for (const att of attachments) {
    let bytes = null;
    if (att.base64Data) {
      const stripped = String(att.base64Data).replace(/^data:[^;]+;base64,/, '');
      const binStr = atob(stripped);
      const arr = new Uint8Array(binStr.length);
      for (let i = 0; i < binStr.length; i++) arr[i] = binStr.charCodeAt(i);
      bytes = arr;
    } else if (typeof att.content === 'string' && att.content.length > 0) {
      bytes = new TextEncoder().encode(att.content);
    }
    if (!bytes) continue;
    const filename = att.filename || 'context.txt';
    const rawMime = String(att.mimeType || '').trim();
    const fallbackMime = typeof att.content === 'string' && att.content.length > 0 && !att.base64Data
      ? 'text/plain'
      : 'application/octet-stream';
    const mimeType = (!rawMime || rawMime === 'application/octet-stream')
      ? inferMimeTypeFromFilename(filename, rawMime || fallbackMime)
      : rawMime;
    const file = new File([bytes], filename, { type: mimeType });
    dt.items.add(file);
    files.push(file);
  }
  return { dt, files };
}

function findCompatibleFileInputs(files = [], editor = null) {
  const allInputs = queryAllDeep(document, 'input[type="file"]');
  const scope = editor ? getComposerScopeContainer(editor) : null;
  const nearAncestors = new Set();
  let anc = scope;
  for (let i = 0; i < 3 && anc; i++) {
    anc = getParentCrossingShadow(anc);
    if (!anc || anc === document.body || anc === document.documentElement) break;
    nearAncestors.add(anc);
  }

  const getScopeRank = (input) => {
    if (scope && typeof scope.contains === 'function' && scope.contains(input)) return 0;
    let cur = input;
    for (let i = 0; i < 12 && cur; i++) {
      if (scope && cur === scope) return 0;
      if (nearAncestors.has(cur)) return 1;
      cur = getParentCrossingShadow(cur);
    }
    return 2;
  };

  return allInputs
    .filter((input) => {
      if (input.disabled) return false;
      if (files.length > 1 && !input.multiple) return false;
      return isFileInputAcceptCompatible(input.getAttribute('accept'), files);
    })
    .sort((a, b) => {
      const scopeDiff = getScopeRank(a) - getScopeRank(b);
      if (scopeDiff !== 0) return scopeDiff;
      // Prefer unrestricted inputs (empty accept or */*) over narrow ones
      const aAcc = (a.getAttribute('accept') || '').trim();
      const bAcc = (b.getAttribute('accept') || '').trim();
      const aUnrestricted = !aAcc || aAcc === '*/*' ? 0 : 1;
      const bUnrestricted = !bAcc || bAcc === '*/*' ? 0 : 1;
      return aUnrestricted - bUnrestricted;
    });
}

async function attachBatchToComposer(editor, attachments = []) {
  if (!Array.isArray(attachments) || attachments.length === 0) {
    return { attachedCount: 0, verified: false, attachedFilenames: new Set() };
  }

  let dt;
  let files;
  try {
    ({ dt, files } = buildAttachmentDataTransfer(attachments));
  } catch (_) {
    return { attachedCount: 0, verified: false, attachedFilenames: new Set() };
  }
  if (!files || files.length === 0) {
    return { attachedCount: 0, verified: false, attachedFilenames: new Set() };
  }

  const scope = getComposerScopeContainer(editor);
  const beforeIndicators = countComposerAttachmentIndicators(editor);
  const beforeScopeText = getScopeNonEditorText(scope, editor);
  const hadUploadSpinner = hasActiveUploadInComposer(editor);
  const fileNamesLower = files.map((f) => String(f.name || '').toLowerCase()).filter(Boolean);
  const waitForMount = async (maxMs = 1500) => {
    const deadline = Date.now() + maxMs;
    while (Date.now() < deadline) {
      if (countComposerAttachmentIndicators(editor) > beforeIndicators) {
        return true;
      }
      if (!hadUploadSpinner && hasActiveUploadInComposer(editor)) {
        return true;
      }
      if (scope) {
        const curScopeText = getScopeNonEditorText(scope, editor);
        if (fileNamesLower.some((fn) => scopeTextMatchesFilename(curScopeText, beforeScopeText, fn))) {
          return true;
        }
      }
      await new Promise((r) => setTimeout(r, 110));
    }
    return false;
  };

  let mounted = false;

  // Strategy 1: Compatible <input type="file">
  const compatibleInputs = findCompatibleFileInputs(files, editor);
  for (const fileInput of compatibleInputs) {
    try {
      try { fileInput.value = ''; } catch (_) {}
      fileInput.files = dt.files;
      fileInput.dispatchEvent(new Event('input', { bubbles: true }));
      fileInput.dispatchEvent(new Event('change', { bubbles: true }));
      if (await waitForMount(1500)) {
        mounted = true;
        break;
      }
    } catch (_) {}
  }

  // Strategy 2: Paste DataTransfer directly onto the composer
  if (!mounted && editor) {
    try {
      editor.focus();
      const pasteEvt = new ClipboardEvent('paste', {
        clipboardData: dt,
        bubbles: true,
        cancelable: true
      });
      editor.dispatchEvent(pasteEvt);
      if (await waitForMount(1500)) {
        mounted = true;
      }
    } catch (_) {}
  }

  // Strategy 3: Drag-and-drop DataTransfer onto the composer or scope dropzone
  if (!mounted && editor) {
    const dropTarget = (scope && scope !== document.body) ? scope : (editor.closest('form') || editor);
    for (const target of (dropTarget === editor ? [editor] : [editor, dropTarget])) {
      if (!target) continue;
      try {
        for (const evtName of ['dragenter', 'dragover', 'drop']) {
          target.dispatchEvent(new DragEvent(evtName, {
            dataTransfer: dt,
            bubbles: true,
            cancelable: true
          }));
        }
        if (await waitForMount(1500)) {
          mounted = true;
          break;
        }
      } catch (_) {}
    }
  }

  if (!mounted) {
    return { attachedCount: 0, verified: false, attachedFilenames: new Set() };
  }

  // Wait for upload progress indicators to finish before submitting
  const uploadDeadline = Date.now() + 3500;
  while (Date.now() < uploadDeadline && hasActiveUploadInComposer(editor)) {
    await new Promise((r) => setTimeout(r, 180));
  }

  return {
    attachedCount: files.length,
    verified: true,
    attachedFilenames: new Set(fileNamesLower)
  };
}

async function attachFilesToComposer(editor, attachments = []) {
  if (!Array.isArray(attachments) || attachments.length === 0) {
    return { attachedCount: 0, verified: false, attachedFilenames: new Set() };
  }

  const isBinaryNonInline = (a) => Boolean(a && !a.alreadyInline && !(typeof a.content === 'string' && a.content.length > 0));
  const batchKey = (list) => list.map((a) => String(a && a.filename || '').toLowerCase()).sort().join('\0');
  const triedBatches = new Set();
  const tryBatch = async (list) => {
    if (!list || list.length === 0) return null;
    const key = batchKey(list);
    if (triedBatches.has(key)) return null;
    triedBatches.add(key);
    const res = await attachBatchToComposer(editor, list);
    return res && res.verified ? res : null;
  };

  // Prioritize non-inline binary files first inside the batch so alreadyInline text files never starve them
  const ordered = [
    ...attachments.filter((a) => isBinaryNonInline(a)),
    ...attachments.filter((a) => !a.alreadyInline && !isBinaryNonInline(a)),
    ...attachments.filter((a) => a.alreadyInline)
  ];

  const fullAttempt = await tryBatch(ordered);
  if (fullAttempt) return fullAttempt;

  // Retry with non-inline attachments, then binary/images, then high-priority items
  const nonInline = ordered.filter((a) => !a.alreadyInline);
  const nonInlineAttempt = await tryBatch(nonInline);
  if (nonInlineAttempt) return nonInlineAttempt;

  const binaryOrImages = ordered.filter((a) => isBinaryNonInline(a) || (a.base64Data && /^image\//i.test(a.mimeType || '')));
  const binAttempt = await tryBatch(binaryOrImages);
  if (binAttempt) return binAttempt;

  const highPriority = ordered.filter((a) => a.priority === 'high' || a.kind === 'generated' || a.isPartial);
  const priorityAttempt = await tryBatch(highPriority);
  if (priorityAttempt) return priorityAttempt;

  // Last-resort: attach non-inline binary files, remaining non-inline files, and high-priority items individually
  const individualPool = [];
  const seenNames = new Set();
  for (const att of [...binaryOrImages, ...nonInline, ...highPriority]) {
    if (!att) continue;
    const fnKey = String(att.filename || '').toLowerCase();
    if (fnKey && seenNames.has(fnKey)) continue;
    if (fnKey) seenNames.add(fnKey);
    individualPool.push(att);
  }

  if (individualPool.length >= 1) {
    const mountedNames = new Set();
    let mountedCount = 0;
    for (const att of individualPool) {
      const single = await tryBatch([att]);
      if (single) {
        mountedCount += single.attachedCount;
        for (const fn of single.attachedFilenames) mountedNames.add(fn);
      }
    }
    if (mountedCount > 0) {
      return { attachedCount: mountedCount, verified: true, attachedFilenames: mountedNames };
    }
  }

  return { attachedCount: 0, verified: false, attachedFilenames: new Set() };
}

async function waitForSendReadyAfterUpload(timeoutMs = 10_000) {
  // Give the provider UI ~950ms to start async upload/chip rendering, then poll until Send is enabled
  await new Promise((r) => setTimeout(r, 950));
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    const sendBtn = findSendButton();
    const uploadingIndicator = document.querySelector('[aria-label*="uploading" i], [data-testid*="upload-progress" i], .animate-spin');
    if (sendBtn && !sendBtn.disabled && !uploadingIndicator) {
      return sendBtn;
    }
    await new Promise((r) => setTimeout(r, 250));
  }
  return findSendButton();
}

async function applyHandoffToComposerAndSubmit({
  combinedPrompt,
  attachments = [],
  badgeLabel = '',
  showOverlay = true,
  overlayTitle = 'Continuing conversation...'
}) {
  if (showOverlay) {
    showHandoffOverlay({
      title: overlayTitle,
      detail: 'Locating chat composer...'
    });
  }
  const editor = await waitForComposerElement(6500);
  if (!editor) {
    if (showOverlay) hideHandoffOverlay();
    return { ok: false, unattachedFiles: [], attachedFilenames: [], error: 'Chat composer not ready' };
  }

  handoffInProgress = true;
  try {
    if (showOverlay && Array.isArray(attachments) && attachments.length > 0) {
      showHandoffOverlay({
        title: overlayTitle,
        detail: `Attaching ${attachments.length} file${attachments.length === 1 ? '' : 's'}...`
      });
    }
    const attachResult = await attachFilesToComposer(editor, attachments);
    const mountedNames = attachResult.attachedFilenames || new Set();
    const attachedFilenames = attachments
      .filter((a) => a && attachResult.verified && mountedNames.has(String(a.filename || '').toLowerCase()))
      .map((a) => a.filename);

    // Include any non-inline text files that were NOT verified as mounted in the UI
    // directly in the prompt so generated files from the previous account are never lost!
    let finalText = combinedPrompt;
    if (attachments.length > 0) {
      const fallbackTextFiles = attachments
        .filter((a) => {
          if (a.alreadyInline) return false;
          if (typeof a.content !== 'string' || a.content.length === 0) return false;
          return !attachResult.verified || !mountedNames.has(String(a.filename || '').toLowerCase());
        })
        .map((a) => `\n\n### Attached File: ${a.filename}\n\`\`\`\n${a.content}\n\`\`\``)
        .join('');
      if (fallbackTextFiles) {
        finalText = `${fallbackTextFiles}\n\n${combinedPrompt}`;
      }
    }

    const unattachedFiles = attachments
      .filter((a) => {
        if (!a || a.alreadyInline) return false;
        const hasTextContent = typeof a.content === 'string' && a.content.length > 0;
        if (hasTextContent) return false;
        return !attachResult.verified || !mountedNames.has(String(a.filename || '').toLowerCase());
      })
      .map((a) => a.filename)
      .filter(Boolean);

    writeComposerText(editor, finalText);

    if (unattachedFiles.length > 0) {
      if (showOverlay) hideHandoffOverlay();
      showSubtleBadge(
        `AI Hub: please attach manually before sending — ${unattachedFiles.join(', ')}`,
        6500,
        { isWarning: true }
      );
      return { ok: false, unattachedFiles, attachedFilenames };
    }

    if (badgeLabel) {
      const attachNote = attachResult.verified ? ` · ${attachResult.attachedCount} file${attachResult.attachedCount === 1 ? '' : 's'} attached` : '';
      showSubtleBadge(`${badgeLabel}${attachNote}`, 3400);
    }

    handoffBypassUntil = Date.now() + (attachResult.verified ? 12_000 : 4500);
    if (showOverlay) {
      showHandoffOverlay({
        title: overlayTitle,
        detail: attachResult.verified ? 'Waiting for uploads to finish...' : 'Submitting prompt...'
      });
    }
    const sendBtn = attachResult.verified
      ? await waitForSendReadyAfterUpload(10_000)
      : await (async () => {
          await new Promise((r) => setTimeout(r, 140));
          let btn = findSendButton();
          if (!btn) {
            const btnDeadline = Date.now() + 1500;
            while (Date.now() < btnDeadline && !btn) {
              await new Promise((r) => setTimeout(r, 150));
              btn = findSendButton();
            }
          }
          return btn;
        })();

    if (showOverlay) {
      showHandoffOverlay({
        title: overlayTitle,
        detail: 'Submitting prompt...'
      });
    }
    if (sendBtn && !sendBtn.disabled) {
      sendBtn.click();
    } else {
      editor.focus();
      editor.dispatchEvent(new KeyboardEvent('keydown', {
        key: 'Enter',
        code: 'Enter',
        keyCode: 13,
        which: 13,
        bubbles: true,
        cancelable: true
      }));
    }
    if (showOverlay) hideHandoffOverlay();
    return { ok: true, unattachedFiles: [], attachedFilenames };
  } finally {
    if (showOverlay) hideHandoffOverlay();
    setTimeout(() => {
      handoffInProgress = false;
    }, 300);
  }
}

function sendOriginalPromptAfterWrapFailure(editor, userPrompt) {
  handoffBypassUntil = Date.now() + 2500;
  showSubtleBadge('AI Hub could not frame this request; sending the original message.', 4500, { isWarning: true });
  writeComposerText(editor, userPrompt);
  ipcRenderer.send('ai-view:direct-user-sent', {
    accountId: ACCOUNT_ID,
    providerId: PROVIDER_ID,
    userPrompt,
    threadPrompt: userPrompt
  });
  const sendBtn = findSendButton();
  if (sendBtn && !sendBtn.disabled) {
    sendBtn.click();
  } else {
    editor.focus();
    editor.dispatchEvent(new KeyboardEvent('keydown', {
      key: 'Enter',
      code: 'Enter',
      keyCode: 13,
      which: 13,
      bubbles: true,
      cancelable: true
    }));
  }
}

async function interceptPromptSendForDirectAgent(event) {
  if (!directAgentMeta.enabled) return false;
  if (handoffInProgress || Date.now() < handoffBypassUntil) return false;

  const editor = findComposerElement();
  if (!editor) return false;

  const userPrompt = readComposerText(editor);
  if (!userPrompt) return false;

  const beforeTurns = queryConversationDomTurns();
  const beforeImageUrls = collectVisibleGeneratedImageUrls();
  const reqId = `direct_${Date.now()}_${Math.random().toString(36).slice(2, 6)}`;

  // If the composer already holds a prepared handoff prompt (e.g. user manually attached a file after partial mount),
  // let the native Send go through without double-wrapping and confirm sync.
  if (contextSyncMeta.needsHandoff && isAlreadyWrappedHandoffPrompt(userPrompt)) {
    contextSyncMeta.needsHandoff = false;
    contextSyncMeta.syncedRevision = contextSyncMeta.revision;
    directAgentMeta.seeded = true;
    ipcRenderer.send('ai-view:handoff-applied', {
      accountId: ACCOUNT_ID,
      providerId: PROVIDER_ID,
      ok: true,
      manualRetry: true
    });
    startActiveAgentTurnWatcher({
      requestId: reqId,
      expectImage: false,
      isDirectAgent: true,
      beforeAssistantText: beforeTurns.lastAssistantText || '',
      beforeImageUrls
    });
    return true;
  }

  // Frame every turn explicitly so stale history cannot replace the current user request.
  event.preventDefault();
  event.stopImmediatePropagation();

  const overlayTitle = contextSyncMeta.needsHandoff
    ? `Preparing ${contextSyncMeta.contextName || 'context'} handoff...`
    : 'Linking workspace tools...';
  showHandoffOverlay({
    title: overlayTitle,
    detail: 'Compiling context...'
  });

  handoffInProgress = true;
  try {
    let compiled = null;
    if (contextSyncMeta.needsHandoff) {
      compiled = await ipcRenderer.invoke('ai-view:compile-handoff', {
        accountId: ACCOUNT_ID,
        providerId: PROVIDER_ID,
        userPrompt
      });
    }

    const prep = await ipcRenderer.invoke('ai-view:prepare-direct-agent-prompt', {
      accountId: ACCOUNT_ID,
      providerId: PROVIDER_ID,
      userPrompt
    });

    if ((!prep || !prep.armed) && (!compiled || !compiled.needed)) {
      hideHandoffOverlay();
      contextSyncMeta.needsHandoff = false;
      contextSyncMeta.syncedRevision = contextSyncMeta.revision;
      handoffBypassUntil = Date.now() + 2500;
      const sendBtn = findSendButton();
      if (sendBtn) sendBtn.click();
      return true;
    }

    let finalCombined = userPrompt;
    let attachments = [];
    if (compiled && compiled.needed && compiled.combinedPrompt) {
      attachments = compiled.attachments || [];
      if (prep && prep.needsWrap && prep.combinedPrompt) {
        if (prep.currentTurnOnly) {
          finalCombined = `${prep.combinedPrompt}\n\n---\n${compiled.combinedPrompt}`;
        } else {
          const marker = '\n\n---\nUser request:\n';
          const markerIdx = prep.combinedPrompt.indexOf(marker);
          const headerPart = markerIdx !== -1 ? prep.combinedPrompt.slice(0, markerIdx) : prep.combinedPrompt;
          finalCombined = `${headerPart}\n\n---\n${compiled.combinedPrompt}`;
        }
      } else {
        finalCombined = compiled.combinedPrompt;
      }
    } else if (prep && prep.needsWrap && prep.combinedPrompt) {
      finalCombined = prep.combinedPrompt;
    }

    directAgentMeta.seeded = true;
    const badge = prep && prep.currentTurnOnly
      ? 'AI Hub Agent: current request framed'
      : compiled && compiled.needed
      ? `AI Hub: synced ${contextSyncMeta.contextName}`
      : (directAgentMeta.workspaceName
        ? `AI Hub Agent: linked to ${directAgentMeta.workspaceName}`
        : 'AI Hub Agent: local tools active');
    const result = await applyHandoffToComposerAndSubmit({
      combinedPrompt: finalCombined,
      attachments,
      badgeLabel: badge,
      showOverlay: !(prep && prep.currentTurnOnly),
      overlayTitle
    });

    if (compiled && compiled.needed) {
      const outcome = buildAttachmentOutcomeFromResult(attachments, result);
      ipcRenderer.send('ai-view:handoff-applied', {
        accountId: ACCOUNT_ID,
        providerId: PROVIDER_ID,
        ok: outcome.ok,
        attachedFilenames: outcome.attachedFilenames,
        unattachedFiles: outcome.unattachedFiles,
        attachedAssetIds: outcome.attachedAssetIds,
        failedAssetIds: outcome.failedAssetIds,
        toRevision: compiled.toRevision || contextSyncMeta.revision
      });
    }

    if (result && result.ok) {
      if (compiled && compiled.needed) {
        contextSyncMeta.needsHandoff = false;
        contextSyncMeta.syncedRevision = compiled.toRevision || contextSyncMeta.revision;
      }
      if (prep && prep.currentTurnOnly) {
        ipcRenderer.send('ai-view:direct-user-sent', {
          accountId: ACCOUNT_ID,
          providerId: PROVIDER_ID,
          userPrompt,
          threadPrompt: finalCombined
        });
      }
      startActiveAgentTurnWatcher({
        requestId: reqId,
        expectImage: false,
        isDirectAgent: true,
        beforeAssistantText: beforeTurns.lastAssistantText || '',
        beforeImageUrls
      });
    } else if (compiled && compiled.needed) {
      contextSyncMeta.needsHandoff = true;
    } else if (prep && prep.currentTurnOnly) {
      sendOriginalPromptAfterWrapFailure(editor, userPrompt);
    }
  } catch (_) {
    sendOriginalPromptAfterWrapFailure(editor, userPrompt);
  } finally {
    hideHandoffOverlay();
    handoffInProgress = false;
  }
  return true;
}

async function interceptPromptSendForSmartHandoff(event) {
  if (!contextSyncMeta.needsHandoff) return;
  if (handoffInProgress || Date.now() < handoffBypassUntil) return;

  const editor = findComposerElement();
  if (!editor) return;

  const userPrompt = readComposerText(editor);
  if (!userPrompt) return;

  if (isAlreadyWrappedHandoffPrompt(userPrompt)) {
    contextSyncMeta.needsHandoff = false;
    contextSyncMeta.syncedRevision = contextSyncMeta.revision;
    ipcRenderer.send('ai-view:handoff-applied', {
      accountId: ACCOUNT_ID,
      providerId: PROVIDER_ID,
      ok: true,
      manualRetry: true
    });
    return;
  }

  // Pause immediate raw send while compiling smart handoff delta
  event.preventDefault();
  event.stopImmediatePropagation();

  const overlayTitle = `Preparing ${contextSyncMeta.contextName || 'context'} handoff...`;
  showHandoffOverlay({
    title: overlayTitle,
    detail: 'Compiling context...'
  });

  handoffInProgress = true;
  try {
    const compiled = await ipcRenderer.invoke('ai-view:compile-handoff', {
      accountId: ACCOUNT_ID,
      providerId: PROVIDER_ID,
      userPrompt
    });

    if (!compiled || !compiled.needed || !compiled.combinedPrompt) {
      hideHandoffOverlay();
      contextSyncMeta.needsHandoff = false;
      contextSyncMeta.syncedRevision = contextSyncMeta.revision;
      handoffBypassUntil = Date.now() + 3000;
      const sendBtn = findSendButton();
      if (sendBtn) sendBtn.click();
      return;
    }

    const savedNote = compiled.stats && compiled.stats.savedPercent > 0
      ? ` (${compiled.stats.savedPercent}% tokens saved)`
      : '';
    const attachments = compiled.attachments || [];
    const result = await applyHandoffToComposerAndSubmit({
      combinedPrompt: compiled.combinedPrompt,
      attachments,
      badgeLabel: `AI Hub: synced ${contextSyncMeta.contextName}${savedNote}`,
      overlayTitle
    });

    const outcome = buildAttachmentOutcomeFromResult(attachments, result);
    ipcRenderer.send('ai-view:handoff-applied', {
      accountId: ACCOUNT_ID,
      providerId: PROVIDER_ID,
      ok: outcome.ok,
      attachedFilenames: outcome.attachedFilenames,
      unattachedFiles: outcome.unattachedFiles,
      attachedAssetIds: outcome.attachedAssetIds,
      failedAssetIds: outcome.failedAssetIds,
      toRevision: compiled.toRevision || contextSyncMeta.revision
    });

    if (outcome.ok) {
      contextSyncMeta.needsHandoff = false;
      contextSyncMeta.syncedRevision = compiled.toRevision || contextSyncMeta.revision;
    } else {
      contextSyncMeta.needsHandoff = true;
    }
  } catch (_) {
    handoffBypassUntil = Date.now() + 3000;
  } finally {
    hideHandoffOverlay();
    handoffInProgress = false;
  }
}

function isNativeNoMemoryChatActive() {
  const search = String(window.location.search || '').toLowerCase();
  if (
    search.includes('temporary-chat=true') ||
    search.includes('private=true') ||
    search.includes('incognito=true')
  ) {
    return true;
  }
  if (tempChatToggleActivatedForUrl === window.location.href) {
    return true;
  }
  return false;
}

let tempChatToggleActivatedForUrl = '';

function tryEnableTemporaryNoMemoryMode() {
  if (accountConfig.disableAiMemory === false) return;
  if (!document || !document.body) return;
  if (isNativeNoMemoryChatActive()) return;
  if (hasHumanVerificationGate()) return;

  const { hostname, pathname } = window.location;
  const provider = providerForHostname(hostname);
  if (!provider || provider !== PROVIDER_ID) return;
  // Only toggle temporary/incognito mode on a brand-new blank chat before any turns exist
  const isBlankChat = pathname === '/' || pathname === '/new' || pathname === '/app' || /^\/u\/\d+\/app\/?$/.test(pathname);
  if (!isBlankChat) return;
  if (!findComposerElement()) return;
  const turns = queryConversationDomTurns();
  if (turns.lastUserText || turns.lastAssistantText) return;

  const selectors = [
    'button[data-test-id="temp-chat-button"]',
    'button[data-testid*="temporary-chat" i]',
    'button[data-testid*="incognito" i]',
    'button[aria-label="Temporary chat" i]',
    'button[aria-label*="Turn on temporary chat" i]',
    'button[aria-label*="Enable temporary chat" i]',
    'button[aria-label*="Temporary chat" i]',
    'button[mattooltip*="Temporary chat" i]',
    'button[aria-label*="Incognito chat" i]',
    'button[aria-label*="Private chat" i]'
  ];
  for (const sel of selectors) {
    let nodes;
    try {
      nodes = document.querySelectorAll(sel);
    } catch (_) {
      continue;
    }
    for (const btn of nodes) {
      if (!isSidebarControlRenderable(btn)) continue;
      const ariaLabel = String(btn.getAttribute('aria-label') || '').toLowerCase();
      if (/turn\s+off|disable|exit|leave/i.test(ariaLabel)) {
        tempChatToggleActivatedForUrl = window.location.href;
        return;
      }
      const pressed = String(btn.getAttribute('aria-pressed') || '').toLowerCase();
      const state = String(btn.getAttribute('data-state') || '').toLowerCase();
      if (pressed === 'true' || state === 'on' || state === 'checked' || state === 'active') {
        tempChatToggleActivatedForUrl = window.location.href;
        return;
      }
      tempChatToggleActivatedForUrl = window.location.href;
      try {
        btn.click();
      } catch (_) {}
      return;
    }
  }
}

function maybeWrapFirstTurnForNoMemory(event) {
  if (accountConfig.disableAiMemory === false) return false;
  if (contextSyncMeta.needsHandoff || directAgentMeta.enabled) return false;
  if (handoffInProgress || Date.now() < handoffBypassUntil) return false;
  if (isNativeNoMemoryChatActive()) return false;

  const editor = findComposerElement();
  if (!editor) return false;
  const userPrompt = readComposerText(editor);
  if (!userPrompt || isAlreadyWrappedHandoffPrompt(userPrompt)) return false;

  // Only on the very first message of a fresh chat (no previous user/assistant messages in DOM)
  const turns = queryConversationDomTurns();
  if (turns.lastUserText || turns.lastAssistantText || lastDomUserText || lastDomAssistantHash) {
    return false;
  }

  const wrapped = `${FRESH_SESSION_PROMPT_PREFIX}${userPrompt}`;
  if (event && event.type === 'keydown') {
    event.preventDefault();
    event.stopImmediatePropagation();
    handoffBypassUntil = Date.now() + 2500;
    writeComposerText(editor, wrapped);
    setTimeout(() => {
      const sendBtn = findSendButton();
      if (sendBtn) sendBtn.click();
    }, 35);
    return true;
  }

  // Click on Send button: update composer text synchronously before click handler dispatches
  handoffBypassUntil = Date.now() + 2500;
  writeComposerText(editor, wrapped);
  return true;
}

function isInPageNewChatTrigger(target) {
  if (!target || typeof target.closest !== 'function') return false;
  const clickable = target.closest('a, button, [role="button"]');
  if (!clickable) return false;

  const href = (clickable.getAttribute('href') || '').trim();
  const testId = (clickable.getAttribute('data-testid') || '').toLowerCase();
  const aria = (clickable.getAttribute('aria-label') || '').toLowerCase();
  const txt = (clickable.textContent || '').trim().toLowerCase();

  if (testId.includes('new-chat') || testId.includes('create-new-chat')) return true;
  if (aria === 'new chat' || aria.startsWith('new chat')) return true;
  if (txt === 'new chat' || txt === 'start new chat') return true;
  if (href === '/new' && window.location.hostname.endsWith('claude.ai') && window.location.pathname !== '/new') {
    return true;
  }
  return false;
}

function installInteractionListeners() {
  // 0. If the user explicitly clicks the AI's own sidebar toggle button, respect their choice and stop auto-collapsing
  document.addEventListener('pointerdown', (e) => {
    if (!e.isTrusted) return;
    if (isAiSidebarControlTarget(e.target)) {
      aiSidebarUserTouched = true;
      aiSidebarAutoCollapseState = 'user-touched';
    }
  }, true);

  // 1. Capture file uploads, drops, and pasted files (skip our own handoff attachment injection)
  document.addEventListener('change', (e) => {
    if (handoffInProgress) return;
    if (e.target && e.target.tagName === 'INPUT' && e.target.type === 'file') {
      captureFileListAsAssets(e.target.files, 'uploaded');
    }
  }, true);

  document.addEventListener('drop', (e) => {
    if (handoffInProgress) return;
    if (e.dataTransfer && e.dataTransfer.files && e.dataTransfer.files.length > 0) {
      captureFileListAsAssets(e.dataTransfer.files, 'uploaded');
    }
  }, true);

  document.addEventListener('paste', (e) => {
    if (handoffInProgress) return;
    if (e.clipboardData && e.clipboardData.files && e.clipboardData.files.length > 0) {
      captureFileListAsAssets(e.clipboardData.files, 'uploaded');
    }
  }, true);

  // 2. Intercept Enter in composer for Direct-Chat Agent or Just-In-Time smart context handoff
  document.addEventListener('keydown', (e) => {
    if (e.key !== 'Enter' || e.shiftKey || e.ctrlKey || e.altKey || e.metaKey || e.isComposing) {
      return;
    }
    const editor = findComposerElement();
    if (!editor) return;
    if (editor === e.target || editor.contains(e.target)) {
      if (directAgentMeta.enabled && !handoffInProgress && Date.now() >= handoffBypassUntil) {
        interceptPromptSendForDirectAgent(e);
        return;
      }
      if (contextSyncMeta.needsHandoff) {
        interceptPromptSendForSmartHandoff(e);
        return;
      }
      maybeWrapFirstTurnForNoMemory(e);
    }
  }, true);

  // 3. Intercept Send button clicks AND in-page "New chat" clicks
  document.addEventListener('click', (e) => {
    if ((contextSyncMeta.interceptInPageNewChat || directAgentMeta.enabled) && isInPageNewChatTrigger(e.target)) {
      directAgentMeta.seeded = false;
      // Let the page open its new chat normally; just tell the hub to start a clean memory
      ipcRenderer.send('ai-view:new-chat-requested', {
        accountId: ACCOUNT_ID,
        providerId: PROVIDER_ID
      });
      return;
    }

    if (handoffInProgress || Date.now() < handoffBypassUntil) {
      return;
    }
    const sendBtn = findSendButton();
    if (sendBtn && (sendBtn === e.target || sendBtn.contains(e.target))) {
      if (directAgentMeta.enabled) {
        interceptPromptSendForDirectAgent(e);
        return;
      }
      if (contextSyncMeta.needsHandoff) {
        interceptPromptSendForSmartHandoff(e);
        return;
      }
      maybeWrapFirstTurnForNoMemory(e);
    }
  }, true);
}

const ssoClickedSteps = new Map();
let ssoClickInFlight = false;
let lastReportedGateUrl = '';
let lastReportedPopupGateKey = '';

function isElementVisible(el) {
  if (!el || el.disabled) return false;
  if (
    typeof el.getAttribute === 'function' &&
    (el.getAttribute('aria-disabled') === 'true' ||
      el.getAttribute('aria-busy') === 'true' ||
      el.getAttribute('data-loading') === 'true')
  ) {
    return false;
  }
  const style = window.getComputedStyle(el);
  if (style.display === 'none' || style.visibility === 'hidden' || style.opacity === '0') return false;
  const rect = el.getBoundingClientRect();
  return rect.width > 8 && rect.height > 8;
}

/**
 * Detect any anti-bot, CAPTCHA, or human-verification challenge on the page.
 * If present, automation halts immediately so the user can complete it directly in the visible UI.
 */
function hasHumanVerificationGate() {
  if (!document) return false;
  const title = (document.title || '').toLowerCase();
  if (/just a moment|attention required|security check|verify you are human/i.test(title)) {
    return true;
  }
  for (const sel of getSelectors('humanChallenge', window.location.hostname)) {
    const el = document.querySelector(sel);
    if (el && isElementVisible(el)) return true;
  }
  return false;
}

function findClickableByText(selector, regex) {
  const nodes = document.querySelectorAll(selector);
  for (const node of nodes) {
    if (!isElementVisible(node)) continue;
    const txt = (node.innerText || node.textContent || '').replace(/\s+/g, ' ').trim();
    if (regex.test(txt)) return node;
  }
  return null;
}

function hasGooglePopupRetryPrompt() {
  if (!document || !document.body) return false;
  return isGooglePopupRetryPromptText(document.body.innerText || '');
}

async function performTrustedElementClick(element, { isRetry = false, previousClickAt = 0 } = {}) {
  if (!element || !document || !document.body) return { clicked: false, skipped: true };
  if (window.innerWidth < 20 || window.innerHeight < 20) {
    return { clicked: false, skipped: true };
  }

  let rect = element.getBoundingClientRect();
  if (
    rect.top < 0 ||
    rect.left < 0 ||
    rect.bottom > window.innerHeight ||
    rect.right > window.innerWidth
  ) {
    try {
      element.scrollIntoView({ block: 'center', inline: 'center', behavior: 'instant' });
    } catch (_) {
      element.scrollIntoView(false);
    }
    rect = element.getBoundingClientRect();
  }

  if (rect.width <= 4 || rect.height <= 4) {
    return { clicked: false, skipped: true };
  }

  const cx = Math.round(rect.left + rect.width / 2);
  const cy = Math.round(rect.top + rect.height / 2);
  const inViewport =
    cx >= 1 &&
    cy >= 1 &&
    cx < window.innerWidth &&
    cy < window.innerHeight;

  let canHitPoint = false;
  if (inViewport && typeof document.elementFromPoint === 'function') {
    const hit = document.elementFromPoint(cx, cy);
    canHitPoint = Boolean(
      hit && (hit === element || element.contains(hit) || hit.contains(element))
    );
  }

  let domClickObserved = false;
  const onCaptureClick = () => {
    domClickObserved = true;
  };
  element.addEventListener('click', onCaptureClick, { capture: true, once: true });

  try {
    const res = await ipcRenderer.invoke('ai-view:trusted-click', {
      x: cx,
      y: cy,
      canHitPoint,
      isRetry,
      previousClickAt
    });

    if (res && (res.skippedHidden || res.popupAlreadyOpen)) {
      return { clicked: false, skipped: true };
    }
    if (res && res.popupAlreadyHandled) {
      return { clicked: false, exhausted: true };
    }

    if (!domClickObserved && !(res && res.popupOpened)) {
      await new Promise((resolve) => setTimeout(resolve, 40));
    }

    if (!domClickObserved && !(res && res.popupOpened)) {
      const token = `aihub_${Date.now()}_${Math.random().toString(36).slice(2, 8)}`;
      element.setAttribute('data-ai-hub-click-target', token);
      try {
        await webFrame.executeJavaScript(
          `(() => {
            const el = document.querySelector('[data-ai-hub-click-target="${token}"]');
            if (el && typeof el.click === 'function') el.click();
          })()`,
          true
        );
      } finally {
        element.removeAttribute('data-ai-hub-click-target');
      }
    }

    return { clicked: true };
  } catch (_) {
    return { clicked: false, skipped: true };
  } finally {
    element.removeEventListener('click', onCaptureClick, true);
  }
}

function maybeReportExhaustedPopupRetry(stepKey, retryPromptVisible) {
  if (!retryPromptVisible) return;
  const state = ssoClickedSteps.get(stepKey);
  if (!state) return;
  if ((state.retriedForPrompt || state.exhausted) && Date.now() - state.lastClickedAt >= 3500) {
    if (lastReportedPopupGateKey !== stepKey) {
      lastReportedPopupGateKey = stepKey;
      ipcRenderer.send('ai-view:sso-gate-detected', {
        accountId: ACCOUNT_ID,
        providerId: PROVIDER_ID,
        reason: 'Google sign-in popup did not open — click Continue with Google on screen'
      });
    }
  }
}

function clickStepOnce(stepId, element, badgeText = '', options = {}) {
  if (!element || ssoClickInFlight) return false;
  const key = `${stepId}::${window.location.origin}${window.location.pathname}`;
  const now = Date.now();
  const prev = ssoClickedSteps.get(key);
  const allowPopupRetry = Boolean(options.allowPopupRetry);
  const retryPromptVisible = Boolean(options.retryPromptVisible);

  const decision = evaluateSsoStepAttempt(prev, {
    now,
    allowPopupRetry,
    retryPromptVisible
  });

  if (!decision.shouldClick) {
    maybeReportExhaustedPopupRetry(key, retryPromptVisible);
    return false;
  }

  const snapshotBefore = prev ? { ...prev } : null;
  ssoClickedSteps.set(key, {
    count: (prev ? prev.count : 0) + 1,
    lastClickedAt: now,
    retriedForPrompt: Boolean((prev && prev.retriedForPrompt) || decision.markPromptRetried),
    exhausted: false
  });
  ssoClickInFlight = true;

  performTrustedElementClick(element, {
    isRetry: decision.isRetry,
    previousClickAt: prev ? prev.lastClickedAt : 0
  })
    .then((result) => {
      if (result.skipped) {
        if (snapshotBefore) {
          ssoClickedSteps.set(key, snapshotBefore);
        } else {
          ssoClickedSteps.delete(key);
        }
        return;
      }
      if (result.exhausted) {
        ssoClickedSteps.set(key, {
          ...(snapshotBefore || {
            count: 1,
            lastClickedAt: now,
            retriedForPrompt: true
          }),
          exhausted: true
        });
        return;
      }
      if (result.clicked && badgeText) {
        showSubtleBadge(badgeText, 3200);
      }
    })
    .finally(() => {
      ssoClickInFlight = false;
    });

  return true;
}

let lastLiveAuthProbeAt = 0;
let liveAuthConfirmed = false;
let gptConfirmedLoggedOut = false;
let lastConnectivityIssueReportAt = 0;

function reportPreloadConnectivityIssue(payload = {}) {
  const now = Date.now();
  if (now - lastConnectivityIssueReportAt < 4000) return;
  lastConnectivityIssueReportAt = now;
  ipcRenderer.send('ai-view:connectivity-issue', {
    accountId: ACCOUNT_ID,
    providerId: PROVIDER_ID,
    url: window.location.href,
    ...payload
  });
}

async function verifyLiveProviderSession() {
  if (liveAuthConfirmed || accountConfig.isProviderAuthed) return;
  const now = Date.now();
  if (now - lastLiveAuthProbeAt < 2400) return;
  lastLiveAuthProbeAt = now;

  const { hostname, pathname } = window.location;
  try {
    if (hostname.endsWith('chatgpt.com')) {
      const res = await window.fetch('/api/auth/session', {
        method: 'GET',
        credentials: 'include',
        headers: { Accept: 'application/json' }
      });
      if (res.ok) {
        const data = await res.json();
        if (data && data.user && (data.user.id || data.user.email)) {
          liveAuthConfirmed = true;
          accountConfig.isProviderAuthed = true;
          gptConfirmedLoggedOut = false;
          ipcRenderer.send('ai-view:provider-authenticated', {
            accountId: ACCOUNT_ID,
            providerId: 'gpt',
            email: data.user.email || ''
          });
          return;
        }
        gptConfirmedLoggedOut = true;
        tryAutoConnectGoogleSso();
      }
      return;
    }

    if (hostname.endsWith('claude.ai') && !pathname.startsWith('/login')) {
      const res = await window.fetch('/api/organizations', {
        method: 'GET',
        credentials: 'include',
        headers: { Accept: 'application/json' }
      });
      if (res.ok) {
        const orgs = await res.json();
        if (Array.isArray(orgs) && orgs.length > 0) {
          liveAuthConfirmed = true;
          accountConfig.isProviderAuthed = true;
          ipcRenderer.send('ai-view:provider-authenticated', {
            accountId: ACCOUNT_ID,
            providerId: 'claude',
            email: ''
          });
        }
      }
    }
  } catch (err) {
    const info = classifyFetchConnectivityError(err, { online: navigator.onLine });
    if (info.isConnectivity) {
      reportPreloadConnectivityIssue({
        kind: info.kind,
        message: info.reason,
        codeLabel: navigator.onLine === false ? 'Offline' : 'Fetch failed'
      });
    }
  }
}

function tryAutoConnectGoogleSso() {
  if (!accountConfig.autoConnectSso) return;
  if (!document || !document.body) return;

  if (navigator.onLine === false) {
    const offlineKey = `offline::${window.location.href}`;
    if (lastReportedGateUrl !== offlineKey) {
      lastReportedGateUrl = offlineKey;
      ipcRenderer.send('ai-view:sso-gate-detected', {
        accountId: ACCOUNT_ID,
        providerId: PROVIDER_ID,
        reason: 'No internet connection — connect to Wi-Fi or VPN, then click Retry'
      });
      reportPreloadConnectivityIssue({
        kind: 'offline',
        title: 'No internet connection',
        message: 'Sign-in automation is paused because your device is offline.',
        codeLabel: 'Offline'
      });
    }
    return;
  }

  if (hasHumanVerificationGate()) {
    if (lastReportedGateUrl !== window.location.href) {
      lastReportedGateUrl = window.location.href;
      ipcRenderer.send('ai-view:sso-gate-detected', {
        accountId: ACCOUNT_ID,
        providerId: PROVIDER_ID,
        reason: 'Complete the verification check on screen to continue sign-in'
      });
    }
    return;
  }

  const { hostname, pathname, search } = window.location;

  // 1. Inside Google's OAuth Account Chooser / Consent popup
  if (hostname === 'accounts.google.com') {
    const isOAuthFlow =
      pathname.includes('/oauth') ||
      pathname.includes('/accountchooser') ||
      pathname.includes('/consent') ||
      pathname.includes('/confirmidentifier') ||
      search.includes('client_id=');
    if (!isOAuthFlow) return;

    // Never auto-click if Google is asking for a password or 2FA input
    const pwdInput = document.querySelector('input[type="password"]');
    if (pwdInput && isElementVisible(pwdInput)) return;

    // Step 1A: Relying-party OAuth confirmation ("Continue" / "Continue as <Name>" / "Allow")
    // Must check BEFORE [data-email] chips because Google's confirmation screen also displays a [data-email] header pill!
    const continueBtn = findClickableByText(
      'button, [role="button"]',
      /^(?:continue(?:\s+as\b.*)?|allow)$/i
    );
    if (continueBtn) {
      clickStepOnce('google-oauth-continue', continueBtn, 'AI Hub: confirming Google OAuth...');
      return;
    }

    // Step 1B: Account Chooser list rows
    const chooserRows = [...document.querySelectorAll('li [data-identifier], [role="link"][data-identifier], [role="button"][data-identifier], div[data-identifier], [data-email]')]
      .filter((el) => Boolean(el.closest('li, [role="link"], [role="button"]')));

    if (chooserRows.length > 0) {
      const targetLow = (accountConfig.email || '').trim().toLowerCase();
      let matchEl = null;

      if (targetLow) {
        matchEl = chooserRows.find((el) => {
          const val = String(el.getAttribute('data-identifier') || el.getAttribute('data-email') || '').trim().toLowerCase();
          return val === targetLow;
        });
      } else if (chooserRows.length === 1) {
        matchEl = chooserRows[0];
      }

      if (matchEl) {
        const clickableRow = matchEl.closest('li, [role="link"], [role="button"]') || matchEl;
        const rowText = (clickableRow.innerText || '').toLowerCase();
        if (!rowText.includes('signed out') && !rowText.includes('session expired')) {
          clickStepOnce(
            `google-chooser-${targetLow || 'single'}`,
            clickableRow,
            `AI Hub: selecting ${targetLow || 'Google account'}...`
          );
          return;
        }
      } else if (targetLow && lastReportedGateUrl !== window.location.href) {
        lastReportedGateUrl = window.location.href;
        ipcRenderer.send('ai-view:sso-gate-detected', {
          accountId: ACCOUNT_ID,
          providerId: PROVIDER_ID,
          reason: `${accountConfig.email} is not signed into Google in this session — choose an account in the popup`
        });
      }
    }
    return;
  }

  // Only auto-initiate "Continue with Google" on Claude / ChatGPT when Google SSO cookies are ready and provider isn't authed yet
  if (!accountConfig.hasGoogleSso || accountConfig.isProviderAuthed || liveAuthConfirmed) return;

  // 2. Claude login page
  if (hostname.endsWith('claude.ai')) {
    const googleBtn =
      document.querySelector('button[data-testid*="google" i], [data-provider="google"]') ||
      findClickableByText('button, a, [role="button"]', /continue with google|sign in with google/i);
    if (googleBtn && isElementVisible(googleBtn)) {
      const retryPromptVisible = hasGooglePopupRetryPrompt();
      clickStepOnce(
        'claude-google-sso',
        googleBtn,
        retryPromptVisible
          ? 'AI Hub: retrying Continue with Google...'
          : 'AI Hub: connecting Claude via Google SSO...',
        {
          allowPopupRetry: true,
          retryPromptVisible
        }
      );
    }
    return;
  }

  // 3. ChatGPT / OpenAI Auth pages (including chatgpt.com/ guest view after /auth/login redirects to /)
  if (hostname.endsWith('chatgpt.com') || hostname === 'auth.openai.com' || hostname === 'auth0.openai.com') {
    const googleBtn =
      document.querySelector('button[data-provider="google"], form[action*="google" i] button[type="submit"]') ||
      findClickableByText('button, a, [role="button"]', /continue with google|sign in with google/i);
    if (googleBtn && isElementVisible(googleBtn)) {
      const retryPromptVisible = hasGooglePopupRetryPrompt();
      clickStepOnce(
        'gpt-google-sso',
        googleBtn,
        retryPromptVisible
          ? 'AI Hub: retrying Continue with Google...'
          : 'AI Hub: connecting ChatGPT via Google SSO...',
        {
          allowPopupRetry: true,
          retryPromptVisible
        }
      );
      return;
    }

    if (hostname.endsWith('chatgpt.com') && (pathname.includes('/auth') || gptConfirmedLoggedOut)) {
      const loginBtn =
        document.querySelector('button[data-testid="login-button"], [data-testid*="login" i]') ||
        findClickableByText('button, a, [role="button"]', /^(?:log\s*in|sign\s*in)$/i);
      if (loginBtn && isElementVisible(loginBtn)) {
        clickStepOnce('gpt-open-login', loginBtn, 'AI Hub: opening ChatGPT Google sign-in...');
      }
    }
  }
}

/* Page layout health: tells the app when this AI's page no longer matches the selectors in
   src/providers/selectors.js (usually after a redesign), so the user sees why handoff or the
   agent stopped working instead of a silent failure. Only checked on signed-in chat pages. */
const selectorHealth = createSelectorHealthTracker({ failAfter: 4 });
let selectorHealthHref = '';

function reportSelectorHealth(healthy, missing = []) {
  ipcRenderer.send('ai-view:selector-health', {
    accountId: ACCOUNT_ID,
    providerId: PROVIDER_ID,
    healthy,
    missing
  });
}

function hasAnySelectorMatch(feature) {
  return getSelectors(feature, window.location.hostname).some((sel) => {
    try {
      return Boolean(document.querySelector(sel));
    } catch (_) {
      return false;
    }
  });
}

function checkPageSelectorHealth() {
  if (!document || !document.body) return;
  const { hostname, pathname } = window.location;
  const href = `${hostname}${pathname}`;
  if (href !== selectorHealthHref) {
    selectorHealthHref = href;
    selectorHealth.reset();
    reportSelectorHealth(true);
  }
  const provider = providerForHostname(hostname);
  const applicable =
    provider === PROVIDER_ID &&
    document.readyState === 'complete' &&
    document.visibilityState === 'visible' &&
    (liveAuthConfirmed || accountConfig.isProviderAuthed) &&
    isChatPagePath(provider, pathname) &&
    !hasHumanVerificationGate();
  if (!applicable) {
    const verdict = selectorHealth.reset();
    if (verdict.changed) reportSelectorHealth(true);
    return;
  }

  const verdict = selectorHealth.update({
    composer: Boolean(findComposerElement()),
    userMessage: isConversationPath(provider, pathname) && isFeatureVerified(provider, 'userMessage')
      ? hasAnySelectorMatch('userMessage')
      : null
  });
  if (verdict.changed) reportSelectorHealth(verdict.healthy, verdict.missing);
}

/* Claude / ChatGPT: the app can think an account is signed in (a leftover or expired cookie)
   while the page is on its login screen. Tell the app, so it stops showing "Ready" and the
   Google sign-in automation runs again. Two matching checks in a row are needed. */
let staleLoginChecks = 0;
let staleLoginReportedHref = null;

function isOnLoginScreen(hostname, pathname) {
  if (PROVIDER_ID === 'claude') {
    return hostname.endsWith('claude.ai') && /^\/(login|signup)(\/|$)/.test(pathname);
  }
  if (PROVIDER_ID === 'gpt') {
    return hostname === 'auth.openai.com' || (hostname.endsWith('chatgpt.com') && /^\/auth\/login/.test(pathname));
  }
  return false;
}

function checkStaleLoginScreen() {
  if (PROVIDER_ID !== 'claude' && PROVIDER_ID !== 'gpt') return;
  if (!document || document.readyState !== 'complete') return;
  const { hostname, pathname, href } = window.location;
  if (!isOnLoginScreen(hostname, pathname) || hasHumanVerificationGate()) {
    staleLoginChecks = 0;
    return;
  }
  if (!accountConfig.isProviderAuthed && !liveAuthConfirmed) return;
  staleLoginChecks += 1;
  if (staleLoginChecks < 2 || staleLoginReportedHref === href) return;
  staleLoginReportedHref = href;
  liveAuthConfirmed = false;
  accountConfig.isProviderAuthed = false;
  if (PROVIDER_ID === 'gpt') gptConfirmedLoggedOut = true;
  ipcRenderer.send('ai-view:provider-auth-state', {
    accountId: ACCOUNT_ID,
    providerId: PROVIDER_ID,
    signedIn: false
  });
}

/* Sign-in state for AIs whose session cookie we don't know yet (DeepSeek, Qwen, Grok): read it
   from the page. Two matching checks in a row are needed before reporting a change. */
let pageAuthCandidate = null;
let pageAuthCandidateCount = 0;
let pageAuthReported = null;

function checkPageAuthState() {
  if (!hasPageVerdict(PROVIDER_ID) || !document || !document.body) return;
  const { hostname, pathname } = window.location;
  if (providerForHostname(hostname) !== PROVIDER_ID || document.readyState !== 'complete') return;
  if (hasHumanVerificationGate()) return;

  const state = decidePageAuthState({
    providerId: PROVIDER_ID,
    pathname,
    hasComposer: Boolean(findComposerElement()),
    hasSignInButton: Boolean(findClickableByText('button, a, [role="button"]', SIGN_IN_BUTTON_TEXT))
  });
  if (state === 'unknown') return;

  if (state === pageAuthCandidate) {
    pageAuthCandidateCount += 1;
  } else {
    pageAuthCandidate = state;
    pageAuthCandidateCount = 1;
  }
  if (pageAuthCandidateCount < 2 || state === pageAuthReported) return;

  pageAuthReported = state;
  const signedIn = state === 'signed-in';
  liveAuthConfirmed = signedIn;
  accountConfig.isProviderAuthed = signedIn;
  ipcRenderer.send('ai-view:provider-auth-state', {
    accountId: ACCOUNT_ID,
    providerId: PROVIDER_ID,
    signedIn
  });
}

/* Collapse each AI site's own left sidebar once on load (keeping AI Account Hub's app sidebar
   open) so the chat area has more room. Stops as soon as the sidebar is collapsed or the user
   clicks the AI's sidebar toggle, so manually reopening it is always respected. */
let aiSidebarAutoCollapseState = 'pending'; // 'pending' | 'done' | 'user-touched'
let aiSidebarUserTouched = false;
let aiSidebarCollapseAttempts = 0;
let aiSidebarLastClickAt = 0;
let aiSidebarComposerSeenAt = 0;
let aiSidebarCompletedInDesktopMode = null;
let aiSidebarResizeTimer = null;

function resetAiSidebarAutoCollapse({ clearUserTouch = false } = {}) {
  if (clearUserTouch) {
    aiSidebarUserTouched = false;
  }
  if (aiSidebarUserTouched) return;
  aiSidebarAutoCollapseState = 'pending';
  aiSidebarCollapseAttempts = 0;
  aiSidebarLastClickAt = 0;
  aiSidebarComposerSeenAt = 0;
}

// Unlike general buttons, sidebar pin/collapse buttons on Claude, DeepSeek, and ChatGPT often
// stay at CSS opacity: 0 until hover while still having a real layout box and click handler.
function isSidebarControlRenderable(el) {
  if (!el || el.disabled) return false;
  if (
    typeof el.getAttribute === 'function' &&
    (el.getAttribute('aria-disabled') === 'true' || el.getAttribute('aria-hidden') === 'true')
  ) {
    return false;
  }
  const style = window.getComputedStyle(el);
  if (style.display === 'none' || style.visibility === 'hidden') return false;
  const rect = el.getBoundingClientRect();
  return rect.width >= 6 && rect.height >= 6;
}

function isAiSidebarControlTarget(target) {
  if (!target || typeof target.closest !== 'function') return false;
  const host = window.location.hostname;
  for (const sel of getSelectors('sidebarCollapseButton', host)) {
    try {
      if (target.closest(sel)) return true;
    } catch (_) {}
  }
  const btn = target.closest('button, [role="button"], .ds-icon-button, [data-sidebar="trigger"]');
  if (btn) {
    const rect = btn.getBoundingClientRect();
    if (rect.top <= 96 && rect.left <= 360 && rect.width <= 64 && rect.height <= 64) {
      const svg = btn.querySelector('svg');
      if (
        svg &&
        looksLikeSidebarToggleIcon({
          svgHtml: svg.outerHTML || '',
          className: `${btn.className || ''} ${svg.getAttribute('class') || ''}`,
          labelText: `${btn.getAttribute('aria-label') || ''} ${btn.getAttribute('title') || ''} ${btn.innerText || ''}`
        })
      ) {
        return true;
      }
    }
  }
  return false;
}

function checkElementAsExpandedSidebar(el, viewportWidth) {
  if (!el || typeof el.getBoundingClientRect !== 'function') return null;
  const style = window.getComputedStyle(el);
  if (style.display === 'none' || style.visibility === 'hidden' || style.opacity === '0') return null;
  const rect = el.getBoundingClientRect();
  if (
    isExpandedLeftSidebarRect({
      left: rect.left,
      right: rect.right,
      width: rect.width,
      height: rect.height,
      viewportWidth,
      stateAttr: typeof el.getAttribute === 'function' ? el.getAttribute('data-state') || '' : '',
      ariaHidden: typeof el.getAttribute === 'function' ? el.getAttribute('aria-hidden') || '' : ''
    })
  ) {
    return el;
  }
  return null;
}

function findExpandedAiSidebarElement(composerEl = null) {
  if (!document || !document.body) return null;
  const host = window.location.hostname;
  const viewportWidth = window.innerWidth || 1200;

  for (const sel of getSelectors('sidebarContainer', host)) {
    let nodes;
    try {
      nodes = document.querySelectorAll(sel);
    } catch (_) {
      continue;
    }
    for (const el of nodes) {
      const hit = checkElementAsExpandedSidebar(el, viewportWidth);
      if (hit) return hit;
      // Custom Angular/Web-Component hosts (e.g. <bard-sidenav>) often have 0x0 inline host rects while their child holds the box
      if (el && el.firstElementChild) {
        const childHit = checkElementAsExpandedSidebar(el.firstElementChild, viewportWidth);
        if (childHit) return childHit;
      }
    }
  }

  // Structural fallback: walk up from the prompt composer to find a left sibling sidebar column
  // (catches CSS-module SPAs like DeepSeek/Qwen even if class names are hashed)
  const editor = composerEl || findComposerElement();
  if (editor) {
    let cur = editor;
    for (let depth = 0; cur && cur !== document.body && depth < 14; depth += 1) {
      const r = cur.getBoundingClientRect();
      if (r.left >= 160 && r.left <= 520 && r.height >= 200) {
        const prev = cur.previousElementSibling;
        const siblingHit = checkElementAsExpandedSidebar(prev, viewportWidth);
        if (siblingHit) return siblingHit;
      }
      cur = cur.parentElement;
    }
  }

  return null;
}

function findStructuralSidebarToggle(sidebarEl) {
  if (!sidebarEl || !document || !document.body) return null;
  const sRect = sidebarEl.getBoundingClientRect();
  const candidates = document.querySelectorAll(
    'button, [role="button"], .ds-icon-button, [data-sidebar="trigger"], [tabindex="0"]'
  );
  for (const el of candidates) {
    if (!isSidebarControlRenderable(el)) continue;
    if (el.tagName === 'A' || (typeof el.closest === 'function' && el.closest('a[href]'))) continue;
    if (isInPageNewChatTrigger(el)) continue;

    const rect = el.getBoundingClientRect();
    const inTopBand = rect.top >= -4 && rect.top <= 96;
    const inBottomBand = rect.top >= sRect.bottom - 88 && rect.bottom <= sRect.bottom + 12;
    if (!inTopBand && !inBottomBand) continue;
    if (rect.left < -8 || rect.right > sRect.right + 64) continue;
    if (rect.width < 14 || rect.width > 64 || rect.height < 14 || rect.height > 64) continue;

    const visibleText = (el.innerText || el.textContent || '').replace(/\s+/g, ' ').trim();
    if (visibleText.length > 2) continue;

    const label = typeof el.getAttribute === 'function' ? el.getAttribute('aria-label') || '' : '';
    const title = typeof el.getAttribute === 'function' ? el.getAttribute('title') || '' : '';
    const testId =
      typeof el.getAttribute === 'function'
        ? el.getAttribute('data-testid') || el.getAttribute('data-test-id') || ''
        : '';
    const ariaExpanded = typeof el.getAttribute === 'function' ? el.getAttribute('aria-expanded') : null;
    if (classifySidebarButtonAction({ label, title, testId, ariaExpanded }) === 'open') continue;

    const svg = typeof el.querySelector === 'function' ? el.querySelector('svg') : null;
    if (!svg) continue;

    if (
      looksLikeSidebarToggleIcon({
        svgHtml: svg.outerHTML || '',
        className: `${el.className || ''} ${svg.getAttribute('class') || ''}`,
        labelText: `${label} ${title} ${testId} ${visibleText}`
      })
    ) {
      return { btn: el, action: 'toggle', ariaExpanded };
    }
  }
  return null;
}

function findAiSidebarCollapseCandidate(expandedSidebarEl = null) {
  if (!document || !document.body) return null;
  const host = window.location.hostname;
  let fallbackToggle = null;
  for (const sel of getSelectors('sidebarCollapseButton', host)) {
    let nodes;
    try {
      nodes = document.querySelectorAll(sel);
    } catch (_) {
      continue;
    }
    for (const btn of nodes) {
      if (!isSidebarControlRenderable(btn)) continue;
      if (isInPageNewChatTrigger(btn)) continue;
      const ariaExpanded = typeof btn.getAttribute === 'function' ? btn.getAttribute('aria-expanded') : null;
      const action = classifySidebarButtonAction({
        label: typeof btn.getAttribute === 'function' ? btn.getAttribute('aria-label') || '' : '',
        title: typeof btn.getAttribute === 'function' ? btn.getAttribute('title') || '' : '',
        testId:
          typeof btn.getAttribute === 'function'
            ? btn.getAttribute('data-testid') ||
              btn.getAttribute('data-test-id') ||
              btn.getAttribute('mattooltip') ||
              ''
            : '',
        ariaExpanded
      });
      if (action === 'open') continue;
      if (action === 'close') return { btn, action: 'close', ariaExpanded };
      if (!fallbackToggle) fallbackToggle = { btn, action: 'toggle', ariaExpanded };
    }
  }
  if (fallbackToggle) return fallbackToggle;
  if (expandedSidebarEl) return findStructuralSidebarToggle(expandedSidebarEl);
  return null;
}

function triggerSidebarCollapseClickInMainWorld(btn, sidebarEl, useFullPointerSequence = false) {
  if (!btn) return;
  const btnToken = `aihub_sb_btn_${Date.now()}_${Math.random().toString(36).slice(2, 7)}`;
  const sideToken = sidebarEl ? `aihub_sb_box_${Date.now()}_${Math.random().toString(36).slice(2, 7)}` : '';
  try {
    btn.setAttribute('data-ai-hub-sb-btn', btnToken);
    if (sidebarEl && sideToken && typeof sidebarEl.setAttribute === 'function') {
      sidebarEl.setAttribute('data-ai-hub-sb-box', sideToken);
    }
    const script = `(() => {
      const el = document.querySelector('[data-ai-hub-sb-btn="${btnToken}"]');
      if (el) {
        if (${useFullPointerSequence ? 'true' : 'false'}) {
          const r = el.getBoundingClientRect();
          const cx = r.left + r.width / 2;
          const cy = r.top + r.height / 2;
          const opts = { bubbles: true, cancelable: true, view: window, clientX: cx, clientY: cy, button: 0 };
          try { el.dispatchEvent(new PointerEvent('pointerdown', opts)); } catch (_) {}
          try { el.dispatchEvent(new MouseEvent('mousedown', opts)); } catch (_) {}
          try { el.dispatchEvent(new PointerEvent('pointerup', opts)); } catch (_) {}
          try { el.dispatchEvent(new MouseEvent('mouseup', opts)); } catch (_) {}
        }
        if (typeof el.click === 'function') {
          el.click();
        } else {
          el.dispatchEvent(new MouseEvent('click', { bubbles: true, cancelable: true, view: window }));
        }
      }
      ${
        sideToken
          ? `const box = document.querySelector('[data-ai-hub-sb-box="${sideToken}"]');
      if (box) {
        try { box.dispatchEvent(new PointerEvent('pointerleave', { bubbles: false })); } catch (_) {}
        try { box.dispatchEvent(new MouseEvent('mouseleave', { bubbles: false })); } catch (_) {}
      }`
          : ''
      }
    })()`;
    webFrame
      .executeJavaScript(script, true)
      .catch(() => {
        try {
          btn.click();
        } catch (_) {}
      })
      .finally(() => {
        try {
          btn.removeAttribute('data-ai-hub-sb-btn');
        } catch (_) {}
        if (sidebarEl && sideToken && typeof sidebarEl.removeAttribute === 'function') {
          try {
            sidebarEl.removeAttribute('data-ai-hub-sb-box');
          } catch (_) {}
        }
      });
  } catch (_) {
    try {
      btn.click();
    } catch (_) {}
  }
}

function tryAutoCollapseAiSidebar() {
  if (accountConfig.collapseAiSidebarByDefault === false) return;
  if (aiSidebarUserTouched) return;
  if (!document || !document.body) return;

  // Wait until the WebContentsView has real visible bounds on screen (protects 0x0 prewarmed views)
  if (
    document.visibilityState === 'hidden' ||
    (window.innerWidth || 0) < 320 ||
    (window.innerHeight || 0) < 240
  ) {
    return;
  }

  const isDesktopWidth = (window.innerWidth || 0) >= 1024;
  if (
    aiSidebarAutoCollapseState === 'done' &&
    aiSidebarCompletedInDesktopMode === false &&
    isDesktopWidth
  ) {
    // Crossing into >=1024px causes SPAs like ChatGPT/Claude to auto-open their desktop sidebar: collapse once
    resetAiSidebarAutoCollapse();
  }

  if (aiSidebarAutoCollapseState !== 'pending') return;

  const { hostname, pathname } = window.location;
  const provider = providerForHostname(hostname);
  if (!provider || provider !== PROVIDER_ID) return;
  if (!isChatPagePath(provider, pathname)) return;
  if (hasHumanVerificationGate()) return;

  const composerEl = findComposerElement();
  if (!composerEl) return;

  const now = Date.now();
  if (!aiSidebarComposerSeenAt) aiSidebarComposerSeenAt = now;

  const expandedSidebarEl = findExpandedAiSidebarElement(composerEl);
  const expandedSidebar = Boolean(expandedSidebarEl);
  const candidate = findAiSidebarCollapseCandidate(expandedSidebarEl);

  if (aiSidebarCollapseAttempts > 0) {
    if (!expandedSidebar && (!candidate || candidate.action !== 'close')) {
      aiSidebarAutoCollapseState = 'done';
      aiSidebarCompletedInDesktopMode = isDesktopWidth;
      return;
    }
    if (now - aiSidebarLastClickAt < 1100) return;
    if (aiSidebarCollapseAttempts >= 3) {
      aiSidebarAutoCollapseState = 'done';
      aiSidebarCompletedInDesktopMode = isDesktopWidth;
      return;
    }
  }

  const shouldClick = Boolean(
    candidate &&
      (candidate.action === 'close' ||
        (candidate.action === 'toggle' &&
          (expandedSidebar || String(candidate.ariaExpanded || '').toLowerCase() === 'true')))
  );

  if (shouldClick) {
    const useFullPointerSequence = aiSidebarCollapseAttempts >= 1;
    aiSidebarCollapseAttempts += 1;
    aiSidebarLastClickAt = now;
    triggerSidebarCollapseClickInMainWorld(candidate.btn, expandedSidebarEl, useFullPointerSequence);
    setTimeout(tryAutoCollapseAiSidebar, 1200);
    return;
  }

  if ((!expandedSidebar && now - aiSidebarComposerSeenAt >= 3500) || now - aiSidebarComposerSeenAt >= 12000) {
    aiSidebarAutoCollapseState = 'done';
    aiSidebarCompletedInDesktopMode = isDesktopWidth;
  }
}

function runPeriodicChecks() {
  // If user navigated to a brand-new blank chat, clear direct-agent seeded flag so next turn seeds cleanly
  const curHref = window.location.href || '';
  if (curHref !== lastObservedChatHref) {
    const prevHref = lastObservedChatHref;
    lastObservedChatHref = curHref;
    const { pathname } = window.location;
    const isBlankRoute = pathname === '/' || pathname === '/new' || pathname === '/app';
    if (prevHref && isBlankRoute && !handoffInProgress && !queryConversationDomTurns().lastAssistantText) {
      lastDomUserText = '';
      lastDomAssistantHash = '';
      domStreamingText = '';
      if (directAgentMeta.seeded && !activeAgentWatch) {
        directAgentMeta.seeded = false;
        ipcRenderer.send('ai-view:new-chat-requested', {
          accountId: ACCOUNT_ID,
          providerId: PROVIDER_ID
        });
      }
    }
  }
  verifyLiveProviderSession();
  tryAutoFillLoginEmail();
  tryAutoConnectGoogleSso();
  tryDetectSignedInEmail();
  scanForUsageAndRateLimits();
  captureDomConversationProgress({ forceFlushPartial: false });
  try {
    tryEnableTemporaryNoMemoryMode();
  } catch (_) {}
  try {
    tryAutoCollapseAiSidebar();
  } catch (_) {}
  try {
    checkPageAuthState();
  } catch (_) {}
  try {
    checkStaleLoginScreen();
  } catch (_) {}
  try {
    checkPageSelectorHealth();
  } catch (_) {}
}

try {
  webFrame.executeJavaScript(MAIN_WORLD_FETCH_TAP_SCRIPT).catch(() => {});
} catch (_) {}

function hasVisibleRenderedPageContent() {
  if (!document || !document.body) return false;
  if ((document.body.innerText || '').trim().length > 0) return true;
  const mediaOrInputs = document.body.querySelectorAll('input, textarea, button, select, img, canvas, iframe');
  for (const el of mediaOrInputs) {
    const r = el.getBoundingClientRect();
    if (r.width >= 20 && r.height >= 20) return true;
  }
  return false;
}

window.addEventListener('offline', () => {
  ipcRenderer.send('hub:network-status-changed', { online: false });
  reportPreloadConnectivityIssue({
    kind: 'offline',
    title: 'No internet connection',
    message: 'Your computer went offline. Reconnect to Wi-Fi, Ethernet, or VPN and try again.',
    codeLabel: 'Offline'
  });
});

window.addEventListener('online', () => {
  ipcRenderer.send('hub:network-status-changed', { online: true });
});

window.addEventListener('DOMContentLoaded', () => {
  try {
    webFrame.executeJavaScript(MAIN_WORLD_FETCH_TAP_SCRIPT).catch(() => {});
  } catch (_) {}
  installInteractionListeners();
  ipcRenderer.send('ai-view:ready', { accountId: ACCOUNT_ID, providerId: PROVIDER_ID });
  document.addEventListener('visibilitychange', () => {
    if (document.visibilityState === 'visible') {
      setTimeout(tryAutoCollapseAiSidebar, 200);
    }
  });
  window.addEventListener('resize', () => {
    if (aiSidebarResizeTimer) clearTimeout(aiSidebarResizeTimer);
    aiSidebarResizeTimer = setTimeout(tryAutoCollapseAiSidebar, 250);
  });
  setTimeout(tryEnableTemporaryNoMemoryMode, 400);
  setTimeout(tryAutoCollapseAiSidebar, 450);
  setTimeout(tryAutoCollapseAiSidebar, 1100);
  setTimeout(tryAutoCollapseAiSidebar, 2100);
  setTimeout(runPeriodicChecks, 500);
  setTimeout(runPeriodicChecks, 1800);
  setInterval(runPeriodicChecks, 2800);

  // Guard against blank/black SPA shells where initial HTML arrived but JS bundles failed or stalled
  if (/^https?:$/i.test(window.location.protocol)) {
    setTimeout(() => {
      if (!hasVisibleRenderedPageContent()) {
        reportPreloadConnectivityIssue({
          isBlankRender: true,
          url: window.location.href
        });
      }
    }, 12000);
  }
});
