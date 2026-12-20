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
  PlanExecutor,
  buildUnifiedDiffRows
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
    // Diff line counts: patch (+1 -1), new helper.js (+1 -0), delete docs/notes.md (+0 -2)
    assert.equal(good.operations.find((o) => o.op === 'patch_text_file').linesAdded, 1);
    assert.equal(good.operations.find((o) => o.op === 'patch_text_file').linesRemoved, 1);
    assert.equal(good.operations.find((o) => o.op === 'write_text_file').linesAdded, 1);
    assert.equal(good.operations.find((o) => o.op === 'write_text_file').linesRemoved, 0);
    assert.equal(good.operations.find((o) => o.op === 'delete_file').linesAdded, 0);
    assert.equal(good.operations.find((o) => o.op === 'delete_file').linesRemoved, 2);
    assert.equal(good.totalLinesAdded, 2);
    assert.equal(good.totalLinesRemoved, 3);

    // Execute
    const execRes = await executor.execute(good);
    assert.equal(execRes.succeeded, true);
    assert.equal(execRes.transaction.totalLinesAdded, 2);
    assert.equal(execRes.transaction.totalLinesRemoved, 3);

    const diffCtrl = new AgentController({ dataDir: journalDir });
    diffCtrl.journalStore = journal;
    const diffRes = diffCtrl.getTransactionDiff(execRes.transaction.id);
    assert.equal(diffRes.ok, true);
    assert.equal(diffRes.linesAdded, 2);
    assert.equal(diffRes.linesRemoved, 3);
    const patchedDiff = diffRes.files.find((f) => f.relativePath === 'src/index.js');
    assert.ok(patchedDiff);
    assert.ok(patchedDiff.rows.some((r) => r.kind === 'del' && r.text.includes('Hello ${name}')));
    assert.ok(patchedDiff.rows.some((r) => r.kind === 'add' && r.text.includes('Hi ${name}!')));
    assert.equal(diffCtrl.getTransactionDiff('tx_missing_nope').ok, false);
    diffCtrl.flushConversations();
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
      completeStreaming: async (messages, tools) => {
        round++;
        if (round === 1) {
          assert.match(messages[0].content, /native local tools supplied with each request/i);
          assert.match(messages[0].content, /do not substitute general instructions or code snippets/i);
          assert.ok(tools.some((tool) => tool.function.name === 'propose_plan'));
        }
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

test('AgentController keeps conversations separate by folder and restores a selected conversation', async () => {
  const firstFolder = makeTempWorkspace();
  const secondFolder = makeTempWorkspace();
  const dataDir = fs.mkdtempSync(path.join(os.tmpdir(), 'aihub-agent-conversations-'));
  let ctrl = null;
  let reloaded = null;
  let freshChats = 0;
  try {
    ctrl = new AgentController({
      dataDir,
      startFreshActiveChat: async () => { freshChats++; }
    });
    const selected = ctrl.selectDirectory(firstFolder);
    assert.equal(selected.ok, true);
    const firstConversationId = selected.state.conversationId;
    ctrl.messages.push({
      id: 'first-user',
      role: 'user',
      text: 'Inspect this folder',
      timestamp: Date.now()
    });
    ctrl.messages.push({
      id: 'first-image',
      role: 'image_result',
      text: 'Saved image',
      dataUrl: 'data:image/png;base64,private-image-data'
    });
    ctrl.session = {
      workspaceRoot: path.resolve(firstFolder),
      messages: [
        { role: 'system', content: 'system prompt' },
        { role: 'user', content: 'Inspect this folder' }
      ]
    };
    assert.equal(ctrl.flushConversations(), true);

    const created = await ctrl.startNewConversation();
    assert.equal(created.ok, true);
    assert.notEqual(created.state.conversationId, firstConversationId);
    assert.equal(created.state.messages.length, 0);
    assert.equal(freshChats, 1);
    ctrl.messages.push({
      id: 'second-user',
      role: 'user',
      text: 'Start a separate thread',
      timestamp: Date.now()
    });
    assert.equal(ctrl.flushConversations(), true);

    const switchedFolder = ctrl.selectDirectory(secondFolder);
    assert.equal(switchedFolder.ok, true);
    assert.equal(switchedFolder.state.conversations.length, 1);
    assert.equal(switchedFolder.state.messages.length, 0);

    reloaded = new AgentController({ dataDir });
    const returnedToFirstFolder = reloaded.selectDirectory(firstFolder);
    assert.equal(returnedToFirstFolder.ok, true);
    assert.equal(returnedToFirstFolder.state.conversationId, created.state.conversationId);
    assert.equal(returnedToFirstFolder.state.messages[0].text, 'Start a separate thread');

    const reopened = await reloaded.selectConversation(firstConversationId);
    assert.equal(reopened.ok, true);
    assert.equal(reopened.state.messages[0].text, 'Inspect this folder');
    assert.equal(reopened.state.messages[1].dataUrl, undefined);
    assert.deepEqual(reloaded._ensureSession().messages, [
      { role: 'system', content: 'system prompt' },
      { role: 'user', content: 'Inspect this folder' }
    ]);

    const isolatedFolder = reloaded.selectDirectory(secondFolder);
    assert.equal(isolatedFolder.ok, true);
    assert.equal(isolatedFolder.state.conversations.length, 1);
    assert.equal(isolatedFolder.state.messages.length, 0);
    assert.equal(reloaded.flushConversations(), true);
    assert.equal(freshChats, 1);
  } finally {
    if (ctrl) ctrl.flushConversations();
    if (reloaded) reloaded.flushConversations();
    fs.rmSync(firstFolder, { recursive: true, force: true });
    fs.rmSync(secondFolder, { recursive: true, force: true });
    fs.rmSync(dataDir, { recursive: true, force: true });
  }
});

test('AgentController renames and deletes conversations only within their project folder', async () => {
  const root = makeTempWorkspace();
  const dataDir = fs.mkdtempSync(path.join(os.tmpdir(), 'aihub-agent-conversation-actions-'));
  let ctrl = null;
  try {
    ctrl = new AgentController({ dataDir });
    const selected = await ctrl.selectWorkspaceFolder(root);
    const firstId = selected.state.conversationId;
    assert.equal(selected.state.projects.length, 1);
    assert.equal(selected.state.projects[0].dir, path.resolve(root));
    const second = await ctrl.startNewConversation();
    const secondId = second.state.conversationId;

    const renamed = ctrl.renameConversation(firstId, 'Planning thread', root);
    assert.equal(renamed.ok, true);
    assert.equal(renamed.state.projects[0].conversations.find((item) => item.id === firstId).title, 'Planning thread');
    assert.equal(ctrl.renameConversation(firstId, 'Wrong folder', path.join(root, 'other')).ok, false);

    const beforePinUpdatedAt = renamed.state.projects[0].conversations.find((item) => item.id === firstId).updatedAt;
    const pinned = ctrl.setConversationPinned(firstId, true, root);
    assert.equal(pinned.ok, true);
    const pinnedItem = pinned.state.projects[0].conversations.find((item) => item.id === firstId);
    assert.equal(pinnedItem.pinned, true);
    assert.equal(pinnedItem.updatedAt, beforePinUpdatedAt);
    assert.equal(ctrl.setConversationPinned(firstId, false, path.join(root, 'other')).ok, false);

    const reloadedPinCtrl = new AgentController({ dataDir });
    const reloadedConv = reloadedPinCtrl.getState().projects[0].conversations.find((item) => item.id === firstId);
    assert.equal(reloadedConv.pinned, true);
    reloadedPinCtrl.flushConversations();

    const unpinned = ctrl.setConversationPinned(firstId, false, root);
    assert.equal(unpinned.ok, true);
    assert.equal(unpinned.state.projects[0].conversations.find((item) => item.id === firstId).pinned, false);

    ctrl.busy = true;
    const blocked = await ctrl.deleteConversation(secondId, root);
    assert.equal(blocked.ok, false);
    ctrl.busy = false;

    const deletedActive = await ctrl.deleteConversation(secondId, root);
    assert.equal(deletedActive.ok, true);
    assert.equal(deletedActive.state.conversationId, firstId);
    assert.equal(deletedActive.state.conversations.length, 1);

    const deletedLast = await ctrl.deleteConversation(firstId, root);
    assert.equal(deletedLast.ok, true);
    assert.equal(deletedLast.state.conversationId, null);
    assert.equal(deletedLast.state.conversations.length, 0);
    const rejectedPrompt = await ctrl.sendPrompt('This should not be lost');
    assert.equal(rejectedPrompt.ok, false);
    assert.match(rejectedPrompt.error, /Start a conversation/);

    const fresh = await ctrl.startNewConversation();
    assert.equal(fresh.ok, true);
    assert.notEqual(fresh.state.conversationId, firstId);
    assert.notEqual(fresh.state.conversationId, secondId);
  } finally {
    if (ctrl) ctrl.flushConversations();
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

  const modelMention = parseProviderPreferencesFromPrompt(
    'I tried the custom endpoint with gpt-4o, but it does not seem agentic.'
  );
  assert.equal(modelMention.explicitCoding, null, 'a model identifier is not a request to switch providers');
  const manuallySelectedClaude = selectReadyProvider(
    { ...roster, claude: { id: 'claude', name: 'Claude', readyCount: 2, restingCount: 0 } },
    ['claude', ...modelMention.codingOrder],
    { activeProvider: 'claude' }
  );
  assert.equal(manuallySelectedClaude.providerId, 'claude');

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

test('Direct-Chat Native Agent seeds the first turn, frames later requests, runs tools, and resets on new chat', async () => {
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

    // Turn 2 in the same seeded chat explicitly frames the current task without repeating the full protocol header
    const p2 = ctrl.prepareDirectPrompt({ viewKey: 'claude::a1', userPrompt: 'Change title color' });
    assert.equal(p2.armed, true);
    assert.equal(p2.needsWrap, true);
    assert.equal(p2.currentTurnOnly, true);
    assert.match(p2.combinedPrompt, /CURRENT USER REQUEST \(the task to handle now\):\nChange title color/);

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

test('AgentSession queues, summarizes, validates, and removes manual Web AI attachments', () => {
  const session = new AgentSession({
    client: { isWebViewClient: true },
    workspaceRoot: process.cwd(),
    planExecutor: null,
    host: {}
  });
  const base64Data = Buffer.from('image bytes').toString('base64');
  const previewDataUrl = 'data:image/png;base64,AAAA';
  const queued = session.queueAttachments([{
    filename: '../pasted-image.png',
    mimeType: 'image/png',
    base64Data,
    previewDataUrl
  }]);

  assert.equal(queued.ok, true);
  assert.equal(queued.attachments.length, 1);
  assert.equal(queued.attachments[0].filename, 'pasted-image.png');
  assert.equal(queued.attachments[0].bytes, Buffer.byteLength('image bytes'));
  assert.equal(queued.attachments[0].previewDataUrl, previewDataUrl);
  assert.equal(session.consumeQueuedAttachments()[0].base64Data, base64Data);
  assert.deepEqual(session.getQueuedAttachmentSummaries(), []);

  const next = session.queueAttachments([{
    filename: 'notes.txt',
    mimeType: 'text/plain',
    base64Data,
    previewDataUrl: 'data:text/html;base64,PHNjcmlwdD4='
  }]);
  assert.equal(next.attachments[0].previewDataUrl, null);
  assert.equal(session.removeQueuedAttachment(next.attachments[0].id), true);
  assert.deepEqual(session.getQueuedAttachmentSummaries(), []);
  assert.equal(session.queueAttachments([{
    filename: 'bad.txt',
    mimeType: 'text/plain',
    base64Data: 'not base64!'
  }]).ok, false);

  const apiSession = new AgentSession({
    client: {},
    workspaceRoot: process.cwd(),
    planExecutor: null,
    host: {}
  });
  assert.equal(apiSession.queueAttachments([{ filename: 'notes.txt', base64Data }]).ok, false);
});

test('AgentController queues picked files and pasted images for the Web AI chat composer', () => {
  const root = makeTempWorkspace();
  const dataDir = fs.mkdtempSync(path.join(os.tmpdir(), 'aihub-agent-uploads-'));
  try {
    const previewDataUrl = 'data:image/png;base64,AAAA';
    const controller = new AgentController({
      dataDir,
      createAttachmentPreview: (buffer, mimeType) => (
        Buffer.isBuffer(buffer) && mimeType.startsWith('image/') ? previewDataUrl : null
      )
    });
    controller.selectDirectory(root);

    const picked = controller.queueAttachmentFiles([path.join(root, 'docs', 'notes.md')]);
    assert.equal(picked.ok, true);
    assert.equal(picked.state.queuedAttachments[0].filename, 'notes.md');
    const imagePath = path.join(root, 'docs', 'preview.png');
    fs.writeFileSync(imagePath, Buffer.from([1, 2, 3]));
    const pickedImage = controller.queueAttachmentFiles([imagePath]);
    assert.equal(pickedImage.ok, true);
    assert.equal(pickedImage.state.queuedAttachments[1].previewDataUrl, previewDataUrl);

    const rendererPreviewDataUrl = 'data:image/png;base64,BBBB';
    const pasted = controller.queuePastedImages([{
      mimeType: 'image/png',
      base64Data: Buffer.from([1, 2, 3]).toString('base64'),
      previewDataUrl: rendererPreviewDataUrl
    }]);
    assert.equal(pasted.ok, true);
    assert.equal(pasted.state.queuedAttachments.length, 3);
    assert.match(pasted.state.queuedAttachments[2].filename, /^pasted-image-[a-f0-9]+\.png$/);
    assert.equal(pasted.state.queuedAttachments[2].previewDataUrl, rendererPreviewDataUrl);

    const jpegPreviewDataUrl = 'data:image/jpeg;base64,/9j/4AAQSkZJRg==';
    const pastedJpeg = controller.queuePastedImages([{
      mimeType: 'image/png',
      base64Data: Buffer.from([1, 2, 3]).toString('base64'),
      previewDataUrl: jpegPreviewDataUrl
    }]);
    assert.equal(pastedJpeg.ok, true);
    assert.equal(pastedJpeg.state.queuedAttachments[3].previewDataUrl, jpegPreviewDataUrl);

    controller.updateConfig({ transport: 'api' });
    assert.equal(controller.queueAttachmentFiles([path.join(root, 'docs', 'notes.md')]).ok, false);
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

test('AgentController.editAndResendMessage truncates turn history and resends edited prompt', async () => {
  const root = makeTempWorkspace();
  const dataDir = fs.mkdtempSync(path.join(os.tmpdir(), 'aihub-agent-edit-'));
  try {
    const controller = new AgentController({ dataDir });
    controller.selectDirectory(root);
    const session = controller._ensureSession();
    session.messages = [
      { role: 'system', content: 'sys' },
      { role: 'user', content: 'first prompt' },
      { role: 'assistant', content: 'first reply' },
      { role: 'user', content: 'second prompt' },
      { role: 'assistant', content: 'second reply' }
    ];
    controller.messages = [
      { id: 'msg_u1', role: 'user', text: 'first prompt', timestamp: 1 },
      { id: 'msg_a1', role: 'assistant', text: 'first reply', timestamp: 2 },
      { id: 'msg_u2', role: 'user', text: 'second prompt', timestamp: 3 },
      { id: 'msg_a2', role: 'assistant', text: 'second reply', timestamp: 4 }
    ];

    const emptyRes = await controller.editAndResendMessage({ messageId: 'msg_u2', text: '   ' });
    assert.equal(emptyRes.ok, false);
    assert.equal(controller.messages.length, 4);

    const missingRes = await controller.editAndResendMessage({ messageId: 'msg_nope', text: 'x' });
    assert.equal(missingRes.ok, false);
    assert.equal(controller.messages.length, 4);

    controller.busy = true;
    const busyRes = await controller.editAndResendMessage({ messageId: 'msg_u2', text: 'edited' });
    assert.equal(busyRes.ok, false);
    controller.busy = false;

    const sent = [];
    controller.sendPrompt = async (txt) => {
      sent.push(txt);
      controller.messages.push({ id: 'msg_u2_new', role: 'user', text: txt, timestamp: 5 });
      return { ok: true, state: controller.getState() };
    };

    const editRes = await controller.editAndResendMessage({ messageId: 'msg_u2', text: '  second edited  ' });
    assert.equal(editRes.ok, true);
    assert.deepEqual(sent, ['second edited']);
    assert.deepEqual(controller.messages.map((m) => m.text), ['first prompt', 'first reply', 'second edited']);
    assert.deepEqual(session.messages.map((m) => m.content), ['sys', 'first prompt', 'first reply']);

    // Fallback by userOrdinal when messageId is absent
    controller.messages = [
      { role: 'user', text: 'legacy 1', timestamp: 1 },
      { role: 'assistant', text: 'legacy reply 1', timestamp: 2 }
    ];
    session.messages = [
      { role: 'system', content: 'sys' },
      { role: 'user', content: 'legacy 1' },
      { role: 'assistant', content: 'legacy reply 1' }
    ];
    const ordRes = await controller.editAndResendMessage({ userOrdinal: 0, text: 'legacy updated' });
    assert.equal(ordRes.ok, true);
    assert.deepEqual(controller.messages.map((m) => m.text), ['legacy updated']);
    assert.deepEqual(session.messages.map((m) => m.content), ['sys']);
    controller.flushConversations();
  } finally {
    fs.rmSync(root, { recursive: true, force: true });
    fs.rmSync(dataDir, { recursive: true, force: true });
  }
});

test('buildUnifiedDiffRows and AgentController.getTransactionDiff cover all diff states', () => {
  // Pure helper edge cases
  const same = buildUnifiedDiffRows('a\nb\nc\n', 'a\nb\nc\n');
  assert.equal(same.linesAdded, 0);
  assert.equal(same.linesRemoved, 0);
  assert.deepEqual(same.rows, []);

  const inserted = buildUnifiedDiffRows('', 'x\ny\n');
  assert.equal(inserted.linesAdded, 2);
  assert.equal(inserted.linesRemoved, 0);
  assert.equal(inserted.rows[0].kind, 'hunk');

  const deleted = buildUnifiedDiffRows('x\ny\n', '');
  assert.equal(deleted.linesAdded, 0);
  assert.equal(deleted.linesRemoved, 2);

  const manyLines = Array.from({ length: 50 }, (_, i) => `line ${i + 1}`).join('\n');
  const trunc = buildUnifiedDiffRows('', manyLines, { maxRows: 10 });
  assert.equal(trunc.truncated, true);
  assert.equal(trunc.rows.length, 10);

  const root = makeTempWorkspace();
  const dataDir = fs.mkdtempSync(path.join(os.tmpdir(), 'aihub-diff-edge-'));
  try {
    const controller = new AgentController({ dataDir });
    controller.selectDirectory(root);
    const txId = 'tx_edges_1';
    const backupDir = controller.journalStore.backupDirFor(txId);
    fs.mkdirSync(backupDir, { recursive: true });

    const delBackup = path.join(backupDir, 'old.txt');
    const binBackup = path.join(backupDir, 'img.bin');
    const modBackup = path.join(backupDir, 'mod.txt');
    const bigBackup = path.join(backupDir, 'big.txt');
    const modTarget = path.join(root, 'mod.txt');
    const binTarget = path.join(root, 'img.bin');
    const bigTarget = path.join(root, 'big.txt');

    fs.writeFileSync(delBackup, 'bye line 1\nbye line 2\n', 'utf8');
    fs.writeFileSync(binBackup, Buffer.from([0, 1, 2, 3]));
    fs.writeFileSync(binTarget, Buffer.from([0, 1, 2, 4]));
    fs.writeFileSync(modBackup, 'before\n', 'utf8');
    fs.writeFileSync(modTarget, 'after\nmodified externally\n', 'utf8');
    fs.writeFileSync(bigBackup, 'a'.repeat(520 * 1024), 'utf8');
    fs.writeFileSync(bigTarget, 'b'.repeat(520 * 1024), 'utf8');

    const tx = {
      id: txId,
      summary: 'Edge cases',
      workspaceRoot: root,
      undone: false,
      steps: [
        { op: 'create_folder', status: 'done', relativeTarget: 'sub' },
        { op: 'move', status: 'done', relativeTarget: 'a.txt', relativeDestination: 'b.txt' },
        { op: 'rename', status: 'done', relativeTarget: 'c.txt', relativeDestination: 'd.txt' },
        { op: 'copy', status: 'done', relativeTarget: 'e.txt', relativeDestination: 'f.txt' },
        { op: 'export_docx', status: 'done', relativeTarget: 'report.docx', linesAdded: 3, linesRemoved: 0 },
        { op: 'delete_file', status: 'done', relativeTarget: 'old.txt', backupPath: delBackup },
        { op: 'delete_file', status: 'done', relativeTarget: 'missing-del.txt', backupPath: path.join(backupDir, 'nope.txt') },
        { op: 'delete_file', status: 'done', relativeTarget: 'bin-del.bin', backupPath: binBackup },
        { op: 'delete_file', status: 'done', relativeTarget: 'big-del.txt', backupPath: bigBackup },
        { op: 'patch_text_file', status: 'done', relativeTarget: 'img.bin', backupPath: binBackup, target: binTarget },
        { op: 'patch_text_file', status: 'done', relativeTarget: 'big.txt', backupPath: bigBackup, target: bigTarget },
        { op: 'patch_text_file', status: 'done', relativeTarget: 'gone.txt', backupPath: modBackup, target: path.join(root, 'gone.txt') },
        { op: 'patch_text_file', status: 'done', relativeTarget: 'nobak.txt', backupPath: path.join(backupDir, 'missing.bak'), target: modTarget },
        { op: 'patch_text_file', status: 'done', relativeTarget: 'mod.txt', backupPath: modBackup, target: modTarget, resultSize: 6 }
      ]
    };
    controller.journalStore.save(tx);
    const diff = controller.getTransactionDiff(txId);
    assert.equal(diff.ok, true);
    assert.ok(diff.files.some((f) => f.op === 'move' && /Moved from a\.txt to b\.txt/.test(f.note)));
    assert.ok(diff.files.some((f) => f.op === 'copy' && /Copied from e\.txt to f\.txt/.test(f.note)));
    assert.ok(diff.files.some((f) => f.op === 'export_docx' && /DOCX/.test(f.note)));
    assert.ok(diff.files.some((f) => f.relativePath === 'old.txt' && f.linesRemoved === 2));
    assert.ok(diff.files.some((f) => f.relativePath === 'bin-del.bin' && /Binary/.test(f.note)));
    assert.ok(diff.files.some((f) => f.relativePath === 'big-del.txt' && /too large/.test(f.note)));
    assert.ok(diff.files.some((f) => f.relativePath === 'img.bin' && /Binary/.test(f.note)));
    assert.ok(diff.files.some((f) => f.relativePath === 'big.txt' && /too large/.test(f.note)));
    assert.ok(diff.files.some((f) => f.relativePath === 'gone.txt' && /no longer on disk/.test(f.note)));
    assert.ok(diff.files.some((f) => f.relativePath === 'nobak.txt' && /Backup copy unavailable/.test(f.note)));
    const modEntry = diff.files.find((f) => f.relativePath === 'mod.txt');
    assert.equal(modEntry.modifiedSinceApply, true);
    assert.match(modEntry.note, /modified on disk/);

    // Undone transaction branches
    const undoneTxId = 'tx_undone_1';
    const undoneBackupDir = controller.journalStore.backupDirFor(undoneTxId);
    fs.mkdirSync(undoneBackupDir, { recursive: true });
    const undoneDelBackup = path.join(undoneBackupDir, 'old.txt');
    fs.writeFileSync(undoneDelBackup, 'bye line 1\nbye line 2\n', 'utf8');
    const undoneTx = {
      id: undoneTxId,
      summary: 'Undone',
      workspaceRoot: root,
      undone: true,
      steps: [
        { op: 'patch_text_file', status: 'undone', relativeTarget: 'mod.txt', backupPath: modBackup, target: modTarget, createdNewFile: false, linesAdded: 1, linesRemoved: 1 },
        { op: 'write_text_file', status: 'undone', relativeTarget: 'new.txt', target: path.join(root, 'new.txt'), createdNewFile: true, linesAdded: 4, linesRemoved: 0 },
        { op: 'delete_file', status: 'undone', relativeTarget: 'old.txt', backupPath: undoneDelBackup }
      ]
    };
    controller.journalStore.save(undoneTx);
    const undoneDiff = controller.getTransactionDiff(undoneTxId);
    assert.equal(undoneDiff.ok, true);
    assert.equal(undoneDiff.undone, true);
    assert.match(undoneDiff.files.find((f) => f.relativePath === 'mod.txt').note, /undone/i);
    assert.match(undoneDiff.files.find((f) => f.relativePath === 'new.txt').note, /removed by Undo/i);
    assert.match(undoneDiff.files.find((f) => f.relativePath === 'old.txt').note, /deletion was undone/i);
    controller.flushConversations();
  } finally {
    fs.rmSync(root, { recursive: true, force: true });
    fs.rmSync(dataDir, { recursive: true, force: true });
  }
});

test('AgentController covers pinning, queues, config, direct helpers, approvals, and undo', async () => {
  const root = makeTempWorkspace();
  const root2 = makeTempWorkspace();
  const dataDir = fs.mkdtempSync(path.join(os.tmpdir(), 'aihub-ctrl-cov-'));
  try {
    const controller = new AgentController({ dataDir });
    controller.selectDirectory(root);
    const convId = controller.activeConversationId;

    // Pin / unpin conversation + validation
    const pinned = controller.setConversationPinned(convId, true, root);
    assert.equal(pinned.ok, true);
    assert.equal(pinned.state.projects[0].conversations.find((c) => c.id === convId).pinned, true);
    const badPin = controller.setConversationPinned('missing_id', true, root);
    assert.equal(badPin.ok, false);
    controller.setConversationPinned(convId, false, root);

    // Folder conversation switching
    const newInOther = await controller.startNewConversationInFolder(root2);
    assert.equal(newInOther.ok, true);
    const back = await controller.selectConversationInFolder(root, convId);
    assert.equal(back.ok, true);
    assert.equal(controller.activeConversationId, convId);

    // Config updates & refresh
    const st1 = controller.updateConfig({
      transport: 'api',
      layoutMode: 'direct',
      directAgentEnabled: false,
      tokenSaver: false,
      watchDirectChat: false,
      permissionMode: 'allow_some'
    });
    assert.equal(st1.transport, 'api');
    assert.equal(st1.permissionMode, 'allow_some');
    assert.equal(controller.isDirectAgentArmed(), false);
    controller.updateConfig({ transport: 'webview', layoutMode: 'direct', directAgentEnabled: true, tokenSaver: true, watchDirectChat: true, permissionMode: 'turbo' });
    assert.equal(controller.isDirectAgentArmed(), true);
    const refreshed = controller.refreshWorkspace();
    assert.ok(refreshed.workspaceSummary);

    // Seed / direct helpers
    controller.markViewSeeded('view_1');
    assert.equal(controller.isViewSeeded('view_1'), true);
    assert.equal(controller.isHandlingTurnForView('view_1'), false);
    controller.clearSeededView('view_1');
    assert.equal(controller.isViewSeeded('view_1'), false);
    const hdr = controller.buildDirectHandoffHeader('inspect src/index.js');
    assert.match(hdr, /Workspace|project|index\.js/i);
    controller.markDirectUserSent({ viewKey: 'view_1', userPrompt: 'hello' });
    const prep = controller.prepareDirectPrompt({ viewKey: 'view_2', userPrompt: 'hi' });
    assert.equal(prep.armed, true);
    assert.equal(typeof prep.needsWrap, 'boolean');
    await controller.startFreshChat();

    // Message queue lifecycle + cap
    const q1 = controller.enqueueMessage('queued 1');
    assert.equal(q1.ok, true);
    const qId = q1.state.queuedMessages[0].id;
    const afterRemove = controller.removeQueuedMessage(qId);
    assert.equal(afterRemove.queuedMessages.length, 0);
    for (let i = 0; i < 10; i++) {
      assert.equal(controller.enqueueMessage(`m${i}`).ok, true);
    }
    assert.equal(controller.enqueueMessage('overflow').ok, false);
    const cleared = controller.clearQueue();
    assert.equal(cleared.queuedMessages.length, 0);

    // Dismiss cards & drafts
    controller.detectedDirectDraft = { id: 'd1', providerName: 'Claude', fileCount: 1, files: ['a.js'] };
    controller.dismissDirectDraft();
    assert.equal(controller.detectedDirectDraft, null);
    controller.lastCommandOutput = { command: 'ls', exitCode: 0 };
    controller.lastImagePreview = { text: 'img' };
    controller.dismissActivityCards();
    assert.equal(controller.lastCommandOutput, null);
    assert.equal(controller.lastImagePreview, null);

    // Approval resolvers
    assert.equal(controller.respondToPlan('nope', true).ok, false);
    assert.equal(controller.respondToCommand('nope', true).ok, false);
    const planPromise = controller._requestPlanApproval({ summary: 's', operations: [], isDestructive: false });
    const planId = controller.pendingPlan.planId;
    assert.equal(controller.respondToPlan(planId, true).ok, true);
    assert.equal(await planPromise, true);

    controller.updateConfig({ permissionMode: 'supervised' });
    const cmdPromise = controller._requestCommandApproval({ command: 'rm -rf /', reason: 'test', cwd: root });
    const cmdId = controller.pendingCommand.cmdId;
    const needsConfirm = controller.respondToCommand(cmdId, true, { confirmedHighRisk: false });
    assert.equal(needsConfirm.ok, false);
    assert.equal(needsConfirm.needsHighRiskConfirmation, true);
    assert.equal(controller.respondToCommand(cmdId, true, { confirmedHighRisk: true }).ok, true);
    assert.equal(await cmdPromise, true);

    // Undo via controller & state cleanup
    const plan = validatePlan({ summary: 'edit', operations: [{ op: 'write_text_file', target: 'cov.txt', content: 'hello\n' }] }, root);
    const execRes = await controller.planExecutor.execute(plan);
    controller._recordPlanExecution(execRes);
    const undoRes = controller.undoTransaction(execRes.transaction.id);
    assert.equal(undoRes.ok, true);
    assert.equal(controller.messages.some((m) => m.transactionId === execRes.transaction.id && m.undone === true), true);

    controller.stopRun();
    controller.resetChat();
    assert.equal(controller.messages.length, 0);
    controller.removeRecentDirectory(root2);
    controller.flushConversations();
  } finally {
    fs.rmSync(root, { recursive: true, force: true });
    fs.rmSync(root2, { recursive: true, force: true });
    fs.rmSync(dataDir, { recursive: true, force: true });
  }
});

test('plan-engine validates and undoes move, rename, copy, delete, create_folder, and error paths', async () => {
  const root = makeTempWorkspace();
  const journalDir = fs.mkdtempSync(path.join(os.tmpdir(), 'aihub-plan-ops-'));
  try {
    const executor = new PlanExecutor(new JournalStore(journalDir));
    fs.writeFileSync(path.join(root, 'alpha.txt'), 'alpha content\n', 'utf8');
    fs.writeFileSync(path.join(root, 'beta.txt'), 'beta content\n', 'utf8');

    // Validation errors for malformed plans
    assert.equal(validatePlan({}, root).valid, false);
    assert.equal(validatePlan({ summary: 'empty', operations: [] }, root).valid, false);
    assert.equal(validatePlan({ summary: 'bad op', operations: [{ op: 'teleport_file', target: 'alpha.txt' }] }, root).valid, false);
    assert.equal(validatePlan({ summary: 'bad escape', operations: [{ op: 'write_text_file', target: '../escape.txt', content: 'nope' }] }, root).valid, false);
    assert.equal(validatePlan({ summary: 'missing find', operations: [{ op: 'patch_text_file', target: 'alpha.txt', find: 'NOT_PRESENT', replace: 'x' }] }, root).valid, false);
    assert.equal(validatePlan({ summary: 'missing move src', operations: [{ op: 'move', target: 'no-such.txt', destination: 'x.txt' }] }, root).valid, false);
    assert.equal(validatePlan({ summary: 'rename missing', operations: [{ op: 'rename', target: 'no-such.txt', new_name: 'y.txt' }] }, root).valid, false);
    assert.equal(validatePlan({ summary: 'del missing', operations: [{ op: 'delete_file', target: 'no-such.txt' }] }, root).valid, false);
    assert.equal(validatePlan({ summary: 'copy collide', operations: [{ op: 'copy', target: 'alpha.txt', destination: 'beta.txt' }] }, root).valid, false);

    // Valid multi-op plan: create_folder, copy, rename, move, delete_file, overwrite=false check
    const plan = validatePlan({
      summary: 'Multi-op batch',
      operations: [
        { op: 'create_folder', target: 'archive' },
        { op: 'copy', target: 'alpha.txt', destination: 'alpha-copy.txt' },
        { op: 'rename', target: 'beta.txt', new_name: 'beta-renamed.txt' },
        { op: 'move', target: 'alpha-copy.txt', destination: 'archive/alpha-copy.txt' },
        { op: 'delete_file', target: 'alpha.txt' }
      ]
    }, root);
    assert.equal(plan.valid, true);
    const execRes = await executor.execute(plan);
    assert.equal(execRes.succeeded, true);
    assert.equal(fs.existsSync(path.join(root, 'archive', 'alpha-copy.txt')), true);
    assert.equal(fs.existsSync(path.join(root, 'beta-renamed.txt')), true);
    assert.equal(fs.existsSync(path.join(root, 'alpha.txt')), false);

    // Undo restores all operations cleanly
    const undoRes = executor.undo(execRes.transaction.id);
    assert.equal(undoRes.ok, true);
    assert.equal(fs.existsSync(path.join(root, 'alpha.txt')), true);
    assert.equal(fs.existsSync(path.join(root, 'beta.txt')), true);
    assert.equal(fs.existsSync(path.join(root, 'beta-renamed.txt')), false);
    assert.equal(fs.existsSync(path.join(root, 'archive', 'alpha-copy.txt')), false);

    // Re-undo returns error
    assert.equal(executor.undo(execRes.transaction.id).ok, false);
    assert.equal(executor.undo('tx_nonexistent').ok, false);
  } finally {
    fs.rmSync(root, { recursive: true, force: true });
    fs.rmSync(journalDir, { recursive: true, force: true });
  }
});

test('AgentSession covers read/list/search/info/find/unknown tools and plan rejection', async () => {
  const root = makeTempWorkspace();
  const journalDir = fs.mkdtempSync(path.join(os.tmpdir(), 'aihub-sess-cov-'));
  try {
    fs.writeFileSync(path.join(root, 'sample.js'), 'const greeting = "hello world";\nconsole.log(greeting);\n', 'utf8');
    let step = 0;
    const replies = [
      {
        message: {
          role: 'assistant',
          content: '',
          tool_calls: [
            { id: 't1', type: 'function', function: { name: 'list_directory', arguments: JSON.stringify({ path: '.' }) } },
            { id: 't2', type: 'function', function: { name: 'get_info', arguments: JSON.stringify({ path: 'sample.js' }) } },
            { id: 't3', type: 'function', function: { name: 'find_files', arguments: JSON.stringify({ pattern: '*.js' }) } },
            { id: 't4', type: 'function', function: { name: 'search_text', arguments: JSON.stringify({ query: 'greeting' }) } },
            { id: 't5', type: 'function', function: { name: 'read_text_file', arguments: JSON.stringify({ path: 'sample.js' }) } },
            { id: 't6', type: 'function', function: { name: 'unknown_tool_xyz', arguments: '{}' } }
          ]
        }
      },
      { message: { role: 'assistant', content: 'Checked all files.' } }
    ];
    const client = {
      label: 'TestAI',
      completeStreaming: async () => replies[step++] || { message: { role: 'assistant', content: 'done' } }
    };
    const executor = new PlanExecutor(new JournalStore(journalDir));
    const activities = [];
    const session = new AgentSession({
      client,
      workspaceRoot: root,
      planExecutor: executor,
      host: {
        onActivity: (a) => activities.push(a),
        reviewPlan: async () => false
      }
    });
    const res = await session.send('inspect project');
    assert.match(res.replyText, /Checked all files/);
    assert.ok(res.toolCallsMade >= 6);
    assert.ok(activities.length > 0);
  } finally {
    fs.rmSync(root, { recursive: true, force: true });
    fs.rmSync(journalDir, { recursive: true, force: true });
  }
});

test('read-only code-assist turns withhold mutating tools and block tool and code-block writes', async () => {
  const root = makeTempWorkspace();
  const journalDir = fs.mkdtempSync(path.join(os.tmpdir(), 'aihub-readonly-'));
  const original = 'keep this file unchanged\n';
  fs.writeFileSync(path.join(root, 'README.md'), original, 'utf8');
  try {
    const executor = new PlanExecutor(new JournalStore(journalDir));
    let round = 0;
    let approvalCalls = 0;
    const session = new AgentSession({
      client: {
        label: 'ReadOnlyTest',
        completeStreaming: async (messages, tools) => {
          round++;
          assert.ok(tools.some((tool) => tool.function.name === 'read_text_file'));
          assert.ok(!tools.some((tool) => tool.function.name === 'propose_plan'));
          assert.ok(!tools.some((tool) => tool.function.name === 'run_command'));
          if (round === 1) {
            return {
              message: {
                role: 'assistant',
                content: null,
                tool_calls: [{
                  id: 'readonly_write',
                  type: 'function',
                  function: {
                    name: 'propose_plan',
                    arguments: JSON.stringify({
                      summary: 'Change README',
                      operations: [{ op: 'write_text_file', target: 'README.md', content: 'changed\n' }]
                    })
                  }
                }]
              }
            };
          }
          assert.match(messages[messages.length - 1].content, /not available in read-only mode/i);
          return { message: { role: 'assistant', content: 'Reviewed without changing files.' } };
        }
      },
      workspaceRoot: root,
      planExecutor: executor,
      host: { reviewPlan: async () => { approvalCalls++; return true; } }
    });

    const result = await session.send('Review README.md', { readOnly: true });
    assert.match(result.replyText, /Reviewed without changing files/);
    assert.equal(approvalCalls, 0);
    assert.equal(fs.readFileSync(path.join(root, 'README.md'), 'utf8'), original);

    const recoverySession = new AgentSession({
      client: {
        label: 'ReadOnlyRecoveryTest',
        completeStreaming: async () => ({
          message: { role: 'assistant', content: 'Here is an example.' },
          domArtifacts: [{ filename: 'generated.js', content: 'const generated = true;\n'.repeat(4) }]
        })
      },
      workspaceRoot: root,
      planExecutor: executor,
      host: { reviewPlan: async () => { approvalCalls++; return true; } }
    });
    await recoverySession.send('Explain this project', { readOnly: true });
    assert.equal(approvalCalls, 0);
    assert.equal(fs.existsSync(path.join(root, 'generated.js')), false);
  } finally {
    fs.rmSync(root, { recursive: true, force: true });
    fs.rmSync(journalDir, { recursive: true, force: true });
  }
});

test('OpenAiCompatibleClient lists models, streams SSE, and retries rate limits', async () => {
  const { OpenAiCompatibleClient } = require('../src/agent/chat-client');
  let calls = 0;
  const fakeFetch = async (url) => {
    calls++;
    if (url.endsWith('/models')) {
      return {
        ok: true,
        status: 200,
        text: async () => JSON.stringify({ data: [{ id: 'model-b' }, { id: 'model-a' }] })
      };
    }
    if (calls === 2) {
      return {
        ok: false,
        status: 429,
        headers: { get: (k) => (k.toLowerCase() === 'retry-after' ? '0' : null) },
        text: async () => JSON.stringify({ error: { message: 'rate limited' } })
      };
    }
    const sse = [
      'data: {"choices":[{"delta":{"content":"Hel"}}]}\n\n',
      'data: {"choices":[{"delta":{"content":"lo!"}}],"usage":{"prompt_tokens":5,"completion_tokens":2}}\n\n',
      'data: [DONE]\n\n'
    ].join('');
    const encoder = new TextEncoder();
    const stream = new ReadableStream({
      start(ctrl) {
        ctrl.enqueue(encoder.encode(sse));
        ctrl.close();
      }
    });
    return {
      ok: true,
      status: 200,
      headers: { get: (k) => (k.toLowerCase() === 'content-type' ? 'text/event-stream' : null) },
      text: async () => sse,
      body: stream
    };
  };

  const client = new OpenAiCompatibleClient({
    baseUrl: 'https://example.test/v1',
    apiKey: 'test-key',
    model: 'model-a',
    fetchImpl: fakeFetch,
    maxAttempts: 2,
    maxRetryWaitSec: 1
  });
  const models = await client.listModels();
  assert.deepEqual(models, ['model-a', 'model-b']);
  const deltas = [];
  const res = await client.completeStreaming(
    [{ role: 'user', content: 'hi' }],
    [],
    { onTextDelta: (d) => deltas.push(d) }
  );
  assert.equal(res.message.content, 'Hello!');
  assert.deepEqual(deltas, ['Hel', 'lo!']);

  // Non-retryable 401 error
  const failClient = new OpenAiCompatibleClient({
    baseUrl: 'https://example.test/v1',
    apiKey: 'bad',
    model: 'model-a',
    fetchImpl: async () => ({
      ok: false,
      status: 401,
      headers: { get: () => null },
      text: async () => JSON.stringify({ error: { message: 'Invalid key' } })
    }),
    maxAttempts: 1
  });
  await assert.rejects(() => failClient.completeStreaming([{ role: 'user', content: 'hi' }], []));
});

test('OpenAiCompatibleClient sends tool definitions and parses streamed tool calls', async () => {
  const { OpenAiCompatibleClient } = require('../src/agent/chat-client');
  const tools = [{
    type: 'function',
    function: {
      name: 'read_text_file',
      description: 'Read a project file.',
      parameters: { type: 'object', properties: { path: { type: 'string' } }, required: ['path'] }
    }
  }];
  const encoder = new TextEncoder();
  const client = new OpenAiCompatibleClient({
    baseUrl: 'https://example.test/v1',
    apiKey: 'test-key',
    model: 'gpt-4o',
    fetchImpl: async (url, options) => {
      assert.equal(url, 'https://example.test/v1/chat/completions');
      const body = JSON.parse(options.body);
      assert.deepEqual(body.tools, tools);
      assert.equal(body.tool_choice, 'auto');
      return {
        ok: true,
        status: 200,
        headers: { get: (name) => name.toLowerCase() === 'content-type' ? 'text/event-stream' : null },
        text: async () => '',
        body: new ReadableStream({
          start(controller) {
            controller.enqueue(encoder.encode(
              'data: {"choices":[{"delta":{"tool_calls":[{"index":0,"id":"call_1","type":"function","function":{"name":"read_text_file","arguments":"{\\"path\\":\\"README.md\\"}"}}]}}]}\n\n' +
              'data: {"choices":[{"delta":{},"finish_reason":"tool_calls"}]}\n\n' +
              'data: [DONE]\n\n'
            ));
            controller.close();
          }
        })
      };
    }
  });

  const response = await client.completeStreaming([{ role: 'user', content: 'Read README.md' }], tools);
  assert.equal(response.message.tool_calls[0].function.name, 'read_text_file');
  assert.equal(response.message.tool_calls[0].function.arguments, '{"path":"README.md"}');
});

test('Commands on Windows return non-English text without garbling it', { skip: process.platform !== 'win32' }, async () => {
  const { executeShellCommand } = require('../src/agent/agent-session');
  const res = await executeShellCommand('Write-Output "café – ✓ 日本"', os.tmpdir());
  assert.equal(res.exit_code, 0);
  assert.equal(res.stdout, 'café – ✓ 日本');
});

test('Agent folders are ordered by the last real work, not by opening them', () => {
  const { AgentController } = require('../src/agent/agent-controller');
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'ai-hub-order-'));
  const a = path.join(root, 'a'); const b = path.join(root, 'b'); const c = path.join(root, 'c');
  for (const d of [a, b, c]) fs.mkdirSync(d);
  const agent = new AgentController({ dataDir: path.join(root, 'data'), getRoster: () => ({}), getActiveWebViewLabel: () => 'x' });
  for (const d of [a, b, c]) agent.selectDirectory(d);          // added a, b, c (c is on top)
  const names = () => agent.getState().projects.map((p) => p.name);
  assert.deepEqual(names(), ['c', 'b', 'a']);
  agent.selectDirectory(a);                                        // opening a does not move it
  assert.deepEqual(names(), ['c', 'b', 'a']);
  agent.selectDirectory(b);
  agent.messages = [{ role: 'user', text: 'hello' }];
  agent._persistActiveConversation();                              // real work in b
  assert.equal(names()[0], 'b');
  agent.selectDirectory(a);                                        // switching away must not bump a
  agent.selectDirectory(c);
  assert.equal(names()[0], 'b');
  fs.rmSync(root, { recursive: true, force: true });
});

test('extractFileOperationsFromReply never turns shell blocks into file overwrites and isBridgeRefusalReply catches repo refusals', () => {
  const reply = [
    'To check before pushing, run this:',
    '```powershell',
    'git status',
    'git diff --stat',
    'git diff src/ui/renderer.js',
    '```'
  ].join('\n');
  assert.deepEqual(extractFileOperationsFromReply(reply), []);
  assert.equal(
    isBridgeRefusalReply('I can\'t see your repo or run commands from this chat. The pasted notice doesn\'t give me local access here.'),
    true
  );
});
