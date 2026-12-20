'use strict';

/**
 * Regenerate the pictures in docs/images/ and site/images/ from the real app UI.
 *
 * It opens src/ui/index.html with sample accounts and a sample project (nothing is signed in,
 * no AI website is loaded, and your own data folder is not touched), puts the app in each state
 * the guides need, draws the red "click here" box, and saves a PNG.
 *
 * Run: npm run screenshots            (all pictures)
 *      npm run screenshots -- step-3  (only pictures whose name contains "step-3")
 *
 * The download page picture (docs/images/windows-1-download.png) comes from the built site, and the
 * site shows the app pictures from site/images/. After a UI change, run it in this order so that
 * picture shows the new app too:
 *   npm run screenshots && node site/build.mjs && npm run screenshots -- windows-1
 * Without _site/ that picture is skipped.
 *
 * Run it again whenever the UI changes, then check the pictures before committing them.
 */

const fs = require('fs');
const os = require('os');
const path = require('path');
const { app, BrowserWindow, ipcMain } = require('electron');

const ROOT = path.join(__dirname, '..');
const DOCS_IMAGES = path.join(ROOT, 'docs', 'images');
const SITE_IMAGES = path.join(ROOT, 'site', 'images');
const SCALE = 2;

// Everything goes into a throwaway folder, never the user's real data folder
const DATA_DIR = fs.mkdtempSync(path.join(os.tmpdir(), 'ai-hub-screenshots-'));
app.setPath('userData', path.join(DATA_DIR, 'electron'));
app.commandLine.appendSwitch('force-device-scale-factor', String(SCALE));
app.commandLine.appendSwitch('lang', 'en-US');

const { AccountStore } = require('../src/store');
const { ContextEngine } = require('../src/context-engine');
const { AgentController } = require('../src/agent/agent-controller');

/* ---------- Sample data ---------- */

const MIN = 60 * 1000;
let store;
let contextEngine;
let agent;
const ids = {};

function seedAccounts() {
  contextEngine = new ContextEngine(path.join(DATA_DIR, 'context'));
  store = new AccountStore(path.join(DATA_DIR, 'state.json'), contextEngine);

  // A new store starts with an empty "Account 1"; the pictures use four named accounts instead
  const starter = store.getAccounts()[0];
  const signedIn = { claude: true, gpt: true, gemini: true, google: true };
  for (const [key, label] of [['work', 'Work'], ['school', 'School'], ['personal', 'Personal'], ['business', 'Small business']]) {
    const { account } = store.addAccount({ label, activate: false });
    store.updateAccount(account.id, { authStatus: signedIn });
    ids[key] = account.id;
  }
  if (starter) store.removeAccount(starter.id);

  const now = Date.now();
  for (let i = 0; i < 12; i += 1) store.recordMessageSent(ids.work, 'claude', now - (40 - i * 3) * MIN);
  // Rests for about 2h 14m (the countdown rounds up)
  store.markCooldown(ids.personal, 'claude', { until: now + (2 * 60 + 13) * MIN + 40 * 1000, reason: 'Limit reached', now });

  store.setActiveProvider('claude');
  agent = new AgentController({
    dataDir: path.join(DATA_DIR, 'agent'),
    getRoster: () => {
      const snap = store.getSnapshot();
      const out = {};
      for (const [pid, s] of Object.entries(snap.providerSummaries)) {
        out[pid] = { id: pid, name: s.name, readyCount: s.readyCount || 0, restingCount: s.restingCount || 0, signedInCount: s.signedInCount || 0 };
      }
      return out;
    },
    getActiveWebViewLabel: () => 'Claude (Work)'
  });
  for (const pid of ['claude', 'gpt', 'gemini', 'deepseek', 'qwen', 'grok']) store.setActiveAccount(ids.work, pid);
}

const INDEX_HTML = `<!DOCTYPE html>
<html lang="en">
<head>
  <meta charset="utf-8">
  <title>Sweet Crumbs Bakery</title>
  <link rel="stylesheet" href="style.css">
</head>
<body>
  <header>
    <h1>Sweet Crumbs Bakery</h1>
    <p>Fresh bread and cakes, baked every morning.</p>
    <a class="button" href="menu.html">See the menu</a>
  </header>
  <section id="hours">
    <h2>Opening hours</h2>
    <p>Monday to Saturday, 7am to 6pm</p>
  </section>
</body>
</html>`;

const MENU_HTML = `<!DOCTYPE html>
<html lang="en">
<head>
  <meta charset="utf-8">
  <title>Menu - Sweet Crumbs Bakery</title>
  <link rel="stylesheet" href="style.css">
</head>
<body>
  <h1>Our menu</h1>
  <h2>Bread</h2>
  <ul>
    <li>Sourdough loaf - $6</li>
    <li>Whole wheat - $5</li>`;

function artifact(key, filename, content, { partial = false, providerId = 'claude', minutesAgo = 0 } = {}) {
  const lines = content.split('\n');
  return {
    id: `art_${key.replace(/\W/g, '')}`,
    key,
    title: filename,
    filename,
    language: 'html',
    content,
    lineCount: lines.length,
    byteLength: Buffer.byteLength(content, 'utf8'),
    version: 1,
    revision: 3,
    status: partial ? 'interrupted' : 'complete',
    origin: 'generated',
    isPartial: partial,
    continuationLine: partial ? lines.length : null,
    symbols: [],
    providerId,
    accountId: ids.work,
    updatedAt: Date.now() - minutesAgo * MIN
  };
}

function seedProject({ interrupted = false } = {}) {
  let proj = contextEngine.getProjects().find((p) => p.name === 'Bakery website');
  if (!proj) {
    contextEngine.createProject({ name: 'Bakery website', objective: 'A simple website for my bakery', color: '#B45309' });
    proj = contextEngine.getProjects().find((p) => p.name === 'Bakery website');
  }
  contextEngine.selectProject(proj.id);
  proj.pinnedConstraints = ['Use simple words', 'Keep the pages fast on phones'];
  const turn = (role, providerId, text, minutesAgo) => ({
    id: `turn_${role}_${minutesAgo}`, role, providerId, accountId: ids.work, text, rawText: text,
    rawSummary: text, status: 'complete', revision: 1, timestamp: Date.now() - minutesAgo * MIN
  });
  proj.turns = [
    turn('user', 'claude', 'Make a home page for my bakery, Sweet Crumbs.', 20),
    turn('assistant', 'claude', 'Here is index.html with your name, a short welcome and opening hours.', 18),
    turn('user', 'claude', 'Now make the menu page with bread, cakes and drinks.', 2),
    turn('assistant', 'claude', 'Here is menu.html...', 1)
  ];
  proj.artifacts = {
    'file:index.html': artifact('file:index.html', 'index.html', INDEX_HTML, { minutesAgo: 12 })
  };
  if (interrupted) {
    proj.artifacts['file:menu.html'] = artifact('file:menu.html', 'menu.html', MENU_HTML, { partial: true, minutesAgo: 1 });
    proj.lastInterruptedTurn = {
      turnId: 'turn_demo',
      revision: proj.revision,
      providerId: 'claude',
      accountId: ids.work,
      reason: 'Rate limit reached mid-response',
      userPrompt: 'Now make the menu page with bread, cakes and drinks.',
      partialText: MENU_HTML,
      partialToolCalls: [],
      timestamp: Date.now() - MIN
    };
  } else {
    proj.lastInterruptedTurn = null;
  }
  contextEngine.save();
}

function clearProject() {
  for (const p of contextEngine.getProjects()) p.lastInterruptedTurn = null;
  contextEngine.activateEphemeralSession({ resetEphemeral: true });
  contextEngine.save();
}

// The pictures show a sample path, not the temp folder (which has the user's name in it)
const SHOWN_FOLDER = 'C:\\Users\\you\\Documents\\bakery-website';

function agentState() {
  if (!agent) return null;
  const st = agent.getState();
  const real = st.workspaceDir;
  const shown = (p) => (real && typeof p === 'string' ? p.split(real).join(SHOWN_FOLDER) : p);
  return {
    ...st,
    workspaceDir: shown(st.workspaceDir),
    recentDirs: (st.recentDirs || []).map((d) => ({ ...d, dir: shown(d.dir) })),
    recentTransactions: (st.recentTransactions || []).map((t) => ({ ...t, workspaceRoot: shown(t.workspaceRoot) }))
  };
}

function seedAgentFolder() {
  const folder = path.join(DATA_DIR, 'bakery-website');
  fs.mkdirSync(path.join(folder, 'images'), { recursive: true });
  fs.writeFileSync(path.join(folder, 'index.html'), INDEX_HTML);
  fs.writeFileSync(path.join(folder, 'style.css'), 'body { font-family: system-ui, sans-serif; margin: 0; }\n');
  fs.writeFileSync(path.join(folder, 'README.md'), '# Sweet Crumbs Bakery\n');

  agent.selectDirectory(folder);
}

/* ---------- Stand-in for the main process ---------- */

function snapshot() {
  return store.getSnapshot();
}

// What each window.aiHub call returns. Anything not listed returns null.
const handlers = {
  getSnapshot: () => snapshot(),
  getPageHealth: () => [],
  getBrowserAuthStatus: () => ({ active: false }),
  getConnectivityState: () => ({ online: true }),
  listBrowsers: () => ({
    browsers: [{ id: 'edge', name: 'Microsoft Edge', kind: 'chromium' }, { id: 'firefox', name: 'Firefox', kind: 'firefox' }],
    preference: 'auto',
    selectedId: 'edge'
  }),
  listFirefoxProfiles: () => ({ profiles: [] }),
  agentGetState: () => agentState(),
  selectProvider: (pid) => { store.setActiveProvider(pid); return snapshot(); },
  selectAccount: (accountId, pid) => { store.setActiveAccount(accountId, pid); return snapshot(); },
  selectProject: () => snapshot(),
  previewContextHandoff: () => ({ ok: true, text: '', stats: {} }),
  agentUpdateConfig: (patch) => { if (agent) agent.updateConfig(patch); return agentState(); }
};

ipcMain.handle('demo:call', async (_e, name, args) => {
  const fn = handlers[name];
  return fn ? fn(...(args || [])) : null;
});

/* ---------- Helpers that run in the page ---------- */

async function run(win, code) {
  return win.webContents.executeJavaScript(`(async () => { ${code} })()`);
}

const wait = (ms) => new Promise((r) => setTimeout(r, ms));

async function pushSnapshot(win) {
  win.webContents.send('demo:event:onSnapshot', snapshot());
  if (agent) win.webContents.send('demo:event:onAgentState', agentState());
  await wait(250);
}

async function click(win, selector) {
  const ok = await run(win, `const el = document.querySelector(${JSON.stringify(selector)}); if (!el) return false; el.click(); return true;`);
  if (!ok) throw new Error(`Nothing to click at ${selector}`);
  await wait(300);
}

let pageSize = [0, 0];

async function setLayout(win, width, height) {
  pageSize = [width, height];
  win.setContentSize(width, height);
  await wait(400);
  await run(win, 'window.dispatchEvent(new Event("resize"));');
  await wait(200);
}

// The AI website normally sits on top of #webview-stage. Show where it goes instead.
const STAGE_CSS = `
  #webview-stage .stage-placeholder { display: none !important; }
  .demo-site {
    position: absolute; inset: 20px; display: grid; place-items: center;
    border: 1.5px dashed rgba(148, 152, 168, 0.35); border-radius: 14px;
    color: rgba(190, 194, 208, 0.85); font-size: 15px; text-align: center; padding: 20px;
  }
  #webview-stage { position: relative; }
  .demo-red-box {
    position: fixed; pointer-events: none; z-index: 2147483647;
    border: 3px solid #e5484d; border-radius: 12px;
    box-shadow: 0 0 0 4px rgba(229, 72, 77, 0.22);
  }
  *, *::before, *::after { transition: none !important; animation: none !important; caret-color: transparent !important; }
`;

async function setStageText(win, text) {
  await run(win, `
    let el = document.querySelector('.demo-site');
    if (!el) { el = document.createElement('div'); el.className = 'demo-site'; document.getElementById('webview-stage').appendChild(el); }
    el.textContent = ${JSON.stringify(text)};
    el.style.display = ${JSON.stringify(text ? 'grid' : 'none')};
  `);
}

async function redBox(win, selector, pad = 5) {
  await run(win, `
    document.querySelectorAll('.demo-red-box').forEach((b) => b.remove());
    const sel = ${JSON.stringify(selector)};
    if (!sel) return;
    const el = document.querySelector(sel);
    if (!el) throw new Error('No element for red box: ' + sel);
    const r = el.getBoundingClientRect();
    const box = document.createElement('div');
    box.className = 'demo-red-box';
    Object.assign(box.style, { left: (r.left - ${pad}) + 'px', top: (r.top - ${pad}) + 'px', width: (r.width + ${pad * 2}) + 'px', height: (r.height + ${pad * 2}) + 'px' });
    document.body.appendChild(box);
  `);
}

async function rectOf(win, selector, pad = 0) {
  return run(win, `
    const r = document.querySelector(${JSON.stringify(selector)}).getBoundingClientRect();
    return { x: Math.max(0, Math.floor(r.left - ${pad})), y: Math.max(0, Math.floor(r.top - ${pad})),
             width: Math.ceil(r.width + ${pad * 2}), height: Math.ceil(r.height + ${pad * 2}) };
  `);
}

async function save(win, file, rect) {
  win.webContents.invalidate();
  await wait(250);
  // Crop to the exact window size: the content area can come out a pixel larger
  const [w, h] = pageSize;
  const image = await win.webContents.capturePage(rect || { x: 0, y: 0, width: w, height: h });
  fs.writeFileSync(file, image.toPNG());
  const { width, height } = image.getSize();
  console.log(`  ${path.relative(ROOT, file)}  ${width}x${height}`);
}

async function closeModals(win) {
  await run(win, `
    document.querySelectorAll('.demo-red-box').forEach((b) => b.remove());
    for (let i = 0; i < 3; i += 1) {
      const backdrop = document.getElementById('overlay-backdrop');
      if (backdrop.classList.contains('hidden')) break;
      document.dispatchEvent(new KeyboardEvent('keydown', { key: 'Escape', bubbles: true }));
      await new Promise((r) => setTimeout(r, 120));
    }
  `);
}

async function reset(win, { provider = 'claude', tab = 'accounts', stage = 'The real Claude website opens here.' } = {}) {
  await closeModals(win);
  // The agent's folder bar shows on every tab, so only keep a folder open for the agent pictures
  if (tab !== 'agent' && agent && agent.getState().workspaceDir) agent.closeDirectory();
  if (agent) agent.updateConfig({ layoutMode: 'direct', directAgentEnabled: true });
  store.setActiveProvider(provider);
  await pushSnapshot(win);
  await click(win, `#tab-btn-${tab}`);
  await setStageText(win, stage);
  await redBox(win, null);
}

/* ---------- The pictures ---------- */

const DOC_SIZE = [1200, 700];

const scenes = [
  ['docs/images/step-1-add-account.png', async (win) => {
    await reset(win);
    await redBox(win, '#btn-add-account');
    await save(win, path.join(DOCS_IMAGES, 'step-1-add-account.png'));
  }],
  ['docs/images/step-2-choose-sign-in.png', async (win) => {
    await reset(win);
    await click(win, '#btn-add-account');
    await run(win, `const i = document.getElementById('add-account-name'); i.value = 'Work'; i.dispatchEvent(new Event('input', { bubbles: true })); i.blur();`);
    await save(win, path.join(DOCS_IMAGES, 'step-2-choose-sign-in.png'));
  }],
  ['docs/images/step-3-pick-ai.png', async (win) => {
    await reset(win);
    // The AI list is a drop-down: open it so the picture shows every choice
    await run(win, `document.getElementById('provider-picker').open = true;`);
    await wait(200);
    await redBox(win, '#provider-picker', 4);
    await save(win, path.join(DOCS_IMAGES, 'step-3-pick-ai.png'));
    await run(win, `document.getElementById('provider-picker').open = false;`);
  }],
  ['docs/images/step-4-switch-account.png', async (win) => {
    await reset(win);
    await redBox(win, '#btn-smart-next');
    await save(win, path.join(DOCS_IMAGES, 'step-4-switch-account.png'));
  }],
  ['docs/images/step-5-out-of-messages.png', async (win) => {
    await reset(win);
    await redBox(win, '#btn-limit-hit-next');
    await save(win, path.join(DOCS_IMAGES, 'step-5-out-of-messages.png'));
  }],
  ['docs/images/handoff-1-open-projects.png', async (win) => {
    await reset(win);
    await redBox(win, '#tab-btn-projects');
    await save(win, path.join(DOCS_IMAGES, 'handoff-1-open-projects.png'));
  }],
  ['docs/images/handoff-2-your-project.png', async (win) => {
    seedProject();
    await reset(win, { tab: 'projects' });
    await redBox(win, '#active-context-card', 4);
    await save(win, path.join(DOCS_IMAGES, 'handoff-2-your-project.png'));
  }],
  ['docs/images/handoff-3-saved-work.png', async (win) => {
    seedProject();
    await reset(win, { tab: 'projects' });
    await click(win, '[data-ctx-card-action="inspect"]');
    await save(win, path.join(DOCS_IMAGES, 'handoff-3-saved-work.png'));
  }],
  ['docs/images/handoff-4-continue.png', async (win) => {
    seedProject({ interrupted: true });
    store.setActiveAccount(ids.school, 'gpt');
    await reset(win, { provider: 'gpt', tab: 'projects', stage: 'The real ChatGPT website opens here.' });
    await redBox(win, '#btn-resume-interrupted');
    await save(win, path.join(DOCS_IMAGES, 'handoff-4-continue.png'));
  }],
  ['docs/images/agent-1-choose-folder.png', async (win) => {
    clearProject();
    await reset(win, { tab: 'agent' });
    await redBox(win, '#agent-projects-tree [data-agent-action="pick-dir"]');
    await save(win, path.join(DOCS_IMAGES, 'agent-1-choose-folder.png'));
  }],
  ['docs/images/agent-2-direct-chat.png', async (win) => {
    clearProject();
    seedAgentFolder();
    await reset(win, { tab: 'agent' });
    await redBox(win, '#agent-top-bar', 0);
    await save(win, path.join(DOCS_IMAGES, 'agent-2-direct-chat.png'));
  }],
  ['docs/images/agent-3-agent-chat.png', async (win) => {
    clearProject();
    seedAgentFolder();
    await reset(win, { tab: 'agent' });
    await click(win, '#btn-agent-chat-mode-toggle');
    await pushSnapshot(win);
    await redBox(win, '#btn-agent-switch-direct', 4);
    await save(win, path.join(DOCS_IMAGES, 'agent-3-agent-chat.png'));
  }],
  ['docs/images/agent-4-permissions.png', async (win) => {
    clearProject();
    seedAgentFolder();
    await reset(win, { tab: 'agent' });
    await run(win, `document.getElementById('agent-top-perm-menu').open = true;`);
    await wait(200);
    await redBox(win, '.agent-top-perm-pop', 4);
    await save(win, path.join(DOCS_IMAGES, 'agent-4-permissions.png'));
    await run(win, `document.getElementById('agent-top-perm-menu').open = false;`);
  }],

  // Install guide: the download page, from the built site in _site/
  ['docs/images/windows-1-download.png', async (_win) => {
    const sitePage = path.join(ROOT, '_site', 'index.html');
    if (!fs.existsSync(sitePage)) {
      console.log('  skipped docs/images/windows-1-download.png: run node site/build.mjs first');
      return;
    }
    const site = new BrowserWindow({
      width: 1200, height: 700, useContentSize: true, show: false, skipTaskbar: true,
      webPreferences: { backgroundThrottling: false }
    });
    try {
      await site.loadFile(sitePage);
      site.showInactive();
      site.setContentSize(1200, 700);
      await wait(400);
      await site.webContents.insertCSS('::-webkit-scrollbar { display: none; }');
      // Light theme, and the Windows download, like most people who follow that guide will see
      await site.webContents.insertCSS(STAGE_CSS);
      await run(site, `document.documentElement.dataset.theme = 'light'; await new Promise((r) => setTimeout(r, 400));`);
      pageSize = [1200, 700];
      await redBox(site, '#hero-download', 6);
      await save(site, path.join(DOCS_IMAGES, 'windows-1-download.png'));
    } finally {
      site.destroy();
    }
  }],

  // Download site. Same states, no red boxes.
  ['site/images/app-window.png', async (win) => {
    clearProject();
    await setLayout(win, 1040, 640);
    await reset(win, { stage: 'The real Claude website opens here, signed in to the Work account.' });
    await save(win, path.join(SITE_IMAGES, 'app-window.png'));
  }],
  ['site/images/app-accounts.png', async (win) => {
    clearProject();
    await setLayout(win, 1040, 640);
    await reset(win);
    const r = await rectOf(win, '#sidebar');
    await save(win, path.join(SITE_IMAGES, 'app-accounts.png'), r);
  }],
  ['site/images/app-handoff.png', async (win) => {
    seedProject({ interrupted: true });
    store.setActiveAccount(ids.school, 'gpt');
    await setLayout(win, 1240, 640);
    await reset(win, { provider: 'gpt', tab: 'projects', stage: '' });
    await save(win, path.join(SITE_IMAGES, 'app-handoff.png'), await rectOf(win, '#interrupted-banner'));
    await setLayout(win, 900, 640);
    await click(win, '#btn-collapse-sidebar');
    await save(win, path.join(SITE_IMAGES, 'app-handoff-narrow.png'), await rectOf(win, '#interrupted-banner'));
    await click(win, '#btn-collapse-sidebar');
  }],
  ['site/images/app-saved-work.png', async (win) => {
    seedProject({ interrupted: true });
    await setLayout(win, 1200, 760);
    await reset(win, { tab: 'projects' });
    await click(win, '[data-ctx-card-action="inspect"]');
    await save(win, path.join(SITE_IMAGES, 'app-saved-work.png'), await rectOf(win, '#modal-project-inspector'));
  }],
  ['site/images/app-agent.png', async (win) => {
    clearProject();
    seedAgentFolder();
    await setLayout(win, 1240, 640);
    await reset(win, { tab: 'agent', stage: 'Claude, ChatGPT or Gemini opens here. Chat like you always do.' });
    await save(win, path.join(SITE_IMAGES, 'app-agent.png'));
  }]
];

/* ---------- Run ---------- */

async function main() {
  const only = process.argv.slice(2).filter((a) => !a.startsWith('-') && !a.endsWith('.js') && a !== '.');
  seedAccounts();

  const win = new BrowserWindow({
    width: DOC_SIZE[0],
    height: DOC_SIZE[1],
    useContentSize: true,
    // A hidden window does not repaint reliably, so the window shows while it works
    show: false,
    skipTaskbar: true,
    backgroundColor: '#111113',
    webPreferences: {
      preload: path.join(__dirname, 'screenshot-preload.js'),
      contextIsolation: true,
      nodeIntegration: false,
      sandbox: false,
      backgroundThrottling: false
    }
  });
  win.webContents.on('console-message', (_e, level, message, line, sourceId) => {
    if (level >= 2) console.warn(`  [page] ${message} (${path.basename(sourceId || '')}:${line})`);
  });
  await win.loadFile(path.join(ROOT, 'src', 'ui', 'index.html'));
  win.showInactive();
  await win.webContents.insertCSS(STAGE_CSS);
  await wait(600);
  // Warm-up pass: the first render after load can still replace the stage
  await reset(win);
  await wait(400);

  for (const [name, scene] of scenes) {
    if (only.length && !only.some((o) => name.includes(o))) continue;
    if (name.startsWith('docs/')) await setLayout(win, DOC_SIZE[0], DOC_SIZE[1]);
    await scene(win);
  }
}

app.whenReady()
  .then(main)
  .then(() => 0, (err) => { console.error(err); return 1; })
  .then((code) => {
    // Chromium may still hold its cache files open; the OS cleans the temp folder later
    try { fs.rmSync(DATA_DIR, { recursive: true, force: true }); } catch { /* ignore */ }
    app.exit(code);
  });
