'use strict';

const { ipcRenderer, webFrame } = require('electron');
const { extractPartialToolJsonFields } = require('./context-engine');
const {
  isGooglePopupRetryPromptText,
  evaluateSsoStepAttempt
} = require('./sso-helper');

function parseArg(prefix) {
  const found = (process.argv || []).find((a) => a.startsWith(prefix));
  return found ? found.slice(prefix.length) : '';
}

const ACCOUNT_ID = parseArg('--ai-hub-account-id=');
const PROVIDER_ID = parseArg('--ai-hub-provider-id=');
const INITIAL_EMAIL = parseArg('--ai-hub-account-email=');
const INITIAL_HAS_GOOGLE = parseArg('--ai-hub-has-google-sso=') === '1';
const INITIAL_AUTOCONNECT = parseArg('--ai-hub-autoconnect-sso=') !== '0';

let accountConfig = {
  email: INITIAL_EMAIL || '',
  autoFillLoginEmail: true,
  hasGoogleSso: INITIAL_HAS_GOOGLE,
  isProviderAuthed: false,
  autoConnectSso: INITIAL_AUTOCONNECT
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
    accountConfig = { ...accountConfig, ...cfg };
    tryAutoFillLoginEmail();
    tryAutoConnectGoogleSso();
  }
});

ipcRenderer.on('ai-view:context-sync', (_event, meta) => {
  if (meta && typeof meta === 'object') {
    contextSyncMeta = { ...contextSyncMeta, ...meta };
  }
});

ipcRenderer.on('ai-view:inject-and-send', async (_event, payload) => {
  if (!payload || !payload.combinedPrompt) return;
  await applyHandoffToComposerAndSubmit({
    combinedPrompt: payload.combinedPrompt,
    attachments: payload.attachments || [],
    badgeLabel: payload.badgeLabel || 'AI Hub: resuming interrupted task'
  });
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

function showSubtleBadge(message, durationMs = 2800) {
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
      background: '#18181b',
      color: '#e4e4e7',
      border: '1px solid #3f3f46',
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

function isLoginHost(hostname, pathname) {
  if (hostname === 'accounts.google.com') return true;
  if (hostname === 'auth.openai.com' || hostname === 'auth0.openai.com') return true;
  if (hostname.endsWith('claude.ai') && pathname.startsWith('/login')) return true;
  if (hostname.endsWith('chatgpt.com') && pathname.includes('/auth')) return true;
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
  if (!isLoginHost(hostname, pathname)) return;

  if (hostname === 'accounts.google.com') {
    highlightMatchingGoogleChooserAccount(accountConfig.email);
  }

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
      // Flush latest visible DOM partial output before notifying rate-limit cutoff
      captureDomConversationProgress({ forceFlushPartial: true });
      ipcRenderer.send('ai-view:limit-detected', {
        accountId: ACCOUNT_ID,
        providerId: PROVIDER_ID,
        bannerText: snippet
      });
    }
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
    } catch (_) {}
    return '';
  }

  async function tapClaudeSseStream(reader) {
    const decoder = new TextDecoder();
    let buffer = '';
    let fullText = '';
    const toolBlocks = new Map(); // index -> { id, name, rawJson, output }
    let interruptedReason = null;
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
            if (cb.type === 'tool_use') {
              toolBlocks.set(evt.index, {
                id: cb.id || String(evt.index),
                name: cb.name || 'tool_use',
                rawJson: cb.input && Object.keys(cb.input).length > 0 ? JSON.stringify(cb.input) : '',
                output: ''
              });
            } else if (cb.type === 'tool_result' && cb.tool_use_id) {
              for (const tb of toolBlocks.values()) {
                if (tb.id === cb.tool_use_id) {
                  tb.output = typeof cb.content === 'string' ? cb.content : JSON.stringify(cb.content || '');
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
            const errMsg = evt.error?.message || evt.error?.type || 'Stream error';
            interruptedReason = errMsg;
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
    const decoder = new TextDecoder();
    let buffer = '';
    let latestText = '';
    const toolMap = new Map(); // msgId -> { id, name, script, output }
    let sawDone = false;
    let interruptedReason = null;
    let lastProgressAt = 0;

    const pushProgress = () => {
      const now = Date.now();
      if (now - lastProgressAt < 550) return;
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

          const msg = evt.message || (evt.v && evt.v.message) || null;
          if (msg && msg.author) {
            const role = msg.author.role;
            const recipient = msg.recipient || 'all';
            const contentType = msg.content?.content_type || '';
            const textBody =
              typeof msg.content?.text === 'string'
                ? msg.content.text
                : (Array.isArray(msg.content?.parts) ? msg.content.parts.filter((p) => typeof p === 'string').join('\\n') : '');

            if (role === 'assistant' && (recipient !== 'all' || contentType === 'code')) {
              const id = msg.id || recipient;
              const prev = toolMap.get(id) || { id, name: recipient !== 'all' ? recipient : 'python', script: '', output: '' };
              if (textBody.length >= prev.script.length) prev.script = textBody;
              toolMap.set(id, prev);
              pushProgress();
            } else if (role === 'tool' && textBody) {
              const lastTool = [...toolMap.values()].pop();
              if (lastTool) {
                lastTool.output = textBody;
              } else {
                toolMap.set(msg.id || 'tool_out', { id: msg.id || 'tool_out', name: msg.author.name || 'tool', script: '', output: textBody });
              }
              pushProgress();
            } else if (role === 'assistant' && textBody) {
              if (textBody.length >= latestText.length) {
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
      emit('sse-interrupted', {
        provider: 'gpt',
        reason: interruptedReason,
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
        results.push({
          id: gt.id || null,
          toolName: gt.name || 'python',
          title: isCanvas ? 'canvas_document' : '',
          language: isCanvas ? 'markdown' : 'python',
          inputScript: gt.script || '',
          output: gt.output || ''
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

  sseActiveUntil = Date.now() + 5000;
  const toolCalls = normalizeCapturedToolCalls(detail);

  if (detail.type === 'sse-progress') {
    ipcRenderer.send('ai-view:stream-progress', {
      accountId: ACCOUNT_ID,
      providerId: PROVIDER_ID,
      partialText: detail.text || '',
      toolCalls
    });
  } else if (detail.type === 'sse-complete') {
    const domArtifacts = scrapeRenderedArtifactsFromDom();
    ipcRenderer.send('ai-view:assistant-turn', {
      accountId: ACCOUNT_ID,
      providerId: PROVIDER_ID,
      text: detail.text || '',
      toolCalls,
      artifacts: domArtifacts,
      status: 'complete'
    });
  } else if (detail.type === 'sse-interrupted') {
    const domArtifacts = scrapeRenderedArtifactsFromDom();
    ipcRenderer.send('ai-view:assistant-turn', {
      accountId: ACCOUNT_ID,
      providerId: PROVIDER_ID,
      text: detail.text || '',
      toolCalls: toolCalls.map((tc) => ({ ...tc, status: 'interrupted' })),
      artifacts: domArtifacts,
      status: 'interrupted',
      interruptReason: detail.reason || 'Rate limit cutoff mid-stream'
    });
  }
});

/* ============================================================================
   2. UNIVERSAL DOM SCRAPER FOR MESSAGES, ARTIFACTS, CODE BLOCKS & FILE UPLOADS
   ============================================================================ */

function scrapeRenderedArtifactsFromDom() {
  if (!document || !document.body) return [];
  const artifacts = [];
  const seenCode = new Set();

  // Extract explicit code blocks rendered inside the latest assistant turn or side artifact drawer
  const codeEls = document.querySelectorAll('pre code');
  const recentCodeEls = [...codeEls].slice(-6);

  for (const codeEl of recentCodeEls) {
    const code = (codeEl.textContent || '').trimEnd();
    if (!code || code.length < 40 || seenCode.has(code)) continue;
    const lines = code.split(/\r?\n/);
    if (lines.length < 4) continue;
    seenCode.add(code);

    const cls = codeEl.className || '';
    const langMatch = cls.match(/language-([a-z0-9_+-]+)/i);
    let language = langMatch ? langMatch[1].toLowerCase() : '';

    // Check header bar right above <pre> for language or filename label
    const pre = codeEl.closest('pre');
    const container = pre && pre.parentElement;
    let headerLabel = '';
    if (container && container.previousElementSibling) {
      headerLabel = (container.previousElementSibling.textContent || '').trim().slice(0, 80);
    } else if (pre && pre.previousElementSibling) {
      headerLabel = (pre.previousElementSibling.textContent || '').trim().slice(0, 80);
    }

    if (!language && headerLabel) {
      const firstWord = headerLabel.split(/\s+/)[0].toLowerCase();
      if (/^(?:html|css|javascript|js|typescript|ts|python|py|bash|sh|json|sql|yaml|rust|go|svg)$/.test(firstWord)) {
        language = firstWord;
      }
    }

    const fileMatch = headerLabel.match(/([A-Za-z0-9_./-]+\.[A-Za-z0-9]{1,6})\b/);
    artifacts.push({
      language: language || 'txt',
      filename: fileMatch ? fileMatch[1] : '',
      title: fileMatch ? fileMatch[1] : '',
      content: code
    });
  }

  return artifacts;
}

function queryConversationDomTurns() {
  if (!document || !document.body) return { lastUserText: '', lastAssistantText: '' };
  const { hostname } = window.location;

  let userSelectors = [];
  let assistantSelectors = [];

  if (hostname.endsWith('claude.ai')) {
    userSelectors = ['[data-testid="user-message"]', '.font-user-message'];
    assistantSelectors = ['.font-claude-message', '[data-testid*="assistant-message"]', '[data-is-streaming]'];
  } else if (hostname.endsWith('chatgpt.com')) {
    userSelectors = ['[data-message-author-role="user"]'];
    assistantSelectors = ['[data-message-author-role="assistant"]'];
  } else if (hostname.endsWith('gemini.google.com')) {
    userSelectors = ['user-query', '.user-query-bubble-with-background', '[data-test-id*="user-query"]'];
    assistantSelectors = ['model-response', 'message-content', '.model-response-text'];
  }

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
  const pres = clone.querySelectorAll('pre');
  for (const pre of pres) {
    const codeEl = pre.querySelector('code');
    const codeText = (codeEl ? codeEl.textContent : pre.textContent || '').trimEnd();
    const cls = codeEl ? (codeEl.className || '') : '';
    const langMatch = cls.match(/language-([a-z0-9_+-]+)/i);
    const lang = langMatch ? langMatch[1].toLowerCase() : '';
    const fenced = `\n\`\`\`${lang}\n${codeText}\n\`\`\`\n`;
    pre.replaceWith(document.createTextNode(fenced));
  }
  return (clone.innerText || clone.textContent || '').trim();
}

function captureDomConversationProgress({ forceFlushPartial = false } = {}) {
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
        ipcRenderer.send('ai-view:assistant-turn', {
          accountId: ACCOUNT_ID,
          providerId: PROVIDER_ID,
          text: domStreamingText,
          artifacts: settledArtifacts,
          status: 'complete'
        });
      }
    }, 2200);
  }
}

function captureFileListAsAssets(fileList, kind = 'uploaded') {
  if (!fileList || fileList.length === 0) return;
  for (const file of fileList) {
    if (!file || !file.name || file.size > 8 * 1024 * 1024) continue;
    const isText =
      /^(?:text\/|application\/(?:json|javascript|xml|sql|x-sh|x-python))/i.test(file.type || '') ||
      /\.(?:txt|md|html|css|js|ts|jsx|tsx|py|json|csv|sql|yml|yaml|sh|xml|svg)$/i.test(file.name);

    const reader = new FileReader();
    if (isText) {
      reader.onload = () => {
        ipcRenderer.send('ai-view:asset-captured', {
          accountId: ACCOUNT_ID,
          providerId: PROVIDER_ID,
          filename: file.name,
          mimeType: file.type || 'text/plain',
          textContent: String(reader.result || ''),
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
          mimeType: file.type || 'application/octet-stream',
          base64Data: String(reader.result || ''),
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
  const candidates = [
    '#prompt-textarea',
    'div.ProseMirror[contenteditable="true"]',
    'rich-textarea div.ql-editor[contenteditable="true"]',
    'div.ql-editor[contenteditable="true"]',
    'fieldset div[contenteditable="true"]',
    'textarea:not([readonly]):not([disabled])',
    'div[contenteditable="true"][role="textbox"]'
  ];
  for (const sel of candidates) {
    const el = document.querySelector(sel);
    if (!el) continue;
    const rect = el.getBoundingClientRect();
    if (rect.width > 40 && rect.height > 12) return el;
  }
  return null;
}

function findSendButton() {
  if (!document) return null;
  const selectors = [
    'button[data-testid="send-button"]',
    'button[aria-label="Send message"]',
    'button[aria-label="Send Message"]',
    'button[aria-label*="Send prompt" i]',
    'button.send-button',
    'button[aria-label="Send"]'
  ];
  for (const sel of selectors) {
    const btn = document.querySelector(sel);
    if (btn && !btn.disabled) return btn;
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

function tryAttachFilesToPageInput(attachments = []) {
  if (!Array.isArray(attachments) || attachments.length === 0) return 0;
  const fileInput = document.querySelector('input[type="file"]');
  if (!fileInput) return 0;

  try {
    const dt = new DataTransfer();
    let added = 0;

    for (const att of attachments) {
      let bytes = null;
      if (att.base64Data) {
        const binStr = atob(att.base64Data);
        const arr = new Uint8Array(binStr.length);
        for (let i = 0; i < binStr.length; i++) arr[i] = binStr.charCodeAt(i);
        bytes = arr;
      } else if (typeof att.content === 'string' && att.content.length > 0) {
        bytes = new TextEncoder().encode(att.content);
      }
      if (!bytes) continue;
      const file = new File([bytes], att.filename || 'context.txt', {
        type: att.mimeType || 'text/plain'
      });
      dt.items.add(file);
      added++;
    }

    if (added > 0) {
      fileInput.files = dt.files;
      fileInput.dispatchEvent(new Event('change', { bubbles: true }));
      return added;
    }
  } catch (_) {}
  return 0;
}

async function applyHandoffToComposerAndSubmit({ combinedPrompt, attachments = [], badgeLabel = '' }) {
  const editor = findComposerElement();
  if (!editor) return false;

  handoffInProgress = true;
  try {
    const attachedCount = tryAttachFilesToPageInput(attachments);

    // If an attachment couldn't be mounted via <input type="file"> and has text content, ensure it's included inline
    let finalText = combinedPrompt;
    if (attachedCount === 0 && attachments.length > 0) {
      const fallbackTextFiles = attachments
        .filter((a) => typeof a.content === 'string' && a.content.length > 0)
        .map((a) => `\n\n### Attached File: ${a.filename}\n\`\`\`\n${a.content}\n\`\`\``)
        .join('');
      if (fallbackTextFiles) {
        finalText = `${fallbackTextFiles}\n\n${combinedPrompt}`;
      }
    }

    writeComposerText(editor, finalText);
    if (badgeLabel) showSubtleBadge(badgeLabel, 3400);

    handoffBypassUntil = Date.now() + 4500;
    const waitMs = attachedCount > 0 ? 380 : 95;

    await new Promise((r) => setTimeout(r, waitMs));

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
    return true;
  } finally {
    setTimeout(() => {
      handoffInProgress = false;
    }, 300);
  }
}

async function interceptPromptSendForSmartHandoff(event) {
  if (!contextSyncMeta.needsHandoff) return;
  if (handoffInProgress || Date.now() < handoffBypassUntil) return;

  const editor = findComposerElement();
  if (!editor) return;

  const userPrompt = readComposerText(editor);
  if (!userPrompt) return;

  // Pause immediate raw send while compiling smart handoff delta
  event.preventDefault();
  event.stopImmediatePropagation();

  handoffInProgress = true;
  try {
    const compiled = await ipcRenderer.invoke('ai-view:compile-handoff', {
      accountId: ACCOUNT_ID,
      providerId: PROVIDER_ID,
      userPrompt
    });

    contextSyncMeta.needsHandoff = false;
    contextSyncMeta.syncedRevision = contextSyncMeta.revision;

    if (!compiled || !compiled.needed || !compiled.combinedPrompt) {
      handoffBypassUntil = Date.now() + 3000;
      const sendBtn = findSendButton();
      if (sendBtn) sendBtn.click();
      return;
    }

    const savedNote = compiled.stats && compiled.stats.savedPercent > 0
      ? ` (${compiled.stats.savedPercent}% tokens saved)`
      : '';
    await applyHandoffToComposerAndSubmit({
      combinedPrompt: compiled.combinedPrompt,
      attachments: compiled.attachments || [],
      badgeLabel: `AI Hub: synced ${contextSyncMeta.contextName}${savedNote}`
    });
  } catch (_) {
    handoffBypassUntil = Date.now() + 3000;
  } finally {
    handoffInProgress = false;
  }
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
  // 1. Capture file uploads, drops, and pasted files
  document.addEventListener('change', (e) => {
    if (e.target && e.target.tagName === 'INPUT' && e.target.type === 'file') {
      captureFileListAsAssets(e.target.files, 'uploaded');
    }
  }, true);

  document.addEventListener('drop', (e) => {
    if (e.dataTransfer && e.dataTransfer.files && e.dataTransfer.files.length > 0) {
      captureFileListAsAssets(e.dataTransfer.files, 'uploaded');
    }
  }, true);

  document.addEventListener('paste', (e) => {
    if (e.clipboardData && e.clipboardData.files && e.clipboardData.files.length > 0) {
      captureFileListAsAssets(e.clipboardData.files, 'uploaded');
    }
  }, true);

  // 2. Intercept Enter in composer for Just-In-Time smart context handoff
  document.addEventListener('keydown', (e) => {
    if (e.key !== 'Enter' || e.shiftKey || e.ctrlKey || e.altKey || e.metaKey || e.isComposing) {
      return;
    }
    const editor = findComposerElement();
    if (!editor) return;
    if (editor === e.target || editor.contains(e.target)) {
      interceptPromptSendForSmartHandoff(e);
    }
  }, true);

  // 3. Intercept Send button clicks AND in-page "New chat" clicks
  document.addEventListener('click', (e) => {
    if (contextSyncMeta.interceptInPageNewChat && isInPageNewChatTrigger(e.target)) {
      // Let the page open its new chat normally; just tell the hub to start a clean memory
      ipcRenderer.send('ai-view:new-chat-requested', {
        accountId: ACCOUNT_ID,
        providerId: PROVIDER_ID
      });
      return;
    }

    if (!contextSyncMeta.needsHandoff || handoffInProgress || Date.now() < handoffBypassUntil) {
      return;
    }
    const sendBtn = findSendButton();
    if (sendBtn && (sendBtn === e.target || sendBtn.contains(e.target))) {
      interceptPromptSendForSmartHandoff(e);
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
  const challengeSelectors = [
    'iframe[src*="challenges.cloudflare.com"]',
    'iframe[src*="turnstile"]',
    '#challenge-running',
    '#challenge-form',
    '#challenge-stage',
    '[id*="cf-chl"]',
    'iframe[src*="recaptcha"]',
    'iframe[src*="hcaptcha"]',
    'altcha-widget'
  ];
  for (const sel of challengeSelectors) {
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
  } catch (_) {}
}

function tryAutoConnectGoogleSso() {
  if (!accountConfig.autoConnectSso) return;
  if (!document || !document.body) return;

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

function runPeriodicChecks() {
  verifyLiveProviderSession();
  tryAutoFillLoginEmail();
  tryAutoConnectGoogleSso();
  tryDetectSignedInEmail();
  scanForUsageAndRateLimits();
  captureDomConversationProgress({ forceFlushPartial: false });
}

try {
  webFrame.executeJavaScript(MAIN_WORLD_FETCH_TAP_SCRIPT).catch(() => {});
} catch (_) {}

window.addEventListener('DOMContentLoaded', () => {
  try {
    webFrame.executeJavaScript(MAIN_WORLD_FETCH_TAP_SCRIPT).catch(() => {});
  } catch (_) {}
  installInteractionListeners();
  ipcRenderer.send('ai-view:ready', { accountId: ACCOUNT_ID, providerId: PROVIDER_ID });
  setTimeout(runPeriodicChecks, 500);
  setTimeout(runPeriodicChecks, 1800);
  setInterval(runPeriodicChecks, 2800);
});
