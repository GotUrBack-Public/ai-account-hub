'use strict';

const fs = require('fs');
const path = require('path');
const crypto = require('crypto');
const { readJsonFileSafely } = require('../safe-json');

const { summarizeFolder, findFiles, normalizeWorkspacePath, getDefaultProtectedRoots } = require('./workspace-tools');
const { JournalStore, PlanExecutor, validatePlan, buildUnifiedDiffRows } = require('./plan-engine');
const {
  API_PRESETS,
  OpenAiCompatibleClient,
  WebViewChatClient,
  parseWebAgentResponse,
  formatCurrentUserRequest
} = require('./chat-client');
const { buildWebToolProtocolPrompt } = require('./tool-schemas');
const { expandCodeAssist } = require('./code-assist');
const { MAX_ATTACH_FILES, MAX_ATTACH_TOTAL_BYTES, AgentSession } = require('./agent-session');
const { guessMimeType } = require('./document-tools');
const { assessCommandRisk, CommandAuditLog, decideCommandPolicy, normalizePermissionMode, PERMISSION_MODES } = require('./command-safety');
const {
  parseProviderPreferencesFromPrompt,
  selectReadyProvider,
  extractFileOperationsFromReply
} = require('./multi-ai-router');
const {
  HEAVY_THREAD_BYTES,
  AUTO_FRESH_THREAD_BYTES,
  shouldAutoFreshChat,
  prepackWorkspaceContextForPrompt,
  compactToolResultForWeb,
  shouldStopAfterCleanPlan,
  isBridgeRefusalReply
} = require('./token-saver');

class AgentController {
  constructor({
    dataDir,
    safeStorage = null,
    trashItem = null,
    getRoster = null,
    selectProviderAccountForAgent = null,
    sendTurnToWebView = null,
    injectDirectFollowUp = null,
    startFreshActiveChat = null,
    onDirectConfigChanged = null,
    cancelWebViewWatchers = null,
    downloadImageFromPartition = null,
    rotateActiveWebViewOnLimit = null,
    compileContextHandoff = null,
    markContextSynced = null,
    getActiveWebViewLabel = null,
    onStateChange = null,
    onAssistantDelta = null,
    createAttachmentPreview = null
  }) {
    this.dataDir = dataDir;
    this.configFile = path.join(dataDir, 'agent-config.json');
    this.conversationFile = path.join(dataDir, 'agent-conversations.json');
    this.journalStore = new JournalStore(path.join(dataDir, 'agent-journal'));
    this.planExecutor = new PlanExecutor(this.journalStore, { trashItem });
    this.protectedRoots = getDefaultProtectedRoots([dataDir]);
    this.commandAudit = new CommandAuditLog(path.join(dataDir, 'agent-command-audit.jsonl'));
    this.safeStorage = safeStorage;

    this.getRoster = getRoster || (() => ({}));
    this.selectProviderAccountForAgent = selectProviderAccountForAgent;
    this.sendTurnToWebView = sendTurnToWebView;
    this.injectDirectFollowUp = injectDirectFollowUp;
    this.startFreshActiveChat = startFreshActiveChat;
    this.onDirectConfigChanged = onDirectConfigChanged;
    this.cancelWebViewWatchers = cancelWebViewWatchers;
    this.downloadImageFromPartition = downloadImageFromPartition;
    this.rotateActiveWebViewOnLimit = rotateActiveWebViewOnLimit;
    this.compileContextHandoff = compileContextHandoff;
    this.markContextSynced = markContextSynced;
    this.getActiveWebViewLabel = getActiveWebViewLabel || (() => 'Active Web AI');
    this.onStateChange = onStateChange;
    this.onAssistantDelta = onAssistantDelta;
    this.createAttachmentPreview = createAttachmentPreview;

    this.config = this._loadConfig();
    this.conversationData = this._loadConversationData();
    this.activeConversationId = null;
    this._restoreSessionMessages = [];
    this._conversationWriteTimer = null;
    this.workspaceSummary = null;
    this.session = null;
    this.client = null;
    this.busy = false;
    this._activityLog = [];
    this.activity = 'Ready';
    this.messages = [];
    this.pendingPlan = null;
    this._pendingPlanResolver = null;
    this.pendingCommand = null;
    this._pendingCommandResolver = null;
    this.detectedDirectDraft = null;
    this.lastImagePreview = null;
    this.lastCommandOutput = null;
    this.outgoingLog = [];
    this.totalBytesSent = 0;
    this._abortController = null;
    this._pendingWebRequests = new Map(); // requestId -> { onStreamText, finish, lastText, viewKey }
    this._seededDirectViews = new Set(); // viewKeys that have already received the direct-chat protocol header
    this._directRoundByView = new Map();
    this._directRefusalRetriedByView = new Set();
    this._threadBytesByView = new Map();
    this._turnsSinceAutoFresh = Infinity;
    this.messageQueue = []; // [{ id, text, queuedAt }] prompts typed while the agent was busy
    this._lastActiveViewKey = null;
    this._activeDirectTurnViewKey = null;
    this._directProcessingViewKey = null;
    this._directLastUserPrompt = '';
    this._directProcessing = false;
    this._queueDrainRunning = false;

    if (this.config.workspaceDir && fs.existsSync(this.config.workspaceDir)) {
      this._activateConversation(this._getOrCreateConversation(this.config.workspaceDir));
      this.flushConversations();
      // Defer the folder scan so app startup does not stall before the window opens.
      setImmediate(() => {
        if (this.config.workspaceDir && this.workspaceSummary === null) {
          this._refreshSummaryOnly();
          this._emitState();
        }
      });
    } else if (this.config.workspaceDir) {
      this.config.workspaceDir = null;
      this._saveConfig();
    }
  }

  _defaultConfig() {
    return {
      version: 1,
      workspaceDir: null,
      recentDirs: [],
      transport: 'webview', // 'webview' | 'api'
      layoutMode: 'direct', // 'direct' | 'split'
      directAgentEnabled: true,
      tokenSaver: true,
      autoApplySafeEdits: false,
      permissionMode: 'supervised', // 'supervised' | 'allow_some' | 'turbo'
      watchDirectChat: true,
      api: {
        preset: 'groq',
        baseUrl: API_PRESETS.groq.baseUrl,
        model: API_PRESETS.groq.defaultModel,
        encryptedKeyB64: null,
        plainKeyFallback: null
      }
    };
  }

  _loadConfig() {
    const base = this._defaultConfig();
    try {
      const { data: raw } = readJsonFileSafely(this.configFile);
      if (raw) {
        return {
          ...base,
          ...raw,
          recentDirs: Array.isArray(raw.recentDirs) ? raw.recentDirs.filter((d) => typeof d === 'string').slice(0, 50) : [],
          transport: raw.transport === 'api' ? 'api' : 'webview',
          layoutMode: raw.layoutMode === 'split' ? 'split' : 'direct',
          directAgentEnabled: raw.directAgentEnabled !== false,
          tokenSaver: raw.tokenSaver !== false,
          permissionMode: normalizePermissionMode(raw.permissionMode, Boolean(raw.autoApplySafeEdits)),
          autoApplySafeEdits: normalizePermissionMode(raw.permissionMode, Boolean(raw.autoApplySafeEdits)) !== 'supervised',
          watchDirectChat: raw.watchDirectChat !== false,
          api: {
            ...base.api,
            ...(raw.api || {})
          }
        };
      }
    } catch (err) {
      console.warn('Could not read agent-config.json:', err.message);
    }
    return base;
  }

  _saveConfig() {
    try {
      fs.mkdirSync(path.dirname(this.configFile), { recursive: true });
      const tmp = `${this.configFile}.tmp`;
      fs.writeFileSync(tmp, JSON.stringify(this.config, null, 2), 'utf8');
      fs.renameSync(tmp, this.configFile);
    } catch (err) {
      console.warn('Could not save agent-config.json:', err.message);
    }
  }

  _loadConversationData() {
    const empty = { version: 1, conversations: [], activeByWorkspace: {} };
    try {
      if (!fs.existsSync(this.conversationFile)) return empty;
      const raw = JSON.parse(fs.readFileSync(this.conversationFile, 'utf8'));
      const conversations = Array.isArray(raw.conversations)
        ? raw.conversations.filter((item) =>
          item &&
          typeof item.id === 'string' &&
          typeof item.workspaceDir === 'string' &&
          Array.isArray(item.messages)
        ).map((item) => ({
          id: item.id,
          workspaceDir: path.resolve(item.workspaceDir),
          title: typeof item.title === 'string' && item.title ? item.title : 'New conversation',
          pinned: Boolean(item.pinned),
          createdAt: Number(item.createdAt) || Date.now(),
          updatedAt: Number(item.updatedAt) || Number(item.createdAt) || Date.now(),
          messages: this._copyConversationMessages(item.messages),
          sessionMessages: this._copyConversationMessages(item.sessionMessages),
          activityLog: Array.isArray(item.activityLog) ? item.activityLog.slice(-80) : [],
          outgoingLog: Array.isArray(item.outgoingLog) ? item.outgoingLog.slice(-20) : [],
          totalBytesSent: Math.max(0, Number(item.totalBytesSent) || 0)
        }))
        : [];
      const activeByWorkspace = raw.activeByWorkspace && typeof raw.activeByWorkspace === 'object'
        ? raw.activeByWorkspace
        : {};
      return { version: 1, conversations, activeByWorkspace };
    } catch (err) {
      console.warn('Could not read agent-conversations.json:', err.message);
      return empty;
    }
  }

  _copyConversationMessages(messages) {
    if (!Array.isArray(messages)) return [];
    return messages.slice(-120).filter((message) => message && typeof message === 'object').map((message) => {
      const copy = { ...message };
      if (copy.role === 'image_result') delete copy.dataUrl;
      return copy;
    });
  }

  _workspaceConversationKey(workspaceDir) {
    const resolved = path.resolve(workspaceDir);
    return process.platform === 'win32' ? resolved.toLowerCase() : resolved;
  }

  _getConversation(conversationId) {
    return this.conversationData.conversations.find((conversation) => conversation.id === conversationId) || null;
  }

  _getOrCreateConversation(workspaceDir) {
    const key = this._workspaceConversationKey(workspaceDir);
    const currentId = this.conversationData.activeByWorkspace[key];
    let conversation = this._getConversation(currentId);
    if (!conversation || this._workspaceConversationKey(conversation.workspaceDir) !== key) {
      conversation = this.conversationData.conversations
        .filter((item) => this._workspaceConversationKey(item.workspaceDir) === key)
        .sort((a, b) => b.updatedAt - a.updatedAt)[0] || null;
    }
    if (!conversation) {
      conversation = {
        id: `conv_${crypto.randomBytes(8).toString('hex')}`,
        workspaceDir: path.resolve(workspaceDir),
        title: 'New conversation',
        pinned: false,
        createdAt: Date.now(),
        updatedAt: Date.now(),
        messages: [],
        sessionMessages: [],
        activityLog: [],
        outgoingLog: [],
        totalBytesSent: 0
      };
      this.conversationData.conversations.push(conversation);
    }
    this.conversationData.activeByWorkspace[key] = conversation.id;
    return conversation;
  }

  _activateConversation(conversation) {
    this.activeConversationId = conversation.id;
    this.conversationData.activeByWorkspace[this._workspaceConversationKey(conversation.workspaceDir)] = conversation.id;
    this.messages = this._copyConversationMessages(conversation.messages);
    this._restoreSessionMessages = this._copyConversationMessages(conversation.sessionMessages);
    this.session = null;
    this.client = null;
    this.pendingPlan = null;
    this.pendingCommand = null;
    this.detectedDirectDraft = null;
    this.lastImagePreview = null;
    this.lastCommandOutput = null;
    this.messageQueue = [];
    this.outgoingLog = Array.isArray(conversation.outgoingLog) ? conversation.outgoingLog.slice(-20) : [];
    this.totalBytesSent = Math.max(0, Number(conversation.totalBytesSent) || 0);
    this._activityLog = Array.isArray(conversation.activityLog) ? conversation.activityLog.slice(-80) : [];
    this.activity = 'Ready';
  }

  _persistActiveConversation() {
    const conversation = this._getConversation(this.activeConversationId);
    if (!conversation) return;
    // Saving is also done when you merely switch away, which is not new work and must not reorder the list
    const lastOf = (list) => { const m = list && list[list.length - 1]; return m ? String(m.text || '').length : 0; };
    const changed = (conversation.messages || []).length !== this.messages.length
      || lastOf(conversation.messages) !== lastOf(this.messages);
    conversation.messages = this._copyConversationMessages(this.messages);
    if (this.session && this.session.workspaceRoot === conversation.workspaceDir) {
      conversation.sessionMessages = this._copyConversationMessages(this.session.messages);
    }
    conversation.activityLog = (this._activityLog || []).slice(-80);
    conversation.outgoingLog = (this.outgoingLog || []).slice(-20);
    conversation.totalBytesSent = Math.max(0, Number(this.totalBytesSent) || 0);
    const firstUserMessage = this.messages.find((message) => message.role === 'user' && message.text);
    if (conversation.title === 'New conversation' && firstUserMessage) {
      const title = String(firstUserMessage.text).replace(/\s+/g, ' ').trim();
      if (title) conversation.title = title.length > 56 ? `${title.slice(0, 53)}...` : title;
    }
    if (changed) conversation.updatedAt = Date.now();
  }

  _writeConversationData() {
    try {
      fs.mkdirSync(path.dirname(this.conversationFile), { recursive: true });
      const tmp = `${this.conversationFile}.tmp`;
      fs.writeFileSync(tmp, JSON.stringify(this.conversationData, null, 2), 'utf8');
      fs.renameSync(tmp, this.conversationFile);
      return true;
    } catch (err) {
      console.warn('Could not save agent-conversations.json:', err.message);
      return false;
    }
  }

  _scheduleConversationSave() {
    if (!this.activeConversationId) return;
    this._persistActiveConversation();
    if (this._conversationWriteTimer) clearTimeout(this._conversationWriteTimer);
    this._conversationWriteTimer = setTimeout(() => {
      this._conversationWriteTimer = null;
      this._writeConversationData();
    }, 250);
  }

  flushConversations() {
    if (this._conversationWriteTimer) clearTimeout(this._conversationWriteTimer);
    this._conversationWriteTimer = null;
    this._persistActiveConversation();
    return this._writeConversationData();
  }

  _getConversationsForDir(dirPath) {
    if (!dirPath) return [];
    const key = this._workspaceConversationKey(dirPath);
    return this.conversationData.conversations
      .filter((conversation) => this._workspaceConversationKey(conversation.workspaceDir) === key)
      .sort((a, b) => b.updatedAt - a.updatedAt)
      .map(({ id, title, pinned, createdAt, updatedAt, messages }) => ({
        id,
        title,
        pinned: Boolean(pinned),
        createdAt,
        updatedAt,
        messageCount: messages.filter((message) => message.role === 'user').length
      }));
  }

  _getProjectTree() {
    const activeKey = this.config.workspaceDir ? this._workspaceConversationKey(this.config.workspaceDir) : null;
    const tree = this.config.recentDirs.map((dir) => {
      const conversations = this._getConversationsForDir(dir);
      // Only real work moves a folder up: a chat with at least one message you sent.
      // Opening a folder or starting an empty chat does not.
      const lastWorkedAt = conversations
        .filter((c) => c.messageCount > 0)
        .reduce((latest, c) => Math.max(latest, c.updatedAt || 0), 0);
      return {
        dir,
        name: path.basename(dir) || dir,
        exists: fs.existsSync(dir),
        active: activeKey !== null && this._workspaceConversationKey(dir) === activeKey,
        conversations,
        lastWorkedAt
      };
    });
    // Most recently worked on first, then folders with no work yet in the order they were added
    return tree
      .map((item, index) => ({ item, index }))
      .sort((a, b) => (b.item.lastWorkedAt - a.item.lastWorkedAt) || (a.index - b.index))
      .map(({ item }) => item);
  }

  _getWorkspaceConversations() {
    if (!this.config.workspaceDir) return [];
    const key = this._workspaceConversationKey(this.config.workspaceDir);
    return this.conversationData.conversations
      .filter((conversation) => this._workspaceConversationKey(conversation.workspaceDir) === key)
      .sort((a, b) => b.updatedAt - a.updatedAt)
      .map(({ id, title, pinned, createdAt, updatedAt, messages }) => ({
        id,
        title,
        pinned: Boolean(pinned),
        createdAt,
        updatedAt,
        messageCount: messages.filter((message) => message.role === 'user').length
      }));
  }

  _encryptApiKey(plainKey) {
    const clean = String(plainKey || '').trim();
    if (!clean) return { encryptedKeyB64: null, plainKeyFallback: null };
    try {
      if (this.safeStorage && this.safeStorage.isEncryptionAvailable()) {
        const buf = this.safeStorage.encryptString(clean);
        return { encryptedKeyB64: buf.toString('base64'), plainKeyFallback: null };
      }
    } catch (_) {}
    return { encryptedKeyB64: null, plainKeyFallback: clean };
  }

  _decryptApiKey() {
    const api = this.config.api || {};
    if (api.encryptedKeyB64 && this.safeStorage && this.safeStorage.isEncryptionAvailable()) {
      try {
        return this.safeStorage.decryptString(Buffer.from(api.encryptedKeyB64, 'base64'));
      } catch (_) {}
    }
    return api.plainKeyFallback || '';
  }

  _hasApiKey() {
    const api = this.config.api || {};
    return Boolean(api.encryptedKeyB64 || api.plainKeyFallback);
  }

  _refreshSummaryOnly() {
    if (!this.config.workspaceDir || !fs.existsSync(this.config.workspaceDir)) {
      this.workspaceSummary = null;
      return null;
    }
    const res = summarizeFolder('.', this.config.workspaceDir);
    this.workspaceSummary = res.ok ? res.data : null;
    return this.workspaceSummary;
  }

  _getFileListPreview() {
    if (!this.config.workspaceDir || !fs.existsSync(this.config.workspaceDir)) return [];
    const res = findFiles('.', this.config.workspaceDir, { pattern: '*', maxResults: 40 });
    return res.ok ? (res.data.files || []).map((f) => f.relative_path) : [];
  }

  get activity() { return this._activityValue; }

  set activity(value) {
    this._activityValue = value;
    if (!this._activityLog) this._activityLog = [];
    const text = String(value == null ? '' : value);
    const last = this._activityLog[this._activityLog.length - 1];
    if (text && (!last || last.text !== text)) {
      const level = /error|failed|rejected|limit|stopped|timed out/i.test(text) ? 'error' : (/applied|ready|done|saved/i.test(text) ? 'ok' : 'info');
      this._activityLog.push({ t: Date.now(), text, level });
      if (this._activityLog.length > 200) this._activityLog.splice(0, this._activityLog.length - 200);
    }
  }

  _emitState() {
    this._scheduleConversationSave();
    if (this.onStateChange) this.onStateChange(this.getState());
  }

  isDirectAgentArmed() {
    return Boolean(
      this.config.transport === 'webview' &&
      this.config.layoutMode !== 'split' &&
      this.config.directAgentEnabled !== false &&
      this.config.workspaceDir &&
      fs.existsSync(this.config.workspaceDir)
    );
  }

  isViewSeeded(viewKey) {
    return Boolean(viewKey && this._seededDirectViews.has(viewKey));
  }

  markViewSeeded(viewKey) {
    if (!viewKey) return;
    this._seededDirectViews.add(viewKey);
    if (this.onDirectConfigChanged) this.onDirectConfigChanged();
  }

  isHandlingTurnForView(viewKey) {
    if (!viewKey) return false;
    for (const req of this._pendingWebRequests.values()) {
      if (req.viewKey === viewKey) return true;
    }
    if (!this.isDirectAgentArmed()) return false;
    return this._activeDirectTurnViewKey === viewKey || this._directProcessingViewKey === viewKey;
  }

  buildDirectHandoffHeader(userPrompt = '') {
    if (!this.isDirectAgentArmed()) return '';
    this._refreshSummaryOnly();
    const fileList = this._getFileListPreview();
    const useTokenSaver = this.config.tokenSaver !== false;
    const prepacked = useTokenSaver && this.config.workspaceDir
      ? prepackWorkspaceContextForPrompt(this.config.workspaceDir, userPrompt || '', fileList)
      : { promptSection: '' };
    return buildWebToolProtocolPrompt({
      workspaceSummary: this.workspaceSummary,
      roster: this.getRoster(),
      fileList,
      prepackedContext: prepacked.promptSection,
      tokenSaver: useTokenSaver
    });
  }

  clearSeededView(viewKey = null) {
    if (viewKey) {
      this._seededDirectViews.delete(viewKey);
      this._directRoundByView.delete(viewKey);
      this._directRefusalRetriedByView.delete(viewKey);
      this._threadBytesByView.delete(viewKey);
    } else {
      this._seededDirectViews.clear();
      this._directRoundByView.clear();
      this._directRefusalRetriedByView.clear();
      this._threadBytesByView.clear();
    }
    if (this.client && (!viewKey || this.client.seededViewKey === viewKey)) {
      this.client.seededViewKey = null;
    }
    if (this.onDirectConfigChanged) this.onDirectConfigChanged();
    this._emitState();
  }

  _addThreadBytes(viewKey, text) {
    if (!viewKey || !text) return;
    this._lastActiveViewKey = viewKey;
    const prev = this._threadBytesByView.get(viewKey) || 0;
    this._threadBytesByView.set(viewKey, prev + Buffer.byteLength(String(text), 'utf8'));
  }

  _getActiveThreadBytes() {
    let key = this._lastActiveViewKey;
    if (this.selectProviderAccountForAgent) {
      const cur = this.selectProviderAccountForAgent({ getCurrentOnly: true });
      if (cur && cur.providerId && cur.accountId) {
        key = `${cur.providerId}::${cur.accountId}`;
      }
    }
    return key ? (this._threadBytesByView.get(key) || 0) : 0;
  }

  async startFreshChat() {
    if (this.busy) this.stopRun();
    let clearedKey = this._lastActiveViewKey;
    if (this.selectProviderAccountForAgent) {
      const cur = this.selectProviderAccountForAgent({ getCurrentOnly: true });
      if (cur && cur.providerId && cur.accountId) {
        clearedKey = `${cur.providerId}::${cur.accountId}`;
      }
    }
    if (clearedKey) {
      this.clearSeededView(clearedKey);
    } else {
      this.clearSeededView(null);
    }
    if (this.startFreshActiveChat) {
      await this.startFreshActiveChat();
    }
    this.detectedDirectDraft = null;
    this.activity = 'Fresh chat ready';
    this._emitState();
    return { ok: true, state: this.getState() };
  }

  async _switchToProjectFolder(dirPath) {
    if (this.busy || this._directProcessing) {
      return { ok: false, error: 'Wait for the current conversation to finish first.', state: this.getState() };
    }
    if (!dirPath || typeof dirPath !== 'string') {
      return { ok: false, error: 'Invalid folder path.', state: this.getState() };
    }
    if (this.config.workspaceDir &&
      this._workspaceConversationKey(dirPath) === this._workspaceConversationKey(this.config.workspaceDir)) {
      return { ok: true, state: this.getState() };
    }
    return this.selectWorkspaceFolder(dirPath);
  }

  async startNewConversationInFolder(dirPath) {
    const switched = await this._switchToProjectFolder(dirPath);
    if (!switched.ok) return switched;
    return this.startNewConversation();
  }

  async selectConversationInFolder(dirPath, conversationId) {
    const switched = await this._switchToProjectFolder(dirPath);
    if (!switched.ok) return switched;
    return this.selectConversation(conversationId);
  }

  async startNewConversation() {
    if (!this.config.workspaceDir || !fs.existsSync(this.config.workspaceDir)) {
      return { ok: false, error: 'Choose a project folder first.', state: this.getState() };
    }
    if (this.busy || this._directProcessing) {
      return { ok: false, error: 'Wait for the current conversation to finish first.', state: this.getState() };
    }
    if (!this.flushConversations()) {
      return { ok: false, error: 'Could not save the current conversation. Check available disk space and try again.', state: this.getState() };
    }

    const activeView = this.selectProviderAccountForAgent
      ? this.selectProviderAccountForAgent({ getCurrentOnly: true })
      : null;
    const viewKey = activeView && activeView.providerId && activeView.accountId
      ? `${activeView.providerId}::${activeView.accountId}`
      : null;
    this.clearSeededView(viewKey);
    if (this.config.transport === 'webview' && this.startFreshActiveChat) {
      await this.startFreshActiveChat();
    }

    const now = Date.now();
    const conversation = {
      id: `conv_${crypto.randomBytes(8).toString('hex')}`,
      workspaceDir: path.resolve(this.config.workspaceDir),
      title: 'New conversation',
      pinned: false,
      createdAt: now,
      updatedAt: now,
      messages: [],
      sessionMessages: [],
      activityLog: [],
      outgoingLog: [],
      totalBytesSent: 0
    };
    this.conversationData.conversations.push(conversation);
    this._activateConversation(conversation);
    this._emitState();
    const saved = this.flushConversations();
    return {
      ok: true,
      warning: saved ? null : 'The new conversation could not be saved to disk.',
      state: this.getState()
    };
  }

  async selectConversation(conversationId) {
    if (this.busy || this._directProcessing) {
      return { ok: false, error: 'Wait for the current conversation to finish first.', state: this.getState() };
    }
    const conversation = this._getConversation(String(conversationId || ''));
    if (!conversation || !this.config.workspaceDir ||
      this._workspaceConversationKey(conversation.workspaceDir) !== this._workspaceConversationKey(this.config.workspaceDir)) {
      return { ok: false, error: 'That conversation is no longer available in this project folder.', state: this.getState() };
    }
    if (conversation.id === this.activeConversationId) {
      return { ok: true, state: this.getState() };
    }
    if (!this.flushConversations()) {
      return { ok: false, error: 'Could not save the current conversation. Check available disk space and try again.', state: this.getState() };
    }

    const activeView = this.selectProviderAccountForAgent
      ? this.selectProviderAccountForAgent({ getCurrentOnly: true })
      : null;
    const viewKey = activeView && activeView.providerId && activeView.accountId
      ? `${activeView.providerId}::${activeView.accountId}`
      : null;
    this.clearSeededView(viewKey);
    if (this.config.transport === 'webview' && this.startFreshActiveChat) {
      await this.startFreshActiveChat();
    }

    this._activateConversation(conversation);
    this._emitState();
    const saved = this.flushConversations();
    return {
      ok: true,
      warning: saved ? null : 'The selected conversation could not be saved to disk.',
      state: this.getState()
    };
  }

  renameConversation(conversationId, title, workspaceDir = this.config.workspaceDir) {
    if (this.busy || this._directProcessing) {
      return { ok: false, error: 'Wait for the current conversation to finish first.', state: this.getState() };
    }
    const conversation = this._getConversation(String(conversationId || ''));
    const cleanTitle = String(title || '').trim().replace(/\s+/g, ' ');
    const resolvedDir = typeof workspaceDir === 'string' && workspaceDir ? path.resolve(workspaceDir) : '';
    if (!conversation || !resolvedDir ||
      this._workspaceConversationKey(conversation.workspaceDir) !== this._workspaceConversationKey(resolvedDir)) {
      return { ok: false, error: 'That conversation is no longer available in this project folder.', state: this.getState() };
    }
    if (!cleanTitle || cleanTitle.length > 80) {
      return { ok: false, error: 'Conversation names must be between 1 and 80 characters.', state: this.getState() };
    }
    if (!this.flushConversations()) {
      return { ok: false, error: 'Could not save the current conversation. Check available disk space and try again.', state: this.getState() };
    }

    const previousTitle = conversation.title;
    const previousUpdatedAt = conversation.updatedAt;
    conversation.title = cleanTitle;
    conversation.updatedAt = Date.now();
    if (!this._writeConversationData()) {
      conversation.title = previousTitle;
      conversation.updatedAt = previousUpdatedAt;
      return { ok: false, error: 'Could not save the conversation name. Check available disk space and try again.', state: this.getState() };
    }
    this._emitState();
    return { ok: true, state: this.getState() };
  }

  setConversationPinned(conversationId, pinned, workspaceDir = this.config.workspaceDir) {
    const conversation = this._getConversation(String(conversationId || ''));
    const resolvedDir = typeof workspaceDir === 'string' && workspaceDir ? path.resolve(workspaceDir) : '';
    if (!conversation || !resolvedDir ||
      this._workspaceConversationKey(conversation.workspaceDir) !== this._workspaceConversationKey(resolvedDir)) {
      return { ok: false, error: 'That conversation is no longer available in this project folder.', state: this.getState() };
    }
    const nextPinned = Boolean(pinned);
    if (Boolean(conversation.pinned) === nextPinned) {
      return { ok: true, state: this.getState() };
    }
    const previousPinned = Boolean(conversation.pinned);
    conversation.pinned = nextPinned;
    if (!this._writeConversationData()) {
      conversation.pinned = previousPinned;
      return { ok: false, error: 'Could not update the pinned state. Check available disk space and try again.', state: this.getState() };
    }
    this._emitState();
    return { ok: true, state: this.getState() };
  }

  async deleteConversation(conversationId, workspaceDir = this.config.workspaceDir) {
    if (this.busy || this._directProcessing) {
      return { ok: false, error: 'Wait for the current conversation to finish first.', state: this.getState() };
    }
    const conversation = this._getConversation(String(conversationId || ''));
    const resolvedDir = typeof workspaceDir === 'string' && workspaceDir ? path.resolve(workspaceDir) : '';
    if (!conversation || !resolvedDir ||
      this._workspaceConversationKey(conversation.workspaceDir) !== this._workspaceConversationKey(resolvedDir)) {
      return { ok: false, error: 'That conversation is no longer available in this project folder.', state: this.getState() };
    }
    if (!this.flushConversations()) {
      return { ok: false, error: 'Could not save the current conversation. Check available disk space and try again.', state: this.getState() };
    }

    const workspaceKey = this._workspaceConversationKey(resolvedDir);
    const conversationIndex = this.conversationData.conversations.indexOf(conversation);
    const previousActiveId = this.conversationData.activeByWorkspace[workspaceKey];
    const hadActiveId = Object.prototype.hasOwnProperty.call(this.conversationData.activeByWorkspace, workspaceKey);
    const wasActive = conversation.id === this.activeConversationId;
    const nextConversation = this.conversationData.conversations
      .filter((item) => item.id !== conversation.id && this._workspaceConversationKey(item.workspaceDir) === workspaceKey)
      .sort((a, b) => b.updatedAt - a.updatedAt)[0] || null;

    this.conversationData.conversations.splice(conversationIndex, 1);
    if (wasActive || previousActiveId === conversation.id) {
      if (nextConversation) this.conversationData.activeByWorkspace[workspaceKey] = nextConversation.id;
      else delete this.conversationData.activeByWorkspace[workspaceKey];
    }
    if (!this._writeConversationData()) {
      this.conversationData.conversations.splice(conversationIndex, 0, conversation);
      if (hadActiveId) this.conversationData.activeByWorkspace[workspaceKey] = previousActiveId;
      else delete this.conversationData.activeByWorkspace[workspaceKey];
      return { ok: false, error: 'Could not delete the conversation. Check available disk space and try again.', state: this.getState() };
    }

    let warning = null;
    if (wasActive) {
      const activeView = this.selectProviderAccountForAgent
        ? this.selectProviderAccountForAgent({ getCurrentOnly: true })
        : null;
      const viewKey = activeView && activeView.providerId && activeView.accountId
        ? `${activeView.providerId}::${activeView.accountId}`
        : null;
      this.clearSeededView(viewKey);
      if (this.config.transport === 'webview' && this.startFreshActiveChat) {
        try {
          await this.startFreshActiveChat();
        } catch (err) {
          warning = `Conversation deleted, but could not start a fresh AI chat: ${err instanceof Error ? err.message : String(err)}`;
        }
      }

      if (nextConversation) {
        this._activateConversation(nextConversation);
      } else {
        this.activeConversationId = null;
        this.messages = [];
        this._restoreSessionMessages = [];
        this.session = null;
        this.client = null;
        this.pendingPlan = null;
        this.pendingCommand = null;
        this.detectedDirectDraft = null;
        this.lastImagePreview = null;
        this.lastCommandOutput = null;
        this.messageQueue = [];
        this.outgoingLog = [];
        this.totalBytesSent = 0;
        this._activityLog = [];
        this.activity = 'Ready';
      }
      this._emitState();
      if (!this.flushConversations()) {
        warning = warning || 'Conversation deleted, but the updated selection could not be saved.';
      }
    } else {
      this._emitState();
    }
    return { ok: true, warning, state: this.getState() };
  }

  dismissActivityCards() {
    this.lastImagePreview = null;
    this.lastCommandOutput = null;
    this._emitState();
    return this.getState();
  }

  getState() {
    if (this.config.workspaceDir && this.workspaceSummary === null) {
      if (fs.existsSync(this.config.workspaceDir)) {
        this._refreshSummaryOnly();
      } else {
        this.config.workspaceDir = null;
        this._saveConfig();
      }
    }
    const recentTx = this.journalStore.loadRecent(12).map((tx) => ({
      id: tx.id,
      createdAt: tx.createdAt,
      workspaceRoot: tx.workspaceRoot,
      summary: tx.summary,
      undone: Boolean(tx.undone),
      doneCount: (tx.steps || []).filter((s) => s.status === 'done' || s.status === 'undone').length,
      totalSteps: (tx.steps || []).length,
      linesAdded: (tx.steps || []).filter((s) => s.status === 'done' || s.status === 'undone').reduce((sum, s) => sum + (Number(s.linesAdded) || 0), 0),
      linesRemoved: (tx.steps || []).filter((s) => s.status === 'done' || s.status === 'undone').reduce((sum, s) => sum + (Number(s.linesRemoved) || 0), 0)
    }));
    const latestUndoableTx = recentTx.find((t) => !t.undone && t.workspaceRoot === this.config.workspaceDir) || null;

    return {
      workspaceDir: this.config.workspaceDir,
      workspaceName: this.config.workspaceDir ? path.basename(this.config.workspaceDir) : null,
      workspaceSummary: this.workspaceSummary,
      recentDirs: this.config.recentDirs.map((dir) => ({
        dir,
        name: path.basename(dir) || dir,
        exists: fs.existsSync(dir)
      })),
      transport: this.config.transport,
      layoutMode: this.config.layoutMode === 'split' ? 'split' : 'direct',
      directAgentEnabled: this.config.directAgentEnabled !== false,
      directAgentArmed: this.isDirectAgentArmed(),
      tokenSaver: this.config.tokenSaver !== false,
      activeThreadBytes: this._getActiveThreadBytes(),
      activeThreadHeavy: this._getActiveThreadBytes() >= HEAVY_THREAD_BYTES,
      permissionMode: this._permissionMode(),
      autoApplySafeEdits: Boolean(this.config.autoApplySafeEdits),
      watchDirectChat: this.config.watchDirectChat !== false,
      activeWebLabel: this.getActiveWebViewLabel(),
      roster: this.getRoster(),
      api: {
        preset: this.config.api.preset || 'groq',
        baseUrl: this.config.api.baseUrl || '',
        model: this.config.api.model || '',
        hasApiKey: this._hasApiKey()
      },
      presets: API_PRESETS,
      busy: this.busy,
      conversationId: this.activeConversationId,
      conversations: this._getWorkspaceConversations(),
      projects: this._getProjectTree(),
      activity: this.activity,
      activityLog: (this._activityLog || []).slice(-80),
      queuedAttachments: this.session ? this.session.getQueuedAttachmentSummaries() : [],
      queuedMessages: (this.messageQueue || []).map((q) => ({ id: q.id, text: q.text, queuedAt: q.queuedAt })),
      messages: this.messages.slice(-70),
      pendingPlan: this.pendingPlan,
      pendingCommand: this.pendingCommand,
      detectedDirectDraft: this.detectedDirectDraft ? {
        id: this.detectedDirectDraft.id,
        providerName: this.detectedDirectDraft.providerName,
        fileCount: this.detectedDirectDraft.operations.length,
        files: this.detectedDirectDraft.operations.map((o) => o.target)
      } : null,
      lastImagePreview: this.lastImagePreview,
      lastCommandOutput: this.lastCommandOutput,
      latestUndoableTx,
      outgoingLog: this.outgoingLog.slice(-20),
      totalBytesSent: this.totalBytesSent,
      recentTransactions: recentTx
    };
  }

  queueAttachmentFiles(filePaths) {
    if (this.config.transport !== 'webview') {
      return { ok: false, error: 'Manual file uploads are only supported in Web AI mode.', state: this.getState() };
    }
    if (!this.config.workspaceDir || !fs.existsSync(this.config.workspaceDir)) {
      return { ok: false, error: 'Pick a project folder first.', state: this.getState() };
    }
    if (!Array.isArray(filePaths) || filePaths.length === 0) {
      return { ok: false, error: 'Select at least one file to attach.', state: this.getState() };
    }
    if (filePaths.length > MAX_ATTACH_FILES) {
      return { ok: false, error: `You can attach up to ${MAX_ATTACH_FILES} files per message.`, state: this.getState() };
    }

    const session = this._ensureSession();
    const queuedBytes = session.getQueuedAttachmentSummaries().reduce((sum, item) => sum + item.bytes, 0);
    const additions = [];
    let totalBytes = queuedBytes;
    for (const filePath of filePaths) {
      try {
        const stat = fs.statSync(filePath);
        if (!stat.isFile()) {
          return { ok: false, error: 'Only files can be attached.', state: this.getState() };
        }
        totalBytes += stat.size;
        if (totalBytes > MAX_ATTACH_TOTAL_BYTES) {
          return { ok: false, error: 'Attachments cannot exceed 25 MB total per message.', state: this.getState() };
        }
        const mimeType = guessMimeType(filePath);
        const buffer = fs.readFileSync(filePath);
        additions.push({
          filename: path.basename(filePath),
          mimeType,
          base64Data: buffer.toString('base64'),
          previewDataUrl: this.createAttachmentPreview
            ? this.createAttachmentPreview(buffer, mimeType)
            : null
        });
      } catch (err) {
        return { ok: false, error: `Could not read "${path.basename(String(filePath))}": ${err.message}`, state: this.getState() };
      }
    }

    const result = session.queueAttachments(additions);
    if (!result.ok) return { ...result, state: this.getState() };
    this._emitState();
    return { ...result, state: this.getState() };
  }

  queuePastedImages(images) {
    if (this.config.transport !== 'webview') {
      return { ok: false, error: 'Manual file uploads are only supported in Web AI mode.', state: this.getState() };
    }
    if (!this.config.workspaceDir || !fs.existsSync(this.config.workspaceDir)) {
      return { ok: false, error: 'Pick a project folder first.', state: this.getState() };
    }
    if (!Array.isArray(images) || images.length === 0 || images.length > MAX_ATTACH_FILES) {
      return { ok: false, error: `Paste between 1 and ${MAX_ATTACH_FILES} images at a time.`, state: this.getState() };
    }

    const validMimeTypes = new Set(['image/png', 'image/jpeg', 'image/webp', 'image/gif']);
    const additions = [];
    let totalBytes = this._ensureSession().getQueuedAttachmentSummaries()
      .reduce((sum, item) => sum + (Number(item.bytes) || 0), 0);
    for (const image of images) {
      const mimeType = String(image && image.mimeType || '').toLowerCase();
      if (!validMimeTypes.has(mimeType)) {
        return { ok: false, error: 'Pasted images must be PNG, JPEG, WebP, or GIF.', state: this.getState() };
      }
      const base64Data = image && image.base64Data;
      if (typeof base64Data === 'string' &&
        /^(?:[A-Za-z0-9+/]{4})*(?:[A-Za-z0-9+/]{2}==|[A-Za-z0-9+/]{3}=)?$/.test(base64Data)) {
        totalBytes += Buffer.byteLength(base64Data, 'base64');
        if (totalBytes > MAX_ATTACH_TOTAL_BYTES) {
          return { ok: false, error: 'Attachments cannot exceed 25 MB total per message.', state: this.getState() };
        }
      }
      const extension = mimeType === 'image/jpeg' ? 'jpg' : mimeType.slice('image/'.length);
      const rendererPreview = image && image.previewDataUrl;
      const hasRendererPreview = typeof rendererPreview === 'string' &&
        rendererPreview.length <= 512 * 1024 &&
        /^data:image\/(?:png|jpe?g|gif|webp);base64,(?:[A-Za-z0-9+/]{4})*(?:[A-Za-z0-9+/]{2}==|[A-Za-z0-9+/]{3}=)?$/i.test(rendererPreview);
      additions.push({
        filename: `pasted-image-${crypto.randomBytes(3).toString('hex')}.${extension}`,
        mimeType,
        base64Data,
        previewDataUrl: hasRendererPreview
          ? rendererPreview
          : (this.createAttachmentPreview && typeof base64Data === 'string' &&
            base64Data.length <= Math.ceil(MAX_ATTACH_TOTAL_BYTES * 4 / 3) &&
            /^(?:[A-Za-z0-9+/]{4})*(?:[A-Za-z0-9+/]{2}==|[A-Za-z0-9+/]{3}=)?$/.test(base64Data)
            ? this.createAttachmentPreview(Buffer.from(base64Data, 'base64'), mimeType)
            : null)
      });
    }

    const result = this._ensureSession().queueAttachments(additions);
    if (!result.ok) return { ...result, state: this.getState() };
    this._emitState();
    return { ...result, state: this.getState() };
  }

  removeQueuedAttachment(id) {
    const removed = this.session ? this.session.removeQueuedAttachment(String(id || '')) : false;
    if (removed) this._emitState();
    return { ok: removed, state: this.getState() };
  }

  selectDirectory(dirPath) {
    if (!dirPath || typeof dirPath !== 'string') return { ok: false, error: 'Invalid folder path.' };
    const resolved = path.resolve(dirPath);
    if (!fs.existsSync(resolved) || !fs.statSync(resolved).isDirectory()) {
      return { ok: false, error: 'Selected folder does not exist.' };
    }
    if (this.busy) this.stopRun();
    if (!this.flushConversations()) {
      return { ok: false, error: 'Could not save the current conversation. Check available disk space and try again.', state: this.getState() };
    }

    this.config.workspaceDir = resolved;
    // Picking a folder that is already listed keeps its place; only a new folder is added (at the top)
    if (!this.config.recentDirs.some((d) => d.toLowerCase() === resolved.toLowerCase())) {
      this.config.recentDirs = [resolved, ...this.config.recentDirs].slice(0, 50);
    }
    this._saveConfig();

    this._refreshSummaryOnly();
    this._resetWorkspaceSession();
    this._seededDirectViews.clear();
    this._directRoundByView.clear();
    this._threadBytesByView.clear();
    this._activateConversation(this._getOrCreateConversation(resolved));
    if (this.onDirectConfigChanged) this.onDirectConfigChanged();
    this._emitState();
    const saved = this.flushConversations();
    if (!saved) {
      return { ok: false, error: 'The selected folder could not be saved to the conversation list.', state: this.getState() };
    }
    return { ok: true, state: this.getState() };
  }

  // Stop working in the current folder. It stays in recents, so reopening is one click.
  closeDirectory() {
    if (!this.config.workspaceDir) return this.getState();
    if (this.busy) this.stopRun();
    if (!this.flushConversations()) {
      return { ok: false, error: 'Could not save the current conversation. Check available disk space and try again.', state: this.getState() };
    }
    this.config.workspaceDir = null;
    this.workspaceSummary = null;
    this._saveConfig();
    this._resetWorkspaceSession();
    if (this.onDirectConfigChanged) this.onDirectConfigChanged();
    this._emitState();
    return this.getState();
  }

  _resetWorkspaceSession() {
    this.session = null;
    this.client = null;
    this.activeConversationId = null;
    this._restoreSessionMessages = [];
    this.messages = [];
    this.messageQueue = [];
    this.pendingPlan = null;
    this.pendingCommand = null;
    this.detectedDirectDraft = null;
    this.lastImagePreview = null;
    this.lastCommandOutput = null;
    this._seededDirectViews.clear();
    this._directRoundByView.clear();
    this._threadBytesByView.clear();
    this.outgoingLog = [];
    this.totalBytesSent = 0;
    this._activityLog = [];
    this.activity = 'Ready';
  }

  async selectWorkspaceFolder(dirPath) {
    const previousDir = this.config.workspaceDir;
    const result = this.selectDirectory(dirPath);
    if (!result.ok || (previousDir &&
      this._workspaceConversationKey(previousDir) === this._workspaceConversationKey(this.config.workspaceDir))) {
      return result;
    }
    if (this.config.transport === 'webview' && this.startFreshActiveChat) {
      try {
        await this.startFreshActiveChat();
      } catch (err) {
        const message = err instanceof Error ? err.message : String(err);
        return {
          ...result,
          warning: `Folder changed, but the AI page could not start a clean chat: ${message}`,
          state: this.getState()
        };
      }
    }
    return { ...result, state: this.getState() };
  }

  removeRecentDirectory(dirPath) {
    const target = String(dirPath || '').toLowerCase();
    this.config.recentDirs = this.config.recentDirs.filter((d) => d.toLowerCase() !== target);
    if (this.config.workspaceDir && this.config.workspaceDir.toLowerCase() === target) {
      if (this.busy) this.stopRun();
      this.config.workspaceDir = null;
      this.workspaceSummary = null;
      this.session = null;
      this.client = null;
      this.activeConversationId = null;
      this._restoreSessionMessages = [];
    }
    this._saveConfig();
    this._emitState();
    return this.getState();
  }

  refreshWorkspace() {
    this._refreshSummaryOnly();
    this._emitState();
    return this.getState();
  }

  updateConfig(patch = {}) {
    if (patch.transport === 'webview' || patch.transport === 'api') {
      if (this.config.transport !== patch.transport) {
        this.config.transport = patch.transport;
        this.session = null;
        this.client = null;
      }
    }
    if (patch.layoutMode === 'direct' || patch.layoutMode === 'split') {
      this.config.layoutMode = patch.layoutMode;
    }
    if (typeof patch.directAgentEnabled === 'boolean') {
      this.config.directAgentEnabled = patch.directAgentEnabled;
      if (!patch.directAgentEnabled && this.busy) {
        this.stopRun();
      }
    }
    if (typeof patch.tokenSaver === 'boolean') {
      this.config.tokenSaver = patch.tokenSaver;
      if (this.session) this.session.tokenSaver = patch.tokenSaver;
    }
    if (typeof patch.permissionMode === 'string' && PERMISSION_MODES.includes(patch.permissionMode)) {
      this.config.permissionMode = patch.permissionMode;
      this.config.autoApplySafeEdits = patch.permissionMode !== 'supervised';
      if (this.session) {
        this.session.permissionMode = patch.permissionMode;
        this.session.autoApplySafeEdits = this.config.autoApplySafeEdits;
      }
    }
    if (typeof patch.autoApplySafeEdits === 'boolean') {
      this.config.autoApplySafeEdits = patch.autoApplySafeEdits;
      this.config.permissionMode = patch.autoApplySafeEdits ? (this.config.permissionMode === 'turbo' ? 'turbo' : 'allow_some') : 'supervised';
      if (this.session) this.session.permissionMode = this.config.permissionMode;
      if (this.session) this.session.autoApplySafeEdits = patch.autoApplySafeEdits;
    }
    if (typeof patch.watchDirectChat === 'boolean') {
      this.config.watchDirectChat = patch.watchDirectChat;
      if (!patch.watchDirectChat) this.detectedDirectDraft = null;
    }
    if (patch.api && typeof patch.api === 'object') {
      if (typeof patch.api.preset === 'string') this.config.api.preset = patch.api.preset;
      if (typeof patch.api.baseUrl === 'string') this.config.api.baseUrl = patch.api.baseUrl.trim();
      if (typeof patch.api.model === 'string') this.config.api.model = patch.api.model.trim();
      if (typeof patch.api.apiKey === 'string') {
        const enc = this._encryptApiKey(patch.api.apiKey);
        this.config.api.encryptedKeyB64 = enc.encryptedKeyB64;
        this.config.api.plainKeyFallback = enc.plainKeyFallback;
      } else if (patch.api.clearApiKey === true) {
        this.config.api.encryptedKeyB64 = null;
        this.config.api.plainKeyFallback = null;
      }
      this.session = null;
      this.client = null;
    }
    this._saveConfig();
    if (this.onDirectConfigChanged) this.onDirectConfigChanged();
    this._emitState();
    return this.getState();
  }

  async listApiModels(override = {}) {
    const baseUrl = String(override.baseUrl || this.config.api.baseUrl || '').trim();
    const apiKey = typeof override.apiKey === 'string' && override.apiKey.trim()
      ? override.apiKey.trim()
      : this._decryptApiKey();
    const client = new OpenAiCompatibleClient({ baseUrl, apiKey, model: 'probe' });
    const models = await client.listModels();
    return { ok: true, models };
  }

  _buildClient() {
    if (this.config.transport === 'api') {
      const api = this.config.api;
      const presetInfo = API_PRESETS[api.preset];
      const key = this._decryptApiKey();
      if (presetInfo && presetInfo.requiresKey && !key) {
        throw new Error(`Add your ${presetInfo.name} API key in Configure API first (or switch to Active Web AI).`);
      }
      return new OpenAiCompatibleClient({
        baseUrl: api.baseUrl,
        apiKey: key,
        model: api.model,
        label: `${presetInfo ? presetInfo.name : 'API'} · ${api.model}`
      });
    }

    return new WebViewChatClient({
      getContextMeta: (userText = '', retrievalHint = '') => {
        const fileList = this._getFileListPreview();
        const useTokenSaver = this.config.tokenSaver !== false;
        const prepacked = useTokenSaver && this.config.workspaceDir
          ? prepackWorkspaceContextForPrompt(this.config.workspaceDir, userText, fileList, { retrievalHint })
          : { promptSection: '' };
        return {
          workspaceSummary: this.workspaceSummary,
          roster: this.getRoster(),
          fileList,
          prepackedContext: prepacked.promptSection,
          tokenSaver: useTokenSaver
        };
      },
      getActiveLabel: this.getActiveWebViewLabel,
      rotateOnRateLimit: this.rotateActiveWebViewOnLimit,
      sendPromptToWebView: ({ buildPrompt, attachments = [], onStreamText, onStatus, signal }) =>
        this._dispatchAutoFresh({ buildPrompt, attachments, onStreamText, onStatus, signal })
    });
  }

  _activeViewKey() {
    let key = this._lastActiveViewKey;
    if (this.selectProviderAccountForAgent) {
      const cur = this.selectProviderAccountForAgent({ getCurrentOnly: true });
      if (cur && cur.providerId && cur.accountId) key = `${cur.providerId}::${cur.accountId}`;
    }
    return key || null;
  }

  /**
   * Normal agent turn, except that a heavy web thread is continued in a fresh chat: the seed prompt
   * (header, mission state, last turns) is rebuilt because clearSeededView forgets the old seeding.
   */
  _dispatchAutoFresh({ buildPrompt, attachments = [], onStreamText, onStatus, signal }) {
    const key = this._activeViewKey();
    const fresh = Boolean(key) && Boolean(this.startFreshActiveChat) && this.config.transport === 'webview' &&
      shouldAutoFreshChat({
        enabled: this.config.tokenSaver !== false && this.config.autoFreshChat !== false,
        threadBytes: this._threadBytesByView.get(key) || 0,
        turnsSinceFresh: this._turnsSinceAutoFresh,
        hasAttachments: Array.isArray(attachments) && attachments.length > 0,
        thresholdBytes: Number(this.config.autoFreshThreadBytes) > 0 ? Number(this.config.autoFreshThreadBytes) : AUTO_FRESH_THREAD_BYTES
      });
    if (fresh) {
      this.clearSeededView(key);
      this._turnsSinceAutoFresh = 0;
      if (onStatus) onStatus('Thread is getting long — continuing in a fresh chat with a compact mission summary...');
    } else {
      this._turnsSinceAutoFresh += 1;
    }
    return this._dispatchWebViewTurn({ buildPrompt, attachments, onStreamText, onStatus, signal, expectImage: false, startNewChat: fresh });
  }

  async _dispatchWebViewTurn({
    providerId = null,
    startNewChat = false,
    buildPrompt,
    attachments = [],
    onStreamText = null,
    onStatus = null,
    expectImage = false,
    signal = null
  }) {
    if (!this.sendTurnToWebView) {
      return { error: 'Active Web AI bridge is not initialized.' };
    }
    if (signal && signal.aborted) {
      throw Object.assign(new Error('Cancelled'), { name: 'AbortError' });
    }

    const requestId = `agreq_${Date.now()}_${crypto.randomBytes(3).toString('hex')}`;

    return new Promise(async (resolve, reject) => {
      let settled = false;
      let timeoutId = null;

      const finish = (result, isErr = false) => {
        if (settled) return;
        settled = true;
        if (timeoutId) clearTimeout(timeoutId);
        if (signal) signal.removeEventListener('abort', onAbort);
        this._pendingWebRequests.delete(requestId);
        if (isErr) reject(result);
        else resolve(result);
      };

      const onAbort = () => {
        if (this.cancelWebViewWatchers) this.cancelWebViewWatchers();
        finish(Object.assign(new Error('Cancelled'), { name: 'AbortError' }), true);
      };
      if (signal) signal.addEventListener('abort', onAbort, { once: true });

      this._pendingWebRequests.set(requestId, {
        requestId,
        viewKey: null,
        onStreamText,
        finish,
        lastText: ''
      });

      timeoutId = setTimeout(() => {
        if (this.cancelWebViewWatchers) this.cancelWebViewWatchers();
        finish({ error: 'Timed out waiting for the AI page to finish replying. Check the AI tab on the left.' });
      }, expectImage ? 180_000 : 150_000);

      try {
        if (onStatus) onStatus(`Sending to ${providerId ? providerId.toUpperCase() : this.getActiveWebViewLabel()}...`);
        const sent = await this.sendTurnToWebView({
          requestId,
          providerId,
          startNewChat,
          expectImage,
          attachments,
          buildPrompt: (vk) => {
            const p = buildPrompt(vk);
            if (!expectImage && vk) this._addThreadBytes(vk, p);
            return p;
          }
        });
        if (!sent || !sent.ok) {
          finish({ error: (sent && sent.error) || 'Could not send prompt to the AI page. Make sure an account is signed in and ready.' });
          return;
        }
        const entry = this._pendingWebRequests.get(requestId);
        if (entry) {
          entry.viewKey = sent.viewKey;
          entry.partition = sent.partition || null;
          entry.providerId = sent.providerId || providerId;
          entry.accountLabel = sent.accountLabel || '';
        }
        if (onStatus) {
          onStatus(expectImage
            ? `Waiting for ${sent.providerName || 'AI'} to generate image...`
            : `Waiting for ${sent.providerName || this.getActiveWebViewLabel()}...`);
        }
      } catch (err) {
        finish({ error: err.message || 'Failed to communicate with AI page.' });
      }
    });
  }

  handleWebViewAgentProgress({ requestId, text }) {
    const req = requestId && this._pendingWebRequests.get(requestId);
    if (!req) return;
    if (typeof text === 'string' && text.length >= req.lastText.length) {
      req.lastText = text;
      if (req.onStreamText) req.onStreamText(text);
    }
  }

  handleWebViewAgentDone({ requestId, text, images = [], artifacts = [], rateLimited = false, reason = null }) {
    const req = requestId && this._pendingWebRequests.get(requestId);
    if (!req) return;
    if (rateLimited) {
      req.finish({ rateLimited: true, reason: reason || 'Rate limit reached', viewKey: req.viewKey });
      return;
    }
    const finalText = text || req.lastText || '';
    if (req.viewKey) this._addThreadBytes(req.viewKey, finalText);
    req.finish({
      text: finalText,
      images,
      artifacts,
      viewKey: req.viewKey,
      partition: req.partition,
      providerId: req.providerId,
      accountLabel: req.accountLabel
    });
  }

  handleWebViewRateLimit({ viewKey, reason }) {
    let handledPending = false;
    for (const req of this._pendingWebRequests.values()) {
      if (!req.viewKey || !viewKey || req.viewKey === viewKey) {
        handledPending = true;
        req.finish({ rateLimited: true, reason: reason || 'Rate limit reached', viewKey: req.viewKey });
      }
    }
    if (!handledPending && viewKey && this.isDirectAgentArmed() && this._activeDirectTurnViewKey === viewKey && !this._directProcessing) {
      if (this.cancelWebViewWatchers) this.cancelWebViewWatchers();
      const [providerId, accountId] = String(viewKey).split('::');
      this.handleDirectAgentResponse({
        viewKey,
        providerId,
        accountId,
        rateLimited: true,
        reason: reason || 'Rate limit reached'
      }).catch(() => {});
    }
  }

  /**
   * Direct-chat native agent mode: called right when the user sends a prompt directly in
   * Claude, ChatGPT, or Gemini. The first message seeds the local tool protocol & project tree;
   * follow-up turns get a compact current-request marker without repeating the full header.
   */
  prepareDirectPrompt({ viewKey, userPrompt }) {
    const clean = String(userPrompt || '').trim();
    if (!clean || !this.isDirectAgentArmed()) {
      return { armed: false, needsWrap: false };
    }
    this._refreshSummaryOnly();
    this._directRoundByView.set(viewKey, 0);
    this._directRoundByView.set(viewKey, 0);
    this._directRefusalRetriedByView.delete(viewKey);
    this._activeDirectTurnViewKey = viewKey;
    this._directLastUserPrompt = clean;
    this.detectedDirectDraft = null;
    this.lastCommandOutput = null;

    if (this._seededDirectViews.has(viewKey)) {
      const currentTurnPrompt = formatCurrentUserRequest(clean);
      this.busy = true;
      this.activity = 'Watching reply...';
      this._emitState();
      return { armed: true, needsWrap: true, currentTurnOnly: true, combinedPrompt: currentTurnPrompt };
    }

    const fileList = this._getFileListPreview();
    const useTokenSaver = this.config.tokenSaver !== false;
    const prepacked = useTokenSaver && this.config.workspaceDir
      ? prepackWorkspaceContextForPrompt(this.config.workspaceDir, clean, fileList, { retrievalHint: this._directLastUserPrompt || '' })
      : { attachedFiles: [], promptSection: '' };

    const header = buildWebToolProtocolPrompt({
      workspaceSummary: this.workspaceSummary,
      roster: this.getRoster(),
      fileList,
      prepackedContext: prepacked.promptSection,
      tokenSaver: useTokenSaver
    });
    const combinedPrompt = `${header}\n\n---\nUser request:\n${clean}`;
    this._seededDirectViews.add(viewKey);
    this._addThreadBytes(viewKey, combinedPrompt);
    this.busy = true;
    this.activity = prepacked.attachedFiles.length > 0
      ? `Pre-loaded ${prepacked.attachedFiles.length} file${prepacked.attachedFiles.length === 1 ? '' : 's'} (Token-Saver)...`
      : 'Sending with local tools...';
    if (this.onDirectConfigChanged) this.onDirectConfigChanged();
    this._emitState();
    return {
      armed: true,
      needsWrap: true,
      prepackedCount: prepacked.attachedFiles.length,
      combinedPrompt
    };
  }

  markDirectUserSent({ viewKey, userPrompt, threadPrompt = userPrompt }) {
    if (!this.isDirectAgentArmed()) return;
    this._directRoundByView.set(viewKey, 0);
    this._activeDirectTurnViewKey = viewKey;
    if (userPrompt) {
      this._directLastUserPrompt = String(userPrompt).trim();
      this._addThreadBytes(viewKey, threadPrompt || userPrompt);
    }
    this.detectedDirectDraft = null;
    this.busy = true;
    this.activity = 'Waiting for AI reply...';
    this._emitState();
  }

  /**
   * Direct-chat native agent mode: executes any ```agent_tool calls emitted by the live
   * Claude / ChatGPT / Gemini chat, then injects compact tool results right back into that chat!
   */
  async handleDirectAgentResponse({
    viewKey,
    providerId,
    accountId,
    providerName = 'AI',
    text = '',
    artifacts = [],
    rateLimited = false,
    reason = null
  }) {
    if (!this.isDirectAgentArmed()) {
      this.busy = false;
      this.activity = 'Ready';
      this._emitState();
      return { handled: false };
    }
    if (this._directProcessing) return { handled: false };

    this._directProcessing = true;
    this._directProcessingViewKey = viewKey || null;
    this._activeDirectTurnViewKey = null;
    this.busy = true;
    this._abortController = new AbortController();
    const signal = this._abortController.signal;

    let keepBusy = false;
    try {
      if (viewKey && text) this._addThreadBytes(viewKey, text);
      if (rateLimited) {
        if (this.rotateActiveWebViewOnLimit && this.injectDirectFollowUp) {
          this.activity = 'Limit reached — rotating to next ready account...';
          this._emitState();
          const rotated = await this.rotateActiveWebViewOnLimit(reason || 'Rate limit reached', {
            failedProviderId: providerId || null,
            failedAccountId: accountId || null
          });
          if (rotated && rotated.switched) {
            this._refreshSummaryOnly();
            const fileList = this._getFileListPreview();
            const useTokenSaver = this.config.tokenSaver !== false;
            const userGoal = this._directLastUserPrompt || 'Continue the task from where the previous account stopped.';
            const prepacked = useTokenSaver && this.config.workspaceDir
              ? prepackWorkspaceContextForPrompt(this.config.workspaceDir, userGoal, fileList)
              : { promptSection: '' };
            const header = buildWebToolProtocolPrompt({
              workspaceSummary: this.workspaceSummary,
              roster: this.getRoster(),
              fileList,
              prepackedContext: prepacked.promptSection,
              tokenSaver: useTokenSaver
            });
            const compiled = this.compileContextHandoff
              ? this.compileContextHandoff({
                  providerId: rotated.providerId,
                  accountId: rotated.accountId,
                  userPrompt: userGoal,
                  resumeInterrupted: true
                })
              : null;
            const bodyPart = compiled && compiled.combinedPrompt
              ? compiled.combinedPrompt
              : `Previous AI hit its message limit mid-task. Continue and finish this request without redoing completed files:\n${userGoal}`;
            const resumePrompt = `${header}\n\n---\n${bodyPart}`;
            const sent = await this.injectDirectFollowUp({
              providerId: rotated.providerId,
              accountId: rotated.accountId,
              prompt: resumePrompt,
              attachments: (compiled && compiled.attachments) || [],
              markSeeded: true,
              badgeLabel: 'AI Hub Agent: continuing on next account'
            });
            if (sent && sent.ok) {
              if (sent.viewKey) {
                this._seededDirectViews.add(sent.viewKey);
                this._activeDirectTurnViewKey = sent.viewKey;
              }
              if (this.markContextSynced && rotated.providerId && rotated.accountId) {
                this.markContextSynced({ providerId: rotated.providerId, accountId: rotated.accountId });
              }
              if (this.onDirectConfigChanged) this.onDirectConfigChanged();
              keepBusy = true;
              this.activity = `Continuing on ${sent.providerName || 'next AI'}...`;
              return { handled: true, rotated: true };
            }
          }
        }
        this.activity = reason || 'Message limit reached';
        return { handled: true, rateLimited: true };
      }

      const parsed = parseWebAgentResponse(text || '');
      const round = this._directRoundByView.get(viewKey) || 0;

      if (parsed.parseError) {
        if (round < 14 && this.injectDirectFollowUp) {
          this._directRoundByView.set(viewKey, round + 1);
          const sent = await this.injectDirectFollowUp({
            viewKey,
            providerId,
            accountId,
            prompt: `[Local Tool Error] Your previous \`\`\`agent_tool JSON block was malformed (${parsed.parseError}). Re-emit ONLY a valid \`\`\`agent_tool JSON block.`,
            badgeLabel: 'AI Hub Agent: retrying malformed tool JSON'
          });
          if (sent && sent.ok) {
            keepBusy = true;
            this.activity = 'Retrying tool JSON...';
            return { handled: true, retried: true };
          }
        }
        this.activity = `Tool JSON error: ${parsed.parseError}`;
        return { handled: true, error: parsed.parseError };
      }

      if (parsed.toolCalls && parsed.toolCalls.length > 0) {
        if (round >= 14) {
          this.activity = 'Tool round limit reached — send a message to continue';
          return { handled: true, limitReached: true };
        }
        this._directRoundByView.set(viewKey, round + 1);
        const session = this._ensureSession();
        const toolResults = [];
        let rejectedKind = null;

        const useTokenSaver = this.config.tokenSaver !== false;
        for (const call of parsed.toolCalls) {
          if (signal.aborted) throw Object.assign(new Error('Cancelled'), { name: 'AbortError' });
          const { resultJson, rejected } = await session._dispatchTool(call, signal);
          const name = call.function?.name || 'tool';
          toolResults.push({
            name,
            resultJson: compactToolResultForWeb(name, resultJson, { tokenSaver: useTokenSaver })
          });
          if (rejected) rejectedKind = typeof rejected === 'string' ? rejected : 'plan';
        }

        if (rejectedKind) {
          this.activity = rejectedKind === 'command' ? 'Command rejected' : 'Plan rejected';
          return { handled: true, rejected: rejectedKind };
        }

        // Token-Saver: if every call was a clean final propose_plan apply, stop right here without wasting an extra AI turn!
        if (shouldStopAfterCleanPlan(parsed.toolCalls, toolResults, { tokenSaver: useTokenSaver })) {
          const totalDone = toolResults.reduce((acc, r) => {
            try { return acc + (Number(JSON.parse(r.resultJson).done_steps) || 0); } catch (_) { return acc; }
          }, 0);
          this.activity = totalDone > 0
            ? `Applied ${totalDone} change${totalDone === 1 ? '' : 's'} · saved 1 turn`
            : 'Applied · saved 1 turn';
          return { handled: true, toolCallsExecuted: toolResults.length, savedTurn: true };
        }

        const compactLines = toolResults.map((r) => `${r.name}: ${r.resultJson}`).join('\n');
        const attachments = session.consumeQueuedAttachments();
        const followUp = attachments.length > 0
          ? `[Local Tool Result]\n${compactLines}\n\nThe requested files (${attachments.map((a) => a.filename).join(', ')}) are attached to this message. Read them and continue.`
          : `[Local Tool Result]\n${compactLines}\n\nContinue with the next \`\`\`agent_tool JSON block if more steps are needed, or reply to the user normally now.`;

        if (this.injectDirectFollowUp) {
          this._addThreadBytes(viewKey, followUp);
          this.activity = attachments.length > 0
            ? `Attaching ${attachments.length} file(s) to ${providerName}...`
            : `Sending tool result to ${providerName}...`;
          this._emitState();
          const sent = await this.injectDirectFollowUp({
            viewKey,
            providerId,
            accountId,
            prompt: followUp,
            attachments,
            badgeLabel: attachments.length > 0
              ? `AI Hub Agent: attaching ${attachments.length} file(s) to ${providerName}`
              : 'AI Hub Agent: returning local tool result'
          });
          if (sent && sent.ok) {
            keepBusy = true;
            this.activity = `Waiting for ${providerName}...`;
            return { handled: true, toolCallsExecuted: toolResults.length };
          }
        }
        this.activity = 'Ready';
        return { handled: true, toolCallsExecuted: toolResults.length };
      }

      // Self-healing retry in Direct Chat mode if the AI mistakenly claims it is in a regular web chat without tools
      if (isBridgeRefusalReply(text || '') && !this._directRefusalRetriedByView.has(viewKey) && this.injectDirectFollowUp) {
        this._directRefusalRetriedByView.add(viewKey);
        const nudge = '[AI Account Hub Desktop Bridge Notice] You ARE connected live inside the AI Account Hub desktop app right now — every ```agent_tool JSON block in your reply executes automatically on the user\'s local folder. Do NOT ask the user to upload files or switch apps; emit the ```agent_tool JSON block now (for .docx/.pdf/.xlsx/.pptx use read_document or attach_files).';
        this._addThreadBytes(viewKey, nudge);
        this.activity = `Re-connecting ${providerName} tool bridge...`;
        this._emitState();
        const sent = await this.injectDirectFollowUp({
          viewKey,
          providerId,
          accountId,
          prompt: nudge,
          badgeLabel: 'AI Hub Agent: confirming live local tool bridge'
        });
        if (sent && sent.ok) {
          this._activeDirectTurnViewKey = sent.viewKey || viewKey;
          keepBusy = true;
          this.activity = `Waiting for ${providerName}...`;
          return { handled: true, refusalRetried: true };
        }
      }

      // No ```agent_tool call — check for plain markdown code blocks as a clean fallback
      const recoveredOps = extractFileOperationsFromReply(text || '', artifacts);
      if (recoveredOps.length > 0) {
        if (this.config.autoApplySafeEdits) {
          const session = this._ensureSession();
          const summary = `Apply ${recoveredOps.length} file${recoveredOps.length === 1 ? '' : 's'} from ${providerName}`;
          await session._handleProposePlan({ summary, operations: recoveredOps }, signal);
          this.activity = `Applied ${recoveredOps.length} file${recoveredOps.length === 1 ? '' : 's'}`;
        } else {
          this.detectedDirectDraft = {
            id: `draft_${crypto.randomBytes(4).toString('hex')}`,
            providerName: providerName || 'AI',
            operations: recoveredOps,
            timestamp: Date.now()
          };
          this.activity = `Detected ${recoveredOps.length} file${recoveredOps.length === 1 ? '' : 's'}`;
        }
        return { handled: true, recoveredFiles: recoveredOps.length };
      }

      this.activity = 'Ready';
      return { handled: true, done: true };
    } catch (err) {
      const isAbort = err && err.name === 'AbortError';
      this.activity = isAbort ? 'Stopped' : `Error: ${err.message || 'Tool failed'}`;
      return { handled: true, error: err.message };
    } finally {
      this._directProcessing = false;
      this._directProcessingViewKey = null;
      this._abortController = null;
      this.busy = keepBusy;
      this._emitState();
      if (!keepBusy && this.messageQueue.length > 0) {
        // Direct-chat processing owns the busy lock too; resume queued prompts only
        // after its cleanup has released both locks.
        setImmediate(() => this._drainQueue());
      }
    }
  }

  /**
   * Passive fallback: if the user chatted without Direct Agent armed (or a view settled via DOM),
   * detect generated code files so they can be applied in 1 click.
   */
  handleDirectChatAssistantTurn({ providerName, text, artifacts = [] }) {
    if (this.busy || this._directProcessing || !this.config.watchDirectChat || !this.config.workspaceDir) return;
    const ops = extractFileOperationsFromReply(text || '', artifacts);
    if (ops.length === 0) return;
    this.detectedDirectDraft = {
      id: `draft_${crypto.randomBytes(4).toString('hex')}`,
      providerName: providerName || 'AI',
      operations: ops,
      timestamp: Date.now()
    };
    this._emitState();
  }

  async openDirectDraftForApproval() {
    if (!this.detectedDirectDraft || !this.config.workspaceDir) return { ok: false };
    const draft = this.detectedDirectDraft;
    this.detectedDirectDraft = null;
    const validated = validatePlan({
      summary: `Apply ${draft.operations.length} file${draft.operations.length === 1 ? '' : 's'} from ${draft.providerName}`,
      operations: draft.operations
    }, this.config.workspaceDir, { protectedRoots: this.protectedRoots });

    if (!validated.valid) {
      this.messages.push({
        id: `msg_${crypto.randomBytes(4).toString('hex')}`,
        role: 'system',
        text: `Could not stage files from ${draft.providerName}: ${validated.errors.map((e) => e.message).join('; ')}`,
        isError: true,
        timestamp: Date.now()
      });
      this._emitState();
      return { ok: false };
    }

    const approved = await this._requestPlanApproval(validated, null);
    if (approved) {
      const exec = await this.planExecutor.execute(validated);
      this._recordPlanExecution(exec);
      return { ok: true, state: this.getState() };
    }
    return { ok: false, state: this.getState() };
  }

  dismissDirectDraft() {
    this.detectedDirectDraft = null;
    this._emitState();
    return this.getState();
  }

  _requestPlanApproval(validatedPlan, signal) {
    return new Promise((resolve) => {
      const planId = `plan_${crypto.randomBytes(5).toString('hex')}`;
      this.pendingPlan = {
        planId,
        summary: validatedPlan.summary,
        isDestructive: validatedPlan.isDestructive,
        skippedCollisions: validatedPlan.skippedCollisions,
        linesAdded: Number(validatedPlan.totalLinesAdded) || 0,
        linesRemoved: Number(validatedPlan.totalLinesRemoved) || 0,
        operations: validatedPlan.operations.map((op) => ({
          index: op.index,
          op: op.op,
          label: op.label,
          relativeTarget: op.relativeTarget,
          relativeDestination: op.relativeDestination || null,
          destructive: Boolean(op.destructive),
          skipped: Boolean(op.skipped),
          linesAdded: Number(op.linesAdded) || 0,
          linesRemoved: Number(op.linesRemoved) || 0,
          diffPreview: op.diffPreview || null
        }))
      };
      const settle = (approved) => {
        this.pendingPlan = null;
        this._pendingPlanResolver = null;
        if (signal) signal.removeEventListener('abort', onAbort);
        this._emitState();
        resolve(Boolean(approved));
      };
      const onAbort = () => settle(false);
      if (signal) {
        if (signal.aborted) {
          settle(false);
          return;
        }
        signal.addEventListener('abort', onAbort, { once: true });
      }
      this._pendingPlanResolver = { planId, settle };
      this._emitState();
    });
  }

  _permissionMode() {
    return normalizePermissionMode(this.config.permissionMode, Boolean(this.config.autoApplySafeEdits));
  }

  _requestCommandApproval({ command, reason, cwd }, signal) {
    return new Promise((resolve) => {
      const cmdId = `cmd_${crypto.randomBytes(5).toString('hex')}`;
      const risk = assessCommandRisk(command);
      const mode = this._permissionMode();
      const policy = decideCommandPolicy(mode, command, risk);
      if (policy.auto && !(signal && signal.aborted)) {
        this.commandAudit.record({ event: 'auto_approved', command, reason, cwd, risk: risk.level, mode, policy: policy.reason });
        resolve(true);
        return;
      }
      this.pendingCommand = { cmdId, command, reason, cwd, risk };
      const settle = (approved) => {
        this.commandAudit.record({
          event: approved ? 'approved' : 'rejected',
          command,
          reason,
          cwd,
          risk: risk.level,
          riskReasons: risk.reasons
        });
        this.pendingCommand = null;
        this._pendingCommandResolver = null;
        if (signal) signal.removeEventListener('abort', onAbort);
        this._emitState();
        resolve(Boolean(approved));
      };
      const onAbort = () => settle(false);
      if (signal) {
        if (signal.aborted) {
          settle(false);
          return;
        }
        signal.addEventListener('abort', onAbort, { once: true });
      }
      this._pendingCommandResolver = { cmdId, settle, riskLevel: risk.level };
      this._emitState();
    });
  }

  _recordPlanExecution(execution) {
    this._refreshSummaryOnly();
    const tx = execution.transaction;
    const doneSteps = tx.steps.filter((s) => s.status === 'done');
    const doneCount = doneSteps.length;
    const linesAdded = doneSteps.reduce((sum, s) => sum + (Number(s.linesAdded) || 0), 0);
    const linesRemoved = doneSteps.reduce((sum, s) => sum + (Number(s.linesRemoved) || 0), 0);
    const fileMap = new Map();
    for (const step of doneSteps) {
      const rel = step.relativeDestination || step.relativeTarget;
      if (!rel || step.op === 'create_folder') continue;
      const existing = fileMap.get(rel);
      if (existing) {
        existing.linesAdded += Number(step.linesAdded) || 0;
        existing.linesRemoved += Number(step.linesRemoved) || 0;
      } else {
        fileMap.set(rel, {
          relativePath: rel,
          op: step.op,
          linesAdded: Number(step.linesAdded) || 0,
          linesRemoved: Number(step.linesRemoved) || 0
        });
      }
    }
    const files = Array.from(fileMap.values());
    this.messages.push({
      id: `msg_${crypto.randomBytes(4).toString('hex')}`,
      role: 'plan_result',
      text: execution.succeeded
        ? `Applied "${tx.summary}" (${doneCount} step${doneCount === 1 ? '' : 's'}).`
        : `Partially applied "${tx.summary}" (${doneCount}/${tx.steps.length} steps).`,
      transactionId: tx.id,
      linesAdded,
      linesRemoved,
      files,
      undone: false,
      timestamp: Date.now()
    });
    this._emitState();
  }

  async _handleGenerateImage({ provider = 'auto', prompt, saveAs, signal }) {
    const norm = normalizeWorkspacePath(saveAs, this.config.workspaceDir, { allowRoot: false, protectedRoots: this.protectedRoots });
    if (!norm.path) return { status: 'error', error: norm.error };

    const roster = this.getRoster();
    const order = provider === 'gpt' ? ['gpt', 'gemini'] : ['gemini', 'gpt'];
    const pick = selectReadyProvider(roster, order);
    if (!pick.providerId) {
      return { status: 'error', error: 'No ready Gemini or ChatGPT account is signed in for image generation.' };
    }

    const prevView = this.selectProviderAccountForAgent ? this.selectProviderAccountForAgent({ getCurrentOnly: true }) : null;
    if (pick.reason) {
      this.messages.push({
        id: `msg_${crypto.randomBytes(4).toString('hex')}`,
        role: 'system',
        text: `Image generation: ${pick.reason}`,
        timestamp: Date.now()
      });
      this._emitState();
    }

    try {
      const imgPrompt = `Generate one high-quality image and nothing else (no watermarks). Description: ${prompt}`;
      const turnRes = await this._dispatchWebViewTurn({
        providerId: pick.providerId,
        startNewChat: true,
        expectImage: true,
        buildPrompt: () => imgPrompt,
        onStatus: (s) => {
          this.activity = s;
          this._emitState();
        },
        signal
      });

      if (turnRes.rateLimited || turnRes.error) {
        return { status: 'error', error: turnRes.reason || turnRes.error || 'Image generation failed.' };
      }

      const firstImg = Array.isArray(turnRes.images) && turnRes.images.length > 0 ? turnRes.images[0] : null;
      if (!firstImg) {
        return {
          status: 'no_image_detected',
          provider: pick.providerId,
          reply_text: (turnRes.text || '').slice(0, 400),
          error: 'No generated image appeared in the response. You can retry with the other image provider or create a clean SVG asset instead.'
        };
      }

      let imgBuf = null;
      let mime = 'image/png';
      if (firstImg.dataUrl && firstImg.dataUrl.startsWith('data:image/')) {
        const m = firstImg.dataUrl.match(/^data:(image\/[a-z0-9.+-]+);base64,(.+)$/i);
        if (m) {
          mime = m[1];
          imgBuf = Buffer.from(m[2], 'base64');
        }
      }
      if (!imgBuf && firstImg.src && this.downloadImageFromPartition && turnRes.partition) {
        const dl = await this.downloadImageFromPartition(turnRes.partition, firstImg.src);
        if (dl && dl.buffer) {
          imgBuf = dl.buffer;
          if (dl.mimeType) mime = dl.mimeType;
        }
      }

      if (!imgBuf || imgBuf.length === 0) {
        return { status: 'error', error: 'Image appeared on screen but its bytes could not be exported.' };
      }

      fs.mkdirSync(path.dirname(norm.path), { recursive: true });
      fs.writeFileSync(norm.path, imgBuf);
      this._refreshSummaryOnly();

      const previewDataUrl = `data:${mime};base64,${imgBuf.toString('base64')}`;
      this.lastImagePreview = {
        relativePath: norm.relativePath,
        text: `Saved image from ${pick.providerId.toUpperCase()} -> ${norm.relativePath} (${firstImg.width}x${firstImg.height})`,
        dataUrl: imgBuf.length <= 2 * 1024 * 1024 ? previewDataUrl : null,
        timestamp: Date.now()
      };
      this.messages.push({
        id: `msg_${crypto.randomBytes(4).toString('hex')}`,
        role: 'image_result',
        text: this.lastImagePreview.text,
        relativePath: norm.relativePath,
        dataUrl: this.lastImagePreview.dataUrl,
        timestamp: Date.now()
      });
      this._emitState();

      return {
        status: 'saved',
        provider: pick.providerId,
        account: turnRes.accountLabel || '',
        relative_path: norm.relativePath,
        width: firstImg.width,
        height: firstImg.height,
        bytes: imgBuf.length
      };
    } finally {
      if (prevView && prevView.providerId && prevView.accountId && this.selectProviderAccountForAgent) {
        this.selectProviderAccountForAgent({
          providerId: prevView.providerId,
          accountId: prevView.accountId,
          startNewChat: false
        });
      }
    }
  }

  async _handleAskProvider({ provider, prompt, newChat = true, signal }) {
    const roster = this.getRoster();
    const pick = selectReadyProvider(roster, [provider, 'claude', 'gpt', 'gemini']);
    if (!pick.providerId) {
      return { status: 'error', error: 'No ready AI accounts available for delegation.' };
    }
    const prevView = this.selectProviderAccountForAgent ? this.selectProviderAccountForAgent({ getCurrentOnly: true }) : null;
    try {
      const res = await this._dispatchWebViewTurn({
        providerId: pick.providerId,
        startNewChat: Boolean(newChat),
        expectImage: false,
        buildPrompt: () => prompt,
        onStatus: (s) => {
          this.activity = s;
          this._emitState();
        },
        signal
      });
      if (res.rateLimited || res.error) {
        return { status: 'error', provider: pick.providerId, error: res.reason || res.error };
      }
      this.messages.push({
        id: `msg_${crypto.randomBytes(4).toString('hex')}`,
        role: 'system',
        text: `Delegated sub-task to ${pick.providerId.toUpperCase()}${res.accountLabel ? ` (${res.accountLabel})` : ''} (${(res.text || '').length} chars).`,
        timestamp: Date.now()
      });
      this._emitState();
      return {
        status: 'ok',
        provider: pick.providerId,
        fell_back_from: pick.fellBackFrom,
        account: res.accountLabel || '',
        text: (res.text || '').slice(0, 12_000)
      };
    } finally {
      if (prevView && prevView.providerId && prevView.accountId && this.selectProviderAccountForAgent) {
        this.selectProviderAccountForAgent({
          providerId: prevView.providerId,
          accountId: prevView.accountId,
          startNewChat: false
        });
      }
    }
  }

  _ensureSession() {
    if (this.session && this.session.workspaceRoot === this.config.workspaceDir) {
      this.session.autoApplySafeEdits = Boolean(this.config.autoApplySafeEdits);
      this.session.permissionMode = this._permissionMode();
      this.session.tokenSaver = this.config.tokenSaver !== false;
      return this.session;
    }
    this.client = this._buildClient();
    const host = {
      onActivity: (text) => {
        this.activity = text;
        this._emitState();
      },
      onOutgoing: (report) => {
        this.outgoingLog.push({ ...report, timestamp: Date.now() });
        if (this.outgoingLog.length > 30) this.outgoingLog = this.outgoingLog.slice(-30);
        const added = (report.items || []).reduce((sum, it) => sum + (Number(it.bytes) || 0), 0);
        this.totalBytesSent += added;
        this._emitState();
      },
      onAssistantDelta: (delta) => {
        if (this.onAssistantDelta) this.onAssistantDelta(delta);
      },
      reviewPlan: (validatedPlan, signal) => this._requestPlanApproval(validatedPlan, signal),
      onPlanExecuted: (execution) => this._recordPlanExecution(execution),
      reviewCommand: (cmdSpec, signal) => this._requestCommandApproval(cmdSpec, signal),
      onCommandExecuted: ({ command, exit_code, stdout, stderr, timed_out }) => {
        this.commandAudit.record({
          event: 'executed',
          command,
          cwd: this.config.workspaceDir,
          exitCode: exit_code,
          timedOut: Boolean(timed_out)
        });
        const entry = {
          id: `msg_${crypto.randomBytes(4).toString('hex')}`,
          role: 'command_result',
          command,
          exitCode: exit_code,
          timedOut: Boolean(timed_out),
          output: [stdout, stderr].filter(Boolean).join('\n').slice(0, 2500),
          timestamp: Date.now()
        };
        this.lastCommandOutput = entry;
        this.messages.push(entry);
        this._emitState();
      },
      generateImage: (opts) => this._handleGenerateImage(opts),
      askProvider: (opts) => this._handleAskProvider(opts)
    };

    this.session = new AgentSession({
      permissionMode: this._permissionMode(),
      client: this.client,
      workspaceRoot: this.config.workspaceDir,
      planExecutor: this.planExecutor,
      host,
      protectedRoots: this.protectedRoots,
      autoApplySafeEdits: Boolean(this.config.autoApplySafeEdits),
      tokenSaver: this.config.tokenSaver !== false
    });
    if (this._restoreSessionMessages.length > 0) {
      this.session.messages = this._restoreSessionMessages;
      this._restoreSessionMessages = [];
    }
    return this.session;
  }

  async sendPrompt(userText) {
    const clean = String(userText || '').trim();
    if (!clean) return { ok: false, error: 'Type a message first.' };
    const assist = expandCodeAssist(clean);
    if (assist && assist.error) return { ok: false, error: assist.error };
    const modelText = assist ? assist.prompt : clean;
    if (!this.config.workspaceDir || !fs.existsSync(this.config.workspaceDir)) {
      return { ok: false, error: 'Pick a project folder first.' };
    }
    if (!this.activeConversationId) {
      return { ok: false, error: 'Start a conversation in this project folder first.' };
    }
    if (this.busy || this._directProcessing) {
      return this.enqueueMessage(clean);
    }

    this._refreshSummaryOnly();
    this.detectedDirectDraft = null;
    this.messages.push({
      id: `msg_${crypto.randomBytes(4).toString('hex')}`,
      role: 'user',
      text: clean,
      timestamp: Date.now()
    });

    // Smart Multi-AI Lead Router for Web AI mode: pick a ready account matching user preference (auto-fallback if Claude is resting!)
    if (this.config.transport === 'webview' && this.selectProviderAccountForAgent) {
      const roster = this.getRoster();
      const prefs = parseProviderPreferencesFromPrompt(clean);
      const current = this.selectProviderAccountForAgent({ getCurrentOnly: true });
      const activePid = current ? current.providerId : null;
      const desiredOrder = prefs.explicitCoding ? prefs.codingOrder : (activePid ? [activePid, ...prefs.codingOrder] : prefs.codingOrder);
      const pick = selectReadyProvider(roster, desiredOrder, { activeProvider: activePid });

      if (!pick.providerId) {
        const err = pick.reason;
        this.messages.push({
          id: `msg_${crypto.randomBytes(4).toString('hex')}`,
          role: 'system',
          text: err,
          isError: true,
          timestamp: Date.now()
        });
        this._emitState();
        return { ok: false, error: err, state: this.getState() };
      }

      if (pick.reason) {
        this.messages.push({
          id: `msg_${crypto.randomBytes(4).toString('hex')}`,
          role: 'system',
          text: pick.reason,
          timestamp: Date.now()
        });
      }

      const switched = this.selectProviderAccountForAgent({
        providerId: pick.providerId,
        ensureReady: true,
        startNewChat: false
      });
      if (switched && switched.switched && this.client && this.client.seededViewKey) {
        this.client.seededViewKey = null;
      }
    }

    this.busy = true;
    this.activity = assist ? `${assist.label}...` : 'Starting...';
    this._abortController = new AbortController();
    this._emitState();

    let outcome = null;
    try {
      const session = this._ensureSession();
      const res = await session.send(modelText, {
        workspaceSummary: this.workspaceSummary,
        roster: this.getRoster(),
        fileList: this._getFileListPreview(),
        signal: this._abortController.signal,
        readOnly: Boolean(assist && assist.readOnly)
      });
      this.messages.push({
        id: `msg_${crypto.randomBytes(4).toString('hex')}`,
        role: 'assistant',
        text: res.replyText || '(Completed)',
        toolCallsMade: res.toolCallsMade || 0,
        usage: res.usage || null,
        timestamp: Date.now()
      });
      outcome = { ok: true };
    } catch (err) {
      const isAbort = err && err.name === 'AbortError';
      this.messages.push({
        id: `msg_${crypto.randomBytes(4).toString('hex')}`,
        role: 'system',
        text: isAbort ? 'Stopped.' : `Error: ${err.message || 'Request failed'}`,
        isError: !isAbort,
        timestamp: Date.now()
      });
      outcome = { ok: false, error: err.message };
    } finally {
      this.busy = false;
      this._abortController = null;
      if (this.activity === 'Starting...' || this.activity.endsWith('...')) {
        this.activity = 'Ready';
      }
      this._emitState();
    }
    if (this.messageQueue.length > 0) {
      if (outcome && outcome.ok) {
        // Let the finished run fully unwind before starting the next queued prompt
        setImmediate(() => this._drainQueue());
      } else {
        this.messages.push({
          id: `msg_${crypto.randomBytes(4).toString('hex')}`,
          role: 'system',
          text: `Queue paused after an error. ${this.messageQueue.length} queued message(s) kept. Send a new message to continue, or remove them.`,
          timestamp: Date.now()
        });
        this._emitState();
      }
    }
    return { ...outcome, state: this.getState() };
  }

  async editAndResendMessage({ messageId = null, userOrdinal = null, text = '' } = {}) {
    const clean = String(text || '').trim();
    if (!clean) return { ok: false, error: 'Prompt cannot be empty.', state: this.getState() };
    if (!this.config.workspaceDir || !fs.existsSync(this.config.workspaceDir)) {
      return { ok: false, error: 'Pick a project folder first.', state: this.getState() };
    }
    if (!this.activeConversationId) {
      return { ok: false, error: 'Start a conversation in this project folder first.', state: this.getState() };
    }
    if (this.busy || this._directProcessing) {
      return { ok: false, error: 'Wait for the current response to finish before editing.', state: this.getState() };
    }

    let targetIndex = -1;
    const idStr = typeof messageId === 'string' && messageId ? messageId : null;
    if (idStr) {
      targetIndex = this.messages.findIndex((m) => m && m.role === 'user' && m.id === idStr);
    }
    if (targetIndex < 0 && Number.isInteger(userOrdinal) && userOrdinal >= 0) {
      let seen = 0;
      for (let i = 0; i < this.messages.length; i++) {
        if (this.messages[i] && this.messages[i].role === 'user') {
          if (seen === userOrdinal) {
            targetIndex = i;
            break;
          }
          seen++;
        }
      }
    }
    if (targetIndex < 0) {
      return { ok: false, error: 'Original prompt could not be found.', state: this.getState() };
    }

    let userTurnsFromEnd = 0;
    for (let i = targetIndex; i < this.messages.length; i++) {
      if (this.messages[i] && this.messages[i].role === 'user') userTurnsFromEnd++;
    }

    const truncateSessionHistory = (arr) => {
      if (!Array.isArray(arr) || arr.length === 0) return [];
      const hasLeadingSystem = arr[0] && arr[0].role === 'system';
      let seen = 0;
      for (let i = arr.length - 1; i >= (hasLeadingSystem ? 1 : 0); i--) {
        if (arr[i] && arr[i].role === 'user') {
          seen++;
          if (seen === userTurnsFromEnd) {
            return arr.slice(0, i);
          }
        }
      }
      return hasLeadingSystem ? [arr[0]] : [];
    };

    if (this.session && Array.isArray(this.session.messages)) {
      this.session.messages = truncateSessionHistory(this.session.messages);
    } else if (Array.isArray(this._restoreSessionMessages) && this._restoreSessionMessages.length > 0) {
      this._restoreSessionMessages = truncateSessionHistory(this._restoreSessionMessages);
    }
    if (this.client && this.client.seededViewKey) {
      this.client.seededViewKey = null;
    }

    this.messages = this.messages.slice(0, targetIndex);
    this.pendingPlan = null;
    this.pendingCommand = null;
    this.detectedDirectDraft = null;
    this._emitState();

    return this.sendPrompt(clean);
  }

  respondToPlan(planId, approved) {
    if (!this._pendingPlanResolver || this._pendingPlanResolver.planId !== planId) {
      return { ok: false };
    }
    this._pendingPlanResolver.settle(Boolean(approved));
    return { ok: true };
  }

  respondToCommand(cmdId, approved, { confirmedHighRisk = false } = {}) {
    if (!this._pendingCommandResolver || this._pendingCommandResolver.cmdId !== cmdId) {
      return { ok: false };
    }
    // A flagged command needs a second, explicit confirmation from the UI before it can run
    if (approved && this._pendingCommandResolver.riskLevel === 'high' && confirmedHighRisk !== true) {
      return { ok: false, needsHighRiskConfirmation: true };
    }
    this._pendingCommandResolver.settle(Boolean(approved));
    return { ok: true };
  }

  enqueueMessage(text) {
    const MAX_QUEUED_MESSAGES = 10;
    if (!Array.isArray(this.messageQueue)) this.messageQueue = [];
    if (this.messageQueue.length >= MAX_QUEUED_MESSAGES) {
      return {
        ok: false,
        error: `Queue is full (${MAX_QUEUED_MESSAGES} messages). Wait for the agent or remove one.`,
        state: this.getState()
      };
    }
    this.messageQueue.push({
      id: `q_${crypto.randomBytes(4).toString('hex')}`,
      text: String(text),
      queuedAt: Date.now()
    });
    this._emitState();
    return { ok: true, queued: true, state: this.getState() };
  }

  removeQueuedMessage(id) {
    this.messageQueue = (this.messageQueue || []).filter((q) => q.id !== id);
    this._emitState();
    return this.getState();
  }

  clearQueue() {
    this.messageQueue = [];
    this._emitState();
    return this.getState();
  }

  async _drainQueue() {
    if (this.busy || this._directProcessing || this._queueDrainRunning) return;
    const next = (this.messageQueue || [])[0];
    if (!next) return;

    this._queueDrainRunning = true;
    try {
      // sendPrompt runs synchronously up to its first await. Remove the item only
      // after it has acquired the run lock, so a concurrent Direct Agent turn
      // cannot make this prompt disappear into the queue handoff.
      const dispatch = this.sendPrompt(next.text);
      if (this.busy && !this._directProcessing && this.messageQueue[0] === next) {
        this.messageQueue.shift();
        this._emitState();
      }
      await dispatch;
    } finally {
      this._queueDrainRunning = false;
    }
  }

  stopRun() {
    this.messageQueue = []; // Stop means stop: drop anything waiting behind the current run
    if (this._pendingPlanResolver) this._pendingPlanResolver.settle(false);
    if (this._pendingCommandResolver) this._pendingCommandResolver.settle(false);
    if (this._abortController) this._abortController.abort();
    if (this.cancelWebViewWatchers) this.cancelWebViewWatchers();
    for (const req of [...this._pendingWebRequests.values()]) {
      req.finish(Object.assign(new Error('Cancelled'), { name: 'AbortError' }), true);
    }
    this.busy = false;
    this.activity = 'Stopped';
    this._emitState();
    return this.getState();
  }

  resetChat() {
    this.messageQueue = [];
    if (this.busy) this.stopRun();
    this.session = null;
    this.client = null;
    this.messages = [];
    this._restoreSessionMessages = [];
    const conversation = this._getConversation(this.activeConversationId);
    if (conversation) conversation.sessionMessages = [];
    this.pendingPlan = null;
    this.pendingCommand = null;
    this.detectedDirectDraft = null;
    this.outgoingLog = [];
    this.totalBytesSent = 0;
    this.activity = 'Ready';
    this._emitState();
    return this.getState();
  }

  getTransactionDiff(txId) {
    const tx = this.journalStore.load(txId);
    if (!tx) return { ok: false, error: 'Change history is no longer available for this edit.' };

    const MAX_DIFF_FILE_BYTES = 512 * 1024;
    const backupDir = path.resolve(this.journalStore.backupDirFor(tx.id));
    const wsRoot = tx.workspaceRoot ? path.resolve(tx.workspaceRoot) : '';
    const isInside = (target, root) => {
      if (!target || !root) return false;
      const rel = path.relative(root, path.resolve(target));
      return rel === '' || (!rel.startsWith('..') && !path.isAbsolute(rel));
    };
    const readSafeText = (filePath, allowedRoot) => {
      if (!filePath || !allowedRoot || !isInside(filePath, allowedRoot)) return { missing: true };
      try {
        if (!fs.existsSync(filePath)) return { missing: true };
        const st = fs.statSync(filePath);
        if (!st.isFile()) return { missing: true };
        if (st.size > MAX_DIFF_FILE_BYTES) return { tooLarge: true, size: st.size };
        const buf = fs.readFileSync(filePath);
        if (buf.includes(0)) return { binary: true, size: st.size };
        return { text: buf.toString('utf8'), size: st.size };
      } catch (err) {
        return { error: err.message };
      }
    };

    const files = [];
    for (const step of (tx.steps || [])) {
      if (step.status !== 'done' && step.status !== 'undone') continue;
      if (step.op === 'create_folder') continue;
      const relativePath = step.relativeDestination || step.relativeTarget || '';
      if (!relativePath) continue;

      if (step.op === 'move' || step.op === 'rename' || step.op === 'copy') {
        files.push({
          relativePath,
          fromPath: step.relativeTarget || null,
          op: step.op,
          linesAdded: 0,
          linesRemoved: 0,
          rows: [],
          note: step.relativeTarget && step.relativeDestination
            ? `${step.op === 'copy' ? 'Copied' : 'Moved'} from ${step.relativeTarget} to ${step.relativeDestination}`
            : null,
          truncated: false,
          modifiedSinceApply: false
        });
        continue;
      }

      if (step.op === 'export_docx') {
        files.push({
          relativePath,
          op: step.op,
          linesAdded: Math.max(0, Number(step.linesAdded) || 0),
          linesRemoved: Math.max(0, Number(step.linesRemoved) || 0),
          rows: [],
          note: 'Binary DOCX document exported.',
          truncated: false,
          modifiedSinceApply: false
        });
        continue;
      }

      if (step.op === 'delete_file') {
        const oldRes = readSafeText(step.backupPath, backupDir);
        if (oldRes.binary || oldRes.tooLarge || oldRes.missing || oldRes.error) {
          files.push({
            relativePath,
            op: step.op,
            linesAdded: Math.max(0, Number(step.linesAdded) || 0),
            linesRemoved: Math.max(0, Number(step.linesRemoved) || 0),
            rows: [],
            note: oldRes.binary ? 'Binary file deleted.' : (oldRes.tooLarge ? 'File too large for inline diff.' : 'Original backup unavailable.'),
            truncated: false,
            modifiedSinceApply: false
          });
          continue;
        }
        const diff = buildUnifiedDiffRows(oldRes.text, '');
        files.push({
          relativePath,
          op: step.op,
          linesAdded: diff.linesAdded,
          linesRemoved: diff.linesRemoved,
          rows: diff.rows,
          note: tx.undone ? 'This deletion was undone.' : null,
          truncated: diff.truncated,
          modifiedSinceApply: false
        });
        continue;
      }

      // write_text_file / patch_text_file
      const oldRes = step.createdNewFile
        ? { text: '' }
        : readSafeText(step.backupPath, backupDir);
      const newRes = readSafeText(step.target, wsRoot);
      const modifiedSinceApply = Boolean(
        !tx.undone &&
        step.resultSize != null &&
        !newRes.missing &&
        typeof newRes.size === 'number' &&
        newRes.size !== step.resultSize
      );

      if (tx.undone && !step.createdNewFile) {
        files.push({
          relativePath,
          op: step.op,
          linesAdded: Math.max(0, Number(step.linesAdded) || 0),
          linesRemoved: Math.max(0, Number(step.linesRemoved) || 0),
          rows: [],
          note: 'These changes were undone and the original file was restored.',
          truncated: false,
          modifiedSinceApply: false
        });
        continue;
      }
      if (tx.undone && step.createdNewFile) {
        files.push({
          relativePath,
          op: step.op,
          linesAdded: Math.max(0, Number(step.linesAdded) || 0),
          linesRemoved: Math.max(0, Number(step.linesRemoved) || 0),
          rows: [],
          note: 'This created file was removed by Undo.',
          truncated: false,
          modifiedSinceApply: false
        });
        continue;
      }
      if (oldRes.binary || newRes.binary) {
        files.push({
          relativePath,
          op: step.op,
          linesAdded: Math.max(0, Number(step.linesAdded) || 0),
          linesRemoved: Math.max(0, Number(step.linesRemoved) || 0),
          rows: [],
          note: 'Binary file changed.',
          truncated: false,
          modifiedSinceApply
        });
        continue;
      }
      if (oldRes.tooLarge || newRes.tooLarge) {
        files.push({
          relativePath,
          op: step.op,
          linesAdded: Math.max(0, Number(step.linesAdded) || 0),
          linesRemoved: Math.max(0, Number(step.linesRemoved) || 0),
          rows: [],
          note: 'File is too large for inline diff preview.',
          truncated: false,
          modifiedSinceApply
        });
        continue;
      }
      if (newRes.missing || (!step.createdNewFile && oldRes.missing)) {
        files.push({
          relativePath,
          op: step.op,
          linesAdded: Math.max(0, Number(step.linesAdded) || 0),
          linesRemoved: Math.max(0, Number(step.linesRemoved) || 0),
          rows: [],
          note: newRes.missing ? 'Current file is no longer on disk.' : 'Backup copy unavailable for diff.',
          truncated: false,
          modifiedSinceApply: false
        });
        continue;
      }

      const diff = buildUnifiedDiffRows(oldRes.text || '', newRes.text || '');
      files.push({
        relativePath,
        op: step.op,
        linesAdded: diff.linesAdded,
        linesRemoved: diff.linesRemoved,
        rows: diff.rows,
        note: modifiedSinceApply ? 'File has been modified on disk since this edit was applied.' : null,
        truncated: diff.truncated,
        modifiedSinceApply
      });
    }

    const linesAdded = files.reduce((sum, f) => sum + (Number(f.linesAdded) || 0), 0);
    const linesRemoved = files.reduce((sum, f) => sum + (Number(f.linesRemoved) || 0), 0);
    return {
      ok: true,
      txId: tx.id,
      summary: tx.summary,
      undone: Boolean(tx.undone),
      linesAdded,
      linesRemoved,
      files
    };
  }

  undoTransaction(txId) {
    const res = this.planExecutor.undo(txId);
    if (res.ok) {
      this._refreshSummaryOnly();
      for (const m of this.messages) {
        if (m.transactionId === txId) m.undone = true;
      }
      this.messages.push({
        id: `msg_${crypto.randomBytes(4).toString('hex')}`,
        role: 'system',
        text: `Undid "${res.transaction.summary}" (${res.undoneSteps} step${res.undoneSteps === 1 ? '' : 's'} restored${res.warnings.length ? `; ${res.warnings.join('; ')}` : ''}).`,
        timestamp: Date.now()
      });
      this._emitState();
    }
    return { ...res, state: this.getState() };
  }
}

module.exports = {
  AgentController
};
