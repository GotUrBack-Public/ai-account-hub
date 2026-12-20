'use strict';

/**
 * Local keyword retrieval (BM25) over workspace source chunks.
 * No dependencies, no network, no embeddings: in code, identifiers and paths carry the signal.
 * Returns a small, byte-budgeted "Relevant code" section for the prompt.
 */

const fs = require('fs');
const path = require('path');

const FENCE = '```';
const SKIP_DIRS = new Set(['node_modules', 'dist', 'build', 'out', 'coverage', 'release', 'vendor']);
const TEXT_EXT = new Set([
  '.js', '.mjs', '.cjs', '.jsx', '.ts', '.tsx', '.json', '.md', '.html', '.css', '.scss',
  '.py', '.go', '.rs', '.java', '.c', '.cpp', '.h', '.cs', '.php', '.sql', '.sh', '.ps1',
  '.yml', '.yaml', '.toml', '.vue', '.svelte'
]);
const SKIP_FILE = /(?:package-lock\.json|yarn\.lock|pnpm-lock\.yaml|\.min\.(?:js|css))$/i;
const MAX_FILE_BYTES = 300000;
const MAX_FILES = 2000;
const TARGET_LINES = 60;
const MIN_LINES = 20;
const MAX_CHUNK_BYTES = 1800;
const K1 = 1.4;
const B = 0.75;
const MIN_TOP_SCORE = 1.5;
const REL_CUTOFF = 0.4;
const HEADER = 'Relevant code (retrieved locally by keyword search; snippets only, not whole files. Use read_text_file with the line range for more):';

const STOP = new Set((
  'the and for with that this from into have has had not are was were you your can could should would will please just proceed continue next now then also any all one two use using make made need want let get got set add new fix update change code file files function method thing stuff what when where which how why who whom does did done its is be to of in on at by an as or if so we us our my me'
).split(/\s+/));

const BOUNDARY = /^ {0,2}(?:export\s+)?(?:default\s+)?(?:async\s+)?(?:function\b|class\b|(?:const|let|var)\s+[A-Za-z_$][\w$]*\s*=\s*(?:async\s*)?(?:\(|function\b))|^ {0,2}(?!(?:if|for|while|switch|catch|return|else)\b)(?:async\s+|static\s+|get\s+|set\s+)?[A-Za-z_$][\w$]*\s*\([^)]*\)\s*\{\s*$|^#{1,3}\s|^(?:def|fn|func)\s/;

function splitIdentifier(word) {
  return word
    .replace(/([a-z0-9])([A-Z])/g, '$1 $2')
    .replace(/([A-Z]+)([A-Z][a-z])/g, '$1 $2')
    .split(/[_\s]+/)
    .filter(Boolean);
}

/** Lowercased identifier tokens; camelCase and snake_case are also split into parts. */
function tokenize(text) {
  const out = [];
  const words = String(text || '').match(/[A-Za-z_$][A-Za-z0-9_$]*/g) || [];
  for (const w of words) {
    const whole = w.toLowerCase();
    if (whole.length >= 3 && !STOP.has(whole)) out.push(whole);
    const parts = splitIdentifier(w);
    if (parts.length > 1) {
      for (const p of parts) {
        const lp = p.toLowerCase();
        if (lp.length >= 3 && !STOP.has(lp)) out.push(lp);
      }
    }
  }
  return out;
}

function listSourceFiles(root) {
  const out = [];
  const queue = [''];
  while (queue.length && out.length < MAX_FILES) {
    const rel = queue.shift();
    let entries;
    try {
      entries = fs.readdirSync(path.join(root, rel), { withFileTypes: true });
    } catch (_) {
      continue;
    }
    for (const e of entries) {
      if (e.name.startsWith('.')) continue;
      const childRel = rel ? `${rel}/${e.name}` : e.name;
      if (e.isDirectory()) {
        if (!SKIP_DIRS.has(e.name)) queue.push(childRel);
      } else if (e.isFile() && TEXT_EXT.has(path.extname(e.name).toLowerCase()) && !SKIP_FILE.test(e.name)) {
        out.push(childRel);
        if (out.length >= MAX_FILES) break;
      }
    }
  }
  return out;
}

/** Split into ~20-60 line chunks, preferring cuts at declarations. Returns [startIdx, endIdxExclusive] pairs. */
function chunkLines(lines) {
  const chunks = [];
  let start = 0;
  for (let i = 1; i <= lines.length; i++) {
    const size = i - start;
    const atEnd = i === lines.length;
    if (atEnd || size >= TARGET_LINES || (size >= MIN_LINES && BOUNDARY.test(lines[i]))) {
      chunks.push([start, i]);
      start = i;
    }
  }
  return chunks;
}

const DECL_BOOST = 4;
const DECL_TOP = /^ {0,2}(?:export\s+)?(?:default\s+)?(?:async\s+)?(?:function\*?\s+|class\s+|(?:const|let|var)\s+|def\s+|fn\s+|func\s+)([A-Za-z_$][\w$]*)/gm;
const DECL_METHOD = /^ {2,4}(?:async\s+|static\s+|get\s+|set\s+)*([A-Za-z_$][\w$]*)\s*\([^)]*\)\s*\{\s*$/gm;
const NOT_DECL = new Set(['if', 'for', 'while', 'switch', 'catch', 'return', 'else', 'function']);

/** Names a chunk declares (functions, classes, top-level consts, methods). */
function declaredNames(text) {
  const names = new Set();
  for (const re of [DECL_TOP, DECL_METHOD]) {
    re.lastIndex = 0;
    let m;
    while ((m = re.exec(text)) !== null) {
      if (!NOT_DECL.has(m[1])) names.add(m[1]);
    }
  }
  return names;
}

function indexFile(root, rel, stat) {
  let text;
  try {
    text = fs.readFileSync(path.join(root, rel), 'utf8');
  } catch (_) {
    return null;
  }
  if (text.includes('\u0000')) return null;
  const lines = text.split(/\r?\n/);
  const pathTokens = tokenize(rel);
  const chunks = chunkLines(lines).map(([s, e]) => {
    const tf = new Map();
    let len = 0;
    for (const t of tokenize(lines.slice(s, e).join('\n'))) {
      tf.set(t, (tf.get(t) || 0) + 1);
      len++;
    }
    for (const t of pathTokens) {
      tf.set(t, (tf.get(t) || 0) + 2);
      len += 2;
    }
    // Declaring a name counts for more than merely mentioning it, so definitions outrank call sites.
    for (const name of declaredNames(lines.slice(s, e).join('\n'))) {
      const parts = splitIdentifier(name).map((p) => p.toLowerCase());
      for (const t of new Set([name.toLowerCase(), ...parts])) {
        if (t.length < 3 || STOP.has(t)) continue;
        tf.set(t, (tf.get(t) || 0) + DECL_BOOST);
        len += DECL_BOOST;
      }
    }
    return { start: s, end: e, tf, len };
  });
  return { mtimeMs: stat.mtimeMs, size: stat.size, chunks };
}

function rebuildStats(idx) {
  idx.df = new Map();
  idx.nChunks = 0;
  idx.totalLen = 0;
  for (const f of idx.files.values()) {
    for (const c of f.chunks) {
      idx.nChunks++;
      idx.totalLen += c.len;
      for (const t of c.tf.keys()) idx.df.set(t, (idx.df.get(t) || 0) + 1);
    }
  }
}

const INDEXES = new Map();

/** Incremental index: only files whose mtime/size changed are re-chunked; rescans are throttled. */
function getIndex(root, { refreshMs = 15000 } = {}) {
  const key = path.resolve(root);
  let idx = INDEXES.get(key);
  const now = Date.now();
  if (idx && now - idx.checkedAt < refreshMs) return idx;
  if (!idx) {
    idx = { files: new Map(), df: new Map(), nChunks: 0, totalLen: 0, checkedAt: 0 };
    INDEXES.set(key, idx);
  }
  let dirty = false;
  const rels = listSourceFiles(key);
  const present = new Set(rels);
  for (const rel of [...idx.files.keys()]) {
    if (!present.has(rel)) {
      idx.files.delete(rel);
      dirty = true;
    }
  }
  for (const rel of rels) {
    let stat;
    try {
      stat = fs.statSync(path.join(key, rel));
    } catch (_) {
      continue;
    }
    if (!stat.isFile() || stat.size === 0 || stat.size > MAX_FILE_BYTES) {
      if (idx.files.delete(rel)) dirty = true;
      continue;
    }
    const prev = idx.files.get(rel);
    if (prev && prev.mtimeMs === stat.mtimeMs && prev.size === stat.size) continue;
    const entry = indexFile(key, rel, stat);
    if (entry) idx.files.set(rel, entry);
    else idx.files.delete(rel);
    dirty = true;
  }
  if (dirty) rebuildStats(idx);
  idx.checkedAt = now;
  return idx;
}

function invalidateIndex(root = null) {
  if (root) INDEXES.delete(path.resolve(root));
  else INDEXES.clear();
}

/**
 * Retrieve the chunks most relevant to `query`, within a byte budget.
 * Returns { section, files, bytes }; section is '' when nothing scores well enough.
 */
function retrieveContext(workspaceRoot, query, { maxBytes = 4500, maxChunks = 6, exclude = [], refreshMs } = {}) {
  const empty = { section: '', files: [], bytes: 0 };
  if (!workspaceRoot || !fs.existsSync(workspaceRoot)) return empty;
  const qTerms = [...new Set(tokenize(query))].slice(0, 24);
  if (qTerms.length === 0) return empty;

  const idx = getIndex(workspaceRoot, refreshMs === undefined ? {} : { refreshMs });
  if (idx.nChunks === 0) return empty;

  const skip = new Set(exclude.map((p) => String(p).replace(/\\/g, '/').toLowerCase()));
  const avgLen = idx.totalLen / idx.nChunks || 1;
  const scored = [];
  for (const [rel, f] of idx.files) {
    if (skip.has(rel.toLowerCase())) continue;
    for (const c of f.chunks) {
      let score = 0;
      for (const t of qTerms) {
        const tf = c.tf.get(t);
        if (!tf) continue;
        const df = idx.df.get(t) || 0;
        const idf = Math.log(1 + (idx.nChunks - df + 0.5) / (df + 0.5));
        score += idf * ((tf * (K1 + 1)) / (tf + K1 * (1 - B + B * (c.len / avgLen))));
      }
      if (score > 0) scored.push({ rel, c, score });
    }
  }
  if (scored.length === 0) return empty;
  scored.sort((a, b) => b.score - a.score);
  const top = scored[0].score;
  if (top < MIN_TOP_SCORE) return empty;

  const budget = maxBytes - HEADER.length;
  const lineCache = new Map();
  const readLines = (rel) => {
    if (!lineCache.has(rel)) {
      try {
        lineCache.set(rel, fs.readFileSync(path.join(workspaceRoot, rel), 'utf8').split(/\r?\n/));
      } catch (_) {
        lineCache.set(rel, null);
      }
    }
    return lineCache.get(rel);
  };

  const picked = [];
  let bytes = 0;
  for (const cand of scored) {
    if (picked.length >= maxChunks || cand.score < top * REL_CUTOFF) break;
    if (picked.some((p) => p.rel === cand.rel && cand.c.start < p.c.end && p.c.start < cand.c.end)) continue;
    const lines = readLines(cand.rel);
    if (!lines) continue;
    let body = lines.slice(cand.c.start, cand.c.end).join('\n');
    if (body.length > MAX_CHUNK_BYTES) body = `${body.slice(0, MAX_CHUNK_BYTES)}\n/* ... chunk truncated */`;
    const ext = path.extname(cand.rel).slice(1).toLowerCase();
    const block = `### ${cand.rel}:${cand.c.start + 1}-${cand.c.end}\n${FENCE}${ext}\n${body}\n${FENCE}`;
    const size = Buffer.byteLength(block, 'utf8');
    if (bytes + size > budget) continue;
    picked.push({ ...cand, block, size });
    bytes += size;
  }
  if (picked.length === 0) return empty;

  const section = `${HEADER}\n${picked.map((p) => p.block).join('\n\n')}`;
  return {
    section,
    files: picked.map((p) => ({ path: p.rel, lines: `${p.c.start + 1}-${p.c.end}`, bytes: p.size, score: Number(p.score.toFixed(2)) })),
    bytes: Buffer.byteLength(section, 'utf8')
  };
}

/** Tool entry point (search_code): ranked code snippets as a JSON string. */
function searchCode(workspaceRoot, query, { maxResults = 6, maxBytes = 3500 } = {}) {
  const limit = Math.min(Math.max(parseInt(maxResults, 10) || 6, 1), 8);
  const q = String(query || '').trim();
  if (!q) return JSON.stringify({ status: 'error', message: 'search_code requires a non-empty "query".' });
  const hits = retrieveContext(workspaceRoot, q, { maxBytes: maxBytes + HEADER.length, maxChunks: limit, refreshMs: 2000 });
  if (!hits.section) {
    return JSON.stringify({
      status: 'no_matches',
      query: q,
      hint: 'Try other identifiers or synonyms (e.g. the camelCase names the code would use), or fall back to search_text / find_files.'
    });
  }
  return JSON.stringify({
    status: 'ok',
    query: q,
    results: hits.files,
    snippets: hits.section.slice(HEADER.length).trimStart()
  });
}

module.exports = { retrieveContext, searchCode, tokenize, invalidateIndex };
