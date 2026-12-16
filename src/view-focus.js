'use strict';

function isLayoutReadyForActiveView(metrics) {
  return Boolean(
    metrics &&
    !metrics.overlayOpen &&
    Number(metrics.width) > 10 &&
    Number(metrics.height) > 10
  );
}

/**
 * Hiding a focused WebContentsView clears Chromium's native focus target,
 * leaving neither the shell nor the new AI view focused for subsequent shortcuts.
 * This pure resolver picks which surface must receive focus so keyboard shortcuts
 * keep working across consecutive switches and cross-process navigations.
 */
function resolveFocusTarget({
  windowFocused = false,
  activeViewVisible = false,
  hasActiveView = false,
  shellFocused = false,
  activeViewFocused = false,
  preferActiveView = false
} = {}) {
  if (!windowFocused && !preferActiveView) {
    return 'none';
  }

  if (!activeViewVisible || !hasActiveView) {
    return shellFocused ? 'none' : 'shell';
  }

  if (preferActiveView) {
    return activeViewFocused ? 'none' : 'active-view';
  }

  if (!shellFocused && !activeViewFocused) {
    return 'active-view';
  }

  return 'none';
}

function matchAppShortcut(input) {
  if (!input || input.type !== 'keyDown') return null;

  const key = String(input.key || '');
  const code = String(input.code || '');

  if (key === 'F11' || code === 'F11') {
    return 'toggle-fullscreen';
  }

  const isTabKey = key === 'Tab' || key === 'ISO_Left_Tab' || code === 'Tab';
  if (input.control && !input.alt && !input.meta && isTabKey) {
    return input.shift ? 'previous-account' : 'next-account';
  }

  if (input.alt && !input.control && !input.meta) {
    const lower = key.toLowerCase();
    if (lower === 'l') return 'limit-switch';
    if (lower === '1') return 'provider-claude';
    if (lower === '2') return 'provider-gpt';
    if (lower === '3') return 'provider-gemini';
    if (lower === 'b') return 'toggle-sidebar';
  }

  return null;
}

module.exports = {
  isLayoutReadyForActiveView,
  resolveFocusTarget,
  matchAppShortcut
};

