'use strict';

/**
 * Deterministic rolling summary of an agent session (no LLM call, no extra tokens to produce it).
 * Used when a chat is seeded from scratch (new chat, account rotation) so only the last few
 * turns have to be replayed verbatim.
 */

const MAX_BYTES = 1800;

const VERBS = {
  write_text_file: 'written',
  patch_text_file: 'patched',
  export_docx: 'exported',
  create_folder: 'folder created',
  delete_file: 'deleted',
  delete_path: 'deleted',
  move: 'moved',
  rename: 'renamed',
  copy: 'copied',
  move_matching: 'moved'
};

function stripEnvelope(text) {
  return String(text || '').replace(/^\[Workspace\][\s\S]*?\[\/Workspace\]\s*/i, '').trim();
}

function parseJson(value) {
  if (value && typeof value === 'object') return value;
  try {
    return JSON.parse(String(value || ''));
  } catch (_) {
    return null;
  }
}

function clip(text, max) {
  const s = String(text || '').replace(/\s+/g, ' ').trim();
  return s.length > max ? `${s.slice(0, max - 1)}…` : s;
}

function buildMissionState(messages, { maxBytes = MAX_BYTES } = {}) {
  if (!Array.isArray(messages) || messages.length === 0) return '';

  const results = new Map();
  for (const m of messages) {
    if (m && m.role === 'tool' && m.tool_call_id) results.set(m.tool_call_id, parseJson(m.content));
  }

  const users = messages
    .filter((m) => m && m.role === 'user')
    .map((m) => stripEnvelope(m.content))
    .filter(Boolean);

  const changed = new Map();
  const reads = [];
  const commands = [];
  const problems = new Map();

  for (const m of messages) {
    if (!m || m.role !== 'assistant' || !Array.isArray(m.tool_calls)) continue;
    for (const call of m.tool_calls) {
      const fn = call && call.function;
      const name = fn && fn.name;
      if (!name || name === '__invalid_tool_json__') continue;
      const args = parseJson(fn.arguments) || {};
      const res = results.get(call.id);
      const status = res && res.status;

      if (name === 'propose_plan') {
        if (status === 'applied') {
          for (const op of (Array.isArray(args.operations) ? args.operations : [])) {
            const target = op && (op.target || op.path);
            if (target) changed.set(String(target), VERBS[op.op] || op.op || 'changed');
          }
          problems.delete('plan');
        } else if (status) {
          const first = Array.isArray(res.errors) && res.errors[0];
          const detail = first ? (first.message || first) : '';
          problems.set('plan', `plan '${clip(args.summary, 60)}' ${status}${detail ? `: ${clip(detail, 120)}` : ''}`);
        }
      } else if (name === 'run_command') {
        if (res && typeof res.exit_code === 'number') {
          const line = `\`${clip(args.command, 80)}\` -> exit ${res.exit_code}`;
          commands.push(line);
          if (res.exit_code === 0) problems.delete('cmd');
          else problems.set('cmd', line);
        }
      } else if (name === 'read_text_file' && args.path) {
        const p = String(args.path);
        const at = reads.indexOf(p);
        if (at !== -1) reads.splice(at, 1);
        reads.push(p);
      } else if (res && (res.status === 'error' || res.error)) {
        problems.set(`tool:${name}`, `${name} failed: ${clip(res.error || res.message || res.status, 100)}`);
      } else if (res) {
        problems.delete(`tool:${name}`);
      }
    }
  }

  const lines = [];
  if (users.length > 0) {
    lines.push(`- Goal: ${clip(users[0], 400)}`);
    const latest = users[users.length - 1];
    if (users.length > 1 && latest !== users[0]) lines.push(`- Latest request: ${clip(latest, 300)}`);
  }
  if (changed.size > 0) {
    const entries = [...changed.entries()].slice(-12).map(([t, v]) => `${t} (${v})`);
    lines.push(`- Applied changes: ${entries.join(', ')}`);
  }
  if (reads.length > 0) lines.push(`- Recently read: ${reads.slice(-8).join(', ')}`);
  if (commands.length > 0) lines.push(`- Commands: ${commands.slice(-4).join('; ')}`);
  if (problems.size > 0) lines.push(`- Open problems: ${[...problems.values()].slice(-4).join('; ')}`);
  if (lines.length === 0) return '';

  let out = `Mission state (auto-summary of the whole session so far; the most recent turns follow below. Verify against the files before relying on it):\n${lines.join('\n')}`;
  if (Buffer.byteLength(out, 'utf8') > maxBytes) {
    const marker = maxBytes >= Buffer.byteLength('…', 'utf8') ? '…' : '.'.repeat(Math.max(0, maxBytes));
    const budget = Math.max(0, maxBytes - Buffer.byteLength(marker, 'utf8'));
    let clipped = '';
    let used = 0;
    for (const char of out) {
      const size = Buffer.byteLength(char, 'utf8');
      if (used + size > budget) break;
      clipped += char;
      used += size;
    }
    out = `${clipped}${marker}`;
  }
  return out;
}

module.exports = { buildMissionState };
