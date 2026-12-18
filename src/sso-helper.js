'use strict';

const PROMPT_RETRY_COOLDOWN_MS = 1800;
const SILENT_STALL_RETRY_COOLDOWN_MS = 4500;
const MAX_SSO_STEP_ATTEMPTS = 3;
const POPUP_CLOSE_IPC_GRACE_MS = 450;

/**
 * Track how far an OAuth popup navigated so GIS `gis_transform` popups (which stay on
 * `accounts.google.com/gsi/transform` and postMessage the opener) and provider-callback
 * popups (e.g. `/login/popup-google-auth`) are both recognized as having completed the flow.
 */
function classifyOAuthPopupNavigation(rawUrl, prevState = {}) {
  let visitedGoogle = Boolean(prevState && prevState.visitedGoogle);
  let completedTrip = Boolean(prevState && prevState.completedTrip);
  let host = '';
  let pathname = '';

  try {
    const u = new URL(rawUrl);
    host = u.hostname.toLowerCase();
    pathname = u.pathname || '';
    const lowerPath = pathname.toLowerCase();

    if (host === 'accounts.google.com') {
      visitedGoogle = true;
      if (lowerPath === '/gsi/transform' || lowerPath.startsWith('/gsi/transform/')) {
        completedTrip = true;
      }
    } else if (visitedGoogle && /(^|\.)(claude\.ai|anthropic\.com|chatgpt\.com|openai\.com)$/.test(host)) {
      completedTrip = true;
    }
  } catch (_) {}

  return { visitedGoogle, completedTrip, host, pathname };
}

/**
 * After OAuth cookies arrive, avoid interrupting a Claude view that has already navigated
 * past `/login` (e.g. `/new` or `/onboarding`), while still reloading views stuck on login/blank pages.
 */
function shouldReloadProviderViewAfterOAuth(providerId, currentUrl) {
  if (!currentUrl || currentUrl === 'about:blank') return true;
  if (providerId !== 'claude') return true;
  try {
    const u = new URL(currentUrl);
    const h = u.hostname.toLowerCase();
    const p = (u.pathname || '').toLowerCase();
    if (h.endsWith('claude.ai') && p && p !== '/' && !p.startsWith('/login')) {
      return false;
    }
  } catch (_) {}
  return true;
}

/**
 * Detect provider error banners indicating the Google OAuth popup window
 * failed to open (e.g. Claude's "Google didn't open. Press Continue with Google again.").
 */
function isGooglePopupRetryPromptText(text) {
  if (!text) return false;
  const normalized = String(text).replace(/\s+/g, ' ');
  return (
    /google\s+didn['’]?t\s+open/i.test(normalized) ||
    /press\s+continue\s+with\s+google\s+again/i.test(normalized) ||
    /(?:sign[- ]in|login|popup)\s+window\s+didn['’]?t\s+open/i.test(normalized)
  );
}

/**
 * Decide whether an automated SSO click step should execute or retry.
 * - Normal steps (`allowPopupRetry: false`) execute once per origin+pathname.
 * - OAuth popup launcher steps (`allowPopupRetry: true`) allow:
 *   1. One silent retry after 4.5s if the initial click hit an unhydrated SSR button and no popup opened.
 *   2. One prompt-driven retry after 1.8s if the page displays a "Google didn't open" retry message.
 *   Capped strictly so automation never loops indefinitely.
 */
function evaluateSsoStepAttempt(
  prevState,
  {
    now = Date.now(),
    allowPopupRetry = false,
    retryPromptVisible = false
  } = {}
) {
  if (!prevState) {
    return {
      shouldClick: true,
      isRetry: false,
      markPromptRetried: false
    };
  }

  if (prevState.exhausted || !allowPopupRetry) {
    return { shouldClick: false };
  }

  if (prevState.count >= MAX_SSO_STEP_ATTEMPTS) {
    return { shouldClick: false };
  }

  const elapsed = now - (prevState.lastClickedAt || 0);

  if (retryPromptVisible && !prevState.retriedForPrompt) {
    if (elapsed >= PROMPT_RETRY_COOLDOWN_MS) {
      return {
        shouldClick: true,
        isRetry: true,
        markPromptRetried: true
      };
    }
    return { shouldClick: false };
  }

  if (!retryPromptVisible && prevState.count === 1 && elapsed >= SILENT_STALL_RETRY_COOLDOWN_MS) {
    return {
      shouldClick: true,
      isRetry: true,
      markPromptRetried: false
    };
  }

  return { shouldClick: false };
}

module.exports = {
  PROMPT_RETRY_COOLDOWN_MS,
  SILENT_STALL_RETRY_COOLDOWN_MS,
  MAX_SSO_STEP_ATTEMPTS,
  POPUP_CLOSE_IPC_GRACE_MS,
  isGooglePopupRetryPromptText,
  evaluateSsoStepAttempt,
  classifyOAuthPopupNavigation,
  shouldReloadProviderViewAfterOAuth
};
