// Builds the download site into _site/.
// Reads the latest GitHub release (version, date, files, sizes, checksums, notes)
// and writes it into site/index.html. Run: node site/build.mjs
import { readFile, writeFile, mkdir, cp, rm } from 'node:fs/promises';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';

const root = join(dirname(fileURLToPath(import.meta.url)), '..');
const out = join(root, '_site');
const pkg = JSON.parse(await readFile(join(root, 'package.json'), 'utf8'));
const repo = process.env.GITHUB_REPOSITORY || 'hubforge-labs/ai-account-hub';
const repoUrl = `https://github.com/${repo}`;
const docsUrl = `${repoUrl}/blob/main/docs`;


async function fetchLatestRelease() {
  const headers = { Accept: 'application/vnd.github+json', 'User-Agent': 'ai-account-hub-site-build' };
  if (process.env.GITHUB_TOKEN) headers.Authorization = `Bearer ${process.env.GITHUB_TOKEN}`;
  const res = await fetch(`https://api.github.com/repos/${repo}/releases/latest`, { headers });
  if (!res.ok) throw new Error(`GitHub API answered ${res.status} ${res.statusText}`);
  return res.json();
}

async function fetchChecksums(asset) {
  if (!asset) return {};
  try {
    const res = await fetch(asset.browser_download_url);
    if (!res.ok) return {};
    const sums = {};
    for (const line of (await res.text()).split('\n')) {
      const m = line.trim().match(/^([a-f0-9]{64})\s+\*?(.+)$/i);
      if (m) sums[m[2].trim()] = m[1].toLowerCase();
    }
    return sums;
  } catch {
    return {};
  }
}

// Sort the release files into the downloads the site offers.
function classify(assets) {
  const find = (test) => assets.find((a) => test(a.name));
  return {
    winSetup: find((n) => /\.exe$/i.test(n) && /setup/i.test(n)),
    winPortable: find((n) => /\.exe$/i.test(n) && !/setup/i.test(n)),
    linuxAppImage: find((n) => /\.appimage$/i.test(n)),
    linuxTar: find((n) => /\.tar\.gz$/i.test(n)),
    macDmg: find((n) => /\.dmg$/i.test(n)),
    sums: find((n) => /^sha256sums\.txt$/i.test(n)),
  };
}

const escapeHtml = (s) =>
  String(s).replace(/[&<>"']/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' })[c]);

const formatSize = (bytes) => (bytes ? `${(bytes / 1024 / 1024).toFixed(1)} MB` : '');

const formatDate = (iso) =>
  new Date(iso).toLocaleDateString('en-US', { year: 'numeric', month: 'long', day: 'numeric', timeZone: 'UTC' });

function inline(text) {
  // Curly quotes in prose; code spans keep theirs.
  const curly = text.split(/(`[^`]+`)/).map((part, i) => (i % 2 ? part : part.replace(/"([^"]+)"/g, '“$1”').replace(/'/g, '’'))).join('');
  let s = escapeHtml(curly);
  s = s.replace(/`([^`]+)`/g, '<code>$1</code>');
  s = s.replace(/\*\*([^*]+)\*\*/g, '<strong>$1</strong>');
  s = s.replace(/\[([^\]]+)\]\((https?:[^)\s]+)\)/g, '<a href="$2">$1</a>');
  s = s.replace(/\(#(\d+)\)/g, `(<a href="${repoUrl}/pull/$1">#$1</a>)`);
  return s;
}

// Release notes to HTML. Keeps the change sections and drops the
// install, checksum and changelog boilerplate the site already covers.
const SKIP_SECTIONS = /install|setup|checksum|download/i;

function renderNotes(markdown) {
  const html = [];
  let list = null;
  let skipping = false;
  const closeList = () => {
    if (list) html.push(`<ul>${list.join('')}</ul>`);
    list = null;
  };
  for (const raw of (markdown || '').replace(/\r/g, '').split('\n')) {
    const line = raw.trim();
    const heading = line.match(/^#{1,4}\s+(.*)$/);
    if (heading) {
      closeList();
      skipping = SKIP_SECTIONS.test(heading[1]);
      if (!skipping) html.push(`<h3>${inline(heading[1])}</h3>`);
      continue;
    }
    if (skipping || !line || /^\*\*full changelog/i.test(line)) continue;
    const item = line.match(/^[-*]\s+(.*)$/);
    if (item) {
      (list ||= []).push(`<li>${inline(item[1])}</li>`);
      continue;
    }
    closeList();
    html.push(`<p>${inline(line)}</p>`);
  }
  closeList();
  return html.join('\n');
}

function fileRow({ platform, note, asset, fallbackName }) {
  if (!asset && !fallbackName) return '';
  const name = asset ? asset.name : fallbackName;
  const url = asset ? asset.browser_download_url : `${repoUrl}/releases/latest`;
  return `
            <tr>
              <td class="file-platform">${platform}<span>(64-bit)</span></td>
              <td class="file-package"><a href="${url}">${escapeHtml(name)}</a><span>${note}</span></td>
              <td class="file-size">${asset ? formatSize(asset.size) : ''}</td>
              <td class="file-hash">${asset?.sha256 ? `<code>${asset.sha256}</code>` : ''}</td>
            </tr>`;
}

async function main() {
  let release = null;
  try {
    release = await fetchLatestRelease();
  } catch (err) {
    if (process.env.CI) throw err;
    console.warn(`Could not read the latest release (${err.message}). Building with package.json only.`);
  }

  const assets = release?.assets || [];
  const files = classify(assets);
  const sums = await fetchChecksums(files.sums);
  for (const a of assets) {
    const digest = typeof a.digest === 'string' && a.digest.startsWith('sha256:') ? a.digest.slice(7) : null;
    a.sha256 = digest || sums[a.name] || null;
  }

  const version = release ? release.tag_name.replace(/^v/, '') : pkg.version;
  const date = release ? formatDate(release.published_at) : '';
  const latest = `${repoUrl}/releases/latest`;

  const hero = {
    windows: files.winSetup && { url: files.winSetup.browser_download_url, label: 'Download for Windows', meta: `.exe installer, ${formatSize(files.winSetup.size)}` },
    linux: files.linuxAppImage && { url: files.linuxAppImage.browser_download_url, label: 'Download for Linux', meta: `.AppImage, ${formatSize(files.linuxAppImage.size)}` },
    mac: files.macDmg && { url: files.macDmg.browser_download_url, label: 'Download for macOS', meta: `.dmg, ${formatSize(files.macDmg.size)}` },
  };
  const heroDefault = hero.windows || { url: latest, label: 'Download for Windows', meta: '.exe installer' };

  const tokens = {
    version: escapeHtml(version),
    date: escapeHtml(date),
    version_line: date ? `Version ${escapeHtml(version)}, released ${escapeHtml(date)}` : `Version ${escapeHtml(version)}`,
    repo_url: repoUrl,
    docs_url: docsUrl,
    latest_url: latest,
    release_url: release ? release.html_url : latest,
    sums_url: files.sums ? files.sums.browser_download_url : latest,
    hero_url: heroDefault.url,
    hero_label: heroDefault.label,
    hero_meta: heroDefault.meta,
    hero_json: JSON.stringify(hero).replace(/</g, '\\u003c'),
    files_rows: [
      fileRow({ platform: 'Windows', note: 'Recommended', asset: files.winSetup, fallbackName: 'Setup .exe' }),
      fileRow({ platform: 'Windows', note: 'Portable, no installation', asset: files.winPortable }),
      fileRow({ platform: 'Linux', note: 'AppImage', asset: files.linuxAppImage, fallbackName: '.AppImage' }),
      fileRow({ platform: 'Linux', note: 'Archive', asset: files.linuxTar }),
      fileRow({ platform: 'Mac', note: 'Disk image', asset: files.macDmg }),
    ].join(''),
    mac_note: files.macDmg ? '' : ` There is no macOS download yet, but you can <a href="${docsUrl}/ADVANCED-SETUP.md#run-from-the-source-code">run the app from source</a>.`,
    notes_title: release ? escapeHtml(`What’s new in ${version}`) : 'Release notes',
    notes: release ? renderNotes(release.body) : `<p>See the <a href="${latest}">latest release</a>.</p>`,
    year: String(new Date().getUTCFullYear()),
  };

  let html = await readFile(join(root, 'site', 'index.html'), 'utf8');
  html = html.replace(/\{\{(\w+)\}\}/g, (match, key) => {
    if (!(key in tokens)) throw new Error(`Unknown token ${match} in site/index.html`);
    return tokens[key];
  });

  await rm(out, { recursive: true, force: true });
  await mkdir(out, { recursive: true });
  await writeFile(join(out, 'index.html'), html);
  await cp(join(root, 'site', 'styles.css'), join(out, 'styles.css'));
  await cp(join(root, 'site', 'main.js'), join(out, 'main.js'));
  await cp(join(root, 'icon.png'), join(out, 'icon.png'));
  await cp(join(root, 'site', 'images'), join(out, 'images'), { recursive: true });
  await writeFile(
    join(out, 'release.json'),
    JSON.stringify(
      {
        version,
        published_at: release?.published_at || null,
        url: tokens.release_url,
        files: assets.map((a) => ({ name: a.name, size: a.size, sha256: a.sha256, url: a.browser_download_url })),
      },
      null,
      2,
    ),
  );
  await writeFile(join(out, '.nojekyll'), '');
  console.log(`Built _site for version ${version}${release ? '' : ' (no release data)'}.`);
}

await main();
