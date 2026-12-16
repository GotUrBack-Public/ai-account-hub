'use strict';

const PROMPT_RETRY_COOLDOWN_MS = 1800;
const SILENT_STALL_RETRY_COOLDOWN_MS = 4500;
const MAX_SSO_STEP_ATTEMPTS = 3;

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
  isGooglePopupRetryPromptText,
  evaluateSsoStepAttempt
};
