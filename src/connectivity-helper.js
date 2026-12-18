'use strict';

/**
 * Pure helpers for classifying Electron/Chromium network failures, timeouts,
 * renderer crashes, blank shells, and login automation connectivity blocks,
 * and rendering user-friendly diagnostics instead of a silent black screen.
 */

const OFFLINE_CODES = new Set([-106, -331]); // ERR_INTERNET_DISCONNECTED, ERR_NETWORK_IO_SUSPENDED
const DNS_CODES = new Set([-105, -137]); // ERR_NAME_NOT_RESOLVED, ERR_NAME_RESOLUTION_FAILED
const TIMEOUT_CODES = new Set([-118, -7]); // ERR_CONNECTION_TIMED_OUT, ERR_TIMED_OUT
const PROXY_CODES = new Set([-130, -127, -136]); // ERR_PROXY_CONNECTION_FAILED, ERR_PROXY_AUTH_UNSUPPORTED, ERR_PAC_SCRIPT_FAILED
const CONNECTION_CODES = new Set([
  -21, // ERR_NETWORK_CHANGED
  -100, // ERR_CONNECTION_CLOSED
  -101, // ERR_CONNECTION_RESET
  -102, // ERR_CONNECTION_REFUSED
  -103, // ERR_CONNECTION_ABORTED
  -104, // ERR_CONNECTION_FAILED
  -109, // ERR_ADDRESS_UNREACHABLE
  -111, // ERR_TUNNEL_CONNECTION_FAILED
  -115, // ERR_SYN_REPLY_NOT_RECEIVED
  -324 // ERR_EMPTY_RESPONSE
]);
const SSL_EXTRA_CODES = new Set([-107, -113, -501]); // ERR_SSL_PROTOCOL_ERROR, ERR_SSL_VERSION_OR_CIPHER_MISMATCH, ERR_INSECURE_RESPONSE

function escapeHtml(str) {
  return String(str == null ? '' : str)
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;')
    .replace(/"/g, '&quot;')
    .replace(/'/g, '&#39;');
}

function extractHostname(rawUrl) {
  if (!rawUrl) return '';
  try {
    return new URL(rawUrl).hostname || '';
  } catch (_) {
    return '';
  }
}

function isSslCertificateError(errorCode, errorDescription = '') {
  const code = Number(errorCode);
  if (Number.isFinite(code) && ((code <= -200 && code > -300) || SSL_EXTRA_CODES.has(code))) {
    return true;
  }
  return /ERR_CERT_|ERR_SSL_|ERR_INSECURE_/i.test(String(errorDescription || ''));
}

function formatCodeLabel(errorCode, errorDescription = '', fallback = '') {
  const desc = String(errorDescription || '').trim();
  const hasCode = typeof errorCode === 'number' && Number.isFinite(errorCode) && errorCode !== 0;
  if (desc && hasCode) return `${desc} (${errorCode})`;
  if (desc) return desc;
  if (hasCode) return `Error ${errorCode}`;
  return fallback;
}

/**
 * Classify a main-frame / popup load failure, timeout, crash, or offline condition
 * into clear UI messaging for both the inline error page and the shell banner.
 */
function classifyNetworkFailure({
  providerName = 'this site',
  url = '',
  errorCode = 0,
  errorDescription = '',
  isTimeout = false,
  isCrash = false,
  isBlankRender = false,
  online = true,
  isPopup = false
} = {}) {
  const code = Number(errorCode);
  // -3 = ERR_ABORTED (cancelled by redirect or a newer navigation), not a connectivity failure
  if (!isTimeout && !isCrash && !isBlankRender && code === -3) {
    return { ignored: true };
  }

  const host = extractHostname(url);
  const targetLabel = isPopup ? 'Google sign-in' : (providerName || host || 'this site');

  if (isCrash) {
    return {
      ignored: false,
      kind: 'crash',
      title: `${targetLabel} stopped unexpectedly`,
      message: 'The page process crashed or ran out of memory. Click Try again to reload it.',
      codeLabel: formatCodeLabel(0, errorDescription, 'Renderer stopped'),
      host,
      retryable: true
    };
  }

  if (isBlankRender) {
    return {
      ignored: false,
      kind: online === false ? 'offline' : 'blank-page',
      title: online === false ? 'No internet connection' : `${targetLabel} loaded a blank page`,
      message: online === false
        ? 'Your device is offline, so the page could not finish loading. Check your Wi-Fi, Ethernet, or VPN and try again.'
        : 'The page started opening, but its scripts or interface did not finish downloading. Check your connection or VPN and click Try again.',
      codeLabel: online === false ? 'Offline' : 'Incomplete load',
      host,
      retryable: true
    };
  }

  if (online === false || OFFLINE_CODES.has(code) || /ERR_INTERNET_DISCONNECTED/i.test(String(errorDescription))) {
    return {
      ignored: false,
      kind: 'offline',
      title: 'No internet connection',
      message: `Cannot open ${targetLabel} because your computer is offline. Reconnect to Wi-Fi, Ethernet, or mobile data and try again.`,
      codeLabel: formatCodeLabel(code, errorDescription, 'ERR_INTERNET_DISCONNECTED'),
      host,
      retryable: true
    };
  }

  if (DNS_CODES.has(code) || /ERR_NAME_NOT_RESOLVED|ERR_NAME_RESOLUTION_FAILED/i.test(String(errorDescription))) {
    return {
      ignored: false,
      kind: 'dns',
      title: `Can't find ${targetLabel}`,
      message: `The address${host ? ` (${host})` : ''} could not be resolved. Check your internet connection, DNS settings, or VPN.`,
      codeLabel: formatCodeLabel(code, errorDescription, 'ERR_NAME_NOT_RESOLVED'),
      host,
      retryable: true
    };
  }

  if (isTimeout || TIMEOUT_CODES.has(code) || /ERR_.*TIMED_OUT/i.test(String(errorDescription))) {
    return {
      ignored: false,
      kind: 'timeout',
      title: `${targetLabel} took too long to respond`,
      message: 'The connection timed out. Your internet may be slow, blocked by a firewall or VPN, or the service may be temporarily unreachable.',
      codeLabel: formatCodeLabel(code, errorDescription, 'ERR_TIMED_OUT'),
      host,
      retryable: true
    };
  }

  if (PROXY_CODES.has(code) || /ERR_PROXY_|ERR_PAC_/i.test(String(errorDescription))) {
    return {
      ignored: false,
      kind: 'proxy',
      title: 'Proxy connection failed',
      message: `Could not reach ${targetLabel} through your configured proxy. Check your system proxy or VPN settings.`,
      codeLabel: formatCodeLabel(code, errorDescription, 'ERR_PROXY_CONNECTION_FAILED'),
      host,
      retryable: true
    };
  }

  if (isSslCertificateError(code, errorDescription)) {
    return {
      ignored: false,
      kind: 'ssl',
      title: `Secure connection to ${targetLabel} failed`,
      message: 'Could not verify the site security certificate. If you are on hotel/public Wi-Fi, sign into the Wi-Fi portal in a browser, or check your system clock and VPN.',
      codeLabel: formatCodeLabel(code, errorDescription, 'SSL certificate error'),
      host,
      retryable: true
    };
  }

  if (CONNECTION_CODES.has(code) || /ERR_CONNECTION_|ERR_ADDRESS_UNREACHABLE|ERR_NETWORK_CHANGED|ERR_EMPTY_RESPONSE/i.test(String(errorDescription))) {
    return {
      ignored: false,
      kind: 'connection',
      title: `Can't connect to ${targetLabel}`,
      message: 'The network connection was interrupted or refused. Check your internet, firewall, or VPN and try again.',
      codeLabel: formatCodeLabel(code, errorDescription, 'Connection interrupted'),
      host,
      retryable: true
    };
  }

  return {
    ignored: false,
    kind: 'network',
    title: `Can't open ${targetLabel} right now`,
    message: 'A connectivity problem prevented this page from loading. Check your internet connection or VPN and try again.',
    codeLabel: formatCodeLabel(code, errorDescription, 'Network error'),
    host,
    retryable: true
  };
}

/**
 * Classify a renderer-side fetch() error during login verification or automation.
 */
function classifyFetchConnectivityError(err, { online = true } = {}) {
  if (online === false) {
    return {
      isConnectivity: true,
      kind: 'offline',
      reason: 'No internet connection — connect to Wi-Fi or VPN and try again'
    };
  }
  const msg = String((err && err.message) || err || '').trim();
  const isNetworkErr =
    (err && err.name === 'TypeError') ||
    /failed to fetch|networkerror|network error|load failed|err_internet_disconnected|err_name_not_resolved|err_connection_|err_timed_out|etimedout|enotfound|econnrefused|econnreset|eai_again/i.test(msg);

  if (!isNetworkErr) {
    return { isConnectivity: false, kind: null, reason: msg };
  }

  return {
    isConnectivity: true,
    kind: 'network',
    reason: msg
      ? `Network request failed (${msg}) — check your internet connection or VPN`
      : 'Network request failed — check your internet connection or VPN'
  };
}

/**
 * Build the dark-themed inline HTML page shown inside a WebContentsView or OAuth popup
 * when loading fails, timed out, or the renderer crashed.
 */
function buildLoadFailureHtml({ providerName = 'AI', retryUrl = '', failure = null } = {}) {
  const info = failure || classifyNetworkFailure({ providerName, url: retryUrl });
  const safeTitle = escapeHtml(info.title || `Can't open ${providerName} right now`);
  const safeMsg = escapeHtml(info.message || 'Check your internet connection and try again.');
  const safeCode = escapeHtml(info.codeLabel || '');
  const safeHost = escapeHtml(info.host || '');
  const safeHref = escapeHtml(retryUrl || '');

  const metaParts = [safeHost, safeCode].filter(Boolean);
  const metaHtml = metaParts.length > 0
    ? `<div class="meta">${metaParts.join(' &middot; ')}</div>`
    : '';

  const buttonHtml = safeHref
    ? `<a class="btn" href="${safeHref}">Try again</a>`
    : `<button class="btn" type="button" onclick="location.reload()">Try again</button>`;

  return `<!DOCTYPE html>
<html lang="en">
<head>
<meta charset="utf-8">
<title>${safeTitle}</title>
<style>
  html, body {
    margin: 0;
    height: 100%;
    background: #16171a;
    color: #e7e7ea;
    font: 14.5px/1.6 system-ui, -apple-system, BlinkMacSystemFont, "Segoe UI", sans-serif;
    display: flex;
    align-items: center;
    justify-content: center;
  }
  .card {
    max-width: 440px;
    margin: 24px;
    padding: 28px 30px;
    border-radius: 12px;
    background: #1d1f24;
    border: 1px solid rgba(255, 255, 255, 0.08);
    text-align: center;
    box-shadow: 0 12px 32px rgba(0, 0, 0, 0.35);
  }
  .icon {
    width: 42px;
    height: 42px;
    margin: 0 auto 14px;
    border-radius: 50%;
    background: rgba(245, 158, 11, 0.14);
    color: #fbbf24;
    display: flex;
    align-items: center;
    justify-content: center;
  }
  h1 {
    font-size: 18px;
    font-weight: 600;
    margin: 0 0 8px;
    color: #f4f4f6;
  }
  p {
    color: #a1a5b0;
    margin: 0 0 16px;
  }
  .meta {
    display: inline-block;
    font-family: ui-monospace, SFMono-Regular, Menlo, Consolas, monospace;
    font-size: 11.5px;
    color: #cbd5e1;
    background: rgba(255, 255, 255, 0.05);
    border: 1px solid rgba(255, 255, 255, 0.08);
    border-radius: 6px;
    padding: 4px 10px;
    margin-bottom: 18px;
    word-break: break-word;
  }
  .actions {
    display: flex;
    justify-content: center;
    gap: 10px;
  }
  .btn {
    display: inline-block;
    padding: 9px 20px;
    border-radius: 8px;
    background: #3b82f6;
    color: #fff;
    font-size: 13.5px;
    font-weight: 600;
    text-decoration: none;
    border: none;
    cursor: pointer;
  }
  .btn:hover {
    background: #2563eb;
  }
  .live-note {
    margin-top: 12px;
    font-size: 12px;
    color: #9ca3af;
    min-height: 18px;
  }
</style>
</head>
<body>
  <div class="card">
    <div class="icon" aria-hidden="true">
      <svg viewBox="0 0 24 24" width="21" height="21" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round">
        <path d="M2 8.82a15 15 0 0 1 20 0"></path>
        <path d="M5 12.859a10 10 0 0 1 14 0"></path>
        <path d="M8.5 16.429a5 5 0 0 1 7 0"></path>
        <line x1="2" x2="22" y1="2" y2="22"></line>
      </svg>
    </div>
    <h1>${safeTitle}</h1>
    <p>${safeMsg}</p>
    ${metaHtml}
    <div class="actions">${buttonHtml}</div>
    <div id="live-note" class="live-note"></div>
  </div>
  <script>
    (function () {
      var note = document.getElementById('live-note');
      function updateOnlineNote() {
        if (!note) return;
        note.textContent = navigator.onLine === false
          ? 'Waiting for internet connection...'
          : '';
      }
      updateOnlineNote();
      window.addEventListener('offline', updateOnlineNote);
      window.addEventListener('online', function () {
        if (note) note.textContent = 'Connection restored — reloading...';
        var link = document.querySelector('a.btn');
        if (link && link.href) {
          setTimeout(function () { window.location.href = link.href; }, 600);
        }
      });
    })();
  </script>
</body>
</html>`;
}

module.exports = {
  classifyNetworkFailure,
  classifyFetchConnectivityError,
  buildLoadFailureHtml,
  isSslCertificateError
};
