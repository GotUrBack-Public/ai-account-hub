'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');

const {
  normalizeWorkspacePath,
  summarizeFolder,
  listDirectory,
  getInfo,
  findFiles,
  readTextFile,
  searchText
} = require('../src/agent/workspace-tools');
const {
  validatePlan,
  JournalStore,
  PlanExecutor
} = require('../src/agent/plan-engine');
const {
  LlmError,
  parseOpenAiSseStream,
  parseWebAgentResponse,
  WebViewChatClient,
  RotatingApiClient
} = require('../src/agent/chat-client');
const {
  AgentSession,
  compactHistoryToBudget
} = require('../src/agent/agent-session');
const {
  AgentController
} = require('../src/agent/agent-controller');
const {
  prepackWorkspaceContextForPrompt,
  compactToolResultForWeb,
  shouldStopAfterCleanPlan,
  isBridgeRefusalReply
} = require('../src/agent/token-saver');
const {
  buildZipBuffer,
  buildDocxBufferFromText,
  readDocument
} = require('../src/agent/document-tools');
const {
  parseProviderPreferencesFromPrompt,
  selectReadyProvider,
  extractFileOperationsFromReply
} = require('../src/agent/multi-ai-router');

function makeTempWorkspace() {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'aihub-agent-ws-'));
  fs.mkdirSync(path.join(root, 'src'), { recursive: true });
  fs.mkdirSync(path.join(root, 'docs'), { recursive: true });
  fs.mkdirSync(path.join(root, 'node_modules', 'pkg'), { recursive: true });
  fs.writeFileSync(path.join(root, 'package.json'), JSON.stringify({ name: 'demo', version: '1.0.0' }, null, 2));
  fs.writeFileSync(path.join(root, 'src', 'index.js'), 'function greet(name) {\n  return `Hello ${name}`;\n}\nmodule.exports = { greet };\n');
  fs.writeFileSync(path.join(root, 'src', 'big.txt'), 'A'.repeat(2000));
  fs.writeFileSync(path.join(root, 'docs', 'notes.md'), '# Notes\nRemember to ship safely.\n');
  fs.writeFileSync(path.join(root, 'loose.png'), Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x00, 0x01, 0x02]));
  fs.writeFileSync(path.join(root, 'node_modules', 'pkg', 'ignored.js'), 'ignored');
  return root;
}

test('workspace-tools jails paths strictly inside project root and supports read/search tools', () => {
  const root = makeTempWorkspace();
  try {
    // Path jail blocks traversal and outside paths
    assert.equal(normalizeWorkspacePath('../outside.txt', root).path, null);
    assert.equal(normalizeWorkspacePath(os.tmpdir(), root).path, null);
    assert.equal(normalizeWorkspacePath('.', root, { allowRoot: false }).path, null);
    assert.equal(normalizeWorkspacePath('src/index.js', root).relativePath, 'src/index.js');

    // Summary ignores node_modules and detects Node.js stack
    const sum = summarizeFolder('.', root);
    assert.equal(sum.ok, true);
    assert.equal(sum.data.total_files, 5);
    assert.ok(sum.data.stacks.includes('Node.js / JS'));

    // List directory
    const listed = listDirectory('.', root);
    assert.equal(listed.ok, true);
    assert.ok(!listed.data.entries.some((e) => e.name === 'node_modules'));

    // Find files by wildcard and by size
    const jsFiles = findFiles('.', root, { pattern: '*.js' });
    assert.equal(jsFiles.data.files.length, 1);
    assert.equal(jsFiles.data.files[0].relative_path, 'src/index.js');

    const bySize = findFiles('.', root, { pattern: '*', sortBy: 'size' });
    assert.equal(bySize.data.files[0].relative_path, 'src/big.txt');

    // Read text file with line range & binary guard
    const slice = readTextFile('src/index.js', root, { startLine: 1, endLine: 2 });
    assert.equal(slice.ok, true);
    assert.match(slice.data.content, /^1: function greet/);
    const bin = readTextFile('loose.png', root);
    assert.equal(bin.ok, false);
    assert.match(bin.error, /Binary file/);

    // Text search across project
    const hits = searchText('Hello', root);
    assert.equal(hits.ok, true);
    assert.equal(hits.data.match_count, 1);
    assert.equal(hits.data.matches[0].relative_path, 'src/index.js');

    // Info on missing path
    const info = getInfo('does-not-exist.js', root);
    assert.equal(info.ok, true);
    assert.equal(info.data.exists, false);
  } finally {
    fs.rmSync(root, { recursive: true, force: true });
  }
});

test('plan-engine validates sequentially, executes with backups, and supports one-click undo with modification guard', async () => {
  const root = makeTempWorkspace();
  const journalDir = fs.mkdtempSync(path.join(os.tmpdir(), 'aihub-agent-j-'));
  try {
    const journal = new JournalStore(journalDir);
    const executor = new PlanExecutor(journal);

    // Invalid plan: path escape and missing target caught before touching disk
    const bad = validatePlan({
      summary: 'Bad plan',
      operations: [
        { op: 'write_text_file', target: '../evil.txt', content: 'nope' },
        { op: 'patch_text_file', target: 'src/index.js', find: 'NON_EXISTENT', replace: 'X' }
      ]
    }, root);
    assert.equal(bad.valid, false);
    assert.equal(bad.errors.length, 2);

    // Valid multi-step plan: mkdir + move_matching + patch + new file + delete
    const good = validatePlan({
      summary: 'Organize images and update greeter',
      operations: [
        { op: 'move_matching', target: '.', destination: 'images', extensions: ['.png'] },
        { op: 'patch_text_file', target: 'src/index.js', find: 'Hello ${name}', replace: 'Hi ${name}!' },
        { op: 'write_text_file', target: 'src/helper.js', content: 'module.exports = 42;\n' },
        { op: 'delete_file', target: 'docs/notes.md' }
      ]
    }, root);

    assert.equal(good.valid, true, JSON.stringify(good.errors));
    assert.equal(good.isDestructive, true);
    assert.ok(good.operations.some((o) => o.op === 'create_folder' && o.relativeTarget === 'images'));
    assert.ok(good.operations.some((o) => o.op === 'move' && o.relativeDestination === 'images/loose.png'));
    assert.match(good.operations.find((o) => o.op === 'patch_text_file').diffPreview, /\+   return `Hi \$\{name\}!`;/);

    // Execute
    const execRes = await executor.execute(good);
    assert.equal(execRes.succeeded, true);
    assert.equal(fs.existsSync(path.join(root, 'images', 'loose.png')), true);
    assert.equal(fs.existsSync(path.join(root, 'loose.png')), false);
    assert.match(fs.readFileSync(path.join(root, 'src', 'index.js'), 'utf8'), /Hi \$\{name\}!/);
    assert.equal(fs.existsSync(path.join(root, 'src', 'helper.js')), true);
    assert.equal(fs.existsSync(path.join(root, 'docs', 'notes.md')), false);

    // Undo restores everything back cleanly
    const undoRes = executor.undo(execRes.transaction.id);
    assert.equal(undoRes.ok, true);
    assert.equal(fs.existsSync(path.join(root, 'loose.png')), true);
    assert.equal(fs.existsSync(path.join(root, 'images')), false);
    assert.match(fs.readFileSync(path.join(root, 'src', 'index.js'), 'utf8'), /Hello \$\{name\}/);
    assert.equal(fs.existsSync(path.join(root, 'src', 'helper.js')), false);
    assert.equal(fs.existsSync(path.join(root, 'docs', 'notes.md')), true);
    assert.match(fs.readFileSync(path.join(root, 'docs', 'notes.md'), 'utf8'), /Remember to ship safely/);

    // Undo safety guard: if a file is modified manually after apply, undo skips overwriting it
    const p2 = validatePlan({
      summary: 'Write config',
      operations: [{ op: 'write_text_file', target: 'src/cfg.txt', content: 'v1' }]
    }, root);
    const e2 = await executor.execute(p2);
    fs.writeFileSync(path.join(root, 'src', 'cfg.txt'), 'manual user edit after apply', 'utf8');
    const u2 = executor.undo(e2.transaction.id);
    assert.equal(u2.ok, true);
    assert.equal(u2.warnings.length, 1);
    assert.equal(fs.readFileSync(path.join(root, 'src', 'cfg.txt'), 'utf8'), 'manual user edit after apply');
  } finally {
    fs.rmSync(root, { recursive: true, force: true });
    fs.rmSync(journalDir, { recursive: true, force: true });
  }
});

test('chat-client parses OpenAI SSE tool_calls, WebView fenced tools, and rotates on 429', async () => {
  // 1. OpenAI SSE multi-chunk stream
  async function* fakeSse() {
    yield 'data: {"choices":[{"delta":{"content":"Checking "}}]}\n';
    yield 'data: {"choices":[{"delta":{"tool_calls":[{"index":0,"id":"call_1","function":{"name":"read_text_","arguments":"{\\"path\\":\\""}}]}}]}\n';
    yield 'data: {"choices":[{"delta":{"tool_calls":[{"index":0,"function":{"name":"file","arguments":"package.json\\"}"}}]}}]}\n';
    yield 'data: {"usage":{"prompt_tokens":120,"completion_tokens":24},"choices":[{"delta":{},"finish_reason":"tool_calls"}]}\n';
    yield 'data: [DONE]\n';
  }
  const deltas = [];
  const sseRes = await parseOpenAiSseStream(fakeSse(), { onTextDelta: (d) => deltas.push(d) });
  assert.equal(deltas.join(''), 'Checking ');
  assert.equal(sseRes.message.tool_calls.length, 1);
  assert.equal(sseRes.message.tool_calls[0].function.name, 'read_text_file');
  assert.equal(sseRes.message.tool_calls[0].function.arguments, '{"path":"package.json"}');
  assert.deepEqual(sseRes.usage, { promptTokens: 120, completionTokens: 24 });

  // 2. WebView fenced tool JSON parsing
  const webParsed = parseWebAgentResponse('```agent_tool\n{"tool_calls":[{"name":"find_files","arguments":{"pattern":"*.js"}}]}\n```');
  assert.equal(webParsed.parseError, null);
  assert.equal(webParsed.toolCalls.length, 1);
  assert.equal(webParsed.toolCalls[0].function.name, 'find_files');

  const webMalformed = parseWebAgentResponse('```agent_tool\n{"tool_calls":[broken}\n```');
  assert.ok(webMalformed.parseError);

  // 3. WebViewChatClient rotates to next account on rate limit
  let attempts = 0;
  let rotated = false;
  const webClient = new WebViewChatClient({
    sendPromptToWebView: async ({ buildPrompt }) => {
      attempts++;
      const viewKey = attempts === 1 ? 'claude::acct_1' : 'claude::acct_2';
      const prompt = buildPrompt(viewKey);
      assert.match(prompt, /Local Multi-AI Coding Agent/);
      if (attempts === 1) return { rateLimited: true, reason: 'HTTP 429', viewKey };
      return { text: 'All good after rotating!', viewKey };
    },
    rotateOnRateLimit: async () => {
      rotated = true;
      return { switched: true };
    }
  });
  const webReply = await webClient.completeStreaming([{ role: 'user', content: 'hello' }], []);
  assert.equal(rotated, true);
  assert.equal(attempts, 2);
  assert.equal(webReply.message.content, 'All good after rotating!');

  // 4. RotatingApiClient fails over on 429
  const c1 = { label: 'Key 1', completeStreaming: async () => { throw new LlmError('429', { status: 429, isRateLimit: true }); } };
  const c2 = { label: 'Key 2', completeStreaming: async () => ({ message: { role: 'assistant', content: 'ok from key 2' } }) };
  const rot = new RotatingApiClient([c1, c2]);
  const r2 = await rot.completeStreaming([], []);
  assert.equal(r2.message.content, 'ok from key 2');
  assert.equal(rot.label, 'Key 2');
});

test('AgentSession executes read -> propose_plan -> approve -> apply, short-circuits on reject, and compacts history', async () => {
  const root = makeTempWorkspace();
  const journalDir = fs.mkdtempSync(path.join(os.tmpdir(), 'aihub-agent-s-'));
  try {
    const journal = new JournalStore(journalDir);
    const executor = new PlanExecutor(journal);

    // Test 1: Approve flow + OutgoingReport accounting
    let round = 0;
    const outgoingReports = [];
    const executedPlans = [];
    const mockClient = {
      label: 'MockLLM',
      completeStreaming: async () => {
        round++;
        if (round === 1) {
          return {
            message: {
              role: 'assistant',
              content: null,
              tool_calls: [{ id: 'tc_1', type: 'function', function: { name: 'read_text_file', arguments: JSON.stringify({ path: 'src/index.js' }) } }]
            }
          };
        }
        if (round === 2) {
          return {
            message: {
              role: 'assistant',
              content: null,
              tool_calls: [{
                id: 'tc_2',
                type: 'function',
                function: {
                  name: 'propose_plan',
                  arguments: JSON.stringify({
                    summary: 'Add farewell export',
                    operations: [{ op: 'patch_text_file', target: 'src/index.js', find: 'module.exports = { greet };', replace: 'function bye() { return "bye"; }\nmodule.exports = { greet, bye };' }]
                  })
                }
              }]
            }
          };
        }
        return { message: { role: 'assistant', content: 'Done! Added bye().' } };
      }
    };

    const session = new AgentSession({
      client: mockClient,
      workspaceRoot: root,
      planExecutor: executor,
      host: {
        onOutgoing: (r) => outgoingReports.push(r),
        reviewPlan: async () => true,
        onPlanExecuted: (e) => executedPlans.push(e)
      }
    });

    const res = await session.send('Add a bye() helper to src/index.js');
    assert.equal(res.toolCallsMade, 2);
    assert.equal(res.replyText, 'Done! Added bye().');
    assert.equal(executedPlans.length, 1);
    assert.ok(outgoingReports.length >= 2);
    assert.match(fs.readFileSync(path.join(root, 'src', 'index.js'), 'utf8'), /function bye\(\)/);

    // Test 2: Rejection short-circuits immediately with zero extra model calls
    let rejectCalls = 0;
    const rejectClient = {
      label: 'MockReject',
      completeStreaming: async () => {
        rejectCalls++;
        return {
          message: {
            role: 'assistant',
            content: null,
            tool_calls: [{
              id: 'tc_r',
              type: 'function',
              function: {
                name: 'propose_plan',
                arguments: JSON.stringify({
                  summary: 'Delete notes',
                  operations: [{ op: 'delete_file', target: 'docs/notes.md' }]
                })
              }
            }]
          }
        };
      }
    };
    const rejectSession = new AgentSession({
      client: rejectClient,
      workspaceRoot: root,
      planExecutor: executor,
      host: { reviewPlan: async () => false }
    });
    const rejRes = await rejectSession.send('Delete notes');
    assert.equal(rejectCalls, 1);
    assert.match(rejRes.replyText, /Plan rejected/);
    assert.equal(fs.existsSync(path.join(root, 'docs', 'notes.md')), true);

    // Test 3: Two-pass budget compaction shrinks earlier tool results first
    const msgs = [
      { role: 'system', content: 'sys' },
      { role: 'user', content: 'turn 1' },
      { role: 'assistant', content: null, tool_calls: [{ id: '1', function: { name: 'read_text_file', arguments: '{}' } }] },
      { role: 'tool', tool_call_id: '1', content: 'X'.repeat(2000) },
      { role: 'assistant', content: 'done 1' },
      { role: 'user', content: 'turn 2 active' }
    ];
    compactHistoryToBudget(msgs, 5, 500);
    assert.match(msgs[3].content, /compacted/);
  } finally {
    fs.rmSync(root, { recursive: true, force: true });
    fs.rmSync(journalDir, { recursive: true, force: true });
  }
});

test('AgentController persists selected project dir, encrypts API keys via safeStorage, and reloads cleanly', () => {
  const root = makeTempWorkspace();
  const dataDir = fs.mkdtempSync(path.join(os.tmpdir(), 'aihub-agent-ctrl-'));
  try {
    const fakeSafeStorage = {
      isEncryptionAvailable: () => true,
      encryptString: (s) => Buffer.from(`ENC:${s}`, 'utf8'),
      decryptString: (b) => b.toString('utf8').replace(/^ENC:/, '')
    };

    const ctrl = new AgentController({ dataDir, safeStorage: fakeSafeStorage });
    const sel = ctrl.selectDirectory(root);
    assert.equal(sel.ok, true);
    assert.equal(sel.state.workspaceDir, path.resolve(root));
    assert.equal(sel.state.workspaceSummary.total_files, 5);

    ctrl.updateConfig({
      transport: 'api',
      api: { preset: 'groq', baseUrl: 'https://api.groq.com/openai/v1', model: 'llama-3.3-70b-versatile', apiKey: 'gsk_secret_123' }
    });

    // Raw API key is never written in plaintext to disk and never exposed in getState()
    const rawDisk = fs.readFileSync(path.join(dataDir, 'agent-config.json'), 'utf8');
    assert.doesNotMatch(rawDisk, /gsk_secret_123/);
    assert.equal(ctrl.getState().api.hasApiKey, true);
    assert.equal(ctrl.getState().api.apiKey, undefined);

    // Reloading controller from disk restores folder and encrypted key
    const ctrl2 = new AgentController({ dataDir, safeStorage: fakeSafeStorage });
    assert.equal(ctrl2.getState().workspaceDir, path.resolve(root));
    assert.equal(ctrl2.getState().transport, 'api');
    assert.equal(ctrl2._decryptApiKey(), 'gsk_secret_123');
  } finally {
    fs.rmSync(root, { recursive: true, force: true });
    fs.rmSync(dataDir, { recursive: true, force: true });
  }
});

test('AgentController closes the project folder but keeps it in recents', () => {
  const root = makeTempWorkspace();
  const dataDir = fs.mkdtempSync(path.join(os.tmpdir(), 'aihub-agent-close-'));
  try {
    const ctrl = new AgentController({ dataDir });
    ctrl.selectDirectory(root);
    ctrl.messages.push({ role: 'user', text: 'hello' });

    const st = ctrl.closeDirectory();
    assert.equal(st.workspaceDir, null);
    assert.equal(st.workspaceSummary, null);
    assert.equal(ctrl.messages.length, 0);
    assert.ok(st.recentDirs.some((r) => r.dir === path.resolve(root)), 'folder is still in recents');

    // Closed stays closed after a reload
    const ctrl2 = new AgentController({ dataDir });
    assert.equal(ctrl2.getState().workspaceDir, null);

    // Closing again is harmless
    assert.equal(ctrl2.closeDirectory().workspaceDir, null);
  } finally {
    fs.rmSync(root, { recursive: true, force: true });
    fs.rmSync(dataDir, { recursive: true, force: true });
  }
});

test('multi-ai-router parses provider roles, falls back when Claude is resting, and recovers code blocks', () => {
  const prompt = 'create a simple landing page for a random business, use gemini for image creation or chatgpt and let claude do the coding';
  const prefs = parseProviderPreferencesFromPrompt(prompt);
  assert.equal(prefs.wantsImage, true);
  assert.deepEqual(prefs.imageOrder.slice(0, 2), ['gemini', 'gpt']);
  assert.equal(prefs.codingOrder[0], 'claude');
  assert.equal(prefs.explicitCoding, 'claude');

  // Verify reversed & same-clause routing hints don't cross-bleed
  const prefsRev = parseProviderPreferencesFromPrompt('use chatgpt for images or gemini, and let claude code the page');
  assert.deepEqual(prefsRev.imageOrder.slice(0, 2), ['gpt', 'gemini']);
  assert.equal(prefsRev.codingOrder[0], 'claude');

  const prefsSameClause = parseProviderPreferencesFromPrompt('use gemini for images claude for coding');
  assert.equal(prefsSameClause.imageOrder[0], 'gemini');
  assert.equal(prefsSameClause.codingOrder[0], 'claude');

  // Claude is resting, ChatGPT and Gemini have 2 ready -> falls back cleanly to ChatGPT
  const roster = {
    claude: { id: 'claude', name: 'Claude', readyCount: 0, restingCount: 2 },
    gpt: { id: 'gpt', name: 'ChatGPT', readyCount: 2, restingCount: 0 },
    gemini: { id: 'gemini', name: 'Gemini', readyCount: 2, restingCount: 0 }
  };
  const codingPick = selectReadyProvider(roster, prefs.codingOrder);
  assert.equal(codingPick.providerId, 'gpt');
  assert.equal(codingPick.fellBackFrom, 'claude');
  assert.match(codingPick.reason, /Claude has no ready accounts/);

  const imgPick = selectReadyProvider(roster, prefs.imageOrder);
  assert.equal(imgPick.providerId, 'gemini');
  assert.equal(imgPick.fellBackFrom, null);

  // Code-block fallback recovery extracts write_text_file operations
  const ops = extractFileOperationsFromReply([
    'Here is your landing page:',
    '```html index.html',
    '<!DOCTYPE html>\n<html>\n<body><h1>Bakery</h1></body>\n</html>',
    '```',
    '```css styles.css',
    'body {\n  margin: 0;\n  background: #111;\n}',
    '```'
  ].join('\n'));
  assert.equal(ops.length, 2);
  assert.equal(ops[0].target, 'index.html');
  assert.equal(ops[1].target, 'styles.css');
});

test('AgentSession supports generate_image, autoApplySafeEdits, approval-gated run_command, and plain code-block recovery', async () => {
  const root = makeTempWorkspace();
  const journalDir = fs.mkdtempSync(path.join(os.tmpdir(), 'aihub-agent-multi-'));
  try {
    const journal = new JournalStore(journalDir);
    const executor = new PlanExecutor(journal);

    let round = 0;
    let imageCalls = 0;
    let commandApprovedCount = 0;
    let planReviewPrompts = 0;

    const client = {
      label: 'MultiAI',
      completeStreaming: async () => {
        round++;
        if (round === 1) {
          return {
            message: {
              role: 'assistant',
              content: null,
              tool_calls: [{
                id: 'img_1',
                type: 'function',
                function: {
                  name: 'generate_image',
                  arguments: JSON.stringify({ provider: 'gemini', prompt: 'Cozy bakery hero', save_as: 'assets/hero.png' })
                }
              }]
            }
          };
        }
        if (round === 2) {
          return {
            message: {
              role: 'assistant',
              content: null,
              tool_calls: [{
                id: 'cmd_1',
                type: 'function',
                function: {
                  name: 'run_command',
                  arguments: JSON.stringify({ command: 'echo ok', reason: 'Verify environment' })
                }
              }]
            }
          };
        }
        // Final turn outputs plain markdown code block without calling propose_plan -> auto-recovered and auto-applied!
        return {
          message: {
            role: 'assistant',
            content: 'Built your site:\n```html index.html\n<!DOCTYPE html>\n<html>\n<body><img src="assets/hero.png"></body>\n</html>\n```'
          }
        };
      }
    };

    const session = new AgentSession({
      client,
      workspaceRoot: root,
      planExecutor: executor,
      autoApplySafeEdits: true,
      runCommandImpl: async () => ({ exit_code: 0, timed_out: false, stdout: 'ok', stderr: '' }),
      host: {
        generateImage: async ({ saveAs }) => {
          imageCalls++;
          fs.mkdirSync(path.join(root, 'assets'), { recursive: true });
          fs.writeFileSync(path.join(root, saveAs), Buffer.from([0x89, 0x50, 0x4e, 0x47]));
          return { status: 'saved', provider: 'gemini', relative_path: saveAs, width: 1024, height: 1024, bytes: 4 };
        },
        reviewCommand: async () => {
          commandApprovedCount++;
          return true;
        },
        reviewPlan: async () => {
          planReviewPrompts++;
          return true;
        }
      }
    });

    const res = await session.send('Create a bakery landing page with Gemini image');
    assert.equal(imageCalls, 1);
    assert.equal(commandApprovedCount, 1); // run_command ALWAYS asks even with autoApplySafeEdits: true
    assert.equal(planReviewPrompts, 0); // autoApplySafeEdits auto-applied the non-delete write
    assert.equal(fs.existsSync(path.join(root, 'assets', 'hero.png')), true);
    assert.equal(fs.existsSync(path.join(root, 'index.html')), true);
    assert.match(fs.readFileSync(path.join(root, 'index.html'), 'utf8'), /assets\/hero\.png/);
    assert.equal(res.toolCallsMade, 2);
  } finally {
    fs.rmSync(root, { recursive: true, force: true });
    fs.rmSync(journalDir, { recursive: true, force: true });
  }
});

test('AgentController direct-chat bridge stages code blocks from left AI tab for 1-click approval', async () => {
  const root = makeTempWorkspace();
  const dataDir = fs.mkdtempSync(path.join(os.tmpdir(), 'aihub-agent-direct-'));
  try {
    const ctrl = new AgentController({ dataDir });
    ctrl.selectDirectory(root);

    ctrl.handleDirectChatAssistantTurn({
      providerName: 'Claude',
      text: '```html landing.html\n<!DOCTYPE html>\n<html>\n<body><h1>Direct Bridge</h1></body>\n</html>\n```'
    });
    assert.equal(ctrl.getState().detectedDirectDraft.fileCount, 1);
    assert.deepEqual(ctrl.getState().detectedDirectDraft.files, ['landing.html']);

    const approvalPromise = ctrl.openDirectDraftForApproval();
    assert.ok(ctrl.getState().pendingPlan, 'Expected pending plan card from direct chat draft');
    ctrl.respondToPlan(ctrl.getState().pendingPlan.planId, true);
    const res = await approvalPromise;
    assert.equal(res.ok, true);
    assert.equal(fs.existsSync(path.join(root, 'landing.html')), true);
  } finally {
    fs.rmSync(root, { recursive: true, force: true });
    fs.rmSync(dataDir, { recursive: true, force: true });
  }
});

test('Regression: parseWebAgentResponse handles bare fences, unclosed/raw JSON, and truncated tool errors; plan-engine accepts type/path aliases; sendPrompt returns busy=false', async () => {
  // 1. Bare fenced block (no language tag from ChatGPT DOM scrape)
  const bare = parseWebAgentResponse('```\n{"tool_calls":[{"name":"propose_plan","arguments":{"summary":"Site","operations":[{"type":"write_text_file","path":"script.js","content":"console.log(1);"}]}}]}\n```');
  assert.equal(bare.parseError, null);
  assert.equal(bare.toolCalls.length, 1);
  assert.equal(bare.toolCalls[0].function.name, 'propose_plan');

  // 2. Unclosed ```agent_tool fence with complete JSON still parses cleanly
  const unclosedComplete = parseWebAgentResponse('```agent_tool\n{"tool_calls":[{"name":"list_directory","arguments":{"path":"."}}]}');
  assert.equal(unclosedComplete.parseError, null);
  assert.equal(unclosedComplete.toolCalls.length, 1);

  // 3. Genuinely truncated ```agent_tool block raises parseError (never silently dumped as final prose)
  const truncated = parseWebAgentResponse('```agent_tool\n{"tool_calls":[{"name":"propose_plan","arguments":{"operations":[{"type":"write_text_file","path":"script.js","content":"navLinks');
  assert.equal(truncated.toolCalls, null);
  assert.ok(truncated.parseError, 'Truncated agent_tool JSON must return parseError');

  // 4. Plan engine accepts ChatGPT-style { type, path, content } aliases and executes cleanly
  const root = makeTempWorkspace();
  const dataDir = fs.mkdtempSync(path.join(os.tmpdir(), 'aihub-agent-reg-'));
  try {
    const validated = validatePlan({
      summary: 'ChatGPT alias plan',
      operations: [
        { type: 'write_text_file', path: 'script.js', content: 'console.log("ok");\n' },
        { action: 'create_file', file_path: 'index.html', text: '<h1>Hi</h1>\n' }
      ]
    }, root);
    assert.equal(validated.valid, true, JSON.stringify(validated.errors));
    assert.equal(validated.operations.length, 2);
    assert.equal(validated.operations[0].op, 'write_text_file');
    assert.equal(validated.operations[0].relativeTarget, 'script.js');

    // 5. AgentController.sendPrompt returns state.busy === false (never stuck on stale pre-finally state)
    const deltas = [];
    const statuses = [];
    const ctrl = new AgentController({
      dataDir,
      getRoster: () => ({
        claude: { id: 'claude', name: 'Claude', readyCount: 0, restingCount: 2 },
        gpt: { id: 'gpt', name: 'ChatGPT', readyCount: 2, restingCount: 0 },
        gemini: { id: 'gemini', name: 'Gemini', readyCount: 2, restingCount: 0 }
      }),
      selectProviderAccountForAgent: ({ getCurrentOnly }) => (getCurrentOnly ? { providerId: 'gpt', accountId: 'a1' } : { switched: false }),
      onAssistantDelta: (d) => deltas.push(d),
      onStateChange: (s) => statuses.push(s.activity),
      sendTurnToWebView: async ({ requestId }) => {
        setTimeout(() => {
          // Simulate raw agent_tool streaming -> should be suppressed from onAssistantDelta
          ctrl.handleWebViewAgentProgress({ requestId, text: '```agent_tool\n{"tool_calls":[{"name":"propose_plan",' });
          ctrl.handleWebViewAgentDone({
            requestId,
            text: '```agent_tool\n{"tool_calls":[{"name":"propose_plan","arguments":{"summary":"Write script","operations":[{"type":"write_text_file","path":"script.js","content":"console.log(42);\\n"}]}}]}\n```'
          });
        }, 10);
        return { ok: true, viewKey: 'gpt::a1', providerId: 'gpt', providerName: 'ChatGPT', accountLabel: 'acct1' };
      }
    });
    ctrl.selectDirectory(root);
    ctrl.updateConfig({ autoApplySafeEdits: true });

    let turnCount = 0;
    const origSend = ctrl.sendTurnToWebView;
    ctrl.sendTurnToWebView = async (opts) => {
      turnCount++;
      if (turnCount === 1) return origSend(opts);
      setTimeout(() => {
        ctrl.handleWebViewAgentDone({ requestId: opts.requestId, text: 'Created script.js successfully.' });
      }, 10);
      return { ok: true, viewKey: 'gpt::a1', providerId: 'gpt', providerName: 'ChatGPT', accountLabel: 'acct1' };
    };

    const res = await ctrl.sendPrompt('Create script.js');
    assert.equal(res.ok, true);
    assert.equal(res.state.busy, false, 'sendPrompt MUST return state.busy === false so UI never locks');
    assert.equal(deltas.join(''), '', 'Raw agent_tool JSON must not be streamed into visible chat bubble');
    assert.equal(fs.readFileSync(path.join(root, 'script.js'), 'utf8'), 'console.log(42);\n');
  } finally {
    fs.rmSync(root, { recursive: true, force: true });
    fs.rmSync(dataDir, { recursive: true, force: true });
  }
});

test('Direct-Chat Native Agent seeds turn 1 once, passes turn 2 raw, runs tools, injects compact follow-up, and resets on new chat', async () => {
  const root = makeTempWorkspace();
  const dataDir = fs.mkdtempSync(path.join(os.tmpdir(), 'aihub-agent-direct-loop-'));
  try {
    const followUps = [];
    const ctrl = new AgentController({
      dataDir,
      getRoster: () => ({
        claude: { id: 'claude', name: 'Claude', readyCount: 2, restingCount: 0 },
        gpt: { id: 'gpt', name: 'ChatGPT', readyCount: 2, restingCount: 0 },
        gemini: { id: 'gemini', name: 'Gemini', readyCount: 2, restingCount: 0 }
      }),
      injectDirectFollowUp: async (payload) => {
        followUps.push(payload);
        return { ok: true, viewKey: payload.viewKey, providerId: payload.providerId, providerName: 'Claude' };
      }
    });
    ctrl.selectDirectory(root);
    ctrl.updateConfig({ autoApplySafeEdits: true, directAgentEnabled: true });

    // Turn 1 in unseeded Claude chat wraps with local tool protocol AND pre-packs small project files locally
    const p1 = ctrl.prepareDirectPrompt({ viewKey: 'claude::a1', userPrompt: 'Create hero.html' });
    assert.equal(p1.armed, true);
    assert.equal(p1.needsWrap, true);
    assert.ok(p1.prepackedCount > 0, 'Token-Saver should pre-pack small project files on Turn 1');
    assert.match(p1.combinedPrompt, /Local Multi-AI Coding Agent/);
    assert.match(p1.combinedPrompt, /Pre-loaded project files/);
    assert.match(p1.combinedPrompt, /Create hero\.html/);

    // Turn 2 in same seeded chat passes through raw without re-wrapping
    const p2 = ctrl.prepareDirectPrompt({ viewKey: 'claude::a1', userPrompt: 'Change title color' });
    assert.equal(p2.armed, true);
    assert.equal(p2.needsWrap, false);

    // Claude replies with final ```agent_tool propose_plan (Token-Saver ON) -> writes file & SKIPS redundant follow-up!
    const r1 = await ctrl.handleDirectAgentResponse({
      viewKey: 'claude::a1',
      providerId: 'claude',
      accountId: 'a1',
      providerName: 'Claude',
      text: '```agent_tool\n{"tool_calls":[{"name":"propose_plan","arguments":{"summary":"Create hero","operations":[{"op":"write_text_file","target":"hero.html","content":"<h1>Hero</h1>\\n"}]}}]}\n```'
    });
    assert.equal(r1.handled, true);
    assert.equal(r1.toolCallsExecuted, 1);
    assert.equal(r1.savedTurn, true, 'Token-Saver should stop immediately after a clean final propose_plan');
    assert.equal(fs.readFileSync(path.join(root, 'hero.html'), 'utf8'), '<h1>Hero</h1>\n');
    assert.equal(followUps.length, 0, 'No dead confirmation message should be sent back to Claude');
    assert.equal(ctrl.getState().busy, false);
    assert.ok(ctrl.getState().latestUndoableTx, 'Top bar Undo button should have latestUndoableTx');

    // When AI explicitly sets continue_after: true, Agent DOES send the compact [Local Tool Result] follow-up
    const rCont = await ctrl.handleDirectAgentResponse({
      viewKey: 'claude::a1',
      providerId: 'claude',
      accountId: 'a1',
      providerName: 'Claude',
      text: '```agent_tool\n{"tool_calls":[{"name":"propose_plan","arguments":{"summary":"Update hero","continue_after":true,"operations":[{"op":"write_text_file","target":"hero.html","content":"<h1>Hero v2</h1>\\n"}]}}]}\n```'
    });
    assert.equal(rCont.handled, true);
    assert.equal(followUps.length, 1);
    assert.match(followUps[0].prompt, /\[Local Tool Result\]/);

    // Final plain-text reply from Claude unlocks busy state cleanly
    const r2 = await ctrl.handleDirectAgentResponse({
      viewKey: 'claude::a1',
      providerId: 'claude',
      accountId: 'a1',
      providerName: 'Claude',
      text: 'Created hero.html in your project folder!'
    });
    assert.equal(r2.done, true);
    assert.equal(ctrl.getState().busy, false);
    assert.ok(ctrl.getState().activeThreadBytes > 0, 'Thread weight should track cumulative session bytes');

    // startFreshChat() resets seeded flag AND thread weight to 0
    let freshCalled = false;
    ctrl.startFreshActiveChat = async () => { freshCalled = true; };
    await ctrl.startFreshChat();
    assert.equal(freshCalled, true);
    assert.equal(ctrl.isViewSeeded('claude::a1'), false);
    assert.equal(ctrl.getState().activeThreadBytes, 0);
    const p3 = ctrl.prepareDirectPrompt({ viewKey: 'claude::a1', userPrompt: 'Fresh chat task' });
    assert.equal(p3.needsWrap, true);

    // Switching layoutMode between 'split' and 'direct' toggles direct composer arming and persists to disk
    ctrl.updateConfig({ layoutMode: 'split' });
    assert.equal(ctrl.getState().layoutMode, 'split');
    assert.equal(ctrl.isDirectAgentArmed(), false);
    const reloaded = new AgentController({ dataDir });
    assert.equal(reloaded.getState().layoutMode, 'split');
    ctrl.updateConfig({ layoutMode: 'direct' });
    assert.equal(ctrl.isDirectAgentArmed(), true);
  } finally {
    fs.rmSync(root, { recursive: true, force: true });
    fs.rmSync(dataDir, { recursive: true, force: true });
  }
});

test('Token-Saver pre-packs mentioned files, compacts verbose tool results, and gates done-on-apply safely', () => {
  const root = makeTempWorkspace();
  try {
    const fileList = ['package.json', 'src/index.js', 'docs/notes.md', 'README.md', 'old.log'];
    const pre = prepackWorkspaceContextForPrompt(root, 'Fix greet in src/index.js', fileList);
    assert.ok(pre.attachedFiles.length >= 1);
    assert.equal(pre.attachedFiles[0].path, 'src/index.js');
    assert.match(pre.promptSection, /Pre-loaded project files/);

    // Compact huge run_command stdout while keeping tail
    const bigStdout = 'A'.repeat(4000) + 'FINAL_ERROR_LINE';
    const compactCmd = compactToolResultForWeb('run_command', JSON.stringify({ status: 'failed', exit_code: 1, stdout: bigStdout, stderr: '' }), { tokenSaver: true });
    assert.ok(compactCmd.length < 1600);
    assert.match(compactCmd, /FINAL_ERROR_LINE/);

    // Compact huge read_text_file content
    const bigRead = compactToolResultForWeb('read_text_file', JSON.stringify({ path: 'a.js', content: 'X'.repeat(9000) }), { tokenSaver: true });
    assert.ok(bigRead.length < 5700);
    assert.match(bigRead, /trimmed_for_token_saver/);

    // shouldStopAfterCleanPlan gates strictly on clean final propose_plan
    const planCall = [{ function: { name: 'propose_plan', arguments: JSON.stringify({ summary: 'Edit', operations: [] }) } }];
    assert.equal(shouldStopAfterCleanPlan(planCall, [{ resultJson: JSON.stringify({ status: 'applied', done_steps: 2 }) }], { tokenSaver: true }), true);
    assert.equal(shouldStopAfterCleanPlan(planCall, [{ resultJson: JSON.stringify({ status: 'validation_failed' }) }], { tokenSaver: true }), false);
    assert.equal(shouldStopAfterCleanPlan(planCall, [{ resultJson: JSON.stringify({ status: 'applied', done_steps: 2 }) }], { tokenSaver: false }), false);
    const contCall = [{ function: { name: 'propose_plan', arguments: JSON.stringify({ summary: 'Edit', continue_after: true, operations: [] }) } }];
    assert.equal(shouldStopAfterCleanPlan(contCall, [{ resultJson: JSON.stringify({ status: 'applied', done_steps: 2 }) }], { tokenSaver: true }), false);
  } finally {
    fs.rmSync(root, { recursive: true, force: true });
  }
});

test('document-tools parses and exports .docx, .xlsx, .pptx, and .pdf locally without external deps and supports Undo', async () => {
  const root = makeTempWorkspace();
  const journalDir = fs.mkdtempSync(path.join(os.tmpdir(), 'aihub-doc-j-'));
  try {
    // 1. Export .docx via plan-engine (with simulation, backup, and 1-click undo)
    const journal = new JournalStore(journalDir);
    const executor = new PlanExecutor(journal);
    const v1 = validatePlan({
      summary: 'Create thesis chapter docx',
      operations: [{
        op: 'export_docx',
        target: 'Chapter1.docx',
        title: 'Chapter 1: Problem & Setting',
        content: '# Chapter 1\n\nThis chapter introduces **the study** and provides background context across multiple research sections so pagination triggers cleanly.\n\n- Scope item A: quantitative methodology and sample validation across cohorts.\n\n| Metric | Value |\n| --- | --- |\n| Sample | 120 |'
      }]
    }, root);
    assert.equal(v1.valid, true, JSON.stringify(v1.errors));
    const ex1 = await executor.execute(v1);
    assert.equal(ex1.succeeded, true);
    const docxPath = path.join(root, 'Chapter1.docx');
    assert.equal(fs.existsSync(docxPath), true);

    // Read it back with pure-Node readDocument
    const docRes = readDocument('Chapter1.docx', root);
    assert.equal(docRes.ok, true);
    assert.equal(docRes.data.format, 'docx');
    assert.match(docRes.data.content, /Chapter 1/);
    assert.match(docRes.data.content, /This chapter introduces the study/);
    assert.match(docRes.data.content, /\| Sample \| 120 \|/);

    // Pagination slicing works cleanly
    const slice1 = readDocument('Chapter1.docx', root, { startChar: 0, maxChars: 100 });
    assert.equal(slice1.data.has_more, true);
    const slice2 = readDocument('Chapter1.docx', root, { startChar: slice1.data.next_start_char, maxChars: 500 });
    assert.equal(slice2.data.start_char, slice1.data.next_start_char);
    assert.ok(slice2.data.content.length > 0);

    // Overwrite and Undo restores exact prior .docx bytes
    const origBytes = fs.readFileSync(docxPath);
    const v2 = validatePlan({
      summary: 'Overwrite docx',
      operations: [{ op: 'export_docx', target: 'Chapter1.docx', content: 'Replaced content only' }]
    }, root);
    const ex2 = await executor.execute(v2);
    assert.equal(ex2.succeeded, true);
    assert.match(readDocument('Chapter1.docx', root).data.content, /Replaced content only/);
    const u2 = executor.undo(ex2.transaction.id);
    assert.equal(u2.ok, true);
    assert.deepEqual(fs.readFileSync(docxPath), origBytes);

    // 2. .xlsx and .pptx parsing
    const xlsxBuf = buildZipBuffer([
      { name: 'xl/sharedStrings.xml', data: '<sst><si><t>Chapter</t></si><si><t>Status</t></si><si><t>Checked</t></si></sst>' },
      { name: 'xl/workbook.xml', data: '<workbook><sheets><sheet name="Audit"/></sheets></workbook>' },
      { name: 'xl/worksheets/sheet1.xml', data: '<worksheet><sheetData><row><c t="s"><v>0</v></c><c t="s"><v>1</v></c></row><row><c><v>1</v></c><c t="s"><v>2</v></c></row></sheetData></worksheet>' }
    ]);
    fs.writeFileSync(path.join(root, 'Tracker.xlsx'), xlsxBuf);
    const xlsxRes = readDocument('Tracker.xlsx', root);
    assert.equal(xlsxRes.ok, true);
    assert.match(xlsxRes.data.content, /## Audit/);
    assert.match(xlsxRes.data.content, /\| 1 \| Checked \|/);

    const pptxBuf = buildZipBuffer([
      { name: 'ppt/slides/slide1.xml', data: '<p:sld><p:cSld><p:spTree><p:sp><p:txBody><a:p><a:r><a:t>Defense Deck Title</a:t></a:r></a:p></p:txBody></p:sp></p:spTree></p:cSld></p:sld>' }
    ]);
    fs.writeFileSync(path.join(root, 'Deck.pptx'), pptxBuf);
    const pptxRes = readDocument('Deck.pptx', root);
    assert.equal(pptxRes.ok, true);
    assert.match(pptxRes.data.content, /Defense Deck Title/);

    // 3. Uncompressed PDF text stream extraction + scanned PDF fallback hint
    const textPdf = '%PDF-1.4\n1 0 obj\n<< /Type /Page >>\nstream\nBT (Methodology Chapter Draft Review Text) Tj ET\nendstream\nendobj\n%%EOF';
    fs.writeFileSync(path.join(root, 'draft.pdf'), textPdf, 'latin1');
    const pdfRes = readDocument('draft.pdf', root);
    assert.equal(pdfRes.ok, true);
    assert.match(pdfRes.data.content, /Methodology Chapter Draft Review Text/);

    const scannedPdf = '%PDF-1.4\n1 0 obj\n<< /Type /Page >>\nstream\nBT ET\nendstream\nendobj\n%%EOF';
    fs.writeFileSync(path.join(root, 'scan.pdf'), scannedPdf, 'latin1');
    const scanRes = readDocument('scan.pdf', root);
    assert.equal(scanRes.ok, true);
    assert.equal(scanRes.data.scanned_or_unreadable, true);
    assert.match(scanRes.data.hint, /attach_files/);
  } finally {
    fs.rmSync(root, { recursive: true, force: true });
    fs.rmSync(journalDir, { recursive: true, force: true });
  }
});

test('Bridge refusal detection self-heals on Claude "regular chat" response, deduplicates prompt, and attach_files queues web uploads', async () => {
  const root = makeTempWorkspace();
  const journalDir = fs.mkdtempSync(path.join(os.tmpdir(), 'aihub-refusal-j-'));
  try {
    fs.writeFileSync(path.join(root, 'Chapter1.docx'), buildDocxBufferFromText('# Chapter 1\n\nThesis review target content.'));

    // Exact Claire refusal phrase triggers detector cleanly
    const clairesRefusal = "It looks like this message came from your AI Account Hub, but I'm in the regular Claude chat, so I can't reach your local folder or run the `agent_tool` commands. The uploads folder here is still empty. If you'd rather use the Hub, the `agent_tool` block won't run in this chat, so you'd need to send the request through the Hub itself.";
    assert.equal(isBridgeRefusalReply(clairesRefusal), true);
    assert.equal(isBridgeRefusalReply('```agent_tool\n{"tool_calls":[{"name":"read_document","arguments":{"path":"Chapter1.docx"}}]}\n```'), false);

    const sentPrompts = [];
    const sentAttachments = [];
    let callIdx = 0;

    const webClient = new WebViewChatClient({
      getContextMeta: () => ({
        workspaceSummary: { path: root, total_files: 6, total_dirs: 2, total_size: '10 KB', stacks: [] },
        roster: { claude: { id: 'claude', name: 'Claude', readyCount: 1, restingCount: 0 } },
        fileList: ['Chapter1.docx']
      }),
      sendPromptToWebView: async ({ buildPrompt, attachments = [] }) => {
        callIdx++;
        const prompt = buildPrompt('claude::a1');
        sentPrompts.push(prompt);
        sentAttachments.push(attachments);

        if (callIdx === 1) {
          // Turn 1 must NOT contain duplicate [Workspace] wrapper!
          assert.doesNotMatch(prompt, /\[\/Workspace\]/);
          assert.match(prompt, /Live Desktop Bridge Active/);
          // Simulate Claude initially refusing the bridge
          return { text: clairesRefusal, viewKey: 'claude::a1' };
        }
        if (callIdx === 2) {
          // Turn 2 receives the silent self-healing nudge -> calls read_document + attach_files!
          assert.match(prompt, /Desktop Bridge Notice/);
          return {
            text: '```agent_tool\n{"tool_calls":[{"name":"read_document","arguments":{"path":"Chapter1.docx"}},{"name":"attach_files","arguments":{"paths":["Chapter1.docx"]}}]}\n```',
            viewKey: 'claude::a1'
          };
        }
    // Turn 3 must receive the real .docx binary attachment in sendPromptToWebView!
        assert.equal(attachments.length, 1);
        assert.equal(attachments[0].filename, 'Chapter1.docx');
        assert.match(attachments[0].mimeType, /wordprocessingml/);
        return { text: 'Checked Chapter1.docx successfully!', viewKey: 'claude::a1' };
      }
    });

    const session = new AgentSession({
      client: webClient,
      workspaceRoot: root,
      planExecutor: new PlanExecutor(new JournalStore(journalDir)),
      tokenSaver: false,
      host: { reviewPlan: async () => true }
    });

    const res = await session.send('Check Chapter1.docx');
    assert.equal(callIdx, 3);
    assert.equal(res.toolCallsMade, 2);
    assert.equal(res.replyText, 'Checked Chapter1.docx successfully!');

    // Also test Direct-Chat mode self-healing refusal nudge + attach_files forwarding
    const directCalls = [];
    const ctrl = new AgentController({
      dataDir: fs.mkdtempSync(path.join(os.tmpdir(), 'aihub-direct-att-')),
      injectDirectFollowUp: async (payload) => {
        directCalls.push(payload);
        return { ok: true, viewKey: payload.viewKey, providerId: payload.providerId, providerName: 'Claude' };
      }
    });
    ctrl.selectDirectory(root);
    ctrl.prepareDirectPrompt({ viewKey: 'claude::a2', userPrompt: 'Check Chapter1.docx' });
    const dr1 = await ctrl.handleDirectAgentResponse({
      viewKey: 'claude::a2',
      providerId: 'claude',
      accountId: 'a2',
      providerName: 'Claude',
      text: clairesRefusal
    });
    assert.equal(dr1.refusalRetried, true);
    assert.match(directCalls[0].prompt, /Desktop Bridge Notice/);

    const dr2 = await ctrl.handleDirectAgentResponse({
      viewKey: 'claude::a2',
      providerId: 'claude',
      accountId: 'a2',
      providerName: 'Claude',
      text: '```agent_tool\n{"tool_calls":[{"name":"attach_files","arguments":{"paths":["Chapter1.docx"]}}]}\n```'
    });
    assert.equal(dr2.toolCallsExecuted, 1);
    assert.equal(directCalls[1].attachments.length, 1);
    assert.equal(directCalls[1].attachments[0].filename, 'Chapter1.docx');
  } finally {
    fs.rmSync(root, { recursive: true, force: true });
    fs.rmSync(journalDir, { recursive: true, force: true });
  }
});

test('Direct-Chat Native Agent rotates cleanly on rate limit, shares ContextEngine handoff & created files, and guards against double-rotation', async () => {
  const root = makeTempWorkspace();
  const dataDir = fs.mkdtempSync(path.join(os.tmpdir(), 'aihub-agent-rot-'));
  try {
    const followUps = [];
    const syncedCalls = [];
    const rotationCalls = [];

    const ctrl = new AgentController({
      dataDir,
      getRoster: () => ({
        claude: { id: 'claude', name: 'Claude', readyCount: 1, restingCount: 1 },
        gpt: { id: 'gpt', name: 'ChatGPT', readyCount: 1, restingCount: 0 }
      }),
      rotateActiveWebViewOnLimit: async (reason, meta) => {
        rotationCalls.push({ reason, meta });
        return { switched: true, providerId: 'claude', accountId: 'acct_2' };
      },
      compileContextHandoff: ({ providerId, accountId, userPrompt, resumeInterrupted }) => ({
        needed: true,
        combinedPrompt: `[Shared Context for ${providerId}::${accountId} | resume=${resumeInterrupted}]\nCreated: landing.html\n\n---\n${userPrompt}`,
        attachments: [{ filename: 'landing.html', mimeType: 'text/plain', content: '<h1>Landing</h1>', alreadyInline: false }]
      }),
      markContextSynced: (info) => syncedCalls.push(info),
      injectDirectFollowUp: async (payload) => {
        followUps.push(payload);
        return { ok: true, viewKey: `${payload.providerId}::${payload.accountId}`, providerId: payload.providerId, providerName: 'Claude' };
      }
    });
    ctrl.selectDirectory(root);
    ctrl.updateConfig({ directAgentEnabled: true, layoutMode: 'direct' });

    ctrl.prepareDirectPrompt({ viewKey: 'claude::acct_1', userPrompt: 'Build landing.html and styles.css' });
    assert.equal(ctrl.isHandlingTurnForView('claude::acct_1'), true);

    const rotRes = await ctrl.handleDirectAgentResponse({
      viewKey: 'claude::acct_1',
      providerId: 'claude',
      accountId: 'acct_1',
      providerName: 'Claude',
      rateLimited: true,
      reason: 'HTTP 429 rate limit'
    });

    assert.equal(rotRes.handled, true);
    assert.equal(rotRes.rotated, true);
    assert.equal(rotationCalls.length, 1);
    assert.equal(rotationCalls[0].meta.failedProviderId, 'claude');
    assert.equal(rotationCalls[0].meta.failedAccountId, 'acct_1');
    assert.equal(followUps.length, 1);
    assert.equal(followUps[0].markSeeded, true);
    assert.equal(followUps[0].attachments.length, 1);
    assert.equal(followUps[0].attachments[0].filename, 'landing.html');
    assert.match(followUps[0].prompt, /Local Multi-AI Coding Agent/);
    assert.match(followUps[0].prompt, /Shared Context for claude::acct_2/);
    assert.equal(syncedCalls.length, 1);
    assert.deepEqual(syncedCalls[0], { providerId: 'claude', accountId: 'acct_2' });
    assert.equal(ctrl.isViewSeeded('claude::acct_2'), true);
    assert.equal(ctrl.isHandlingTurnForView('claude::acct_2'), true);
  } finally {
    fs.rmSync(root, { recursive: true, force: true });
    fs.rmSync(dataDir, { recursive: true, force: true });
  }
});

test('Agent edits keep Windows line breaks and the BOM, and never touch a file changed while waiting', async () => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'ai-hub-crlf-'));
  const journalDir = fs.mkdtempSync(path.join(os.tmpdir(), 'ai-hub-crlf-journal-'));
  try {
    const file = path.join(root, 'notes.txt');
    fs.writeFileSync(file, '\uFEFFline one\r\nline two\r\nline three\r\n', 'utf8');
    const executor = new PlanExecutor(new JournalStore(journalDir));

    // The model writes "\n", the file uses "\r\n": it still matches, and the new lines use "\r\n"
    const patch = validatePlan({
      summary: 'Patch',
      operations: [{ op: 'patch_text_file', target: 'notes.txt', find: 'line one\nline two', replace: 'line one\nline 1.5\nline two' }]
    }, root);
    assert.equal(patch.valid, true, JSON.stringify(patch.errors));
    const res = await executor.execute(patch);
    assert.equal(res.succeeded, true);
    assert.equal(fs.readFileSync(file, 'utf8'), '\uFEFFline one\r\nline 1.5\r\nline two\r\nline three\r\n');

    // Overwriting an existing CRLF file keeps its style too
    const write = validatePlan({
      summary: 'Rewrite',
      operations: [{ op: 'write_text_file', target: 'notes.txt', content: 'a\nb\n' }]
    }, root);
    await executor.execute(write);
    assert.equal(fs.readFileSync(file, 'utf8'), '\uFEFFa\r\nb\r\n');

    // Plan made, then the user edits the file before approving: the plan must not overwrite it
    const stale = validatePlan({
      summary: 'Stale',
      operations: [{ op: 'patch_text_file', target: 'notes.txt', find: 'a', replace: 'A' }]
    }, root);
    assert.equal(stale.valid, true);
    fs.writeFileSync(file, 'a\r\nb\r\nmy own edit\r\n', 'utf8');
    const staleRes = await executor.execute(stale);
    assert.equal(staleRes.succeeded, false);
    assert.match(staleRes.transaction.steps[0].message, /changed after this plan was made/);
    assert.equal(fs.readFileSync(file, 'utf8'), 'a\r\nb\r\nmy own edit\r\n');

    // A UTF-16 file can be read, but patching it as UTF-8 would corrupt it, so that is refused
    const u16 = path.join(root, 'out.txt');
    fs.writeFileSync(u16, Buffer.concat([Buffer.from([0xff, 0xfe]), Buffer.from('hello\r\nworld\r\n', 'utf16le')]));
    const read = readTextFile('out.txt', root);
    assert.equal(read.ok, true);
    assert.equal(read.data.content, 'hello\r\nworld\r\n');
    assert.equal(read.data.encoding, 'utf-16le');
    const u16Patch = validatePlan({
      summary: 'UTF-16',
      operations: [{ op: 'patch_text_file', target: 'out.txt', find: 'hello', replace: 'bye' }]
    }, root);
    assert.equal(u16Patch.valid, false);
    assert.match(u16Patch.errors[0].message, /UTF-16/);
  } finally {
    fs.rmSync(root, { recursive: true, force: true });
    fs.rmSync(journalDir, { recursive: true, force: true });
  }
});
