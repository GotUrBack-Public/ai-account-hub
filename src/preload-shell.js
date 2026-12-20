'use strict';

const { contextBridge, ipcRenderer } = require('electron');

contextBridge.exposeInMainWorld('aiHub', {
  getSnapshot: () => ipcRenderer.invoke('hub:get-snapshot'),
  getAppUpdateStatus: () => ipcRenderer.invoke('hub:get-app-update-status'),
  runAppUpdate: () => ipcRenderer.invoke('hub:run-app-update'),
  getPageHealth: () => ipcRenderer.invoke('hub:get-page-health'),
  selectProvider: (providerId) => ipcRenderer.invoke('hub:select-provider', providerId),
  selectAccount: (accountId, providerId) => ipcRenderer.invoke('hub:select-account', { accountId, providerId }),

  switchNextAvailable: (options = {}) => ipcRenderer.invoke('hub:switch-next-available', options),
  markCooldown: (payload) => ipcRenderer.invoke('hub:mark-cooldown', payload),
  clearCooldown: (payload) => ipcRenderer.invoke('hub:clear-cooldown', payload),

  addAccount: (payload) => ipcRenderer.invoke('hub:add-account', payload),
  addBulkAccounts: (rawText) => ipcRenderer.invoke('hub:add-bulk-accounts', rawText),
  updateAccount: (accountId, patch) => ipcRenderer.invoke('hub:update-account', { accountId, patch }),
  removeAccount: (accountId) => ipcRenderer.invoke('hub:remove-account', accountId),

  listFirefoxProfiles: () => ipcRenderer.invoke('hub:list-firefox-profiles'),
  useFirefoxProfileForAccount: (payload) => ipcRenderer.invoke('hub:use-firefox-profile', payload),
  importFirefoxProfilesAsAccounts: (selectedKeys) => ipcRenderer.invoke('hub:import-firefox-profiles', selectedKeys),

  openGoogleSignIn: (accountId, options = {}) => ipcRenderer.invoke('hub:open-google-signin', { accountId, ...options }),
  finishBrowserSignIn: () => ipcRenderer.invoke('hub:finish-browser-signin'),
  getBrowserAuthStatus: () => ipcRenderer.invoke('hub:get-browser-auth-status'),
  listBrowsers: () => ipcRenderer.invoke('hub:list-browsers'),
  openLoginPage: (accountId) => ipcRenderer.invoke('hub:open-login-page', { accountId }),
  newChat: () => ipcRenderer.invoke('hub:new-chat'),
  startSsoBatchConnect: () => ipcRenderer.invoke('hub:start-sso-batch'),
  retrySsoBatchStep: () => ipcRenderer.invoke('hub:retry-sso-batch-step'),
  skipSsoBatchStep: () => ipcRenderer.invoke('hub:skip-sso-batch-step'),
  stopSsoBatchConnect: () => ipcRenderer.invoke('hub:stop-sso-batch'),
  getConnectivityState: () => ipcRenderer.invoke('hub:get-connectivity-state'),
  retryActiveView: () => ipcRenderer.invoke('hub:retry-active-view'),
  dismissConnectivityError: () => ipcRenderer.invoke('hub:dismiss-connectivity-error'),
  reportNetworkStatus: (online) => ipcRenderer.send('hub:network-status-changed', { online: Boolean(online) }),

  updatePreferences: (patch) => ipcRenderer.invoke('hub:update-preferences', patch),
  updateProviderSettings: (providerId, patch) => ipcRenderer.invoke('hub:update-provider-settings', { providerId, patch }),

  navigateView: (action) => ipcRenderer.invoke('hub:navigate-view', action),
  setLayoutMetrics: (metrics) => ipcRenderer.invoke('hub:set-layout-metrics', metrics),
  windowControl: (action) => ipcRenderer.invoke('hub:window-control', action),

  createProject: (payload) => ipcRenderer.invoke('hub:create-project', payload),
  selectProject: (payload) => ipcRenderer.invoke('hub:select-project', payload),
  startEphemeralSession: (payload) => ipcRenderer.invoke('hub:start-ephemeral-session', payload),
  updateProject: (projectId, patch) => ipcRenderer.invoke('hub:update-project', { projectId, patch }),
  deleteProject: (projectId) => ipcRenderer.invoke('hub:delete-project', projectId),
  saveContextArtifact: (payload) => ipcRenderer.invoke('hub:save-context-artifact', payload),
  removeContextArtifact: (contextId, artifactKey) => ipcRenderer.invoke('hub:remove-context-artifact', { contextId, artifactKey }),
  saveContextScript: (payload) => ipcRenderer.invoke('hub:save-context-script', payload),
  removeContextScript: (contextId, toolCallId) => ipcRenderer.invoke('hub:remove-context-script', { contextId, toolCallId }),
  uploadContextAsset: (payload) => ipcRenderer.invoke('hub:upload-context-asset', payload),
  updateContextAssetStatus: (contextId, assetId, purposeStatus) => ipcRenderer.invoke('hub:update-context-asset-status', { contextId, assetId, purposeStatus }),
  removeContextAsset: (contextId, assetId) => ipcRenderer.invoke('hub:remove-context-asset', { contextId, assetId }),
  downloadContextItem: (payload) => ipcRenderer.invoke('hub:download-context-item', payload),
  removeContextTurn: (contextId, turnId) => ipcRenderer.invoke('hub:remove-context-turn', { contextId, turnId }),
  saveContextHandoffPrompt: (contextId, customText) => ipcRenderer.invoke('hub:save-context-handoff-prompt', { contextId, customText }),
  sendProjectHandoffNow: (payload = {}) => ipcRenderer.invoke('hub:send-project-handoff-now', payload),
  previewContextHandoff: (payload = {}) => ipcRenderer.invoke('hub:preview-context-handoff', payload),
  resumeInterruptedTurn: () => ipcRenderer.invoke('hub:resume-interrupted-turn'),
  dismissInterruptedTurn: () => ipcRenderer.invoke('hub:dismiss-interrupted-turn'),
  exportProjectBundle: (contextId) => ipcRenderer.invoke('hub:export-project-bundle', contextId),

  agentGetState: () => ipcRenderer.invoke('agent:get-state'),
  agentPickDirectory: () => ipcRenderer.invoke('agent:pick-directory'),
  agentPickAttachments: () => ipcRenderer.invoke('agent:pick-attachments'),
  agentQueuePastedImages: (images) => ipcRenderer.invoke('agent:queue-pasted-images', images),
  agentRemoveAttachment: (id) => ipcRenderer.invoke('agent:remove-attachment', id),
  agentSelectDirectory: (dirPath) => ipcRenderer.invoke('agent:select-directory', dirPath),
  agentNewConversation: (dirPath) => ipcRenderer.invoke('agent:new-conversation', dirPath),
  agentSelectConversation: (conversationId, dirPath) => ipcRenderer.invoke('agent:select-conversation', conversationId, dirPath),
  agentRenameConversation: (conversationId, dirPath, title) => ipcRenderer.invoke('agent:rename-conversation', conversationId, dirPath, title),
  agentPinConversation: (conversationId, dirPath, pinned) => ipcRenderer.invoke('agent:pin-conversation', conversationId, dirPath, pinned),
  agentDeleteConversation: (conversationId, dirPath) => ipcRenderer.invoke('agent:delete-conversation', conversationId, dirPath),
  agentCloseDirectory: () => ipcRenderer.invoke('agent:close-directory'),
  agentRemoveRecentDir: (dirPath) => ipcRenderer.invoke('agent:remove-recent-dir', dirPath),
  agentRefreshWorkspace: () => ipcRenderer.invoke('agent:refresh-workspace'),
  agentOpenInExplorer: (targetPath) => ipcRenderer.invoke('agent:open-in-explorer', targetPath),
  agentUpdateConfig: (patch) => ipcRenderer.invoke('agent:update-config', patch),
  agentShowTopMenu: (payload) => ipcRenderer.invoke('agent:show-top-menu', payload),
  agentListModels: (override) => ipcRenderer.invoke('agent:list-models', override),
  agentSendPrompt: (text) => ipcRenderer.invoke('agent:send', text),
  agentEditMessage: (payload) => ipcRenderer.invoke('agent:edit-message', payload),
  agentRemoveQueued: (id) => ipcRenderer.invoke('agent:remove-queued', id),
  agentClearQueue: () => ipcRenderer.invoke('agent:clear-queue'),
  agentRespondPlan: (planId, approved) => ipcRenderer.invoke('agent:respond-plan', { planId, approved }),
  agentRespondCommand: (cmdId, approved, options = {}) => ipcRenderer.invoke('agent:respond-command', {
    cmdId,
    approved,
    confirmedHighRisk: Boolean(options && options.confirmedHighRisk)
  }),
  agentApplyDirectDraft: () => ipcRenderer.invoke('agent:apply-direct-draft'),
  agentDismissDirectDraft: () => ipcRenderer.invoke('agent:dismiss-direct-draft'),
  agentDismissActivityCards: () => ipcRenderer.invoke('agent:dismiss-activity-cards'),
  agentStopRun: () => ipcRenderer.invoke('agent:stop'),
  agentGetTxDiff: (txId) => ipcRenderer.invoke('agent:get-tx-diff', txId),
  agentUndoTransaction: (txId) => ipcRenderer.invoke('agent:undo', txId),

  onSnapshot: (callback) => {
    const listener = (_event, snapshot) => callback(snapshot);
    ipcRenderer.on('hub:snapshot', listener);
    return () => ipcRenderer.removeListener('hub:snapshot', listener);
  },
  onAppUpdateStatus: (callback) => {
    const listener = (_event, status) => callback(status);
    ipcRenderer.on('hub:app-update-status', listener);
    return () => ipcRenderer.removeListener('hub:app-update-status', listener);
  },
  onToast: (callback) => {
    const listener = (_event, toast) => callback(toast);
    ipcRenderer.on('hub:toast', listener);
    return () => ipcRenderer.removeListener('hub:toast', listener);
  },
  onLimitAlert: (callback) => {
    const listener = (_event, alert) => callback(alert);
    ipcRenderer.on('hub:limit-alert', listener);
    return () => ipcRenderer.removeListener('hub:limit-alert', listener);
  },
  onAuthChanged: (callback) => {
    const listener = (_event, eventData) => callback(snapshotOrData(eventData));
    function snapshotOrData(d) { return d; }
    ipcRenderer.on('hub:auth-changed', listener);
    return () => ipcRenderer.removeListener('hub:auth-changed', listener);
  },
  onWindowState: (callback) => {
    const listener = (_event, state) => callback(state);
    ipcRenderer.on('hub:window-state', listener);
    return () => ipcRenderer.removeListener('hub:window-state', listener);
  },
  onBrowserAuthState: (callback) => {
    const listener = (_event, status) => callback(status);
    ipcRenderer.on('hub:browser-auth-state', listener);
    return () => ipcRenderer.removeListener('hub:browser-auth-state', listener);
  },
  onViewLoading: (callback) => {
    const listener = (_event, state) => callback(state);
    ipcRenderer.on('hub:view-loading', listener);
    return () => ipcRenderer.removeListener('hub:view-loading', listener);
  },
  onHandoffState: (callback) => {
    const listener = (_event, state) => callback(state);
    ipcRenderer.on('hub:handoff-state', listener);
    return () => ipcRenderer.removeListener('hub:handoff-state', listener);
  },
  onSsoBatchState: (callback) => {
    const listener = (_event, state) => callback(state);
    ipcRenderer.on('hub:sso-batch-state', listener);
    return () => ipcRenderer.removeListener('hub:sso-batch-state', listener);
  },
  onPageHealth: (callback) => {
    const listener = (_event, entries) => callback(entries);
    ipcRenderer.on('hub:page-health', listener);
    return () => ipcRenderer.removeListener('hub:page-health', listener);
  },
  onConnectivityState: (callback) => {
    const listener = (_event, state) => callback(state);
    ipcRenderer.on('hub:connectivity-state', listener);
    return () => ipcRenderer.removeListener('hub:connectivity-state', listener);
  },
  onAgentState: (callback) => {
    const listener = (_event, state) => callback(state);
    ipcRenderer.on('agent:state', listener);
    return () => ipcRenderer.removeListener('agent:state', listener);
  },
  onAgentDelta: (callback) => {
    const listener = (_event, delta) => callback(delta);
    ipcRenderer.on('agent:delta', listener);
    return () => ipcRenderer.removeListener('agent:delta', listener);
  }
});
