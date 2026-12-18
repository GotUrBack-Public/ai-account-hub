// @ts-check
'use strict';

const fs = require('fs');

/**
 * Read a JSON save file without ever losing it.
 *
 * - Missing file: { data: null }.
 * - Damaged file: it is renamed to "<name>.corrupt-<time>" so nothing is overwritten, and the
 *   last half-written save ("<name>.tmp"), if it is readable, is used instead.
 *
 * @param {string} filePath
 * @returns {{ data: any, recoveredFromTmp?: boolean, backupPath?: string | null }}
 */
function readJsonFileSafely(filePath) {
  if (!fs.existsSync(filePath)) {
    const fromTmp = tryParse(`${filePath}.tmp`);
    return fromTmp.ok ? { data: fromTmp.data, recoveredFromTmp: true } : { data: null };
  }
  const main = tryParse(filePath);
  if (main.ok) return { data: main.data };

  let backupPath = null;
  try {
    backupPath = `${filePath}.corrupt-${Date.now()}`;
    fs.renameSync(filePath, backupPath);
    console.error(`[safe-json] ${filePath} could not be read and was kept as ${backupPath}`);
  } catch (err) {
    backupPath = null;
    console.error(`[safe-json] ${filePath} could not be read or kept:`, err && err.message);
  }
  const fromTmp = tryParse(`${filePath}.tmp`);
  if (fromTmp.ok) return { data: fromTmp.data, recoveredFromTmp: true, backupPath };
  return { data: null, backupPath };
}

/**
 * Move a save file that loaded but could not be used out of the way before a fresh one is written.
 * @param {string} filePath
 */
function keepDamagedFile(filePath) {
  try {
    if (!fs.existsSync(filePath)) return null;
    const backupPath = `${filePath}.corrupt-${Date.now()}`;
    fs.renameSync(filePath, backupPath);
    console.error(`[safe-json] ${filePath} could not be used and was kept as ${backupPath}`);
    return backupPath;
  } catch (_) {
    return null;
  }
}

/** @param {string} p */
function tryParse(p) {
  try {
    if (!fs.existsSync(p)) return { ok: false, data: null };
    const text = fs.readFileSync(p, 'utf8');
    const data = JSON.parse(text);
    if (!data || typeof data !== 'object') return { ok: false, data: null };
    return { ok: true, data };
  } catch (_) {
    return { ok: false, data: null };
  }
}

module.exports = { readJsonFileSafely, keepDamagedFile };
