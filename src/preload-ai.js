'use strict';

const { ipcRenderer } = require('electron');

function parseArg(prefix) {
  const found = (process.argv || []).find((a) => a.startsWith(prefix));
  return found ? found.slice(prefix.length) : '';
}

const ACCOUNT_ID = parseArg('--ai-hub-account-id=');
const PROVIDER_ID = parseArg('--ai-hub-provider-id=');

let accountConfig = {
  email: '',
  autoFillLoginEmail: true
};

let autoFilledOnThisUrl = '';
let lastReportedEmail = '';
let lastLimitReportKey = '';
let lastLimitReportAt = 0;
let lastUsagePercent = null;

ipcRenderer.on('ai-view:config', (_event, cfg) => {
  if (cfg && typeof cfg === 'object') {
    accountConfig = { ...accountConfig, ...cfg };
    tryAutoFillLoginEmail();
  }
});

function setNativeInputValue(input, value) {
  const proto = window.HTMLInputElement && window.HTMLInputElement.prototype;
  const descriptor = proto ? Object.getOwnPropertyDescriptor(proto, 'value') : null;
  if (descriptor && descriptor.set) {
    descriptor.set.call(input, value);
  } else {
    input.value = value;
  }
  input.dispatchEvent(new Event('input', { bubbles: true }));
  input.dispatchEvent(new Event('change', { bubbles: true }));
}

function showSubtleAutoFillToast(email) {
  try {
    if (document.getElementById('__ai_hub_autofill_badge')) return;
    const badge = document.createElement('div');
    badge.id = '__ai_hub_autofill_badge';
    badge.textContent = `AI Hub: pre-filled ${email}`;
    Object.assign(badge.style, {
      position: 'fixed',
      bottom: '16px',
      right: '16px',
      zIndex: '2147483647',
      background: '#18181b',
      color: '#e4e4e7',
      border: '1px solid #3f3f46',
      borderRadius: '8px',
      padding: '7px 12px',
      fontSize: '12px',
      fontFamily: 'system-ui, -apple-system, sans-serif',
      boxShadow: '0 8px 24px rgba(0,0,0,0.35)',
      pointerEvents: 'none',
      opacity: '0.95',
      transition: 'opacity 0.3s ease'
    });
    document.body.appendChild(badge);
    setTimeout(() => {
      badge.style.opacity = '0';
      setTimeout(() => badge.remove(), 350);
    }, 2600);
  } catch (_) {}
}

function isLoginHost(hostname, pathname) {
  if (hostname === 'accounts.google.com') return true;
  if (hostname === 'auth.openai.com' || hostname === 'auth0.openai.com') return true;
  if (hostname.endsWith('claude.ai') && pathname.startsWith('/login')) return true;
  if (hostname.endsWith('chatgpt.com') && pathname.includes('/auth')) return true;
  return false;
}

function tryAutoFillLoginEmail() {
  if (!accountConfig.autoFillLoginEmail || !accountConfig.email) return;
  if (!document || !document.body) return;

  const { hostname, pathname, href } = window.location;
  if (!isLoginHost(hostname, pathname)) return;
  if (autoFilledOnThisUrl === href) return;

  const selectors = [
    'input#identifierId',
    'input[type="email"]:not([disabled]):not([readonly])',
    'input[name="email"]:not([disabled]):not([readonly])',
    'input[name="username"]:not([disabled]):not([readonly])',
    'input#email-input:not([disabled]):not([readonly])'
  ];

  for (const sel of selectors) {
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
    showSubtleAutoFillToast(accountConfig.email);
    return;
  }
}

function tryDetectSignedInEmail() {
  if (!document || !document.body) return;
  const emailPattern = /\b([a-zA-Z0-9._%+-]+@[a-zA-Z0-9.-]+\.[a-zA-Z]{2,})\b/;
  const { hostname } = window.location;

  // 1. Google / Gemini account button aria-label e.g. "Google Account: Claire (claire@gmail.com)"
  if (hostname.endsWith('google.com')) {
    const candidates = document.querySelectorAll('a[aria-label*="@"], button[aria-label*="@"], [data-email]');
    for (const el of candidates) {
      const raw = el.getAttribute('data-email') || el.getAttribute('aria-label') || '';
      const m = raw.match(emailPattern);
      if (m) return reportEmail(m[1]);
    }
  }

  // 2. Claude or ChatGPT profile elements / data attributes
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

function scanForUsageAndRateLimits() {
  if (!document || !document.body) return;
  const { hostname } = window.location;
  const textSample = (document.body.innerText || '').slice(0, 25000);
  if (!textSample) return;

  // Passive usage percentage check (e.g. Claude settings/usage meter: "64% of your ... limit" or "64% used")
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

  // Rate limit banner patterns per AI
  let limitMatches = null;
  if (hostname.endsWith('claude.ai')) {
    limitMatches = textSample.match(
      /(?:you['’]ve\s+reached\s+the\s+limit|reached\s+your\s+(?:message|usage)\s+limit|out\s+of\s+free\s+messages|message\s+limit\s+reached)[^\n.]{0,140}/i
    );
  } else if (hostname.endsWith('chatgpt.com')) {
    limitMatches = textSample.match(
      /(?:you['’]ve\s+hit\s+the\s+free\s+plan\s+limit|you['’]ve\s+reached\s+(?:our|your)\s+limit\s+of\s+messages|you['’]ve\s+reached\s+the\s+current\s+usage\s+cap|responses\s+will\s+use\s+another\s+model\s+until)[^\n.]{0,140}/i
    );
  } else if (hostname.endsWith('gemini.google.com')) {
    limitMatches = textSample.match(
      /(?:you['’]ve\s+reached\s+your\s+(?:usage\s+)?limit|reached\s+your\s+gemini\s+limit|try\s+again\s+later[^\n.]{0,80}limit)[^\n.]{0,140}/i
    );
  }

  if (limitMatches) {
    const snippet = limitMatches[0].trim();
    const now = Date.now();
    if (snippet !== lastLimitReportKey || now - lastLimitReportAt > 120_000) {
      lastLimitReportKey = snippet;
      lastLimitReportAt = now;
      ipcRenderer.send('ai-view:limit-detected', {
        accountId: ACCOUNT_ID,
        providerId: PROVIDER_ID,
        bannerText: snippet
      });
    }
  }
}

function runPeriodicChecks() {
  tryAutoFillLoginEmail();
  tryDetectSignedInEmail();
  scanForUsageAndRateLimits();
}

window.addEventListener('DOMContentLoaded', () => {
  ipcRenderer.send('ai-view:ready', { accountId: ACCOUNT_ID, providerId: PROVIDER_ID });
  setTimeout(runPeriodicChecks, 500);
  setTimeout(runPeriodicChecks, 1800);
  setInterval(runPeriodicChecks, 3500);
});
