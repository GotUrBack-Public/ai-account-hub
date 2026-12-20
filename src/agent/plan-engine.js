'use strict';

const fs = require('fs');
const path = require('path');
const crypto = require('crypto');
const {
  normalizeWorkspacePath,
  wildcardToRegex,
  IGNORED_DIRS
} = require('./workspace-tools');
const { buildDocxBufferFromText } = require('./document-tools');

const MAX_OPERATIONS = 500;
const MAX_WRITE_BYTES = 1024 * 1024; // 1 MB per file write

/** True when the text has line breaks and every one is Windows-style (\r\n) */
function usesOnlyCrlf(text) {
  const lf = (String(text).match(/\n/g) || []).length;
  return lf > 0 && (String(text).match(/\r\n/g) || []).length === lf;
}

/** Fingerprint of a file's text, to notice it changed between showing a plan and applying it */
function fingerprintText(text) {
  return crypto.createHash('sha256').update(String(text), 'utf8').digest('hex');
}

function toCrlf(text) {
  return String(text).replace(/\r?\n/g, '\r\n');
}

/**
 * Make new text for an existing file look like that file: same line breaks, same BOM.
 * Models write \n even when the file uses \r\n, which would leave a file with mixed line breaks.
 */
function matchFileStyle(newText, oldText) {
  let out = String(newText);
  if (usesOnlyCrlf(oldText)) out = toCrlf(out);
  if (String(oldText).startsWith('\uFEFF') && !out.startsWith('\uFEFF')) out = `\uFEFF${out}`;
  return out;
}

function makeTxId(now = Date.now()) {
  const stamp = new Date(now).toISOString().replace(/[-:.TZ]/g, '').slice(0, 14);
  return `tx_${stamp}_${crypto.randomBytes(3).toString('hex')}`;
}

function splitDiffLines(text) {
  const s = String(text || '');
  if (!s) return [];
  const lines = s.split(/\r?\n/);
  if (lines.length > 0 && lines[lines.length - 1] === '') lines.pop();
  return lines;
}

function countLineDiff(oldText, newText) {
  const oldLines = splitDiffLines(oldText);
  const newLines = splitDiffLines(newText);

  let prefix = 0;
  while (prefix < oldLines.length && prefix < newLines.length && oldLines[prefix] === newLines[prefix]) {
    prefix++;
  }
  let suffix = 0;
  while (
    suffix < oldLines.length - prefix &&
    suffix < newLines.length - prefix &&
    oldLines[oldLines.length - 1 - suffix] === newLines[newLines.length - 1 - suffix]
  ) {
    suffix++;
  }

  return {
    removed: oldLines.length - prefix - suffix,
    added: newLines.length - prefix - suffix
  };
}

function buildUnifiedDiffRows(oldText, newText, { contextLines = 3, maxRows = 400 } = {}) {
  const oldLines = splitDiffLines(oldText);
  const newLines = splitDiffLines(newText);

  let prefix = 0;
  while (prefix < oldLines.length && prefix < newLines.length && oldLines[prefix] === newLines[prefix]) {
    prefix++;
  }
  let suffix = 0;
  while (
    suffix < oldLines.length - prefix &&
    suffix < newLines.length - prefix &&
    oldLines[oldLines.length - 1 - suffix] === newLines[newLines.length - 1 - suffix]
  ) {
    suffix++;
  }

  const removed = oldLines.slice(prefix, oldLines.length - suffix);
  const added = newLines.slice(prefix, newLines.length - suffix);

  if (removed.length === 0 && added.length === 0) {
    return { rows: [], linesAdded: 0, linesRemoved: 0, truncated: false };
  }

  const rows = [];
  const ctxStart = Math.max(0, prefix - contextLines);
  const ctxEndCount = Math.min(suffix, contextLines);
  const oldStart = ctxStart + 1;
  const oldCount = (prefix - ctxStart) + removed.length + ctxEndCount;
  const newStart = ctxStart + 1;
  const newCount = (prefix - ctxStart) + added.length + ctxEndCount;

  rows.push({
    kind: 'hunk',
    oldLine: null,
    newLine: null,
    text: `@@ -${oldStart},${oldCount} +${newStart},${newCount} @@`
  });

  for (let i = ctxStart; i < prefix; i++) {
    rows.push({ kind: 'ctx', oldLine: i + 1, newLine: i + 1, text: oldLines[i] });
  }
  for (let i = 0; i < removed.length; i++) {
    rows.push({ kind: 'del', oldLine: prefix + i + 1, newLine: null, text: removed[i] });
  }
  for (let i = 0; i < added.length; i++) {
    rows.push({ kind: 'add', oldLine: null, newLine: prefix + i + 1, text: added[i] });
  }
  const suffixStartOld = oldLines.length - suffix;
  const suffixStartNew = newLines.length - suffix;
  for (let i = 0; i < ctxEndCount; i++) {
    rows.push({
      kind: 'ctx',
      oldLine: suffixStartOld + i + 1,
      newLine: suffixStartNew + i + 1,
      text: oldLines[suffixStartOld + i]
    });
  }

  const truncated = rows.length > maxRows;
  return {
    rows: truncated ? rows.slice(0, maxRows) : rows,
    linesAdded: added.length,
    linesRemoved: removed.length,
    truncated
  };
}

function buildCompactDiff(oldText, newText, maxLines = 40) {
  const oldLines = String(oldText || '').split(/\r?\n/);
  const newLines = String(newText || '').split(/\r?\n/);

  let prefix = 0;
  while (prefix < oldLines.length && prefix < newLines.length && oldLines[prefix] === newLines[prefix]) {
    prefix++;
  }
  let suffix = 0;
  while (
    suffix < oldLines.length - prefix &&
    suffix < newLines.length - prefix &&
    oldLines[oldLines.length - 1 - suffix] === newLines[newLines.length - 1 - suffix]
  ) {
    suffix++;
  }

  const out = [];
  const ctxStart = Math.max(0, prefix - 2);
  for (let i = ctxStart; i < prefix; i++) out.push(`  ${oldLines[i]}`);

  const removed = oldLines.slice(prefix, oldLines.length - suffix);
  const added = newLines.slice(prefix, newLines.length - suffix);
  for (const l of removed) out.push(`- ${l}`);
  for (const l of added) out.push(`+ ${l}`);

  const ctxEnd = Math.min(oldLines.length, oldLines.length - suffix + 2);
  for (let i = oldLines.length - suffix; i < ctxEnd; i++) out.push(`  ${oldLines[i]}`);

  if (out.length > maxLines) {
    return `${out.slice(0, maxLines).join('\n')}\n... (${out.length - maxLines} more diff lines)`;
  }
  return out.join('\n');
}

/**
 * Expand compact `move_matching` rules locally into individual previewed `move` operations
 * (ExplorerAI PlanExpander pattern).
 */
function expandMoveMatching(rule, workspaceRoot, { claimedSources = new Set(), plannedFolders = new Set(), protectedRoots = null } = {}) {
  const srcNorm = normalizeWorkspacePath(rule.target || '.', workspaceRoot, { allowRoot: true, protectedRoots });
  if (!srcNorm.path) return { error: srcNorm.error, operations: [], skippedCollisions: 0 };

  const dstNorm = normalizeWorkspacePath(rule.destination, workspaceRoot, { allowRoot: true, protectedRoots });
  if (!dstNorm.path) return { error: dstNorm.error, operations: [], skippedCollisions: 0 };

  if (!fs.existsSync(srcNorm.path) || !fs.statSync(srcNorm.path).isDirectory()) {
    return { error: `Source folder does not exist: ${srcNorm.relativePath}`, operations: [], skippedCollisions: 0 };
  }

  const exts = Array.isArray(rule.extensions)
    ? rule.extensions.map((e) => String(e || '').trim().toLowerCase()).filter(Boolean)
    : [];
  const matchAllExt = exts.length === 0 || exts.includes('*');
  const normalizedExts = new Set(exts.map((e) => (e.startsWith('.') ? e : `.${e}`)));
  const nameRegex = rule.name_pattern ? wildcardToRegex(rule.name_pattern) : null;
  const olderThanDays = Number(rule.older_than_days) > 0 ? Number(rule.older_than_days) : null;
  const cutoffMs = olderThanDays ? Date.now() - olderThanDays * 86_400_000 : null;

  let entries;
  try {
    entries = fs.readdirSync(srcNorm.path, { withFileTypes: true });
  } catch (err) {
    return { error: err.message, operations: [], skippedCollisions: 0 };
  }

  const operations = [];
  let skippedCollisions = 0;

  if (!fs.existsSync(dstNorm.path) && !plannedFolders.has(dstNorm.path.toLowerCase())) {
    plannedFolders.add(dstNorm.path.toLowerCase());
    operations.push({
      op: 'create_folder',
      target: dstNorm.relativePath
    });
  }

  for (const ent of entries) {
    if (!ent.isFile() || ent.isSymbolicLink()) continue;
    const srcFile = path.join(srcNorm.path, ent.name);
    const srcKey = srcFile.toLowerCase();
    if (claimedSources.has(srcKey)) continue;

    const ext = path.extname(ent.name).toLowerCase();
    if (!matchAllExt && !normalizedExts.has(ext)) continue;
    if (nameRegex && !nameRegex.test(ent.name)) continue;

    if (cutoffMs !== null) {
      try {
        if (fs.statSync(srcFile).mtimeMs > cutoffMs) continue;
      } catch (_) {
        continue;
      }
    }

    const dstFile = path.join(dstNorm.path, ent.name);
    if (dstFile.toLowerCase() === srcKey) continue;
    if (fs.existsSync(dstFile)) {
      skippedCollisions++;
      continue;
    }

    claimedSources.add(srcKey);
    operations.push({
      op: 'move',
      target: path.relative(path.resolve(workspaceRoot), srcFile).replace(/\\/g, '/'),
      destination: path.relative(path.resolve(workspaceRoot), dstFile).replace(/\\/g, '/')
    });
  }

  return { error: null, operations, skippedCollisions };
}

/**
 * Virtual filesystem overlay that simulates a sequence of proposed operations in order
 * before anything touches disk.
 */
class VirtualFsOverlay {
  constructor() {
    this.entries = new Map(); // lowerPath -> { kind: 'file'|'dir'|'missing', content?: string }
  }

  _key(absPath) {
    const clean = path.resolve(absPath);
    return process.platform === 'win32' ? clean.toLowerCase() : clean;
  }

  getKind(absPath) {
    const k = this._key(absPath);
    if (this.entries.has(k)) return this.entries.get(k).kind;
    try {
      const st = fs.lstatSync(absPath);
      return st.isDirectory() ? 'dir' : 'file';
    } catch (_) {
      return 'missing';
    }
  }

  getFileContent(absPath) {
    const k = this._key(absPath);
    if (this.entries.has(k)) {
      const e = this.entries.get(k);
      return e.kind === 'file' ? e.content : null;
    }
    try {
      return fs.readFileSync(absPath, 'utf8');
    } catch (_) {
      return null;
    }
  }

  setDir(absPath) {
    this.entries.set(this._key(absPath), { kind: 'dir' });
  }

  setFile(absPath, content) {
    this.entries.set(this._key(absPath), { kind: 'file', content });
  }

  setMissing(absPath) {
    this.entries.set(this._key(absPath), { kind: 'missing' });
  }
}

const OP_ALIASES = {
  create_folder: 'create_folder',
  mkdir: 'create_folder',
  make_dir: 'create_folder',
  create_directory: 'create_folder',
  write_text_file: 'write_text_file',
  write_file: 'write_text_file',
  create_file: 'write_text_file',
  create_text_file: 'write_text_file',
  save_file: 'write_text_file',
  patch_text_file: 'patch_text_file',
  patch_file: 'patch_text_file',
  edit_file: 'patch_text_file',
  edit_text_file: 'patch_text_file',
  replace_in_file: 'patch_text_file',
  rename: 'rename',
  rename_file: 'rename',
  move: 'move',
  move_file: 'move',
  move_matching: 'move_matching',
  delete_file: 'delete_file',
  remove_file: 'delete_file',
  delete: 'delete_file',
  rm: 'delete_file',
  export_docx: 'export_docx',
  write_docx: 'export_docx',
  create_docx: 'export_docx'
};

function normalizeRawOperation(rawOp) {
  const rawType = String(rawOp.op || rawOp.type || rawOp.action || rawOp.operation || '').trim().toLowerCase();
  const op = OP_ALIASES[rawType] || rawType;
  const target = rawOp.target ?? rawOp.path ?? rawOp.file ?? rawOp.file_path ?? rawOp.filepath ?? rawOp.filename;
  const destination = rawOp.destination ?? rawOp.dest ?? rawOp.to ?? rawOp.new_path ?? rawOp.newPath;
  const newName = rawOp.new_name ?? rawOp.newName ?? rawOp.rename_to;
  const content = rawOp.content ?? rawOp.text ?? rawOp.contents ?? rawOp.code ?? rawOp.markdown;
  const title = rawOp.title ?? rawOp.heading ?? '';
  const find = rawOp.find ?? rawOp.old_text ?? rawOp.oldText ?? rawOp.search;
  const replace = rawOp.replace ?? rawOp.new_text ?? rawOp.newText;

  return {
    ...rawOp,
    op,
    target,
    destination,
    new_name: newName,
    content,
    title,
    find,
    replace
  };
}

/**
 * Expand, simulate, and validate a proposed plan against the real workspace.
 */
function validatePlan({ summary = 'Workspace changes', operations = [] }, workspaceRoot, { protectedRoots = null } = {}) {
  const cleanSummary = String(summary || 'Workspace changes').trim();
  const errors = [];
  const resolvedOps = [];

  if (!Array.isArray(operations) || operations.length === 0) {
    return {
      valid: false,
      summary: cleanSummary,
      workspaceRoot: path.resolve(workspaceRoot || '.'),
      operations: [],
      errors: [{ index: -1, message: 'Plan contains no operations.' }],
      isDestructive: false,
      skippedCollisions: 0
    };
  }

  // Pass 1: normalize field aliases and expand any move_matching rules locally
  const expanded = [];
  const claimedSources = new Set();
  const plannedFolders = new Set();
  let skippedCollisions = 0;

  for (let i = 0; i < operations.length; i++) {
    const rawOp = operations[i];
    if (!rawOp || typeof rawOp !== 'object') {
      errors.push({ index: i, message: 'Operation must be an object.' });
      continue;
    }
    const normOp = normalizeRawOperation(rawOp);
    const opName = normOp.op;
    if (opName === 'move_matching') {
      const exp = expandMoveMatching(normOp, workspaceRoot, { claimedSources, plannedFolders, protectedRoots });
      if (exp.error) {
        errors.push({ index: i, message: `move_matching: ${exp.error}` });
      } else {
        skippedCollisions += exp.skippedCollisions;
        expanded.push(...exp.operations);
      }
    } else {
      expanded.push(normOp);
    }
  }

  if (errors.length > 0) {
    return {
      valid: false,
      summary: cleanSummary,
      workspaceRoot: path.resolve(workspaceRoot),
      operations: [],
      errors,
      isDestructive: false,
      skippedCollisions
    };
  }

  if (expanded.length === 0) {
    return {
      valid: false,
      summary: cleanSummary,
      workspaceRoot: path.resolve(workspaceRoot),
      operations: [],
      errors: [{ index: -1, message: skippedCollisions > 0 ? `No files queued (${skippedCollisions} destination collisions skipped).` : 'No matching files found.' }],
      isDestructive: false,
      skippedCollisions
    };
  }

  if (expanded.length > MAX_OPERATIONS) {
    return {
      valid: false,
      summary: cleanSummary,
      workspaceRoot: path.resolve(workspaceRoot),
      operations: [],
      errors: [{ index: -1, message: `Plan has ${expanded.length} operations; max allowed is ${MAX_OPERATIONS}.` }],
      isDestructive: false,
      skippedCollisions
    };
  }

  // Pass 2: simulate sequentially
  const sim = new VirtualFsOverlay();
  let isDestructive = false;

  for (let i = 0; i < expanded.length; i++) {
    const step = expanded[i];
    const op = step.op;

    const targetNorm = normalizeWorkspacePath(step.target, workspaceRoot, { allowRoot: false, protectedRoots });
    if (!targetNorm.path) {
      errors.push({ index: i, message: `target: ${targetNorm.error}` });
      continue;
    }

    if (op === 'create_folder') {
      const kind = sim.getKind(targetNorm.path);
      if (kind === 'file') {
        errors.push({ index: i, message: `A file already exists at ${targetNorm.relativePath}.` });
        continue;
      }
      if (kind === 'dir') {
        resolvedOps.push({
          index: i,
          op,
          target: targetNorm.path,
          relativeTarget: targetNorm.relativePath,
          skipped: true,
          destructive: false,
          label: `MKDIR ${targetNorm.relativePath} (already exists)`
        });
        continue;
      }
      sim.setDir(targetNorm.path);
      resolvedOps.push({
        index: i,
        op,
        target: targetNorm.path,
        relativeTarget: targetNorm.relativePath,
        skipped: false,
        destructive: false,
        label: `MKDIR ${targetNorm.relativePath}`
      });
      continue;
    }

    if (op === 'write_text_file') {
      const rawContent = typeof step.content === 'string' ? step.content : null;
      if (rawContent === null) {
        errors.push({ index: i, message: 'write_text_file requires a string content.' });
        continue;
      }
      const kindBefore = sim.getKind(targetNorm.path);
      const content = kindBefore === 'file'
        ? matchFileStyle(rawContent, sim.getFileContent(targetNorm.path) || '')
        : rawContent;
      const byteLen = Buffer.byteLength(content, 'utf8');
      if (byteLen > MAX_WRITE_BYTES) {
        errors.push({ index: i, message: `write_text_file exceeds ${MAX_WRITE_BYTES} bytes (${byteLen}).` });
        continue;
      }
      const kind = sim.getKind(targetNorm.path);
      if (kind === 'dir') {
        errors.push({ index: i, message: `Cannot overwrite directory with file: ${targetNorm.relativePath}.` });
        continue;
      }
      const existed = kind === 'file';
      const oldContent = existed ? (sim.getFileContent(targetNorm.path) || '') : '';
      const diffStats = countLineDiff(oldContent, content);
      if (existed) isDestructive = true;
      sim.setFile(targetNorm.path, content);
      resolvedOps.push({
        index: i,
        op,
        target: targetNorm.path,
        relativeTarget: targetNorm.relativePath,
        content,
        existed,
        baseHash: existed ? fingerprintText(oldContent) : null,
        destructive: existed,
        linesAdded: diffStats.added,
        linesRemoved: diffStats.removed,
        diffPreview: existed
          ? buildCompactDiff(oldContent, content)
          : content.split(/\r?\n/).slice(0, 25).map((l) => `+ ${l}`).join('\n'),
        label: existed ? `OVERWRITE ${targetNorm.relativePath} (${byteLen} B)` : `CREATE ${targetNorm.relativePath} (${byteLen} B)`
      });
      continue;
    }

    if (op === 'export_docx') {
      const content = typeof step.content === 'string' ? step.content : null;
      if (content === null || !content.trim()) {
        errors.push({ index: i, message: 'export_docx requires non-empty markdown/text content.' });
        continue;
      }
      if (!/\.docx$/i.test(targetNorm.relativePath)) {
        errors.push({ index: i, message: `export_docx target must end with .docx (${targetNorm.relativePath}).` });
        continue;
      }
      const kind = sim.getKind(targetNorm.path);
      if (kind === 'dir') {
        errors.push({ index: i, message: `Cannot overwrite directory with file: ${targetNorm.relativePath}.` });
        continue;
      }
      const docxBuf = buildDocxBufferFromText(content, { title: String(step.title || '') });
      const existed = kind === 'file';
      if (existed) isDestructive = true;
      sim.setFile(targetNorm.path, '[DOCX binary]');
      resolvedOps.push({
        index: i,
        op,
        target: targetNorm.path,
        relativeTarget: targetNorm.relativePath,
        binaryContent: docxBuf,
        existed,
        destructive: existed,
        diffPreview: content.split(/\r?\n/).slice(0, 25).map((l) => `+ ${l}`).join('\n'),
        label: existed ? `OVERWRITE DOCX ${targetNorm.relativePath} (${docxBuf.length} B)` : `EXPORT DOCX ${targetNorm.relativePath} (${docxBuf.length} B)`
      });
      continue;
    }

    if (op === 'patch_text_file') {
      const findStr = typeof step.find === 'string' ? step.find : '';
      const replaceStr = typeof step.replace === 'string' ? step.replace : '';
      if (!findStr) {
        errors.push({ index: i, message: 'patch_text_file requires non-empty "find" text.' });
        continue;
      }
      if (sim.getKind(targetNorm.path) !== 'file') {
        errors.push({ index: i, message: `File does not exist: ${targetNorm.relativePath}.` });
        continue;
      }
      const curContent = sim.getFileContent(targetNorm.path);
      if (curContent === null) {
        errors.push({ index: i, message: `Could not read ${targetNorm.relativePath}.` });
        continue;
      }
      if (curContent.includes('\u0000')) {
        errors.push({ index: i, message: `${targetNorm.relativePath} is not plain UTF-8 text (binary or UTF-16), so it cannot be patched safely.` });
        continue;
      }
      // The file uses Windows line breaks but the snippet was written with \n: match and write it the file's way
      const crlfFile = usesOnlyCrlf(curContent);
      const findUse = crlfFile && !curContent.includes(findStr) ? toCrlf(findStr) : findStr;
      const replaceUse = crlfFile ? toCrlf(replaceStr) : replaceStr;
      const firstIdx = curContent.indexOf(findUse);
      if (firstIdx === -1) {
        errors.push({ index: i, message: `Target snippet not found in ${targetNorm.relativePath}.` });
        continue;
      }
      if (curContent.indexOf(findUse, firstIdx + 1) !== -1) {
        errors.push({ index: i, message: `Target snippet matches multiple locations in ${targetNorm.relativePath}; include more surrounding context.` });
        continue;
      }
      const nextContent = curContent.slice(0, firstIdx) + replaceUse + curContent.slice(firstIdx + findUse.length);
      if (Buffer.byteLength(nextContent, 'utf8') > MAX_WRITE_BYTES) {
        errors.push({ index: i, message: `Patched file exceeds ${MAX_WRITE_BYTES} bytes.` });
        continue;
      }
      isDestructive = true;
      const diffStats = countLineDiff(curContent, nextContent);
      sim.setFile(targetNorm.path, nextContent);
      resolvedOps.push({
        index: i,
        op,
        target: targetNorm.path,
        relativeTarget: targetNorm.relativePath,
        find: findStr,
        replace: replaceStr,
        content: nextContent,
        existed: true,
        baseHash: fingerprintText(curContent),
        destructive: true,
        linesAdded: diffStats.added,
        linesRemoved: diffStats.removed,
        diffPreview: buildCompactDiff(curContent, nextContent),
        label: `PATCH ${targetNorm.relativePath}`
      });
      continue;
    }

    if (op === 'move' || op === 'copy') {
      const srcKind = sim.getKind(targetNorm.path);
      if (srcKind === 'missing') {
        errors.push({ index: i, message: `Source does not exist: ${targetNorm.relativePath}.` });
        continue;
      }
      const dstNorm = normalizeWorkspacePath(step.destination, workspaceRoot, { allowRoot: false, protectedRoots });
      if (!dstNorm.path) {
        errors.push({ index: i, message: `destination: ${dstNorm.error}` });
        continue;
      }
      let finalDst = dstNorm.path;
      let finalRelDst = dstNorm.relativePath;
      if (sim.getKind(dstNorm.path) === 'dir') {
        finalDst = path.join(dstNorm.path, path.basename(targetNorm.path));
        finalRelDst = path.relative(path.resolve(workspaceRoot), finalDst).replace(/\\/g, '/');
      }
      if (sim.getKind(finalDst) !== 'missing') {
        errors.push({ index: i, message: `Destination already exists (overwrites are refused): ${finalRelDst}.` });
        continue;
      }
      if (srcKind === 'file') {
        sim.setFile(finalDst, sim.getFileContent(targetNorm.path));
      } else {
        sim.setDir(finalDst);
      }
      if (op === 'move') sim.setMissing(targetNorm.path);
      resolvedOps.push({
        index: i,
        op,
        target: targetNorm.path,
        relativeTarget: targetNorm.relativePath,
        destination: finalDst,
        relativeDestination: finalRelDst,
        isDirectory: srcKind === 'dir',
        destructive: false,
        label: `${op.toUpperCase()} ${targetNorm.relativePath} -> ${finalRelDst}`
      });
      continue;
    }

    if (op === 'rename') {
      const srcKind = sim.getKind(targetNorm.path);
      if (srcKind === 'missing') {
        errors.push({ index: i, message: `Target does not exist: ${targetNorm.relativePath}.` });
        continue;
      }
      const newName = String(step.new_name || '').trim();
      if (!newName || /[\\/]/.test(newName) || newName === '.' || newName === '..') {
        errors.push({ index: i, message: `Invalid new_name: "${newName}".` });
        continue;
      }
      const dstPath = path.join(path.dirname(targetNorm.path), newName);
      const dstNorm = normalizeWorkspacePath(dstPath, workspaceRoot, { allowRoot: false, protectedRoots });
      if (!dstNorm.path) {
        errors.push({ index: i, message: `rename destination: ${dstNorm.error}` });
        continue;
      }
      if (sim.getKind(dstNorm.path) !== 'missing') {
        errors.push({ index: i, message: `Rename destination already exists: ${dstNorm.relativePath}.` });
        continue;
      }
      if (srcKind === 'file') sim.setFile(dstNorm.path, sim.getFileContent(targetNorm.path));
      else sim.setDir(dstNorm.path);
      sim.setMissing(targetNorm.path);
      resolvedOps.push({
        index: i,
        op,
        target: targetNorm.path,
        relativeTarget: targetNorm.relativePath,
        destination: dstNorm.path,
        relativeDestination: dstNorm.relativePath,
        isDirectory: srcKind === 'dir',
        destructive: false,
        label: `RENAME ${targetNorm.relativePath} -> ${newName}`
      });
      continue;
    }

    if (op === 'delete_file') {
      const kind = sim.getKind(targetNorm.path);
      if (kind === 'missing') {
        errors.push({ index: i, message: `File does not exist: ${targetNorm.relativePath}.` });
        continue;
      }
      if (kind === 'dir') {
        errors.push({ index: i, message: `delete_file only supports files, not folders (${targetNorm.relativePath}).` });
        continue;
      }
      isDestructive = true;
      const oldContent = sim.getFileContent(targetNorm.path);
      const removedLines = typeof oldContent === 'string' && !oldContent.includes('\u0000')
        ? splitDiffLines(oldContent).length
        : 0;
      sim.setMissing(targetNorm.path);
      resolvedOps.push({
        index: i,
        op,
        target: targetNorm.path,
        relativeTarget: targetNorm.relativePath,
        destructive: true,
        linesAdded: 0,
        linesRemoved: removedLines,
        label: `DELETE (backed up) ${targetNorm.relativePath}`
      });
      continue;
    }

    errors.push({ index: i, message: `Unknown operation "${op}".` });
  }

  const totalLinesAdded = resolvedOps.reduce((sum, op) => sum + (Number(op.linesAdded) || 0), 0);
  const totalLinesRemoved = resolvedOps.reduce((sum, op) => sum + (Number(op.linesRemoved) || 0), 0);

  return {
    valid: errors.length === 0 && resolvedOps.length > 0,
    summary: cleanSummary,
    workspaceRoot: path.resolve(workspaceRoot),
    operations: resolvedOps,
    errors,
    isDestructive,
    skippedCollisions,
    totalLinesAdded,
    totalLinesRemoved
  };
}

class JournalStore {
  constructor(directory) {
    this.directory = directory;
    fs.mkdirSync(directory, { recursive: true });
  }

  backupDirFor(txId) {
    return path.join(this.directory, `${txId}.backup`);
  }

  save(tx) {
    fs.mkdirSync(this.directory, { recursive: true });
    const file = path.join(this.directory, `${tx.id}.json`);
    const tmp = `${file}.tmp`;
    fs.writeFileSync(tmp, JSON.stringify(tx, null, 2), 'utf8');
    fs.renameSync(tmp, file);
  }

  load(txId) {
    if (!/^tx_[a-zA-Z0-9_-]+$/.test(String(txId || ''))) return null;
    const file = path.join(this.directory, `${txId}.json`);
    if (!fs.existsSync(file)) return null;
    try {
      return JSON.parse(fs.readFileSync(file, 'utf8'));
    } catch (_) {
      return null;
    }
  }

  loadRecent(max = 15) {
    if (!fs.existsSync(this.directory)) return [];
    const files = fs.readdirSync(this.directory)
      .filter((f) => f.startsWith('tx_') && f.endsWith('.json'))
      .sort()
      .reverse()
      .slice(0, max);

    const out = [];
    for (const f of files) {
      try {
        const tx = JSON.parse(fs.readFileSync(path.join(this.directory, f), 'utf8'));
        if (tx && tx.id) out.push(tx);
      } catch (_) {}
    }
    return out;
  }
}

class PlanExecutor {
  constructor(journalStore, { trashItem = null } = {}) {
    this.journal = journalStore;
    this.trashItem = trashItem;
  }

  _backupFile(txId, stepIndex, srcPath) {
    const dir = this.journal.backupDirFor(txId);
    fs.mkdirSync(dir, { recursive: true });
    const backupName = `step_${String(stepIndex).padStart(4, '0')}_${path.basename(srcPath)}`;
    const backupPath = path.join(dir, backupName);
    fs.copyFileSync(srcPath, backupPath);
    return backupPath;
  }

  async execute(validatedPlan) {
    if (!validatedPlan || !validatedPlan.valid) {
      throw new Error('Cannot execute an invalid plan.');
    }

    const tx = {
      id: makeTxId(),
      createdAt: Date.now(),
      workspaceRoot: validatedPlan.workspaceRoot,
      summary: validatedPlan.summary,
      undone: false,
      totalLinesAdded: 0,
      totalLinesRemoved: 0,
      steps: validatedPlan.operations.map((op, idx) => ({
        index: idx,
        op: op.op,
        target: op.target,
        relativeTarget: op.relativeTarget,
        destination: op.destination || null,
        relativeDestination: op.relativeDestination || null,
        isDirectory: Boolean(op.isDirectory),
        linesAdded: Math.max(0, Number(op.linesAdded) || 0),
        linesRemoved: Math.max(0, Number(op.linesRemoved) || 0),
        status: 'pending',
        message: null,
        backupPath: null,
        createdNewFile: false,
        resultSize: null,
        resultMtimeMs: null
      }))
    };

    this.journal.save(tx);
    let succeeded = true;

    for (let i = 0; i < validatedPlan.operations.length; i++) {
      const spec = validatedPlan.operations[i];
      const rec = tx.steps[i];

      try {
        if (spec.op === 'create_folder') {
          if (spec.skipped || fs.existsSync(spec.target)) {
            rec.status = 'skipped';
            rec.message = 'Folder already existed';
          } else {
            fs.mkdirSync(spec.target, { recursive: true });
            rec.status = 'done';
          }
        } else if (spec.op === 'write_text_file' || spec.op === 'patch_text_file' || spec.op === 'export_docx') {
          // The plan was made from the file as it was then: if it changed while waiting for approval
          // (edited by hand, or by another tool), writing now would silently throw those changes away
          if (spec.op !== 'export_docx' && spec.baseHash !== undefined) {
            const nowExists = fs.existsSync(spec.target);
            const nowHash = nowExists ? fingerprintText(fs.readFileSync(spec.target, 'utf8')) : null;
            if (nowHash !== spec.baseHash) {
              throw new Error(`${spec.relativeTarget} changed after this plan was made, so it was left alone. Ask again for a fresh plan.`);
            }
          }
          fs.mkdirSync(path.dirname(spec.target), { recursive: true });
          const existed = fs.existsSync(spec.target);
          if (existed) {
            rec.backupPath = this._backupFile(tx.id, i, spec.target);
            rec.createdNewFile = false;
          } else {
            rec.createdNewFile = true;
          }
          const tmp = `${spec.target}.aihub.tmp`;
          if (spec.op === 'export_docx') {
            fs.writeFileSync(tmp, spec.binaryContent);
          } else {
            fs.writeFileSync(tmp, spec.content, 'utf8');
          }
          fs.renameSync(tmp, spec.target);
          const st = fs.statSync(spec.target);
          rec.resultSize = st.size;
          rec.resultMtimeMs = Math.floor(st.mtimeMs);
          rec.status = 'done';
        } else if (spec.op === 'move' || spec.op === 'rename') {
          fs.mkdirSync(path.dirname(spec.destination), { recursive: true });
          try {
            fs.renameSync(spec.target, spec.destination);
          } catch (err) {
            if (err && err.code === 'EXDEV') {
              fs.cpSync(spec.target, spec.destination, { recursive: true });
              fs.rmSync(spec.target, { recursive: true, force: true });
            } else {
              throw err;
            }
          }
          rec.status = 'done';
        } else if (spec.op === 'copy') {
          fs.mkdirSync(path.dirname(spec.destination), { recursive: true });
          fs.cpSync(spec.target, spec.destination, { recursive: true });
          rec.status = 'done';
        } else if (spec.op === 'delete_file') {
          rec.backupPath = this._backupFile(tx.id, i, spec.target);
          if (typeof this.trashItem === 'function') {
            try {
              await this.trashItem(spec.target);
            } catch (_) {
              fs.unlinkSync(spec.target);
            }
          } else {
            fs.unlinkSync(spec.target);
          }
          rec.status = 'done';
        }
      } catch (err) {
        rec.status = 'failed';
        rec.message = err.message;
        succeeded = false;
        this.journal.save(tx);
        break;
      }

      this.journal.save(tx);
    }

    tx.totalLinesAdded = tx.steps
      .filter((s) => s.status === 'done')
      .reduce((sum, s) => sum + (Number(s.linesAdded) || 0), 0);
    tx.totalLinesRemoved = tx.steps
      .filter((s) => s.status === 'done')
      .reduce((sum, s) => sum + (Number(s.linesRemoved) || 0), 0);
    this.journal.save(tx);

    return { succeeded, transaction: tx };
  }

  undo(txId) {
    const tx = this.journal.load(txId);
    if (!tx) return { ok: false, error: 'Transaction not found.' };
    if (tx.undone) return { ok: false, error: 'Transaction was already undone.' };

    const warnings = [];
    let undoneSteps = 0;

    for (let i = tx.steps.length - 1; i >= 0; i--) {
      const step = tx.steps[i];
      if (step.status !== 'done') continue;

      try {
        if (step.op === 'create_folder') {
          if (fs.existsSync(step.target)) {
            const items = fs.readdirSync(step.target);
            if (items.length === 0) {
              fs.rmdirSync(step.target);
              step.status = 'undone';
              undoneSteps++;
            } else {
              step.status = 'undo_skipped';
              warnings.push(`Kept non-empty folder ${step.relativeTarget}`);
            }
          }
        } else if (step.op === 'write_text_file' || step.op === 'patch_text_file' || step.op === 'export_docx') {
          if (fs.existsSync(step.target) && step.resultSize != null) {
            const st = fs.statSync(step.target);
            if (st.size !== step.resultSize || Math.abs(Math.floor(st.mtimeMs) - step.resultMtimeMs) > 2000) {
              step.status = 'undo_skipped';
              warnings.push(`Skipped ${step.relativeTarget} (modified after apply)`);
              continue;
            }
          }
          if (step.createdNewFile) {
            if (fs.existsSync(step.target)) fs.unlinkSync(step.target);
          } else if (step.backupPath && fs.existsSync(step.backupPath)) {
            fs.copyFileSync(step.backupPath, step.target);
          }
          step.status = 'undone';
          undoneSteps++;
        } else if (step.op === 'move' || step.op === 'rename') {
          if (fs.existsSync(step.destination) && !fs.existsSync(step.target)) {
            fs.mkdirSync(path.dirname(step.target), { recursive: true });
            fs.renameSync(step.destination, step.target);
            step.status = 'undone';
            undoneSteps++;
          } else {
            step.status = 'undo_skipped';
            warnings.push(`Could not restore ${step.relativeTarget}`);
          }
        } else if (step.op === 'copy') {
          if (fs.existsSync(step.destination)) {
            fs.rmSync(step.destination, { recursive: true, force: true });
            step.status = 'undone';
            undoneSteps++;
          }
        } else if (step.op === 'delete_file') {
          if (step.backupPath && fs.existsSync(step.backupPath) && !fs.existsSync(step.target)) {
            fs.mkdirSync(path.dirname(step.target), { recursive: true });
            fs.copyFileSync(step.backupPath, step.target);
            step.status = 'undone';
            undoneSteps++;
          } else {
            step.status = 'undo_skipped';
            warnings.push(`Could not restore deleted file ${step.relativeTarget}`);
          }
        }
      } catch (err) {
        step.status = 'undo_failed';
        step.message = err.message;
        warnings.push(`${step.relativeTarget}: ${err.message}`);
      }
    }

    tx.undone = true;
    tx.undoneAt = Date.now();
    this.journal.save(tx);
    return { ok: true, transaction: tx, undoneSteps, warnings };
  }
}

module.exports = {
  MAX_OPERATIONS,
  MAX_WRITE_BYTES,
  countLineDiff,
  buildUnifiedDiffRows,
  buildCompactDiff,
  expandMoveMatching,
  validatePlan,
  JournalStore,
  PlanExecutor
};
