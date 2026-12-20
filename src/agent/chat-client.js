'use strict';

const crypto = require('crypto');
const { buildWebToolProtocolPrompt } = require('./tool-schemas');
const { buildMissionState } = require('./mission-state');

function formatCurrentUserRequest(text = '') {
  const clean = String(text || '').trim();
  if (!clean) return '';
  return `CURRENT USER REQUEST (the task to handle now):\n${clean}`;
}

class LlmError extends Error {
  constructor(message, { status = null, retryAfterSec = null, isRateLimit = false } = {}) {
    super(message);
    this.name = 'LlmError';
    this.status = status;
    this.retryAfterSec = retryAfterSec;
    this.isRateLimit = Boolean(isRateLimit || status === 429);
  }
}

const API_PRESETS = {
  groq: {
    id: 'groq',
    name: 'Groq',
    baseUrl: 'https://api.groq.com/openai/v1',
    defaultModel: 'llama-3.3-70b-versatile',
    requiresKey: true
  },
  ollama: {
    id: 'ollama',
    name: 'Ollama (Local)',
    baseUrl: 'http://127.0.0.1:11434/v1',
    defaultModel: 'qwen2.5-coder:7b',
    requiresKey: false
  },
  openai: {
    id: 'openai',
    name: 'OpenAI',
    baseUrl: 'https://api.openai.com/v1',
    defaultModel: 'gpt-4o-mini',
    requiresKey: true
  },
  openrouter: {
    id: 'openrouter',
    name: 'OpenRouter',
    baseUrl: 'https://openrouter.ai/api/v1',
    defaultModel: 'anthropic/claude-3.5-sonnet',
    requiresKey: true
  },
  gemini_api: {
    id: 'gemini_api',
    name: 'Gemini API',
    baseUrl: 'https://generativelanguage.googleapis.com/v1beta/openai',
    defaultModel: 'gemini-2.5-flash',
    requiresKey: true
  },
  freellmapi: {
    id: 'freellmapi',
    name: 'FreeLLMAPI',
    baseUrl: 'http://127.0.0.1:31415/v1',
    defaultModel: '',
    requiresKey: true
  }
};

function parseRetryAfterSeconds(headerValue) {
  if (!headerValue) return null;
  const num = Number(headerValue);
  if (Number.isFinite(num) && num >= 0) return num;
  const dt = Date.parse(headerValue);
  if (!Number.isNaN(dt)) {
    return Math.max(0, Math.ceil((dt - Date.now()) / 1000));
  }
  return null;
}

function extractApiError(bodyText) {
  try {
    const parsed = JSON.parse(bodyText);
    const msg = parsed?.error?.message || parsed?.message;
    if (typeof msg === 'string' && msg.trim()) return msg.trim();
  } catch (_) {}
  const str = String(bodyText || '').trim();
  return str.length > 300 ? `${str.slice(0, 300)}...` : str;
}

async function sleepAbortable(ms, signal) {
  if (ms <= 0) return;
  await new Promise((resolve, reject) => {
    if (signal && signal.aborted) {
      reject(Object.assign(new Error('Aborted'), { name: 'AbortError' }));
      return;
    }
    const timer = setTimeout(() => {
      if (signal) signal.removeEventListener('abort', onAbort);
      resolve();
    }, ms);
    const onAbort = () => {
      clearTimeout(timer);
      reject(Object.assign(new Error('Aborted'), { name: 'AbortError' }));
    };
    if (signal) signal.addEventListener('abort', onAbort, { once: true });
  });
}

/**
 * Parse an OpenAI-compatible SSE stream (text deltas + incremental tool_calls + usage).
 * Accepts any Web ReadableStream (e.g. from global fetch) or async iterable of string/Uint8Array chunks.
 */
async function parseOpenAiSseStream(stream, { onTextDelta = null, signal = null } = {}) {
  const decoder = new TextDecoder();
  let buffer = '';
  let content = '';
  const toolCalls = new Map(); // index -> { id, name, args }
  let finishReason = null;
  let usage = null;

  const processLine = (line) => {
    if (!line.startsWith('data:')) return false;
    const payload = line.slice(5).trim();
    if (!payload) return false;
    if (payload === '[DONE]') return true;

    let root;
    try {
      root = JSON.parse(payload);
    } catch (_) {
      return false;
    }

    const usageNode = root?.usage || root?.x_groq?.usage;
    if (usageNode && typeof usageNode === 'object') {
      const pt = Number(usageNode.prompt_tokens) || 0;
      const ct = Number(usageNode.completion_tokens) || 0;
      if (pt > 0 || ct > 0) usage = { promptTokens: pt, completionTokens: ct };
    }

    const choice = root?.choices?.[0];
    if (!choice) return false;
    if (choice.finish_reason) finishReason = choice.finish_reason;

    const delta = choice.delta;
    if (!delta) return false;

    if (typeof delta.content === 'string' && delta.content.length > 0) {
      content += delta.content;
      if (onTextDelta) onTextDelta(delta.content);
    }

    if (Array.isArray(delta.tool_calls)) {
      for (const item of delta.tool_calls) {
        if (!item || typeof item !== 'object') continue;
        const idx = Number.isInteger(item.index) ? item.index : 0;
        const acc = toolCalls.get(idx) || { id: '', name: '', args: '' };
        if (item.id) acc.id = item.id;
        if (item.function?.name) acc.name += item.function.name;
        if (item.function?.arguments) acc.args += item.function.arguments;
        toolCalls.set(idx, acc);
      }
    }
    return false;
  };

  let doneFlag = false;
  const consumeChunk = (chunk) => {
    buffer += typeof chunk === 'string' ? chunk : decoder.decode(chunk, { stream: true });
    const lines = buffer.split(/\r?\n/);
    buffer = lines.pop() || '';
    for (const line of lines) {
      if (processLine(line)) {
        doneFlag = true;
        return;
      }
    }
  };

  if (stream && typeof stream.getReader === 'function') {
    const reader = stream.getReader();
    try {
      while (!doneFlag) {
        if (signal && signal.aborted) {
          await reader.cancel().catch(() => {});
          throw Object.assign(new Error('Aborted'), { name: 'AbortError' });
        }
        const { done, value } = await reader.read();
        if (done) break;
        consumeChunk(value);
      }
    } finally {
      reader.releaseLock();
    }
  } else if (stream && typeof stream[Symbol.asyncIterator] === 'function') {
    for await (const chunk of stream) {
      if (signal && signal.aborted) throw Object.assign(new Error('Aborted'), { name: 'AbortError' });
      consumeChunk(chunk);
      if (doneFlag) break;
    }
  }

  if (!doneFlag && buffer.trim()) {
    processLine(buffer.trim());
  }

  const orderedTools = [...toolCalls.entries()]
    .sort((a, b) => a[0] - b[0])
    .map(([, v]) => ({
      id: v.id || `call_${crypto.randomBytes(6).toString('hex')}`,
      type: 'function',
      function: {
        name: v.name,
        arguments: v.args || '{}'
      }
    }));

  return {
    message: {
      role: 'assistant',
      content: content.length > 0 ? content : null,
      tool_calls: orderedTools.length > 0 ? orderedTools : undefined
    },
    finishReason,
    usage
  };
}

function prepareMessageForWire(m) {
  const out = { role: m.role };
  if (m.role === 'assistant' && m.content == null) {
    out.content = '';
  } else if (m.content != null) {
    out.content = m.content;
  }
  if (m.tool_calls && m.tool_calls.length > 0) out.tool_calls = m.tool_calls;
  if (m.tool_call_id) out.tool_call_id = m.tool_call_id;
  return out;
}

/**
 * OpenAI-compatible SSE chat client (Groq, Ollama, OpenAI, OpenRouter, Gemini API).
 */
class OpenAiCompatibleClient {
  constructor({ baseUrl, apiKey = '', model, label = null, fetchImpl = globalThis.fetch, maxAttempts = 3, maxRetryWaitSec = 18 }) {
    this.baseUrl = String(baseUrl || '').replace(/\/+$/, '');
    this.apiKey = String(apiKey || '').trim();
    this.model = String(model || '').trim();
    this.label = label || `${this.model || 'API'} (${this.baseUrl})`;
    this.fetch = fetchImpl;
    this.maxAttempts = maxAttempts;
    this.maxRetryWaitSec = maxRetryWaitSec;
  }

  async listModels(signal) {
    if (!this.baseUrl) throw new LlmError('API base URL is empty.');
    const headers = { Accept: 'application/json' };
    if (this.apiKey) headers.Authorization = `Bearer ${this.apiKey}`;
    const res = await this.fetch(`${this.baseUrl}/models`, { method: 'GET', headers, signal });
    const text = await res.text();
    if (!res.ok) {
      throw new LlmError(`Provider returned ${res.status}: ${extractApiError(text)}`, { status: res.status });
    }
    const parsed = JSON.parse(text);
    const list = Array.isArray(parsed?.data) ? parsed.data : [];
    return list
      .map((m) => m && m.id)
      .filter((id) => typeof id === 'string' && id.length > 0)
      .sort((a, b) => a.localeCompare(b));
  }

  async completeStreaming(messages, tools, { onTextDelta = null, onStatus = null, signal = null } = {}) {
    if (!this.baseUrl) throw new LlmError('API base URL is not configured.');
    if (!this.model) throw new LlmError('Model name is not configured.');

    const payload = {
      model: this.model,
      messages: messages.map(prepareMessageForWire),
      temperature: 0.2,
      stream: true
    };
    if (Array.isArray(tools) && tools.length > 0) {
      payload.tools = tools;
      payload.tool_choice = 'auto';
    }

    const headers = {
      'Content-Type': 'application/json',
      Accept: 'text/event-stream, application/json'
    };
    if (this.apiKey) headers.Authorization = `Bearer ${this.apiKey}`;

    for (let attempt = 1; ; attempt++) {
      const res = await this.fetch(`${this.baseUrl}/chat/completions`, {
        method: 'POST',
        headers,
        body: JSON.stringify(payload),
        signal
      });

      if (res.ok) {
        const ct = String(res.headers.get('content-type') || '').toLowerCase();
        if (ct.includes('text/event-stream') && res.body) {
          return parseOpenAiSseStream(res.body, { onTextDelta, signal });
        }
        const okText = await res.text();
        const parsed = JSON.parse(okText);
        const choice = parsed?.choices?.[0];
        if (!choice?.message) throw new LlmError('Provider returned an empty response.');
        if (choice.message.content && onTextDelta) onTextDelta(choice.message.content);
        const usageNode = parsed?.usage;
        return {
          message: choice.message,
          finishReason: choice.finish_reason || null,
          usage: usageNode ? {
            promptTokens: Number(usageNode.prompt_tokens) || 0,
            completionTokens: Number(usageNode.completion_tokens) || 0
          } : null
        };
      }

      const errBody = await res.text().catch(() => '');
      const errMsg = extractApiError(errBody);
      const retryAfter = parseRetryAfterSeconds(res.headers.get('retry-after'));
      const retryable = res.status === 429 || res.status >= 500;

      if (retryable && attempt < this.maxAttempts) {
        const waitSec = retryAfter != null ? retryAfter : 2 * attempt;
        if (waitSec > this.maxRetryWaitSec) {
          throw new LlmError(`Rate limit hit (wait ${waitSec}s): ${errMsg}`, {
            status: res.status,
            retryAfterSec: waitSec,
            isRateLimit: res.status === 429
          });
        }
        for (let rem = Math.ceil(waitSec); rem > 0; rem--) {
          if (onStatus) onStatus(`Rate-limited (${res.status}) — retrying in ${rem}s...`);
          await sleepAbortable(1000, signal);
        }
        continue;
      }

      throw new LlmError(`Provider returned ${res.status}: ${errMsg}`, {
        status: res.status,
        retryAfterSec: retryAfter,
        isRateLimit: res.status === 429
      });
    }
  }
}

/**
 * Extract the first balanced JSON object starting at `startIdx` (`{`), respecting strings and escapes.
 */
function extractBalancedJsonObject(str, startIdx) {
  if (startIdx < 0 || str[startIdx] !== '{') return null;
  let depth = 0;
  let inStr = false;
  let escaped = false;
  for (let i = startIdx; i < str.length; i++) {
    const ch = str[i];
    if (inStr) {
      if (escaped) {
        escaped = false;
      } else if (ch === '\\') {
        escaped = true;
      } else if (ch === '"') {
        inStr = false;
      }
      continue;
    }
    if (ch === '"') {
      inStr = true;
    } else if (ch === '{') {
      depth++;
    } else if (ch === '}') {
      depth--;
      if (depth === 0) return { json: str.slice(startIdx, i + 1), endIdx: i + 1 };
    }
  }
  return null;
}

/**
 * Parse a fenced ```agent_tool ... ``` (or bare JSON / code fence) tool block emitted by a Web AI session
 * into standard OpenAI-style tool_calls objects.
 */
function parseWebAgentResponse(rawText) {
  const text = String(rawText || '').trim();
  if (!text) return { content: '', toolCalls: null, parseError: null };

  const tryParseEnvelope = (str) => {
    const clean = String(str || '').trim();
    if (!clean || (!clean.startsWith('{') && !clean.startsWith('['))) return null;
    try {
      const obj = JSON.parse(clean);
      if (obj && Array.isArray(obj.tool_calls) && obj.tool_calls.length > 0) {
        return obj.tool_calls;
      }
      if (obj && typeof obj.name === 'string' && obj.arguments && typeof obj.arguments === 'object') {
        return [obj];
      }
      if (Array.isArray(obj) && obj.length > 0 && obj[0] && typeof obj[0].name === 'string') {
        return obj;
      }
    } catch (err) {
      return { __error: err.message };
    }
    return null;
  };

  let parsed = null;
  let matchedSpan = null;
  let sawExplicitToolFence = false;
  let explicitError = null;

  // 1. Scan all closed fenced code blocks (supports ```agent_tool, ```json, AND bare ``` from DOM scraping)
  const fenceRe = /```([a-z0-9_-]*)[ \t]*\r?\n([\s\S]*?)```/gi;
  let m;
  while ((m = fenceRe.exec(text)) !== null) {
    const tag = String(m[1] || '').toLowerCase();
    const body = String(m[2] || '').trim();
    if (tag === 'agent_tool') sawExplicitToolFence = true;
    const candidate = tryParseEnvelope(body);
    if (Array.isArray(candidate)) {
      parsed = candidate;
      matchedSpan = m[0];
      break;
    }
    if (candidate && candidate.__error && tag === 'agent_tool') {
      explicitError = candidate.__error;
    }
  }

  // 2. Fallback: unclosed ```agent_tool fence (e.g. missing trailing ```) OR raw {"tool_calls": ...} in text
  if (!parsed) {
    const unclosedMatch = text.match(/```agent_tool[ \t]*\r?\n([\s\S]+)$/i);
    if (unclosedMatch) {
      sawExplicitToolFence = true;
      const body = unclosedMatch[1].replace(/`+\s*$/, '').trim();
      const candidate = tryParseEnvelope(body);
      if (Array.isArray(candidate)) {
        parsed = candidate;
        matchedSpan = unclosedMatch[0];
      } else if (candidate && candidate.__error) {
        explicitError = candidate.__error;
      } else {
        explicitError = 'Unclosed or truncated agent_tool JSON block';
      }
    }
  }

  if (!parsed) {
    const rawIdx = text.search(/\{\s*"tool_calls"\s*:/);
    if (rawIdx >= 0) {
      const bal = extractBalancedJsonObject(text, rawIdx);
      if (bal) {
        const candidate = tryParseEnvelope(bal.json);
        if (Array.isArray(candidate)) {
          parsed = candidate;
          matchedSpan = bal.json;
        } else if (candidate && candidate.__error) {
          explicitError = candidate.__error;
        }
      } else {
        explicitError = 'Truncated tool_calls JSON object (response ended before closing brace)';
      }
    }
  }

  if (Array.isArray(parsed)) {
    const toolCalls = parsed
      .filter((tc) => tc && typeof tc.name === 'string' && tc.name.trim())
      .map((tc) => ({
        id: tc.id || `webcall_${crypto.randomBytes(5).toString('hex')}`,
        type: 'function',
        function: {
          name: tc.name.trim(),
          arguments: typeof tc.arguments === 'string' ? tc.arguments : JSON.stringify(tc.arguments || {})
        }
      }));
    if (toolCalls.length > 0) {
      const proseOutside = matchedSpan ? text.replace(matchedSpan, '').trim() : '';
      return { content: proseOutside || null, toolCalls, parseError: null };
    }
  }

  if (explicitError && (sawExplicitToolFence || /"tool_calls"\s*:/.test(text))) {
    return { content: text, toolCalls: null, parseError: explicitError };
  }

  return { content: text, toolCalls: null, parseError: null };
}

/**
 * Adapter that implements the same `completeStreaming` interface over ai-account-hub's live
 * Claude / ChatGPT / Gemini WebContentsViews, with automatic account rotation on rate limits!
 */
class WebViewChatClient {
  constructor({ sendPromptToWebView, rotateOnRateLimit = null, getActiveLabel = null, getContextMeta = null }) {
    this.sendPromptToWebView = sendPromptToWebView;
    this.rotateOnRateLimit = rotateOnRateLimit;
    this.getActiveLabel = getActiveLabel || (() => 'Active Web AI');
    this.getContextMeta = getContextMeta || (() => ({}));
    this.isWebViewClient = true;
    this.seededViewKey = null;
  }

  get label() {
    return this.getActiveLabel();
  }

  _stripWorkspaceEnvelope(text = '') {
    return String(text || '').replace(/^\[Workspace\][\s\S]*?\[\/Workspace\]\s*/i, '').trim();
  }

  _buildWebPrompt(messages, needsSeed, { hasAttachments = false } = {}) {
    if (!needsSeed) {
      const trailingTools = [];
      for (let i = messages.length - 1; i >= 0; i--) {
        if (messages[i].role === 'tool') trailingTools.unshift(messages[i]);
        else break;
      }
      if (trailingTools.length > 0) {
        const blocks = trailingTools.map((m) => `${m.content}`).join('\n');
        return hasAttachments
          ? `[Local Tool Result]\n${blocks}\n\nThe requested files are attached to this message. Read them and continue with \`\`\`agent_tool JSON or your answer.`
          : `[Local Tool Result]\n${blocks}\n\nContinue with the next \`\`\`agent_tool JSON block if needed, or reply briefly if done.`;
      }
      const lastUser = [...messages].reverse().find((m) => m.role === 'user');
      return lastUser ? formatCurrentUserRequest(this._stripWorkspaceEnvelope(lastUser.content || '')) : '';
    }

    const nonSystem = messages.filter((m) => m.role !== 'system');
    let lastUserIdx = -1;
    for (let i = nonSystem.length - 1; i >= 0; i--) {
      if (nonSystem[i].role === 'user') {
        lastUserIdx = i;
        break;
      }
    }
    const lastUserMsg = lastUserIdx >= 0 ? nonSystem[lastUserIdx] : null;
    const lastUserText = lastUserMsg ? this._stripWorkspaceEnvelope(lastUserMsg.content || '') : '';
    const meta = this.getContextMeta(lastUserText) || {};
    const header = buildWebToolProtocolPrompt({
      workspaceSummary: meta.workspaceSummary || null,
      roster: meta.roster || null,
      fileList: meta.fileList || [],
      prepackedContext: meta.prepackedContext || '',
      tokenSaver: meta.tokenSaver !== false
    });
    const currentRequestBlock = formatCurrentUserRequest(lastUserText);
    const priorMessages = lastUserIdx > 0 ? nonSystem.slice(0, lastUserIdx) : nonSystem.filter((m) => m !== lastUserMsg);
    const missionSummary = buildMissionState(messages);
    const transcript = priorMessages
      .slice(-10)
      .map((m) => {
        if (m.role === 'user') return `User:\n${this._stripWorkspaceEnvelope(m.content || '')}`;
        if (m.role === 'assistant') {
          if (m.tool_calls?.length) {
            return `Assistant called tools: ${m.tool_calls.map((c) => `${c.function.name}(${c.function.arguments})`).join('; ')}`;
          }
          return `Assistant:\n${m.content || ''}`;
        }
        if (m.role === 'tool') return `Tool result:\n${String(m.content || '').slice(0, 3500)}`;
        return '';
      })
      .filter(Boolean)
      .join('\n\n---\n\n');

    const sections = [header];
    if (currentRequestBlock) sections.push(currentRequestBlock);
    if (missionSummary) sections.push(`PRIOR MISSION SUMMARY (context only):\n${missionSummary}`);
    if (transcript) sections.push(`PRIOR CONVERSATION EXCERPTS (context only):\n${transcript}`);
    return sections.join('\n\n---\n');
  }

  async completeStreaming(messages, _tools, { attachments = [], onTextDelta = null, onStatus = null, signal = null } = {}) {
    for (let rotateAttempt = 0; rotateAttempt < 4; rotateAttempt++) {
      let prevTextLen = 0;
      let prevText = '';
      let suppressedToolStream = false;
      const onStreamText = (fullText) => {
        if (!fullText) return;
        const trimmed = fullText.trimStart();
        if (
          suppressedToolStream ||
          trimmed.startsWith('```agent_tool') ||
          trimmed.startsWith('{"tool_calls"') ||
          trimmed.startsWith('agent_tool\n') ||
          /```agent_tool\b/i.test(fullText.slice(0, 120))
        ) {
          suppressedToolStream = true;
          if (onStatus) {
            const kb = (Buffer.byteLength(fullText, 'utf8') / 1024).toFixed(1);
            onStatus(`Receiving tool plan from ${this.label} (${kb} KB)...`);
          }
          return;
        }
        if (!onTextDelta) return;
        if (fullText === prevText) return;
        if (fullText.startsWith(prevText)) {
          onTextDelta(fullText.slice(prevText.length));
        } else {
          // Scraped text was rewritten (thinking label removed, code chips changed): resync instead of slicing
          onTextDelta('\u0001RESET\u0001' + fullText);
        }
        prevText = fullText;
        prevTextLen = fullText.length;
      };

      const res = await this.sendPromptToWebView({
        buildPrompt: (viewKey) => this._buildWebPrompt(messages, this.seededViewKey !== viewKey, {
          hasAttachments: Array.isArray(attachments) && attachments.length > 0
        }),
        attachments,
        onStreamText,
        onStatus,
        signal
      });

      if (res.rateLimited) {
        if (this.rotateOnRateLimit) {
          if (onStatus) onStatus('Rate limit reached — rotating to next ready account/AI...');
          const rotated = await this.rotateOnRateLimit(res.reason || 'Rate limit reached');
          if (rotated && rotated.switched) {
            this.seededViewKey = null;
            continue;
          }
        }
        throw new LlmError(res.reason || 'Active Web AI account hit its message limit.', {
          status: 429,
          isRateLimit: true
        });
      }

      if (res.error) {
        throw new LlmError(res.error);
      }

      this.seededViewKey = res.viewKey || this.seededViewKey;
      const parsed = parseWebAgentResponse(res.text || '');

      if (parsed.parseError) {
        return {
          message: {
            role: 'assistant',
            content: null,
            tool_calls: [{
              id: `webcall_err_${crypto.randomBytes(4).toString('hex')}`,
              type: 'function',
              function: {
                name: '__invalid_tool_json__',
                arguments: JSON.stringify({ error: parsed.parseError })
              }
            }]
          },
          finishReason: 'tool_calls',
          usage: null,
          domArtifacts: res.artifacts || [],
          images: res.images || []
        };
      }

      return {
        message: {
          role: 'assistant',
          content: parsed.content,
          tool_calls: parsed.toolCalls || undefined
        },
        finishReason: parsed.toolCalls ? 'tool_calls' : 'stop',
        usage: null,
        domArtifacts: res.artifacts || [],
        images: res.images || []
      };
    }

    throw new LlmError('All signed-in AI accounts are currently resting.', { status: 429, isRateLimit: true });
  }
}

/**
 * Wraps multiple `OpenAiCompatibleClient` instances (e.g. multiple API keys/providers)
 * and automatically fails over to the next client on HTTP 429 rate limits.
 */
class RotatingApiClient {
  constructor(clients = []) {
    this.clients = clients;
    this.activeIndex = 0;
  }

  get label() {
    const cur = this.clients[this.activeIndex];
    return cur ? cur.label : 'API';
  }

  async completeStreaming(messages, tools, callbacks = {}) {
    if (this.clients.length === 0) {
      throw new LlmError('No API provider configured.');
    }
    let lastErr = null;
    for (let tried = 0; tried < this.clients.length; tried++) {
      const idx = (this.activeIndex + tried) % this.clients.length;
      const client = this.clients[idx];
      try {
        const res = await client.completeStreaming(messages, tools, callbacks);
        this.activeIndex = idx;
        return res;
      } catch (err) {
        lastErr = err;
        if (err && err.isRateLimit && tried + 1 < this.clients.length) {
          if (callbacks.onStatus) {
            callbacks.onStatus(`Rate limit on ${client.label} — switching to ${this.clients[(idx + 1) % this.clients.length].label}...`);
          }
          continue;
        }
        throw err;
      }
    }
    throw lastErr || new LlmError('All API providers failed.');
  }
}

module.exports = {
  API_PRESETS,
  LlmError,
  parseOpenAiSseStream,
  parseWebAgentResponse,
  formatCurrentUserRequest,
  OpenAiCompatibleClient,
  WebViewChatClient,
  RotatingApiClient
};
