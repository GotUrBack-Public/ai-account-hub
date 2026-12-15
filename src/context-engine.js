'use strict';

const fs = require('fs');
const path = require('path');
const crypto = require('crypto');

const PROJECT_COLORS = [
  '#5E6AD2', '#10B981', '#D97757', '#3B82F6', '#8B5CF6',
  '#EC4899', '#14B8A6', '#F59E0B', '#06B6D4', '#84CC16'
];

const STOP_WORDS = new Set([
  'the', 'and', 'for', 'that', 'this', 'with', 'from', 'have', 'will', 'your',
  'what', 'when', 'where', 'which', 'into', 'make', 'like', 'just', 'also',
  'can', 'you', 'please', 'need', 'want', 'now', 'let', 'use', 'using', 'used',
  'add', 'update', 'fix', 'change', 'create', 'write', 'build', 'keep', 'more',
  'some', 'about', 'there', 'their', 'they', 'them', 'then', 'than', 'only',
  'still', 'here', 'file', 'code', 'project', 'account', 'chat', 'continue'
]);

const EXT_BY_LANG = {
  html: 'html',
  htm: 'html',
  css: 'css',
  scss: 'scss',
  javascript: 'js',
  js: 'js',
  jsx: 'jsx',
  typescript: 'ts',
  ts: 'ts',
  tsx: 'tsx',
  python: 'py',
  py: 'py',
  bash: 'sh',
  sh: 'sh',
  shell: 'sh',
  zsh: 'sh',
  json: 'json',
  yaml: 'yml',
  yml: 'yml',
  sql: 'sql',
  rust: 'rs',
  go: 'go',
  java: 'java',
  c: 'c',
  cpp: 'cpp',
  markdown: 'md',
  md: 'md',
  xml: 'xml',
  svg: 'svg',
  toml: 'toml'
};

function makeId(prefix = 'id') {
  return `${prefix}_${crypto.randomBytes(5).toString('hex')}`;
}

function sanitizeFilename(raw) {
  const clean = String(raw || '')
    .trim()
    .replace(/^['"`]+|['"`]+$/g, '')
    .replace(/\\/g, '/')
    .split('/')
    .filter(Boolean)
    .slice(-2)
    .join('_')
    .replace(/[^a-zA-Z0-9._-]/g, '_');
  return clean || 'artifact.txt';
}

function tokenizeForRelevance(text) {
  if (!text || typeof text !== 'string') return [];
  const rawTokens = text
    .replace(/([a-z])([A-Z])/g, '$1 $2')
    .toLowerCase()
    .match(/[a-z0-9_./-]{2,}/g) || [];
  const out = [];
  const seen = new Set();
  for (const tok of rawTokens) {
    const clean = tok.replace(/^[./_-]+|[./_-]+$/g, '');
    if (clean.length < 2 || STOP_WORDS.has(clean)) continue;
    if (!seen.has(clean)) {
      seen.add(clean);
      out.push(clean);
    }
  }
  return out;
}

function extractCodeSymbols(code) {
  if (!code || typeof code !== 'string') return [];
  const symbols = new Set();

  // Function, class, const/let, Python def/class, HTML id/class, CSS custom props/selectors
  const patterns = [
    /\b(?:function|class|def)\s+([A-Za-z_][A-Za-z0-9_]*)/g,
    /\b(?:const|let|var)\s+([A-Za-z_][A-Za-z0-9_]*)\s*=/g,
    /\bid=["']([A-Za-z0-9_-]{2,})["']/g,
    /\bclass=["']([^"']{2,60})["']/g,
    /^\s*\.([A-Za-z_-][A-Za-z0-9_-]{2,})\s*[,{]/gm
  ];

  for (const re of patterns) {
    let m;
    while ((m = re.exec(code)) !== null) {
      const parts = String(m[1]).split(/\s+/);
      for (const p of parts) {
        if (p.length >= 3 && p.length <= 48 && !STOP_WORDS.has(p.toLowerCase())) {
          symbols.add(p);
          if (symbols.size >= 40) return [...symbols];
        }
      }
    }
  }
  return [...symbols];
}

function inferLanguageFromFilename(filename, fallback = 'txt') {
  if (!filename) return fallback;
  const ext = path.extname(filename).replace(/^\./, '').toLowerCase();
  if (!ext) return fallback;
  const map = {
    js: 'javascript',
    jsx: 'jsx',
    ts: 'typescript',
    tsx: 'tsx',
    py: 'python',
    sh: 'bash',
    yml: 'yaml',
    md: 'markdown',
    rs: 'rust'
  };
  return map[ext] || ext;
}

function inferCanonicalArtifactMeta({ language = '', infoLine = '', code = '', explicitTitle = '', explicitFilename = '' }) {
  const lang = String(language || '').trim().toLowerCase() || 'txt';
  const ext = EXT_BY_LANG[lang] || (lang.match(/^[a-z0-9]{1,6}$/) ? lang : 'txt');

  if (explicitFilename) {
    const clean = sanitizeFilename(explicitFilename);
    return {
      key: clean.toLowerCase(),
      filename: clean,
      title: explicitTitle || clean,
      language: lang === 'txt' ? inferLanguageFromFilename(clean, lang) : lang
    };
  }

  // Check infoLine e.g. "python scripts/analyze.py" or "html:index.html"
  const fileMatch = String(infoLine || explicitTitle || '').match(/([A-Za-z0-9_./-]+\.[A-Za-z0-9]{1,6})\b/);
  if (fileMatch) {
    const clean = sanitizeFilename(fileMatch[1]);
    return {
      key: clean.toLowerCase(),
      filename: clean,
      title: explicitTitle || clean,
      language: lang === 'txt' ? inferLanguageFromFilename(clean, lang) : lang
    };
  }

  // Check leading comment in first 2 lines for a filename hint
  const firstLines = String(code || '').split(/\r?\n/).slice(0, 2).join('\n');
  const commentFileMatch = firstLines.match(/(?:\/\/|#|<!--|\/\*)\s*(?:file:\s*)?([A-Za-z0-9_./-]+\.[A-Za-z0-9]{1,6})\b/i);
  if (commentFileMatch) {
    const clean = sanitizeFilename(commentFileMatch[1]);
    return {
      key: clean.toLowerCase(),
      filename: clean,
      title: explicitTitle || clean,
      language: lang === 'txt' ? inferLanguageFromFilename(clean, lang) : lang
    };
  }

  if (explicitTitle) {
    const slug = sanitizeFilename(explicitTitle.toLowerCase().replace(/\s+/g, '-'));
    const filename = slug.includes('.') ? slug : `${slug}.${ext}`;
    return {
      key: filename.toLowerCase(),
      filename,
      title: explicitTitle,
      language: lang
    };
  }

  // Content-based deterministic naming so subsequent revisions of the same artifact replace older drafts
  const sample = String(code || '').slice(0, 1200);
  if (lang === 'html' || /<!doctype html>|<html[\s>]/i.test(sample)) {
    return { key: 'index.html', filename: 'index.html', title: 'index.html', language: 'html' };
  }
  if (lang === 'css' && /:root\b|\bbody\s*\{/.test(sample)) {
    return { key: 'styles.css', filename: 'styles.css', title: 'styles.css', language: 'css' };
  }

  const declMatch =
    sample.match(/\b(?:class|function|def)\s+([A-Za-z_][A-Za-z0-9_]*)/) ||
    sample.match(/\b(?:const|let)\s+([A-Za-z_][A-Za-z0-9_]*)\s*=/);
  if (declMatch) {
    const base = sanitizeFilename(declMatch[1]);
    const filename = `${base}.${ext}`;
    return { key: filename.toLowerCase(), filename, title: filename, language: lang };
  }

  const filename = `snippet.${ext}`;
  return { key: filename.toLowerCase(), filename, title: filename, language: lang };
}

/**
 * Extract fenced code blocks from markdown text (including an unclosed trailing code fence
 * when a rate limit cuts off generation mid-script or mid-HTML file!).
 */
function extractCodeBlocksFromMarkdown(markdown = '', { isInterrupted = false } = {}) {
  if (!markdown || typeof markdown !== 'string') return { blocks: [], strippedText: '' };

  const blocks = [];
  const lines = markdown.split(/\r?\n/);
  const strippedLines = [];

  let inFence = false;
  let fenceMarker = '';
  let fenceLang = '';
  let fenceInfo = '';
  let buf = [];

  for (const line of lines) {
    if (!inFence) {
      const openMatch = line.match(/^\s*(`{3,}|~{3,})([^\n]*)$/);
      if (openMatch) {
        inFence = true;
        fenceMarker = openMatch[1][0].repeat(openMatch[1].length);
        fenceInfo = (openMatch[2] || '').trim();
        fenceLang = (fenceInfo.split(/[\s:]+/)[0] || '').toLowerCase();
        buf = [];
        continue;
      }
      strippedLines.push(line);
    } else {
      const closeRe = new RegExp(`^\\s*${fenceMarker[0]}{${fenceMarker.length},}\\s*$`);
      if (closeRe.test(line)) {
        const code = buf.join('\n');
        const lineCount = buf.length;
        const meta = inferCanonicalArtifactMeta({
          language: fenceLang,
          infoLine: fenceInfo,
          code
        });
        blocks.push({
          ...meta,
          code,
          lineCount,
          status: 'complete'
        });
        const isNamedFile = !meta.filename.startsWith('snippet.');
        if (lineCount >= 3 || isNamedFile) {
          strippedLines.push(`[Artifact: ${meta.filename}]`);
        } else {
          strippedLines.push('```' + fenceInfo + '\n' + code + '\n```');
        }
        inFence = false;
        buf = [];
      } else {
        buf.push(line);
      }
    }
  }

  // Handle unclosed code fence (rate limit hit mid-code-block / mid-script!)
  if (inFence && buf.length > 0) {
    const code = buf.join('\n');
    const meta = inferCanonicalArtifactMeta({
      language: fenceLang,
      infoLine: fenceInfo,
      code
    });
    blocks.push({
      ...meta,
      code,
      lineCount: buf.length,
      status: isInterrupted ? 'interrupted' : 'complete'
    });
    strippedLines.push(`[Interrupted Artifact: ${meta.filename} (${buf.length} lines captured before cutoff)]`);
  }

  return {
    blocks,
    strippedText: strippedLines.join('\n').replace(/\n{3,}/g, '\n\n').trim()
  };
}

/**
 * Strip low-value conversational filler from assistant summaries so handoffs don't waste tokens.
 */
function stripConversationalFluff(text = '') {
  if (!text || typeof text !== 'string') return '';
  return text
    .replace(/^(?:sure!?\s*|certainly!?\s*|of course!?\s*|absolutely!?\s*|great question!?\s*)/i, '')
    .replace(/^(?:i(?:'d| would) be happy to help(?: you)?(?: with that)?[.!]\s*)/i, '')
    .replace(/^(?:here(?:'s| is) (?:the|an?) [^\n]{0,60}:\s*)/i, '')
    .replace(/(?:\n|\s)+(?:let me know if you (?:need|have|want)[^\n]*|hope this helps[^\n]*|feel free to ask[^\n]*)\s*$/i, '')
    .replace(/\s+/g, ' ')
    .trim();
}

function summarizeTurnOneLine(role, strippedText, { artifactFilenames = [], toolNames = [], status = 'complete' } = {}) {
  const clean = stripConversationalFluff(
    String(strippedText || '').replace(/\[(?:Interrupted )?Artifact:[^\]]+\]/g, '').trim()
  );
  const snippet = clean.length > 160 ? `${clean.slice(0, 157)}...` : clean;
  const extras = [];
  if (artifactFilenames.length > 0) extras.push(`files: ${artifactFilenames.join(', ')}`);
  if (toolNames.length > 0) extras.push(`tools: ${toolNames.join(', ')}`);
  if (status === 'interrupted') extras.push('INTERRUPTED BY LIMIT');
  const suffix = extras.length > 0 ? ` (${extras.join(' | ')})` : '';
  return `${role === 'user' ? 'User' : 'AI'}: ${snippet || (role === 'user' ? '[attachment/action]' : '[generated output]')}${suffix}`;
}

/**
 * Extract durable user constraints/decisions from user prompts (e.g. "don't use emojis",
 * "use vanilla CSS", "must support dark mode", "keep sidebar 320px").
 */
function extractConstraintsFromPrompt(userText = '') {
  if (!userText || typeof userText !== 'string') return [];
  const sentences = userText
    .split(/(?<=[.!?])\s+|\r?\n+/)
    .map((s) => s.trim())
    .filter((s) => s.length >= 10 && s.length <= 200);

  const constraintPattern =
    /\b(?:must|never|always|do not|don't|dont|without|avoid|no emojis?|keep|make sure|ensure|only use|stick to|vanilla|typescript|python|react|tailwind|sqlite|postgres)\b/i;

  const found = [];
  for (const s of sentences) {
    if (s.endsWith('?')) continue;
    if (constraintPattern.test(s)) {
      found.push(s.replace(/^[-*•\d.)\s]+/, '').trim());
    }
  }
  return found.slice(0, 4);
}

function createEmptyContextRecord({
  id,
  type = 'project',
  name = 'Untitled Project',
  objective = '',
  color = PROJECT_COLORS[0],
  now = Date.now()
} = {}) {
  return {
    id: id || (type === 'ephemeral' ? 'ephemeral_active' : makeId('proj')),
    type, // 'project' | 'ephemeral'
    name: String(name || 'Untitled Project').trim(),
    objective: String(objective || '').trim(),
    color,
    pinnedConstraints: [],
    autoConstraints: [],
    revision: 0,
    createdAt: now,
    updatedAt: now,
    turns: [],
    artifacts: {},
    toolCalls: [],
    assets: [],
    lastInterruptedTurn: null,
    syncedViews: {}
  };
}

/**
 * Smart Context Compiler:
 * Compiles a minimal, high-signal handoff packet tailored to `userPrompt` and the target view's
 * `syncedRevision`. Avoids raw conversation dumps by:
 * 1. Sending only deltas if the target (provider, account) already participated earlier.
 * 2. Deduplicating artifacts to their latest canonical revision and scoring relevance against `userPrompt`.
 * 3. Collapsing unreferenced background files into a 1-line manifest.
 * 4. Preserving interrupted tool calls / partial Python or JS scripts verbatim so work resumes seamlessly.
 * 5. Stripping conversational filler and duplicate historical code blocks.
 */
function compileSmartHandoff(context, {
  userPrompt = '',
  targetProvider = 'claude',
  targetAccountId = '',
  inlineCharBudget = 13500,
  resumeInterrupted = false
} = {}) {
  if (!context || context.revision === 0) {
    return {
      needed: false,
      handoffText: '',
      combinedPrompt: userPrompt,
      attachments: [],
      stats: { rawChars: 0, compiledChars: 0, estimatedTokens: 0, savedPercent: 0 }
    };
  }

  const viewKey = targetProvider && targetAccountId ? `${targetProvider}::${targetAccountId}` : '';
  const lastSyncedRev = (viewKey && context.syncedViews && context.syncedViews[viewKey]) || 0;
  if (lastSyncedRev >= context.revision && !resumeInterrupted) {
    return {
      needed: false,
      handoffText: '',
      combinedPrompt: userPrompt,
      attachments: [],
      stats: { rawChars: 0, compiledChars: 0, estimatedTokens: 0, savedPercent: 0 }
    };
  }

  const isDelta = lastSyncedRev > 0;
  const effectivePrompt = resumeInterrupted && !userPrompt && context.lastInterruptedTurn
    ? (context.lastInterruptedTurn.userPrompt || 'Continue and finish the interrupted task from the exact point it stopped.')
    : userPrompt;

  const queryTokens = tokenizeForRelevance(effectivePrompt);

  // Compute approximate raw unpruned transcript + code size for token-savings telemetry
  const allArtifactsList = Object.values(context.artifacts || {});
  const rawCharsEstimate =
    context.turns.reduce((sum, t) => sum + (t.rawLength || (t.text ? t.text.length : 0)), 0) +
    allArtifactsList.reduce((sum, a) => sum + (a.content ? a.content.length : 0) * Math.max(1, a.version || 1), 0) +
    (context.toolCalls || []).reduce((sum, tc) => sum + (tc.inputScript ? tc.inputScript.length : 0) + (tc.output ? tc.output.length : 0), 0);

  const sections = [];
  const attachments = [];

  // Header
  const headerTag = context.type === 'project'
    ? `Project: ${context.name}`
    : 'Active Workspace Session';
  sections.push(
    isDelta
      ? `[Context Update (${headerTag} | Revisions ${lastSyncedRev + 1}..${context.revision})]`
      : `[Shared Workspace Context (${headerTag} | Rev ${context.revision})]`
  );

  // 1. Objective & Durable Constraints (only on fresh handoff, or if constraints exist)
  if (!isDelta) {
    const objective = context.objective ||
      (context.turns.find((t) => t.role === 'user')?.rawSummary?.replace(/^User:\s*/, '') || '');
    if (objective) {
      sections.push(`Objective: ${objective}`);
    }
  }

  const constraints = [
    ...(context.pinnedConstraints || []),
    ...(context.autoConstraints || [])
  ].filter(Boolean);
  if (constraints.length > 0 && !isDelta) {
    const uniqueConstraints = [...new Set(constraints)].slice(0, 8);
    sections.push(`Key Constraints & Decisions:\n${uniqueConstraints.map((c) => `- ${c}`).join('\n')}`);
  }

  // 2. Interrupted Turn / Interrupted Tool Call (Highest Priority!)
  const interrupted = context.lastInterruptedTurn;
  const hasActiveInterruption = Boolean(interrupted && interrupted.revision > lastSyncedRev);

  if (hasActiveInterruption) {
    const intLines = [
      `INTERRUPTED STATE (Rate limit hit on ${interrupted.providerId || 'previous AI'} mid-execution):`
    ];
    if (interrupted.userPrompt) {
      intLines.push(`Triggering Prompt: "${interrupted.userPrompt}"`);
    }
    if (interrupted.partialToolCalls && interrupted.partialToolCalls.length > 0) {
      for (const tc of interrupted.partialToolCalls) {
        intLines.push(
          `Interrupted Tool Call [${tc.toolName}${tc.title ? `: ${tc.title}` : ''}]:\n` +
          '```' + (tc.language || 'python') + '\n' +
          tc.inputScript +
          '\n```' +
          (tc.output ? `\nPartial Tool Output:\n${tc.output.slice(0, 800)}` : '')
        );
      }
    }
    if (interrupted.partialText) {
      const tail = interrupted.partialText.length > 1400
        ? `...${interrupted.partialText.slice(-1400)}`
        : interrupted.partialText;
      intLines.push(`Partial Assistant Output Before Cutoff:\n${tail}`);
    }
    intLines.push('Instruction: Do NOT redo already-completed work from scratch; resume seamlessly from this state.');
    sections.push(intLines.join('\n'));
  }

  // 3. Score & Select Canonical Artifacts
  const candidateArtifacts = allArtifactsList.filter((a) => !isDelta || a.revision > lastSyncedRev);
  const latestRev = context.revision;

  const scoredArtifacts = candidateArtifacts.map((art) => {
    let score = 0;
    const keyLow = art.key.toLowerCase();
    const fileBase = keyLow.replace(/\.[a-z0-9]+$/, '');

    if (art.status === 'interrupted') score += 15;
    if (art.revision >= latestRev - 1) score += 5;
    else if (art.revision >= latestRev - 3) score += 2;

    if (queryTokens.length > 0) {
      const promptLow = (effectivePrompt || '').toLowerCase();
      if (promptLow.includes(keyLow) || (fileBase.length >= 3 && promptLow.includes(fileBase))) {
        score += 12;
      }
      const artHaystack = `${art.key} ${(art.symbols || []).join(' ')} ${art.content.slice(0, 2000)}`.toLowerCase();
      let tokenHits = 0;
      for (const qt of queryTokens) {
        if (artHaystack.includes(qt)) tokenHits++;
      }
      score += Math.min(8, tokenHits * 2);
    } else {
      // No specific query keywords -> favor most recently updated artifacts
      score += Math.max(0, 6 - (latestRev - art.revision));
    }

    // If only 1-2 artifacts exist in the whole project, boost so core file (e.g. index.html) isn't omitted
    if (allArtifactsList.length <= 2) score += 4;

    return { art, score };
  }).sort((a, b) => b.score - a.score || b.art.updatedAt - a.art.updatedAt);

  let usedArtifactChars = 0;
  const maxInlineArtifactBudget = Math.max(3000, Math.floor(inlineCharBudget * 0.62));
  const includedArtifacts = [];
  const manifestOnlyArtifacts = [];

  for (const { art, score } of scoredArtifacts) {
    const contentLen = (art.content || '').length;
    const isRelevant = score >= 4 || includedArtifacts.length === 0;

    if (isRelevant && contentLen > 6500) {
      // Large relevant file -> package as native file attachment + include compact structural preview inline!
      attachments.push({
        filename: art.filename,
        mimeType: 'text/plain',
        content: art.content,
        kind: 'artifact'
      });
      const headLines = art.content.split(/\r?\n/).slice(0, 25).join('\n');
      const tailLines = art.content.split(/\r?\n/).slice(-20).join('\n');
      includedArtifacts.push({
        art,
        mode: 'attached-with-preview',
        rendered:
          `### ${art.filename} (v${art.version}, ${art.lineCount} lines${art.status === 'interrupted' ? ', INTERRUPTED' : ''} — full file attached)\n` +
          '```' + art.language + '\n' +
          headLines + '\n/* ... middle lines in attached file ... */\n' + tailLines +
          '\n```'
      });
      usedArtifactChars += headLines.length + tailLines.length + 160;
    } else if (isRelevant && usedArtifactChars + contentLen <= maxInlineArtifactBudget) {
      includedArtifacts.push({
        art,
        mode: 'inline',
        rendered:
          `### ${art.filename} (v${art.version}, ${art.lineCount} lines${art.status === 'interrupted' ? ', INTERRUPTED' : ''})\n` +
          '```' + art.language + '\n' +
          art.content +
          '\n```'
      });
      usedArtifactChars += contentLen + 80;
    } else {
      manifestOnlyArtifacts.push(art);
    }
  }

  // Also list unchanged older artifacts in manifest when doing a full handoff
  if (includedArtifacts.length > 0) {
    sections.push(`Active Project Files / Artifacts:\n${includedArtifacts.map((i) => i.rendered).join('\n\n')}`);
  }

  if (manifestOnlyArtifacts.length > 0) {
    const manifestLines = manifestOnlyArtifacts.map((a) => {
      const symPreview = (a.symbols || []).slice(0, 5).join(', ');
      return `- ${a.filename} (${a.language}, v${a.version}, ${a.lineCount} lines${symPreview ? ` | symbols: ${symPreview}` : ''})`;
    });
    sections.push(`Other Project Files (unchanged, omitted to save tokens — ask if full source needed):\n${manifestLines.join('\n')}`);
  }

  // 4. Tool Calls & Scripts (exclude ones already embedded verbatim in interrupted block)
  const interruptedTcIds = new Set((interrupted?.partialToolCalls || []).map((t) => t.id));
  const relevantToolCalls = (context.toolCalls || [])
    .filter((tc) => (!isDelta || tc.revision > lastSyncedRev) && !interruptedTcIds.has(tc.id));

  if (relevantToolCalls.length > 0) {
    // Keep full script only for the most recent / relevant / errored / interrupted tool call; compact older ones to 1 line
    const tcLines = [];
    const recentIdxStart = Math.max(0, relevantToolCalls.length - 2);

    relevantToolCalls.forEach((tc, idx) => {
      const matchesQuery = queryTokens.some((qt) =>
        `${tc.title} ${tc.toolName} ${tc.inputScript}`.toLowerCase().includes(qt)
      );
      const includeScript =
        tc.status !== 'complete' ||
        idx >= recentIdxStart && (matchesQuery || tc.inputScript.length <= 1600);

      if (includeScript && tc.inputScript) {
        tcLines.push(
          `- Tool [${tc.toolName}${tc.title ? `: ${tc.title}` : ''}] (${tc.status}):\n` +
          '```' + (tc.language || 'python') + '\n' +
          (tc.inputScript.length > 2200 ? `${tc.inputScript.slice(0, 2200)}\n# ... truncated ...` : tc.inputScript) +
          '\n```' +
          (tc.output ? `\n  Output: ${tc.output.slice(0, 350).replace(/\n+/g, ' | ')}` : '')
        );
      } else {
        const outBrief = tc.output
          ? ` -> ${tc.output.slice(0, 140).replace(/\s+/g, ' ')}`
          : '';
        tcLines.push(`- Tool [${tc.toolName}${tc.title ? `: ${tc.title}` : ''}] (${tc.status})${outBrief}`);
      }
    });
    sections.push(`Tool Calls & Scripts:\n${tcLines.slice(-8).join('\n')}`);
  }

  // 5. Uploaded & Generated Assets
  const relevantAssets = (context.assets || []).filter((a) => !isDelta || a.revision > lastSyncedRev);
  if (relevantAssets.length > 0) {
    const assetLines = [];
    for (const asset of relevantAssets.slice(-8)) {
      assetLines.push(
        `- ${asset.filename} (${asset.kind}, ${asset.mimeType || 'file'}, ${Math.max(1, Math.round((asset.sizeBytes || 0) / 1024))} KB)` +
        (asset.textPreview ? `\n  Preview: ${asset.textPreview.slice(0, 320).replace(/\s+/g, ' ')}` : '')
      );
      attachments.push({
        assetId: asset.id,
        filename: asset.filename,
        mimeType: asset.mimeType || 'application/octet-stream',
        diskFile: asset.diskFile || null,
        content: asset.textPreview || null,
        kind: asset.kind
      });
    }
    sections.push(`Referenced Files & Assets:\n${assetLines.join('\n')}`);
  }

  // 6. Distilled Conversation Digest (Older turns -> 1-line milestones; Last 2 turns -> concise stripped text)
  const deltaTurns = context.turns.filter((t) => t.revision > lastSyncedRev);
  if (deltaTurns.length > 0) {
    const recentWindowCount = Math.min(2, deltaTurns.length);
    const olderTurns = deltaTurns.slice(0, deltaTurns.length - recentWindowCount);
    const recentTurns = deltaTurns.slice(deltaTurns.length - recentWindowCount);

    if (olderTurns.length > 0) {
      // Sample up to 8 highest-signal milestone lines (prefer turns that produced artifacts/tools or user requests)
      const prioritizedOlder = olderTurns.filter(
        (t) => t.role === 'user' || (t.artifactIds && t.artifactIds.length > 0) || (t.toolCallIds && t.toolCallIds.length > 0)
      );
      const milestonePool = prioritizedOlder.length > 0 ? prioritizedOlder : olderTurns;
      const selectedMilestones = milestonePool.slice(-8).map((t) => `- ${t.rawSummary}`);
      sections.push(`Prior Session Progress:\n${selectedMilestones.join('\n')}`);
    }

    if (recentTurns.length > 0) {
      const recentLines = recentTurns.map((t) => {
        const clean = stripConversationalFluff(t.text || t.rawSummary || '');
        const clipped = clean.length > 700 ? `${clean.slice(0, 697)}...` : clean;
        return `${t.role === 'user' ? 'User' : `Assistant (${t.providerId})`}: ${clipped}`;
      });
      sections.push(`Latest Turn Context:\n${recentLines.join('\n')}`);
    }
  }

  const handoffText = sections.join('\n\n');
  const finalUserRequest = resumeInterrupted && !userPrompt
    ? 'Continue and complete the interrupted response/script above from where it cut off, without repeating finished parts.'
    : userPrompt;

  const combinedPrompt =
    `${handoffText}\n\n---\nContinue seamlessly from the context above and respond directly to my next message:\n\n${finalUserRequest}`;

  const compiledChars = handoffText.length;
  const estimatedTokens = Math.max(1, Math.ceil(compiledChars / 4));
  const baselineRaw = Math.max(compiledChars, rawCharsEstimate);
  const savedPercent = baselineRaw > compiledChars
    ? Math.min(96, Math.round(((baselineRaw - compiledChars) / baselineRaw) * 100))
    : 0;

  return {
    needed: true,
    isDelta,
    fromRevision: lastSyncedRev,
    toRevision: context.revision,
    handoffText,
    combinedPrompt,
    attachments,
    stats: {
      rawChars: baselineRaw,
      compiledChars,
      estimatedTokens,
      savedPercent,
      includedArtifactCount: includedArtifacts.length,
      omittedArtifactCount: manifestOnlyArtifacts.length,
      includedToolCallCount: relevantToolCalls.length,
      hasInterruptedState: hasActiveInterruption
    }
  };
}

class ContextEngine {
  constructor(storageDir) {
    this.storageDir = storageDir;
    this.stateFile = path.join(storageDir, 'projects-state.json');
    this.assetsDir = path.join(storageDir, 'assets');
    this.inFlightByView = new Map(); // "providerId::accountId" -> streaming turn draft
    this.state = this._loadOrInit();
  }

  _defaultState() {
    return {
      version: 1,
      activeMode: 'ephemeral', // 'project' | 'ephemeral'
      activeProjectId: null,
      promptedInitialConversation: false,
      projects: [],
      ephemeralSession: createEmptyContextRecord({
        id: 'ephemeral_active',
        type: 'ephemeral',
        name: 'Current Active Session',
        color: '#71717A'
      })
    };
  }

  _loadOrInit() {
    try {
      fs.mkdirSync(this.assetsDir, { recursive: true });
      if (fs.existsSync(this.stateFile)) {
        const raw = JSON.parse(fs.readFileSync(this.stateFile, 'utf8'));
        return this._normalize(raw);
      }
    } catch (err) {
      console.error('Failed loading ContextEngine state, creating fresh:', err.message);
    }
    const fresh = this._defaultState();
    this._save(fresh);
    return fresh;
  }

  _normalizeContextRecord(rec, idx = 0, forceType = null) {
    const base = createEmptyContextRecord({
      id: rec?.id,
      type: forceType || rec?.type || 'project',
      name: rec?.name || (forceType === 'ephemeral' ? 'Current Active Session' : `Project ${idx + 1}`),
      objective: rec?.objective || '',
      color: rec?.color || PROJECT_COLORS[idx % PROJECT_COLORS.length],
      now: rec?.createdAt || Date.now()
    });
    return {
      ...base,
      ...rec,
      type: forceType || rec?.type || 'project',
      pinnedConstraints: Array.isArray(rec?.pinnedConstraints) ? rec.pinnedConstraints : [],
      autoConstraints: Array.isArray(rec?.autoConstraints) ? rec.autoConstraints : [],
      turns: Array.isArray(rec?.turns) ? rec.turns : [],
      artifacts: rec?.artifacts && typeof rec.artifacts === 'object' ? rec.artifacts : {},
      toolCalls: Array.isArray(rec?.toolCalls) ? rec.toolCalls : [],
      assets: Array.isArray(rec?.assets) ? rec.assets : [],
      syncedViews: rec?.syncedViews && typeof rec.syncedViews === 'object' ? rec.syncedViews : {}
    };
  }

  _normalize(raw) {
    const base = this._defaultState();
    const projects = Array.isArray(raw?.projects)
      ? raw.projects.map((p, idx) => this._normalizeContextRecord(p, idx, 'project'))
      : [];
    const ephemeralSession = this._normalizeContextRecord(raw?.ephemeralSession || {}, 0, 'ephemeral');

    let activeMode = raw?.activeMode === 'project' ? 'project' : 'ephemeral';
    let activeProjectId = raw?.activeProjectId || null;
    if (activeMode === 'project' && !projects.some((p) => p.id === activeProjectId)) {
      activeProjectId = projects[0] ? projects[0].id : null;
      if (!activeProjectId) activeMode = 'ephemeral';
    }

    return {
      ...base,
      ...raw,
      activeMode,
      activeProjectId,
      projects,
      ephemeralSession
    };
  }

  _save(state = this.state) {
    try {
      fs.mkdirSync(this.storageDir, { recursive: true });
      const tmp = `${this.stateFile}.tmp`;
      fs.writeFileSync(tmp, JSON.stringify(state, null, 2), 'utf8');
      fs.renameSync(tmp, this.stateFile);
    } catch (err) {
      console.error('Failed saving ContextEngine state:', err.message);
    }
  }

  save() {
    this._save(this.state);
  }

  getActiveContext() {
    if (this.state.activeMode === 'project' && this.state.activeProjectId) {
      const proj = this.getProjectById(this.state.activeProjectId);
      if (proj) return proj;
    }
    return this.state.ephemeralSession;
  }

  getProjectById(projectId) {
    return this.state.projects.find((p) => p.id === projectId) || null;
  }

  getProjects() {
    return this.state.projects;
  }

  hasContextData(ctx = this.state.ephemeralSession) {
    if (!ctx) return false;
    return (
      ctx.turns.length > 0 ||
      Object.keys(ctx.artifacts || {}).length > 0 ||
      (ctx.toolCalls && ctx.toolCalls.length > 0) ||
      (ctx.assets && ctx.assets.length > 0)
    );
  }

  hasUnsavedEphemeralData() {
    return this.hasContextData(this.state.ephemeralSession);
  }

  getUnsavedEphemeralSummary() {
    const eph = this.state.ephemeralSession;
    return {
      hasData: this.hasContextData(eph),
      turnCount: eph.turns.length,
      artifactCount: Object.keys(eph.artifacts || {}).length,
      toolCallCount: (eph.toolCalls || []).length,
      assetCount: (eph.assets || []).length,
      hasInterruptedTurn: Boolean(eph.lastInterruptedTurn),
      updatedAt: eph.updatedAt
    };
  }

  createProject({ name, objective = '', color = null, adoptCurrentEphemeral = false, activate = true } = {}) {
    const idx = this.state.projects.length;
    const chosenColor = color || PROJECT_COLORS[idx % PROJECT_COLORS.length];
    const cleanName = String(name || `Project ${idx + 1}`).trim();
    const now = Date.now();

    let proj;
    if (adoptCurrentEphemeral && this.hasUnsavedEphemeralData()) {
      const eph = this.state.ephemeralSession;
      proj = {
        ...JSON.parse(JSON.stringify(eph)),
        id: makeId('proj'),
        type: 'project',
        name: cleanName,
        objective: String(objective || eph.objective || '').trim(),
        color: chosenColor,
        createdAt: now,
        updatedAt: now
      };
      // Reset ephemeral session now that its data was promoted safely to a permanent Project
      this.state.ephemeralSession = createEmptyContextRecord({
        id: 'ephemeral_active',
        type: 'ephemeral',
        name: 'Current Active Session',
        color: '#71717A',
        now
      });
    } else {
      proj = createEmptyContextRecord({
        type: 'project',
        name: cleanName,
        objective,
        color: chosenColor,
        now
      });
    }

    this.state.projects.unshift(proj);
    if (activate) {
      this.state.activeMode = 'project';
      this.state.activeProjectId = proj.id;
    }
    this.save();
    return proj;
  }

  selectProject(projectId) {
    const proj = this.getProjectById(projectId);
    if (!proj) return null;
    this.state.activeMode = 'project';
    this.state.activeProjectId = proj.id;
    this.save();
    return proj;
  }

  /**
   * Switch to or start a fresh Single Active Session (ephemeral).
   * If `resetEphemeral` is true, discards any previous unsaved ephemeral session data!
   */
  activateEphemeralSession({ resetEphemeral = false } = {}) {
    if (resetEphemeral) {
      this._deleteAssetFilesForContext(this.state.ephemeralSession);
      this.state.ephemeralSession = createEmptyContextRecord({
        id: 'ephemeral_active',
        type: 'ephemeral',
        name: 'Current Active Session',
        color: '#71717A'
      });
      this.inFlightByView.clear();
    }
    this.state.activeMode = 'ephemeral';
    this.state.activeProjectId = null;
    this.save();
    return this.state.ephemeralSession;
  }

  updateProject(projectId, patch = {}) {
    const target = projectId === 'ephemeral_active'
      ? this.state.ephemeralSession
      : this.getProjectById(projectId);
    if (!target) return null;

    if (typeof patch.name === 'string' && patch.name.trim() && target.type === 'project') {
      target.name = patch.name.trim();
    }
    if (typeof patch.objective === 'string') {
      target.objective = patch.objective.trim();
    }
    if (typeof patch.color === 'string' && patch.color.trim()) {
      target.color = patch.color.trim();
    }
    if (Array.isArray(patch.pinnedConstraints)) {
      target.pinnedConstraints = patch.pinnedConstraints.map((s) => String(s || '').trim()).filter(Boolean);
    }
    target.updatedAt = Date.now();
    this.save();
    return target;
  }

  deleteProject(projectId) {
    const idx = this.state.projects.findIndex((p) => p.id === projectId);
    if (idx === -1) return false;
    const [removed] = this.state.projects.splice(idx, 1);
    this._deleteAssetFilesForContext(removed);

    if (this.state.activeProjectId === projectId) {
      if (this.state.projects.length > 0) {
        this.state.activeProjectId = this.state.projects[0].id;
        this.state.activeMode = 'project';
      } else {
        this.state.activeProjectId = null;
        this.state.activeMode = 'ephemeral';
      }
    }
    this.save();
    return true;
  }

  removeArtifact(contextId, artifactKey) {
    const target = contextId === 'ephemeral_active'
      ? this.state.ephemeralSession
      : this.getProjectById(contextId);
    if (!target || !target.artifacts[artifactKey]) return false;
    delete target.artifacts[artifactKey];
    target.revision += 1;
    target.updatedAt = Date.now();
    this.save();
    return true;
  }

  _deleteAssetFilesForContext(ctx) {
    if (!ctx || !Array.isArray(ctx.assets)) return;
    for (const asset of ctx.assets) {
      if (asset.diskFile) {
        try {
          const full = path.join(this.assetsDir, asset.diskFile);
          if (fs.existsSync(full)) fs.unlinkSync(full);
        } catch (_) {}
      }
    }
  }

  markViewSynced(providerId, accountId, revision = null, contextId = null) {
    const ctx = contextId
      ? (contextId === 'ephemeral_active' ? this.state.ephemeralSession : this.getProjectById(contextId))
      : this.getActiveContext();
    if (!ctx || !providerId || !accountId) return;
    const key = `${providerId}::${accountId}`;
    ctx.syncedViews[key] = revision != null ? revision : ctx.revision;
    this.save();
  }

  upsertArtifactOnContext(ctx, {
    language = '',
    infoLine = '',
    title = '',
    filename = '',
    code = '',
    status = 'complete',
    providerId = 'claude',
    accountId = '',
    now = Date.now()
  }) {
    const cleanCode = String(code || '').trimEnd();
    if (!cleanCode) return null;
    const lines = cleanCode.split(/\r?\n/);
    // Ignore tiny 1-2 line fragments unless explicitly named or interrupted
    if (lines.length < 3 && !filename && !title && status !== 'interrupted') {
      return null;
    }

    const meta = inferCanonicalArtifactMeta({
      language,
      infoLine,
      code: cleanCode,
      explicitTitle: title,
      explicitFilename: filename
    });

    const existing = ctx.artifacts[meta.key];
    if (existing && existing.content === cleanCode && existing.status === status) {
      return existing;
    }

    const nextVersion = existing ? (existing.version || 1) + 1 : 1;
    const record = {
      id: existing ? existing.id : makeId('art'),
      key: meta.key,
      title: meta.title,
      filename: meta.filename,
      language: meta.language,
      content: cleanCode,
      lineCount: lines.length,
      byteLength: Buffer.byteLength(cleanCode, 'utf8'),
      version: nextVersion,
      revision: ctx.revision,
      status,
      symbols: extractCodeSymbols(cleanCode),
      providerId,
      accountId,
      updatedAt: now
    };
    ctx.artifacts[meta.key] = record;
    return record;
  }

  recordToolCallOnContext(ctx, {
    id = null,
    toolName = 'script',
    language = 'python',
    title = '',
    inputScript = '',
    output = '',
    status = 'complete',
    interruptReason = null,
    providerId = 'claude',
    accountId = '',
    now = Date.now()
  }) {
    const cleanScript = String(inputScript || '').trim();
    const cleanOutput = String(output || '').trim();
    if (!cleanScript && !cleanOutput) return null;

    // Deduplicate against an identical recent tool call id or identical script in same revision
    const existingIdx = (ctx.toolCalls || []).findIndex(
      (tc) => (id && tc.externalId === id) ||
        (tc.toolName === toolName && tc.inputScript === cleanScript && now - tc.timestamp < 8000)
    );

    const record = {
      id: existingIdx >= 0 ? ctx.toolCalls[existingIdx].id : makeId('tc'),
      externalId: id || null,
      revision: ctx.revision,
      toolName,
      language: language || 'python',
      title: title || '',
      inputScript: cleanScript,
      output: cleanOutput,
      status,
      interruptReason,
      providerId,
      accountId,
      timestamp: now
    };

    if (existingIdx >= 0) {
      ctx.toolCalls[existingIdx] = record;
    } else {
      ctx.toolCalls.push(record);
      if (ctx.toolCalls.length > 60) {
        ctx.toolCalls = ctx.toolCalls.slice(-60);
      }
    }

    // If the tool call created/edited an explicit file or substantive script, also register it as a canonical artifact!
    if (cleanScript && (title || cleanScript.split(/\r?\n/).length >= 5)) {
      const isArtifactTool = /artifact|file|editor|canmore|canvas|create|write/i.test(toolName);
      if (isArtifactTool || title) {
        this.upsertArtifactOnContext(ctx, {
          language,
          title,
          filename: title,
          code: cleanScript,
          status,
          providerId,
          accountId,
          now
        });
      }
    }

    return record;
  }

  recordAsset({
    filename,
    mimeType = 'application/octet-stream',
    base64Data = null,
    textContent = null,
    kind = 'uploaded',
    providerId = 'claude',
    accountId = '',
    now = Date.now()
  }) {
    const ctx = this.getActiveContext();
    const cleanName = sanitizeFilename(filename || 'asset.bin');

    let buf = null;
    if (typeof textContent === 'string') {
      buf = Buffer.from(textContent, 'utf8');
    } else if (typeof base64Data === 'string' && base64Data.length > 0) {
      const stripped = base64Data.replace(/^data:[^;]+;base64,/, '');
      buf = Buffer.from(stripped, 'base64');
    }

    const sizeBytes = buf ? buf.length : 0;
    // Deduplicate identical filename + size uploaded within 15 seconds
    const dup = ctx.assets.find(
      (a) => a.filename === cleanName && a.sizeBytes === sizeBytes && now - a.createdAt < 15_000
    );
    if (dup) return dup;

    ctx.revision += 1;
    const assetId = makeId('asset');
    let diskFile = null;
    if (buf && buf.length > 0 && buf.length <= 10 * 1024 * 1024) {
      diskFile = `${assetId}_${cleanName}`;
      try {
        fs.mkdirSync(this.assetsDir, { recursive: true });
        fs.writeFileSync(path.join(this.assetsDir, diskFile), buf);
      } catch (_) {
        diskFile = null;
      }
    }

    const isTextLike =
      typeof textContent === 'string' ||
      /^(?:text\/|application\/(?:json|javascript|xml|sql|x-sh|x-python))/i.test(mimeType) ||
      /\.(?:txt|md|html|css|js|ts|jsx|tsx|py|json|csv|sql|yml|yaml|sh|xml|svg)$/i.test(cleanName);

    const textPreview = isTextLike && buf
      ? buf.toString('utf8').slice(0, 16_000)
      : '';

    const assetRecord = {
      id: assetId,
      revision: ctx.revision,
      filename: cleanName,
      mimeType,
      sizeBytes,
      kind,
      textPreview,
      diskFile,
      providerId,
      accountId,
      createdAt: now
    };

    ctx.assets.push(assetRecord);
    if (ctx.assets.length > 50) ctx.assets = ctx.assets.slice(-50);

    // If user uploaded a code/HTML/script file, also index it in canonical artifacts so AI edits stay tracked
    if (textPreview && /\.(?:html|css|js|ts|jsx|tsx|py|sql|json|sh)$/i.test(cleanName)) {
      this.upsertArtifactOnContext(ctx, {
        filename: cleanName,
        title: cleanName,
        language: inferLanguageFromFilename(cleanName),
        code: textPreview,
        status: 'complete',
        providerId,
        accountId,
        now
      });
    }

    if (providerId && accountId) {
      ctx.syncedViews[`${providerId}::${accountId}`] = ctx.revision;
    }
    ctx.updatedAt = now;
    this.save();
    return assetRecord;
  }

  /**
   * Record a user prompt turn (and begin tracking in-flight turn expectation for this view).
   */
  recordUserTurn({ providerId, accountId, text, now = Date.now() }) {
    const clean = String(text || '').trim();
    if (!clean) return null;

    // Strip our own injected Shared Workspace Context header if echoed back by DOM scraper!
    const strippedHandoff = this.stripInjectedHandoffEnvelope(clean);
    if (!strippedHandoff) return null;

    const ctx = this.getActiveContext();
    const lastTurn = ctx.turns[ctx.turns.length - 1];
    if (lastTurn && lastTurn.role === 'user' && lastTurn.rawText === strippedHandoff && now - lastTurn.timestamp < 6000) {
      return lastTurn;
    }

    ctx.revision += 1;
    const viewKey = `${providerId}::${accountId}`;

    // Auto-populate objective on very first user prompt if unset
    if (!ctx.objective && ctx.turns.length === 0) {
      ctx.objective = strippedHandoff.split(/\r?\n/)[0].slice(0, 220);
    }

    // Extract durable constraints
    const newConstraints = extractConstraintsFromPrompt(strippedHandoff);
    for (const c of newConstraints) {
      if (!ctx.autoConstraints.includes(c)) {
        ctx.autoConstraints.push(c);
      }
    }
    if (ctx.autoConstraints.length > 16) {
      ctx.autoConstraints = ctx.autoConstraints.slice(-16);
    }

    const { blocks, strippedText } = extractCodeBlocksFromMarkdown(strippedHandoff);
    const artifactIds = [];
    const artifactFilenames = [];
    for (const blk of blocks) {
      const art = this.upsertArtifactOnContext(ctx, {
        ...blk,
        providerId,
        accountId,
        now
      });
      if (art) {
        artifactIds.push(art.id);
        artifactFilenames.push(art.filename);
      }
    }

    const turn = {
      id: makeId('turn'),
      revision: ctx.revision,
      role: 'user',
      providerId,
      accountId,
      rawText: strippedHandoff,
      rawLength: strippedHandoff.length,
      text: strippedText || strippedHandoff,
      rawSummary: summarizeTurnOneLine('user', strippedText || strippedHandoff, { artifactFilenames }),
      status: 'complete',
      artifactIds,
      toolCallIds: [],
      timestamp: now
    };

    ctx.turns.push(turn);
    if (ctx.turns.length > 80) ctx.turns = ctx.turns.slice(-80);
    ctx.syncedViews[viewKey] = ctx.revision;
    ctx.updatedAt = now;

    // Initialize in-flight expectation so if HTTP 429 immediately blocks the reply, the prompt is marked interrupted!
    this.inFlightByView.set(viewKey, {
      contextId: ctx.id,
      providerId,
      accountId,
      userPrompt: strippedHandoff,
      partialText: '',
      toolCalls: [],
      artifacts: [],
      startedAt: now,
      updatedAt: now
    });

    this.save();
    return turn;
  }

  /**
   * Update live streaming progress from SSE or DOM mutations before the response finishes.
   * Ensures mid-stream Python scripts, tool calls, and HTML artifacts survive sudden rate-limit cutoffs!
   */
  updateInFlightStream({ providerId, accountId, partialText = '', toolCalls = [], artifacts = [], now = Date.now() }) {
    const viewKey = `${providerId}::${accountId}`;
    const ctx = this.getActiveContext();
    const prev = this.inFlightByView.get(viewKey) || {
      contextId: ctx.id,
      providerId,
      accountId,
      userPrompt: ctx.turns.slice().reverse().find((t) => t.role === 'user')?.rawText || '',
      partialText: '',
      toolCalls: [],
      artifacts: [],
      startedAt: now
    };

    this.inFlightByView.set(viewKey, {
      ...prev,
      partialText: partialText || prev.partialText,
      toolCalls: Array.isArray(toolCalls) && toolCalls.length > 0 ? toolCalls : prev.toolCalls,
      artifacts: Array.isArray(artifacts) && artifacts.length > 0 ? artifacts : prev.artifacts,
      updatedAt: now
    });
  }

  /**
   * Commit a completed (or explicitly interrupted) assistant turn along with any tool calls & artifacts.
   */
  recordAssistantTurn({
    providerId,
    accountId,
    text = '',
    toolCalls = [],
    artifacts = [],
    status = 'complete',
    interruptReason = null,
    now = Date.now()
  }) {
    const viewKey = `${providerId}::${accountId}`;
    const inFlight = this.inFlightByView.get(viewKey);
    const mergedText = String(text || inFlight?.partialText || '').trim();
    const mergedToolCalls = (Array.isArray(toolCalls) && toolCalls.length > 0)
      ? toolCalls
      : (inFlight?.toolCalls || []);
    const mergedArtifacts = (Array.isArray(artifacts) && artifacts.length > 0)
      ? artifacts
      : (inFlight?.artifacts || []);

    if (!mergedText && mergedToolCalls.length === 0 && mergedArtifacts.length === 0 && status !== 'interrupted') {
      return null;
    }

    const ctx = this.getActiveContext();
    const lastTurn = ctx.turns[ctx.turns.length - 1];
    if (
      status === 'complete' &&
      lastTurn &&
      lastTurn.role === 'assistant' &&
      lastTurn.rawText === mergedText &&
      mergedToolCalls.length === 0 &&
      now - lastTurn.timestamp < 6000
    ) {
      this.inFlightByView.delete(viewKey);
      return lastTurn;
    }

    ctx.revision += 1;
    const isInterrupted = status === 'interrupted';

    const { blocks, strippedText } = extractCodeBlocksFromMarkdown(mergedText, { isInterrupted });
    const artifactIds = [];
    const artifactFilenames = [];

    for (const blk of blocks) {
      const art = this.upsertArtifactOnContext(ctx, {
        ...blk,
        status: isInterrupted ? blk.status : 'complete',
        providerId,
        accountId,
        now
      });
      if (art) {
        artifactIds.push(art.id);
        artifactFilenames.push(art.filename);
      }
    }

    for (const explicitArt of mergedArtifacts) {
      const art = this.upsertArtifactOnContext(ctx, {
        language: explicitArt.language || '',
        title: explicitArt.title || '',
        filename: explicitArt.filename || '',
        code: explicitArt.content || explicitArt.code || '',
        status: explicitArt.status || status,
        providerId,
        accountId,
        now
      });
      if (art && !artifactIds.includes(art.id)) {
        artifactIds.push(art.id);
        artifactFilenames.push(art.filename);
      }
    }

    const recordedToolCalls = [];
    for (const tc of mergedToolCalls) {
      const rec = this.recordToolCallOnContext(ctx, {
        ...tc,
        status: tc.status || status,
        interruptReason: isInterrupted ? (interruptReason || 'Rate limit cutoff') : null,
        providerId,
        accountId,
        now
      });
      if (rec) recordedToolCalls.push(rec);
    }

    const turn = {
      id: makeId('turn'),
      revision: ctx.revision,
      role: 'assistant',
      providerId,
      accountId,
      rawText: mergedText,
      rawLength: mergedText.length,
      text: strippedText || mergedText,
      rawSummary: summarizeTurnOneLine('assistant', strippedText || mergedText, {
        artifactFilenames,
        toolNames: recordedToolCalls.map((t) => t.toolName),
        status
      }),
      status,
      interruptReason: isInterrupted ? (interruptReason || 'Rate limit reached') : null,
      artifactIds,
      toolCallIds: recordedToolCalls.map((t) => t.id),
      timestamp: now
    };

    ctx.turns.push(turn);
    if (ctx.turns.length > 80) ctx.turns = ctx.turns.slice(-80);

    if (isInterrupted) {
      const triggeringUserPrompt =
        inFlight?.userPrompt ||
        ctx.turns.slice(0, -1).reverse().find((t) => t.role === 'user')?.rawText ||
        '';
      ctx.lastInterruptedTurn = {
        turnId: turn.id,
        revision: ctx.revision,
        providerId,
        accountId,
        reason: interruptReason || 'Rate limit reached mid-response',
        userPrompt: triggeringUserPrompt,
        partialText: strippedText || mergedText,
        partialToolCalls: recordedToolCalls,
        timestamp: now
      };
    } else {
      // Completed turn clears stale interrupted banner
      ctx.lastInterruptedTurn = null;
      ctx.syncedViews[viewKey] = ctx.revision;
    }

    this.inFlightByView.delete(viewKey);
    ctx.updatedAt = now;
    this.save();
    return turn;
  }

  /**
   * Called automatically when HTTP 429, SSE rate_limit_error, DOM limit banner, or Alt+L occurs!
   * Persists any in-flight partial stream / Python script / tool call or unanswered user prompt.
   */
  markInFlightInterrupted({ providerId, accountId, reason = 'Rate limit hit mid-generation', now = Date.now() }) {
    const viewKey = `${providerId}::${accountId}`;
    const inFlight = this.inFlightByView.get(viewKey);
    const ctx = this.getActiveContext();

    if (inFlight) {
      return this.recordAssistantTurn({
        providerId,
        accountId,
        text: inFlight.partialText,
        toolCalls: inFlight.toolCalls,
        artifacts: inFlight.artifacts,
        status: 'interrupted',
        interruptReason: reason,
        now
      });
    }

    // Even if stream hadn't emitted bytes before 429 rejected it, check if the latest turn was an unanswered user prompt!
    const lastTurn = ctx.turns[ctx.turns.length - 1];
    if (lastTurn && lastTurn.role === 'user' && now - lastTurn.timestamp < 120_000) {
      ctx.revision += 1;
      ctx.lastInterruptedTurn = {
        turnId: lastTurn.id,
        revision: ctx.revision,
        providerId,
        accountId,
        reason,
        userPrompt: lastTurn.rawText || lastTurn.text,
        partialText: '',
        partialToolCalls: [],
        timestamp: now
      };
      ctx.updatedAt = now;
      this.save();
      return lastTurn;
    }

    return null;
  }

  clearInterruptedBanner() {
    const ctx = this.getActiveContext();
    if (ctx && ctx.lastInterruptedTurn) {
      ctx.lastInterruptedTurn = null;
      this.save();
    }
  }

  stripInjectedHandoffEnvelope(rawPrompt = '') {
    const marker = '\n\n---\nContinue seamlessly from the context above and respond directly to my next message:\n\n';
    const idx = rawPrompt.indexOf(marker);
    if (idx !== -1 && rawPrompt.startsWith('[')) {
      return rawPrompt.slice(idx + marker.length).trim();
    }
    return rawPrompt.trim();
  }

  compileHandoffForView({ providerId, accountId, userPrompt = '', resumeInterrupted = false }) {
    const ctx = this.getActiveContext();
    const compiled = compileSmartHandoff(ctx, {
      userPrompt,
      targetProvider: providerId,
      targetAccountId: accountId,
      resumeInterrupted
    });

    // Hydrate binary/disk file attachments if needed
    if (compiled.attachments && compiled.attachments.length > 0) {
      compiled.attachments = compiled.attachments.map((att) => {
        if (att.diskFile && !att.base64Data) {
          try {
            const fullPath = path.join(this.assetsDir, att.diskFile);
            if (fs.existsSync(fullPath)) {
              att.base64Data = fs.readFileSync(fullPath).toString('base64');
            }
          } catch (_) {}
        }
        return att;
      });
    }

    return compiled;
  }

  _summarizeContextForSnapshot(ctx) {
    const artifactsList = Object.values(ctx.artifacts || {})
      .sort((a, b) => b.updatedAt - a.updatedAt)
      .map((a) => ({
        id: a.id,
        key: a.key,
        title: a.title,
        filename: a.filename,
        language: a.language,
        lineCount: a.lineCount,
        byteLength: a.byteLength,
        version: a.version,
        revision: a.revision,
        status: a.status,
        symbols: (a.symbols || []).slice(0, 8),
        preview: (a.content || '').slice(0, 600),
        content: a.content,
        providerId: a.providerId,
        accountId: a.accountId,
        updatedAt: a.updatedAt
      }));

    const toolCallsList = (ctx.toolCalls || []).slice(-25).reverse();
    const assetsList = (ctx.assets || []).slice(-25).reverse().map((a) => ({
      id: a.id,
      filename: a.filename,
      mimeType: a.mimeType,
      sizeBytes: a.sizeBytes,
      kind: a.kind,
      textPreview: (a.textPreview || '').slice(0, 300),
      providerId: a.providerId,
      createdAt: a.createdAt
    }));

    return {
      id: ctx.id,
      type: ctx.type,
      name: ctx.name,
      objective: ctx.objective,
      color: ctx.color,
      revision: ctx.revision,
      createdAt: ctx.createdAt,
      updatedAt: ctx.updatedAt,
      pinnedConstraints: ctx.pinnedConstraints || [],
      autoConstraints: ctx.autoConstraints || [],
      turnCount: ctx.turns.length,
      artifactCount: artifactsList.length,
      toolCallCount: (ctx.toolCalls || []).length,
      assetCount: (ctx.assets || []).length,
      recentTurns: ctx.turns.slice(-15).reverse(),
      artifacts: artifactsList,
      toolCalls: toolCallsList,
      assets: assetsList,
      lastInterruptedTurn: ctx.lastInterruptedTurn || null,
      syncedViews: { ...(ctx.syncedViews || {}) }
    };
  }

  getSnapshot() {
    const active = this.getActiveContext();
    return {
      activeMode: this.state.activeMode,
      activeProjectId: this.state.activeProjectId,
      activeContext: this._summarizeContextForSnapshot(active),
      unsavedEphemeral: this.getUnsavedEphemeralSummary(),
      projects: this.state.projects.map((p) => ({
        id: p.id,
        name: p.name,
        objective: p.objective,
        color: p.color,
        revision: p.revision,
        createdAt: p.createdAt,
        updatedAt: p.updatedAt,
        turnCount: p.turns.length,
        artifactCount: Object.keys(p.artifacts || {}).length,
        toolCallCount: (p.toolCalls || []).length,
        assetCount: (p.assets || []).length,
        hasInterruptedTurn: Boolean(p.lastInterruptedTurn)
      }))
    };
  }
}

/**
 * Parse complete OR mid-stream truncated tool_use JSON payloads (e.g. when Claude or ChatGPT
 * gets cut off by a rate limit in the middle of writing a Python script or HTML artifact).
 */
function unescapePartialJsonString(raw) {
  if (!raw) return '';
  let out = '';
  for (let i = 0; i < raw.length; i++) {
    const ch = raw[i];
    if (ch === '\\' && i + 1 < raw.length) {
      const next = raw[i + 1];
      if (next === 'n') { out += '\n'; i++; continue; }
      if (next === 'r') { out += '\r'; i++; continue; }
      if (next === 't') { out += '\t'; i++; continue; }
      if (next === '"') { out += '"'; i++; continue; }
      if (next === '\\') { out += '\\'; i++; continue; }
      if (next === '/') { out += '/'; i++; continue; }
      if (next === 'u' && i + 5 < raw.length) {
        const hex = raw.slice(i + 2, i + 6);
        if (/^[0-9a-fA-F]{4}$/.test(hex)) {
          out += String.fromCharCode(parseInt(hex, 16));
          i += 5;
          continue;
        }
      }
    }
    out += ch;
  }
  return out;
}

function extractPartialJsonStringField(rawJson, fieldNames) {
  for (const field of fieldNames) {
    const re = new RegExp(`"${field}"\\s*:\\s*"`, 'i');
    const m = re.exec(rawJson);
    if (!m) continue;
    const start = m.index + m[0].length;
    let end = start;
    let escaped = false;
    let closedCleanly = false;
    while (end < rawJson.length) {
      const c = rawJson[end];
      if (escaped) {
        escaped = false;
      } else if (c === '\\') {
        escaped = true;
      } else if (c === '"') {
        closedCleanly = true;
        break;
      }
      end++;
    }
    const rawSlice = rawJson.slice(start, end);
    return {
      field,
      value: unescapePartialJsonString(rawSlice),
      closedCleanly
    };
  }
  return null;
}

function extractPartialToolJsonFields(rawJson = '', toolName = 'script') {
  const str = String(rawJson || '').trim();
  if (!str) return null;

  try {
    const parsed = JSON.parse(str);
    if (parsed && typeof parsed === 'object') {
      const script =
        parsed.code ??
        parsed.content ??
        parsed.file_text ??
        parsed.new_str ??
        parsed.script ??
        parsed.python ??
        (typeof parsed.command === 'string' && parsed.command.length > 12 ? parsed.command : '') ??
        '';
      const title =
        parsed.path ||
        parsed.file_path ||
        parsed.filename ||
        parsed.title ||
        parsed.name ||
        parsed.id ||
        '';
      const rawType = String(parsed.language || parsed.type || '').toLowerCase();
      let language = 'python';
      if (rawType.includes('html')) language = 'html';
      else if (rawType.includes('css')) language = 'css';
      else if (rawType.includes('javascript') || rawType.includes('js') || rawType.includes('react')) language = 'javascript';
      else if (rawType.includes('typescript') || rawType.includes('ts')) language = 'typescript';
      else if (rawType.includes('svg')) language = 'svg';
      else if (rawType.includes('markdown') || rawType.includes('md')) language = 'markdown';
      else if (rawType.includes('bash') || rawType.includes('sh') || toolName === 'bash') language = 'bash';
      else if (title && title.includes('.')) language = inferLanguageFromFilename(title, 'python');
      else if (rawType && !rawType.includes('/')) language = rawType;

      return {
        toolName,
        title: String(title || ''),
        language,
        inputScript: String(script || ''),
        isTruncatedJson: false
      };
    }
  } catch (_) {
    // Truncated mid-stream JSON — recover fields progressively!
  }

  const titleField = extractPartialJsonStringField(str, ['path', 'file_path', 'filename', 'title', 'name', 'id']);
  const langField = extractPartialJsonStringField(str, ['language', 'type']);
  const codeField = extractPartialJsonStringField(str, ['code', 'content', 'file_text', 'new_str', 'script', 'python', 'command']);

  const title = titleField ? titleField.value : '';
  const rawType = (langField ? langField.value : '').toLowerCase();
  let language = 'python';
  if (rawType.includes('html')) language = 'html';
  else if (rawType.includes('css')) language = 'css';
  else if (rawType.includes('javascript') || rawType.includes('react')) language = 'javascript';
  else if (rawType.includes('bash') || toolName === 'bash') language = 'bash';
  else if (title && title.includes('.')) language = inferLanguageFromFilename(title, 'python');

  return {
    toolName,
    title,
    language,
    inputScript: codeField ? codeField.value : str,
    isTruncatedJson: true
  };
}

module.exports = {
  PROJECT_COLORS,
  ContextEngine,
  compileSmartHandoff,
  extractCodeBlocksFromMarkdown,
  extractConstraintsFromPrompt,
  extractPartialToolJsonFields,
  inferCanonicalArtifactMeta,
  stripConversationalFluff
};
