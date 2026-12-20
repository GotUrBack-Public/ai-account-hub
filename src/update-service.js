'use strict';

const { execFile } = require('node:child_process');
const { promisify } = require('node:util');

const execFileAsync = promisify(execFile);
const MAX_GIT_OUTPUT_BYTES = 1024 * 1024;
const GIT_TIMEOUT_MS = 60_000;

async function runGit(repoPath, args) {
  const result = await execFileAsync('git', ['-C', repoPath, ...args], {
    encoding: 'utf8',
    timeout: GIT_TIMEOUT_MS,
    maxBuffer: MAX_GIT_OUTPUT_BYTES,
    windowsHide: true
  });
  return String(result.stdout || '').trim();
}

async function getMainTrackingInfo(appPath) {
  const repoPath = await runGit(appPath, ['rev-parse', '--show-toplevel']);
  const branch = await runGit(repoPath, ['branch', '--show-current']);
  if (branch !== 'main') {
    return { ok: false, error: `Source updates are only available on the main branch (currently on "${branch || 'detached HEAD'}").` };
  }
  const remote = await runGit(repoPath, ['config', '--get', 'branch.main.remote']);
  const mergeRef = await runGit(repoPath, ['config', '--get', 'branch.main.merge']);
  if (!remote || remote === '.' || !/^[A-Za-z0-9][A-Za-z0-9._/-]*$/.test(remote) || mergeRef !== 'refs/heads/main') {
    return { ok: false, error: 'The main branch must track a remote main branch before it can update.' };
  }
  return { ok: true, repoPath, remote };
}

async function checkSourceUpdate(appPath) {
  try {
    const tracking = await getMainTrackingInfo(appPath);
    if (!tracking.ok) return tracking;
    await runGit(tracking.repoPath, ['fetch', '--no-tags', tracking.remote, 'refs/heads/main']);
    const counts = await runGit(tracking.repoPath, ['rev-list', '--left-right', '--count', 'HEAD...FETCH_HEAD']);
    const [localOnly, remoteOnly] = counts.split(/\s+/).map(Number);
    return {
      ok: true,
      available: Number.isFinite(remoteOnly) && remoteOnly > 0 && localOnly === 0
    };
  } catch (err) {
    const detail = String(err && (err.stderr || err.message) || 'Unknown Git error').trim();
    return { ok: false, error: `Could not check the source checkout: ${detail}` };
  }
}

async function updateSourceCheckout(appPath) {
  try {
    const tracking = await getMainTrackingInfo(appPath);
    if (!tracking.ok) return tracking;

    const status = await runGit(tracking.repoPath, ['status', '--porcelain', '--untracked-files=normal']);
    if (status) {
      return { ok: false, error: 'Commit or stash your local changes before updating from main.' };
    }

    const previousCommit = await runGit(tracking.repoPath, ['rev-parse', 'HEAD']);
    await runGit(tracking.repoPath, ['fetch', '--no-tags', tracking.remote, 'refs/heads/main']);
    await runGit(tracking.repoPath, ['merge', '--ff-only', 'FETCH_HEAD']);
    const currentCommit = await runGit(tracking.repoPath, ['rev-parse', 'HEAD']);

    return {
      ok: true,
      updated: previousCommit !== currentCommit,
      commit: currentCommit.slice(0, 12)
    };
  } catch (err) {
    const detail = String(err && (err.stderr || err.message) || 'Unknown Git error').trim();
    return { ok: false, error: `Could not update the source checkout: ${detail}` };
  }
}

module.exports = { checkSourceUpdate, updateSourceCheckout };
