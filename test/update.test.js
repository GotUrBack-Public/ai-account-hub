'use strict';

const { test } = require('node:test');
const assert = require('node:assert/strict');
const { execFileSync } = require('node:child_process');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { checkSourceUpdate, updateSourceCheckout } = require('../src/update-service');

function git(repoPath, ...args) {
  return execFileSync('git', ['-C', repoPath, ...args], { stdio: 'pipe' }).toString().trim();
}

function initRepo(repoPath) {
  fs.mkdirSync(repoPath, { recursive: true });
  git(repoPath, 'init', '-b', 'main');
  git(repoPath, 'config', 'user.name', 'AI Hub Test');
  git(repoPath, 'config', 'user.email', 'ai-hub-test@example.invalid');
}

test('source updater refuses dirty worktrees and non-main branches, then fast-forwards main', async () => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'aihub-update-'));
  const remotePath = path.join(root, 'remote.git');
  const localPath = path.join(root, 'local');
  const contributorPath = path.join(root, 'contributor');

  try {
    fs.mkdirSync(remotePath, { recursive: true });
    git(remotePath, 'init', '--bare', '-b', 'main');
    initRepo(localPath);
    fs.writeFileSync(path.join(localPath, 'version.txt'), 'one\n');
    git(localPath, 'add', 'version.txt');
    git(localPath, 'commit', '-m', 'Initial commit');
    git(localPath, 'remote', 'add', 'origin', remotePath);
    git(localPath, 'push', '-u', 'origin', 'main');

    git(root, 'clone', remotePath, contributorPath);
    git(contributorPath, 'config', 'user.name', 'AI Hub Test');
    git(contributorPath, 'config', 'user.email', 'ai-hub-test@example.invalid');
    fs.writeFileSync(path.join(contributorPath, 'version.txt'), 'two\n');
    git(contributorPath, 'commit', '-am', 'Update version');
    git(contributorPath, 'push', 'origin', 'main');

    const available = await checkSourceUpdate(localPath);
    assert.deepEqual(available, { ok: true, available: true });

    fs.writeFileSync(path.join(localPath, 'uncommitted.txt'), 'keep me\n');
    const dirty = await updateSourceCheckout(localPath);
    assert.equal(dirty.ok, false);
    assert.match(dirty.error, /Commit or stash/);
    fs.unlinkSync(path.join(localPath, 'uncommitted.txt'));

    const updated = await updateSourceCheckout(localPath);
    assert.deepEqual(updated, {
      ok: true,
      updated: true,
      commit: git(localPath, 'rev-parse', 'HEAD').slice(0, 12)
    });
    assert.equal(fs.readFileSync(path.join(localPath, 'version.txt'), 'utf8').replace(/\r\n/g, '\n'), 'two\n');

    git(localPath, 'switch', '-c', 'feature');
    const featureBranch = await updateSourceCheckout(localPath);
    assert.equal(featureBranch.ok, false);
    assert.match(featureBranch.error, /only available on the main branch/);
  } finally {
    fs.rmSync(root, { recursive: true, force: true });
  }
});
