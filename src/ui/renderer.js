'use strict';

(() => {
  const PROVIDER_SVGS = {
    claude: `<svg viewBox="0 0 24 24" width="15" height="15" fill="none" stroke="currentColor" stroke-width="1.85" stroke-linecap="round" stroke-linejoin="round"><path d="M12 3v18"/><path d="M3 12h18"/><path d="m5.6 5.6 12.8 12.8"/><path d="m18.4 5.6-12.8 12.8"/></svg>`,
    gpt: `<svg viewBox="0 0 24 24" width="15" height="15" fill="none" stroke="currentColor" stroke-width="1.75" stroke-linecap="round" stroke-linejoin="round"><path d="M12 2a4.5 4.5 0 0 0-3.89 6.75L12 15l3.89-6.25A4.5 4.5 0 0 0 12 2Z"/><path d="M4.21 9.5a4.5 4.5 0 0 0 1.9 6.08L13.3 12 7.5 8.21a4.5 4.5 0 0 0-3.29 1.29Z"/><path d="M19.79 9.5a4.5 4.5 0 0 1-1.9 6.08L10.7 12l5.8-3.79a4.5 4.5 0 0 1 3.29 1.29Z"/><circle cx="12" cy="12" r="9"/></svg>`,
    gemini: `<svg viewBox="0 0 24 24" width="15" height="15" fill="none" stroke="currentColor" stroke-width="1.8" stroke-linecap="round" stroke-linejoin="round"><path d="M12 3c.5 4.5 4.5 8.5 9 9-4.5.5-8.5 4.5-9 9-.5-4.5-4.5-8.5-9-9 4.5-.5 8.5-4.5 9-9Z"/></svg>`
  };

  const LUCIDE = {
    key: `<svg viewBox="0 0 24 24" width="13" height="13" fill="none" stroke="currentColor" stroke-width="1.75" stroke-linecap="round" stroke-linejoin="round"><circle cx="7.5" cy="15.5" r="5.5"/><path d="m21 2-9.6 9.6"/><path d="m15.5 7.5 3 3L22 7l-3-3"/></svg>`,
    clock: `<svg viewBox="0 0 24 24" width="13" height="13" fill="none" stroke="currentColor" stroke-width="1.75" stroke-linecap="round" stroke-linejoin="round"><circle cx="12" cy="12" r="10"/><polyline points="12 6 12 12 16 14"/></svg>`,
    rotateCcw: `<svg viewBox="0 0 24 24" width="13" height="13" fill="none" stroke="currentColor" stroke-width="1.75" stroke-linecap="round" stroke-linejoin="round"><path d="M3 12a9 9 0 1 0 9-9 9.75 9.75 0 0 0-6.74 2.74L3 8"/><path d="M3 3v5h5"/></svg>`,
    pencil: `<svg viewBox="0 0 24 24" width="13" height="13" fill="none" stroke="currentColor" stroke-width="1.75" stroke-linecap="round" stroke-linejoin="round"><path d="M17 3a2.85 2.83 0 1 1 4 4L7.5 20.5 2 22l1.5-5.5Z"/><path d="m15 5 4 4"/></svg>`,
    trash: `<svg viewBox="0 0 24 24" width="13" height="13" fill="none" stroke="currentColor" stroke-width="1.75" stroke-linecap="round" stroke-linejoin="round"><path d="M3 6h18"/><path d="M19 6v14c0 1-1 2-2 2H7c-1 0-2-1-2-2V6"/><path d="M8 6V4c0-1 1-2 2-2h4c1 0 2 1 2 2v2"/></svg>`,
    fileText: `<svg viewBox="0 0 24 24" width="13" height="13" fill="none" stroke="currentColor" stroke-width="1.75" stroke-linecap="round" stroke-linejoin="round"><path d="M14 2H6a2 2 0 0 0-2 2v16a2 2 0 0 0 2 2h12a2 2 0 0 0 2-2V8z"/><polyline points="14 2 14 8 20 8"/><line x1="16" x2="8" y1="13" y2="13"/><line x1="16" x2="8" y1="17" y2="17"/></svg>`,
    plus: `<svg viewBox="0 0 24 24" width="13" height="13" fill="none" stroke="currentColor" stroke-width="1.8" stroke-linecap="round" stroke-linejoin="round"><path d="M5 12h14"/><path d="M12 5v14"/></svg>`
  };

  let snapshot = null;
  let currentFilter = 'all';
  let searchQuery = '';
  let activeModalId = null;
  let activeSidebarTab = 'accounts'; // 'accounts' | 'projects'
  let activeInspectorTab = 'artifacts'; // 'artifacts' | 'tools' | 'assets' | 'preview'

  let rapidMode = {
    active: false,
    mode: 'stream', // 'stream' | 'walkthrough'
    queueIds: [],
    queueIndex: 0,
    currentAccountId: null
  };

  let pendingLimitAlert = null;

  // DOM elements
  const sidebarEl = document.getElementById('sidebar');
  const providerListEl = document.getElementById('provider-list');
  const accountsListEl = document.getElementById('accounts-list');
  const accountsCountLabelEl = document.getElementById('accounts-count-label');
  const searchWrapEl = document.getElementById('search-wrap');
  const searchInputEl = document.getElementById('account-search');
  const smartSwitchSubEl = document.getElementById('smart-switch-sub');

  const topProviderDotEl = document.getElementById('top-provider-dot');
  const topProviderNameEl = document.getElementById('top-provider-name');
  const topAccountNameEl = document.getElementById('top-account-name');
  const topUsageBadgeEl = document.getElementById('top-usage-badge');
  const topGoogleSsoBtn = document.getElementById('top-google-sso');
  const topGoogleSsoLabelEl = document.getElementById('top-google-sso-label');
  const topProjectPillBtn = document.getElementById('top-project-pill');
  const topProjectDotEl = document.getElementById('top-project-dot');
  const topProjectNameEl = document.getElementById('top-project-name');
  const topProjectMetaEl = document.getElementById('top-project-meta');

  const tabBtnAccounts = document.getElementById('tab-btn-accounts');
  const tabBtnProjects = document.getElementById('tab-btn-projects');
  const tabAccountsCountEl = document.getElementById('tab-accounts-count');
  const tabProjectsCountEl = document.getElementById('tab-projects-count');
  const sidebarPaneAccounts = document.getElementById('sidebar-pane-accounts');
  const sidebarPaneProjects = document.getElementById('sidebar-pane-projects');
  const activeContextCardEl = document.getElementById('active-context-card');
  const projectsSidebarListEl = document.getElementById('projects-sidebar-list');

  const interruptedBannerEl = document.getElementById('interrupted-banner');
  const interruptedBannerTitleEl = document.getElementById('interrupted-banner-title');
  const interruptedBannerDescEl = document.getElementById('interrupted-banner-desc');

  const rapidBannerEl = document.getElementById('rapid-banner');
  const rapidBannerTitleEl = document.getElementById('rapid-banner-title');
  const rapidBannerDescEl = document.getElementById('rapid-banner-desc');
  const chkRapidAutoAdvance = document.getElementById('chk-rapid-autoadvance');

  const limitBannerEl = document.getElementById('limit-banner');
  const limitBannerTitleEl = document.getElementById('limit-banner-title');
  const limitBannerDescEl = document.getElementById('limit-banner-desc');

  const browserAuthBannerEl = document.getElementById('browser-auth-banner');
  const browserAuthTitleEl = document.getElementById('browser-auth-title');
  const browserAuthPillsEl = document.getElementById('browser-auth-pills');

  let browserAuthStatus = { active: false };

  const stageEl = document.getElementById('webview-stage');
  const stageStatusTextEl = document.getElementById('stage-status-text');
  const overlayBackdropEl = document.getElementById('overlay-backdrop');
  const toastContainerEl = document.getElementById('toast-container');

  function formatDurationShort(ms) {
    if (!ms || ms <= 0) return '00m';
    const totalSec = Math.ceil(ms / 1000);
    const hrs = Math.floor(totalSec / 3600);
    const mins = Math.floor((totalSec % 3600) / 60);
    const secs = totalSec % 60;
    if (hrs > 0) return `${hrs}h ${String(mins).padStart(2, '0')}m`;
    if (mins > 0) return `${mins}m ${String(secs).padStart(2, '0')}s`;
    return `${secs}s`;
  }

  function formatHoursLabel(hours) {
    return `${hours}h window`;
  }

  function getInitials(label) {
    const clean = String(label || 'A').trim();
    if (!clean) return 'A';
    const m = clean.match(/^Account\s+(\d+)$/i);
    if (m) return `A${m[1]}`;
    const parts = clean.split(/[\s@._-]+/).filter(Boolean);
    if (parts.length >= 2 && !clean.includes('@')) {
      return (parts[0][0] + parts[1][0]).toUpperCase();
    }
    return clean.slice(0, 2).toUpperCase();
  }

  function escapeHtml(str) {
    return String(str || '')
      .replace(/&/g, '&amp;')
      .replace(/</g, '&lt;')
      .replace(/>/g, '&gt;')
      .replace(/"/g, '&quot;');
  }

  function showToast(message, type = 'info') {
    const el = document.createElement('div');
    el.className = `toast ${type}`;
    el.textContent = message;
    toastContainerEl.appendChild(el);
    setTimeout(() => {
      el.remove();
    }, 3200);
  }

  function syncStageBounds() {
    const rect = stageEl.getBoundingClientRect();
    window.aiHub.setLayoutMetrics({
      x: rect.left,
      y: rect.top,
      width: rect.width,
      height: rect.height,
      overlayOpen: Boolean(activeModalId)
    });
  }

  function openModal(modalId) {
    activeModalId = modalId;
    overlayBackdropEl.classList.remove('hidden');
    for (const card of overlayBackdropEl.querySelectorAll('.modal-card')) {
      card.classList.toggle('hidden', card.id !== modalId);
    }
    syncStageBounds();
  }

  function closeModal() {
    activeModalId = null;
    overlayBackdropEl.classList.add('hidden');
    for (const card of overlayBackdropEl.querySelectorAll('.modal-card')) {
      card.classList.add('hidden');
    }
    syncStageBounds();
  }

  function getActiveAccount(snap = snapshot) {
    if (!snap) return null;
    const pid = snap.activeProvider;
    const activeId = snap.activeAccountByProvider[pid];
    return snap.accounts.find((a) => a.id === activeId) || snap.accounts[0] || null;
  }

  function computeLiveProviderStat(acct, pid) {
    const base = acct.providerStats[pid];
    if (!base) return null;
    const now = Date.now();
    if (base.status === 'cooldown' && base.resetsAt) {
      const rem = base.resetsAt - now;
      if (rem <= 0) {
        return { ...base, status: 'fresh', remainingMs: 0, percent: 0 };
      }
      return { ...base, remainingMs: rem };
    }
    if (base.status === 'used' && base.fullyFreshAt) {
      const remFresh = base.fullyFreshAt - now;
      if (remFresh <= 0) {
        return { ...base, status: 'fresh', windowCount: 0, remainingMs: 0, percent: 0 };
      }
      return { ...base, remainingMs: Math.max(0, (base.resetsAt || base.fullyFreshAt) - now) };
    }
    return base;
  }

  function renderProviders() {
    if (!snapshot) return;
    const activePid = snapshot.activeProvider;
    const html = Object.keys(snapshot.providers).map((pid) => {
      const sum = snapshot.providerSummaries[pid];
      const isActive = pid === activePid;
      let badgeClass = '';
      let badgeText = `${sum.freshCount}/${sum.totalAccounts} unused`;
      if (sum.availableCount === 0 && sum.totalAccounts > 0) {
        badgeClass = 'none';
        badgeText = `0/${sum.totalAccounts} ready`;
      } else if (sum.freshCount === 0) {
        badgeClass = 'warn';
        badgeText = `${sum.availableCount}/${sum.totalAccounts} active`;
      }

      return `
        <button class="provider-card ${isActive ? 'active' : ''}"
                data-provider-id="${pid}"
                style="--provider-color: ${sum.color}"
                title="${escapeHtml(sum.name)}: ${sum.freshCount} unused, ${sum.availableCount} available (${formatHoursLabel(sum.limitHours)})">
          <div class="provider-left">
            <div class="provider-icon">${PROVIDER_SVGS[pid] || sum.name[0]}</div>
            <div class="provider-meta">
              <span class="provider-name">${escapeHtml(sum.name)}</span>
              <span class="provider-window">${formatHoursLabel(sum.limitHours)}</span>
            </div>
          </div>
          <span class="provider-badge ${badgeClass}">${badgeText}</span>
        </button>
      `;
    }).join('');

    providerListEl.innerHTML = html;
  }

  function renderAccounts() {
    if (!snapshot) return;
    const pid = snapshot.activeProvider;
    const providerColor = snapshot.providers[pid].color;
    const activeAcct = getActiveAccount();

    sidebarEl.style.setProperty('--active-provider-color', providerColor);
    sidebarEl.classList.toggle('collapsed', Boolean(snapshot.preferences.sidebarCollapsed));

    const sum = snapshot.providerSummaries[pid];
    smartSwitchSubEl.textContent = `${sum.freshCount}/${sum.totalAccounts} unused, ${sum.limitHours}h window`;

    // Show search box automatically once user has >= 6 accounts
    searchWrapEl.classList.toggle('hidden', snapshot.accounts.length < 6 && !searchQuery);
    accountsCountLabelEl.innerHTML = `Accounts <span class="count-chip mono-num">${snapshot.accounts.length}</span>`;
    tabAccountsCountEl.textContent = String(snapshot.accounts.length);

    const filtered = snapshot.accounts.filter((acct) => {
      if (acct.enabledProviders && acct.enabledProviders[pid] === false) return false;
      const stat = computeLiveProviderStat(acct, pid);
      if (currentFilter === 'fresh' && stat.status !== 'fresh') return false;
      if (currentFilter === 'cooldown' && stat.status !== 'cooldown') return false;
      if (searchQuery) {
        const q = searchQuery.toLowerCase();
        const hay = `${acct.label} ${acct.email}`.toLowerCase();
        if (!hay.includes(q)) return false;
      }
      return true;
    });

    if (filtered.length === 0) {
      const labelMap = { all: 'all', fresh: 'ready', cooldown: 'cooldown' };
      accountsListEl.innerHTML = `
        <div style="padding: 22px 12px; text-align: center; color: var(--text-muted); font-size: 12px;">
          No ${escapeHtml(labelMap[currentFilter] || currentFilter)} accounts found.
        </div>
      `;
      return;
    }

    accountsListEl.innerHTML = filtered.map((acct) => {
      const isActive = activeAcct && acct.id === activeAcct.id;
      const stat = computeLiveProviderStat(acct, pid);

      let statusLabel = 'Ready';
      if (stat.status === 'cooldown') {
        statusLabel = `Cooldown, ${formatDurationShort(stat.remainingMs)}`;
      } else if (stat.status === 'used') {
        const pctLabel = stat.remoteUsage && stat.remoteUsage.percent != null
          ? `${stat.remoteUsage.percent}%`
          : `${stat.windowCount}m`;
        statusLabel = `${pctLabel}, ${formatDurationShort(stat.remainingMs)}`;
      }

      const authProviderOk = Boolean(acct.authStatus && acct.authStatus[pid]);
      const authGoogleOk = Boolean(acct.authStatus && acct.authStatus.google);
      const ffName = acct.firefoxProfile && acct.firefoxProfile.name ? acct.firefoxProfile.name : '';
      let authBadgeHtml = '';
      if (authProviderOk) {
        authBadgeHtml = `<span class="sso-pill provider-ok" title="Authenticated on ${escapeHtml(sum.name)}${ffName ? ` (Firefox: ${escapeHtml(ffName)})` : ''}">Auth</span>`;
      } else if (authGoogleOk) {
        authBadgeHtml = `<span class="sso-pill" title="Google SSO active">Google</span>`;
      } else if (ffName) {
        authBadgeHtml = `<span class="sso-pill" title="Linked to Firefox profile: ${escapeHtml(ffName)}">${escapeHtml(ffName)}</span>`;
      }

      const meterWidth = stat.status === 'fresh' ? 0 : Math.max(8, stat.percent || 10);

      const cooldownActionBtn = stat.status === 'cooldown'
        ? `<button class="mini-action-btn" data-action="clear-cooldown" data-id="${acct.id}" title="Clear cooldown and mark ready">${LUCIDE.rotateCcw}</button>`
        : `<button class="mini-action-btn" data-action="mark-cooldown" data-id="${acct.id}" title="Mark limit reached (${sum.limitHours}h cooldown)">${LUCIDE.clock}</button>`;

      return `
        <div class="account-card ${isActive ? 'active' : ''} ${stat.status === 'cooldown' ? 'cooldown' : ''}"
             data-account-id="${acct.id}"
             title="${escapeHtml(acct.label)}${acct.email && acct.email !== acct.label ? ` (${escapeHtml(acct.email)})` : ''}">
          <span class="acct-dot ${stat.status}" aria-hidden="true"></span>
          <span class="acct-rail-chip" aria-hidden="true">${escapeHtml(getInitials(acct.label))}</span>
          <div class="acct-main">
            <div class="acct-top-line">
              <span class="acct-name">${escapeHtml(acct.label)}</span>
              ${authBadgeHtml}
            </div>
            <div class="acct-usage-line">
              <span class="status-tag ${stat.status}">${statusLabel}</span>
              ${stat.todayCount > 0 ? `<span class="today-meta">${stat.todayCount} today</span>` : ''}
            </div>
            ${stat.status !== 'fresh' ? `
              <div class="mini-meter">
                <div class="mini-meter-fill ${stat.status}" style="width: ${meterWidth}%"></div>
              </div>
            ` : ''}
          </div>
          <div class="acct-actions">
            <button class="mini-action-btn" data-action="google-sso" data-id="${acct.id}" title="Select Firefox profile to sync or sign in">${LUCIDE.key}</button>
            ${cooldownActionBtn}
            <button class="mini-action-btn" data-action="edit" data-id="${acct.id}" title="Rename / edit email">${LUCIDE.pencil}</button>
            <button class="mini-action-btn danger" data-action="delete" data-id="${acct.id}" title="Delete account">${LUCIDE.trash}</button>
          </div>
        </div>
      `;
    }).join('');
  }

  function renderTopBar() {
    if (!snapshot) return;
    const pid = snapshot.activeProvider;
    const prov = snapshot.providers[pid];
    const acct = getActiveAccount();

    topProviderDotEl.style.background = prov.color;
    topProviderNameEl.textContent = prov.name;
    topAccountNameEl.textContent = acct ? acct.label : 'No account';

    if (acct) {
      const stat = computeLiveProviderStat(acct, pid);
      topUsageBadgeEl.className = `top-usage-badge mono-num ${stat.status}`;
      if (stat.status === 'fresh') {
        topUsageBadgeEl.textContent = 'Ready';
      } else if (stat.status === 'cooldown') {
        topUsageBadgeEl.textContent = `Cooldown ${formatDurationShort(stat.remainingMs)}`;
      } else {
        const usageTxt = stat.remoteUsage && stat.remoteUsage.percent != null
          ? `${stat.remoteUsage.percent}% used`
          : `${stat.windowCount} msgs, ${stat.limitHours}h`;
        topUsageBadgeEl.textContent = usageTxt;
      }

      const anySignedIn = Boolean(acct.authStatus && (acct.authStatus.google || acct.authStatus[pid]));
      topGoogleSsoLabelEl.textContent = anySignedIn ? 'Browser Auth Ready' : 'Browser Sign-In';
      topGoogleSsoBtn.style.borderColor = anySignedIn ? 'rgba(16, 185, 129, 0.35)' : '';
      topGoogleSsoBtn.style.color = anySignedIn ? 'var(--status-ready-text)' : '';
    }

    // Active Project / Shared Context pill
    const ctxSnap = snapshot.context;
    if (ctxSnap && ctxSnap.activeContext) {
      const activeCtx = ctxSnap.activeContext;
      const isProject = ctxSnap.activeMode === 'project';
      const hasEphemeralData = activeCtx.turnCount > 0 || activeCtx.artifactCount > 0 || activeCtx.toolCallCount > 0;
      topProjectDotEl.style.background = isProject ? (activeCtx.color || '#475569') : '#f59e0b';
      topProjectNameEl.textContent = isProject ? activeCtx.name : 'Unsaved Session';
      topProjectMetaEl.textContent = (activeCtx.artifactCount || activeCtx.toolCallCount)
        ? `${activeCtx.artifactCount} files, ${activeCtx.toolCallCount} tools`
        : `${activeCtx.turnCount || 0} turns`;
      topProjectPillBtn.style.borderColor = isProject
        ? 'rgba(59, 130, 246, 0.35)'
        : (hasEphemeralData ? 'rgba(245, 158, 11, 0.35)' : '');
    }
  }

  function renderInterruptedBanner() {
    const interrupted = snapshot?.context?.activeContext?.lastInterruptedTurn;
    if (!interrupted) {
      interruptedBannerEl.classList.add('hidden');
      return;
    }
    interruptedBannerEl.classList.remove('hidden');
    const provLabel = snapshot?.providers?.[interrupted.providerId]?.name || interrupted.providerId || 'AI';
    const tcCount = Array.isArray(interrupted.partialToolCalls) ? interrupted.partialToolCalls.length : 0;
    interruptedBannerTitleEl.textContent = tcCount > 0
      ? `Interrupted tool script captured from ${provLabel}`
      : `Interrupted response captured from ${provLabel}`;
    const promptPreview = interrupted.userPrompt
      ? ` ("${interrupted.userPrompt.slice(0, 72)}${interrupted.userPrompt.length > 72 ? '...' : ''}")`
      : '';
    interruptedBannerDescEl.textContent =
      `Partial output${tcCount > 0 ? ` and ${tcCount} script(s)` : ''} saved before the rate limit${promptPreview}. Resume Here continues on the current account.`;
  }

  function renderProjectsTab() {
    if (!snapshot || !snapshot.context) return;
    const ctxSnap = snapshot.context;
    const activeCtx = ctxSnap.activeContext;
    const projects = ctxSnap.projects || [];

    tabProjectsCountEl.textContent = String(projects.length);
    tabBtnAccounts.classList.toggle('active', activeSidebarTab === 'accounts');
    tabBtnAccounts.setAttribute('aria-selected', String(activeSidebarTab === 'accounts'));
    tabBtnProjects.classList.toggle('active', activeSidebarTab === 'projects');
    tabBtnProjects.setAttribute('aria-selected', String(activeSidebarTab === 'projects'));
    sidebarPaneAccounts.classList.toggle('hidden', activeSidebarTab !== 'accounts');
    sidebarPaneProjects.classList.toggle('hidden', activeSidebarTab !== 'projects');

    const isProject = ctxSnap.activeMode === 'project';
    const activeAcct = getActiveAccount();
    const viewKey = activeAcct ? `${snapshot.activeProvider}::${activeAcct.id}` : '';
    const viewSyncedRev = (viewKey && activeCtx.syncedViews && activeCtx.syncedViews[viewKey]) || 0;
    const syncLabel = activeCtx.revision === 0
      ? 'Ready'
      : (viewSyncedRev >= activeCtx.revision ? 'View in sync' : 'Handoff armed');

    activeContextCardEl.className = `active-context-box ${!isProject && ctxSnap.unsavedEphemeral?.hasData ? 'ephemeral-unsaved' : ''}`;
    activeContextCardEl.innerHTML = `
      <div class="active-ctx-top">
        <div class="active-ctx-title">
          <span class="provider-dot" style="background:${isProject ? escapeHtml(activeCtx.color || '#475569') : '#f59e0b'}"></span>
          <span>${escapeHtml(isProject ? activeCtx.name : 'Single Active Session')}</span>
        </div>
        <span class="sso-pill ${isProject ? 'provider-ok' : ''}">${isProject ? 'Project' : 'Unsaved'}</span>
      </div>
      <div class="active-ctx-metrics mono-num">
        <span>${activeCtx.artifactCount} files</span>
        <span>${activeCtx.toolCallCount} scripts</span>
        <span>${activeCtx.turnCount} turns</span>
        <span>${escapeHtml(syncLabel)}</span>
      </div>
      <div class="active-ctx-actions">
        ${isProject
          ? '<button class="banner-btn primary" data-ctx-card-action="new-chat" type="button">New Chat</button>'
          : '<button class="banner-btn primary" data-ctx-card-action="promote" type="button">Turn Into Project</button>'}
        <button class="banner-btn" data-ctx-card-action="inspect" type="button">Inspect Memory</button>
      </div>
    `;

    if (projects.length === 0) {
      projectsSidebarListEl.innerHTML = `
        <div style="padding: 20px 12px; text-align: center; color: var(--text-muted); font-size: 12px; line-height: 1.5;">
          No saved projects yet.<br/>Create one to keep artifacts, tool scripts, and conversation memory permanently.
        </div>
      `;
      return;
    }

    projectsSidebarListEl.innerHTML = projects.map((proj) => {
      const isActive = isProject && ctxSnap.activeProjectId === proj.id;
      return `
        <div class="account-card ${isActive ? 'active' : ''}"
             data-select-project-id="${proj.id}"
             title="${escapeHtml(proj.name)}${proj.objective ? `: ${escapeHtml(proj.objective)}` : ''}">
          <span class="acct-dot" style="background:${escapeHtml(proj.color || '#475569')}" aria-hidden="true"></span>
          <span class="acct-rail-chip" aria-hidden="true">${escapeHtml(getInitials(proj.name))}</span>
          <div class="acct-main">
            <div class="acct-top-line">
              <span class="acct-name">${escapeHtml(proj.name)}</span>
              ${proj.hasInterruptedTurn ? '<span class="sso-pill" style="color:#fcd34d;">Interrupted</span>' : ''}
            </div>
            <div class="acct-usage-line mono-num">
              <span class="status-tag ${isActive ? 'fresh' : 'used'}">${proj.artifactCount} files, ${proj.toolCallCount} tools</span>
              <span class="today-meta">${proj.turnCount} turns</span>
            </div>
          </div>
          <div class="acct-actions">
            <button class="mini-action-btn" data-proj-action="inspect" data-id="${proj.id}" title="Inspect and edit project memory">${LUCIDE.fileText}</button>
            <button class="mini-action-btn" data-proj-action="new-chat" data-id="${proj.id}" title="Start a fresh chat in this project">${LUCIDE.plus}</button>
            <button class="mini-action-btn danger" data-proj-action="delete" data-id="${proj.id}" title="Delete project">${LUCIDE.trash}</button>
          </div>
        </div>
      `;
    }).join('');
  }

  function renderBrowserAuthBanner() {
    if (!browserAuthStatus || !browserAuthStatus.active) {
      browserAuthBannerEl.classList.add('hidden');
      return;
    }
    browserAuthBannerEl.classList.remove('hidden');
    const acct = snapshot?.accounts.find((a) => a.id === browserAuthStatus.accountId);
    const name = acct ? acct.label : (browserAuthStatus.accountLabel || 'Account');
    const profTag = browserAuthStatus.profileName ? ` (${browserAuthStatus.profileName})` : '';
    browserAuthTitleEl.textContent = `Firefox Sign-In${profTag}: ${name}`;

    const auth = {
      ...(browserAuthStatus.auth || {}),
      ...(acct?.authStatus || {})
    };
    const items = [
      { label: 'Google / Gemini', ok: Boolean(auth.google) },
      { label: 'Claude', ok: Boolean(auth.claude) },
      { label: 'ChatGPT', ok: Boolean(auth.gpt) }
    ];
    browserAuthPillsEl.innerHTML = items.map((it) =>
      `<span class="sso-pill ${it.ok ? 'provider-ok' : ''}">${it.label}${it.ok ? ' OK' : ''}</span>`
    ).join('');
  }

  function renderRapidBanner() {
    if (!rapidMode.active || !snapshot) {
      rapidBannerEl.classList.add('hidden');
      return;
    }
    rapidBannerEl.classList.remove('hidden');
    chkRapidAutoAdvance.checked = Boolean(snapshot.preferences.autoAdvanceRapidAdd);

    const acct = getActiveAccount();
    if (rapidMode.mode === 'walkthrough') {
      const total = rapidMode.queueIds.length;
      const stepNum = Math.min(total, rapidMode.queueIndex + 1);
      rapidBannerTitleEl.textContent = `Bulk Sign-In (${stepNum}/${total}): ${acct ? acct.label : ''}`;
      rapidBannerDescEl.textContent = acct && acct.authStatus.google
        ? `Signed in as ${acct.label}. Move to the next account when ready.`
        : 'Email pre-filled. Signing in to Google also enables Gemini and Google login on Claude and ChatGPT.';
      document.getElementById('btn-rapid-next').textContent =
        stepNum < total ? `Next Account (${stepNum + 1}/${total})` : 'Finish';
    } else {
      const signedIn = acct && (acct.authStatus.google || acct.authStatus[snapshot.activeProvider]);
      rapidBannerTitleEl.textContent = signedIn
        ? `Signed in: ${acct.label}`
        : `Onboarding: ${acct ? acct.label : 'New Account'}`;
      rapidBannerDescEl.textContent = signedIn
        ? 'Ready across Claude, ChatGPT, and Gemini. Click Save & Add Next to add another.'
        : 'Sign in below. Email and label are detected when available.';
      document.getElementById('btn-rapid-next').textContent = 'Save & Add Next';
    }
  }

  function renderUsageModal() {
    if (!snapshot || activeModalId !== 'modal-usage') return;

    const cardsHtml = Object.keys(snapshot.providers).map((pid) => {
      const sum = snapshot.providerSummaries[pid];
      const todayTotal = snapshot.accounts.reduce((acc, a) => acc + (a.providerStats[pid]?.todayCount || 0), 0);
      return `
        <div class="summary-card">
          <div class="summary-card-top">
            <div class="summary-card-title">
              <span style="color: ${sum.color}">${PROVIDER_SVGS[pid]}</span>
              <span>${escapeHtml(sum.name)}</span>
            </div>
            <span class="provider-badge">${formatHoursLabel(sum.limitHours)}</span>
          </div>
          <div class="summary-metrics">
            <span>Ready: <strong>${sum.freshCount}</strong></span>
            <span>In Window: <strong>${sum.availableCount - sum.freshCount}</strong></span>
            <span>Cooldown: <strong>${sum.cooldownCount}</strong></span>
            <span>Today: <strong>${todayTotal}</strong></span>
          </div>
        </div>
      `;
    }).join('');
    document.getElementById('usage-summary-cards').innerHTML = cardsHtml;

    const tbody = document.getElementById('usage-matrix-tbody');
    tbody.innerHTML = snapshot.accounts.map((acct) => {
      const ssoBadges = [
        acct.authStatus.google ? '<span class="sso-pill">Google</span>' : '',
        acct.authStatus.claude ? '<span class="sso-pill provider-ok">Claude</span>' : '',
        acct.authStatus.gpt ? '<span class="sso-pill provider-ok">GPT</span>' : ''
      ].filter(Boolean).join(' ') || '<span style="color:var(--text-muted);font-size:11px;">Unauthenticated</span>';

      const cells = ['claude', 'gpt', 'gemini'].map((pid) => {
        const stat = computeLiveProviderStat(acct, pid);
        let badge = '';
        if (stat.status === 'fresh') {
          badge = `<span class="status-tag fresh">Ready, 0 msgs</span>`;
        } else if (stat.status === 'cooldown') {
          badge = `<span class="status-tag cooldown">Cooldown, ${formatDurationShort(stat.remainingMs)}</span>`;
        } else {
          const pct = stat.remoteUsage?.percent != null ? `${stat.remoteUsage.percent}%, ` : '';
          badge = `<span class="status-tag used">${pct}${stat.windowCount} msgs, ${formatDurationShort(stat.remainingMs)}</span>`;
        }
        return `
          <td class="matrix-cell-clickable" data-jump-account="${acct.id}" data-jump-provider="${pid}" title="Switch to ${escapeHtml(acct.label)} on ${escapeHtml(snapshot.providers[pid].name)}">
            <div>${badge}</div>
            <div class="mono-num" style="font-size:10.5px;color:var(--text-muted);margin-top:4px;">${stat.todayCount} msgs today</div>
          </td>
        `;
      }).join('');

      return `
        <tr>
          <td>
            <div>
              <div style="font-weight:500;">${escapeHtml(acct.label)}</div>
              ${acct.email && acct.email !== acct.label ? `<div class="mono-num" style="font-size:11px;color:var(--text-muted);">${escapeHtml(acct.email)}</div>` : ''}
            </div>
          </td>
          <td>${ssoBadges}</td>
          ${cells}
          <td>
            <button class="banner-btn" style="height:26px;padding:0 10px;font-size:11px;" data-reset-all-acct="${acct.id}">Reset</button>
          </td>
        </tr>
      `;
    }).join('');
  }

  function renderAll() {
    if (!snapshot) return;
    renderProviders();
    renderAccounts();
    renderProjectsTab();
    renderTopBar();
    renderBrowserAuthBanner();
    renderRapidBanner();
    renderInterruptedBanner();
    renderUsageModal();
    if (activeModalId === 'modal-project-inspector') {
      renderProjectInspectorContent();
    }
    requestAnimationFrame(syncStageBounds);
  }

  // EVENT LISTENERS
  document.getElementById('btn-collapse-sidebar').addEventListener('click', () => {
    if (!snapshot) return;
    window.aiHub.updatePreferences({ sidebarCollapsed: !snapshot.preferences.sidebarCollapsed });
  });

  providerListEl.addEventListener('click', (e) => {
    const card = e.target.closest('[data-provider-id]');
    if (!card) return;
    window.aiHub.selectProvider(card.dataset.providerId);
  });

  accountsListEl.addEventListener('click', async (e) => {
    const actionBtn = e.target.closest('[data-action]');
    if (actionBtn) {
      e.stopPropagation();
      const action = actionBtn.dataset.action;
      const accountId = actionBtn.dataset.id;
      const acct = snapshot.accounts.find((a) => a.id === accountId);
      if (!acct) return;

      if (action === 'google-sso') {
        await openFirefoxProfileModal({
          accountId: acct.id,
          targetProvider: snapshot.activeProvider,
          mode: 'all'
        });
      } else if (action === 'mark-cooldown') {
        await window.aiHub.markCooldown({ accountId, providerId: snapshot.activeProvider });
        showToast(`Marked ${acct.label} on cooldown for ${snapshot.providers[snapshot.activeProvider].name}`, 'warning');
      } else if (action === 'clear-cooldown') {
        await window.aiHub.clearCooldown({ accountId, providerId: snapshot.activeProvider });
        showToast(`${acct.label} marked ready`, 'success');
      } else if (action === 'edit') {
        document.getElementById('edit-account-id').value = acct.id;
        document.getElementById('edit-account-label').value = acct.label;
        document.getElementById('edit-account-email').value = acct.email || '';
        openModal('modal-edit-account');
      } else if (action === 'delete') {
        await window.aiHub.removeAccount(accountId);
        showToast(`Removed ${acct.label}`, 'info');
      }
      return;
    }

    const card = e.target.closest('[data-account-id]');
    if (!card) return;
    window.aiHub.selectAccount(card.dataset.accountId, snapshot.activeProvider);
  });

  // Filter pills & search (scoped to account filters only)
  document.querySelectorAll('.filter-pill[data-filter]').forEach((btn) => {
    btn.addEventListener('click', () => {
      document.querySelectorAll('.filter-pill[data-filter]').forEach((b) => b.classList.remove('active'));
      btn.classList.add('active');
      currentFilter = btn.dataset.filter;
      renderAccounts();
    });
  });

  searchInputEl.addEventListener('input', () => {
    searchQuery = searchInputEl.value.trim();
    renderAccounts();
  });

  // Smart Next Available buttons
  document.getElementById('btn-smart-next').addEventListener('click', () => {
    window.aiHub.switchNextAvailable({ markCurrentLimitHit: false });
  });
  document.getElementById('top-next-unused').addEventListener('click', () => {
    window.aiHub.switchNextAvailable({ markCurrentLimitHit: false });
  });
  document.getElementById('btn-limit-hit-next').addEventListener('click', () => {
    window.aiHub.switchNextAvailable({ markCurrentLimitHit: true, reason: 'Limit hit button' });
  });

  // Top bar navigation & window controls
  document.getElementById('nav-back').addEventListener('click', () => window.aiHub.navigateView('back'));
  document.getElementById('nav-forward').addEventListener('click', () => window.aiHub.navigateView('forward'));
  document.getElementById('nav-reload').addEventListener('click', () => window.aiHub.navigateView('reload'));
  document.getElementById('nav-new-chat').addEventListener('click', () => openNewConversationModal());
  topProjectPillBtn.addEventListener('click', () => openProjectInspectorModal());
  topGoogleSsoBtn.addEventListener('click', () => {
    const acct = getActiveAccount();
    openFirefoxProfileModal({
      accountId: acct ? acct.id : null,
      targetProvider: snapshot ? snapshot.activeProvider : 'gemini',
      mode: 'all'
    });
  });

  document.getElementById('win-fullscreen').addEventListener('click', () => window.aiHub.windowControl('toggle-fullscreen'));
  document.getElementById('win-minimize').addEventListener('click', () => window.aiHub.windowControl('minimize'));
  document.getElementById('win-close').addEventListener('click', () => window.aiHub.windowControl('close'));

  document.getElementById('btn-switch-browser-profile').addEventListener('click', () => {
    const targetId = browserAuthStatus?.accountId || getActiveAccount()?.id || null;
    openFirefoxProfileModal({
      accountId: targetId,
      targetProvider: browserAuthStatus?.targetProvider || snapshot?.activeProvider || 'gemini',
      mode: browserAuthStatus?.mode || 'all'
    });
  });

  document.getElementById('btn-finish-browser-auth').addEventListener('click', async () => {
    await window.aiHub.finishBrowserSignIn();
  });

  // Rapid Continuous Onboarding Flow
  async function startOrAdvanceRapidStream() {
    rapidMode.active = true;
    rapidMode.mode = 'stream';

    const first = snapshot && snapshot.accounts.length === 1 ? snapshot.accounts[0] : null;
    const isUntouchedFirst = first && first.label === 'Account 1' && !first.email &&
      !first.authStatus.google && !first.authStatus.claude && !first.authStatus.gpt;

    if (isUntouchedFirst && rapidMode.currentAccountId !== first.id) {
      rapidMode.currentAccountId = first.id;
      await window.aiHub.openGoogleSignIn(first.id);
    } else {
      const res = await window.aiHub.addAccount({ source: 'rapid', openGoogleSso: true });
      rapidMode.currentAccountId = res.account.id;
    }
    renderAll();
  }

  document.getElementById('btn-rapid-add').addEventListener('click', () => {
    startOrAdvanceRapidStream();
  });

  document.getElementById('btn-rapid-next').addEventListener('click', async () => {
    if (rapidMode.mode === 'walkthrough') {
      rapidMode.queueIndex++;
      if (rapidMode.queueIndex >= rapidMode.queueIds.length) {
        rapidMode.active = false;
        renderAll();
        showToast('Accounts added', 'success');
        return;
      }
      const nextId = rapidMode.queueIds[rapidMode.queueIndex];
      rapidMode.currentAccountId = nextId;
      await window.aiHub.openGoogleSignIn(nextId);
      renderAll();
    } else {
      await startOrAdvanceRapidStream();
    }
  });

  document.getElementById('btn-rapid-done').addEventListener('click', () => {
    rapidMode.active = false;
    window.aiHub.navigateView('home');
    renderAll();
  });

  chkRapidAutoAdvance.addEventListener('change', () => {
    window.aiHub.updatePreferences({ autoAdvanceRapidAdd: chkRapidAutoAdvance.checked });
  });

  // Rate limit alert banner actions
  document.getElementById('btn-limit-banner-switch').addEventListener('click', () => {
    const resetText = pendingLimitAlert ? pendingLimitAlert.bannerText : null;
    limitBannerEl.classList.add('hidden');
    window.aiHub.switchNextAvailable({
      markCurrentLimitHit: true,
      resetText,
      reason: resetText || 'Detected rate limit'
    });
    pendingLimitAlert = null;
  });

  document.getElementById('btn-limit-banner-dismiss').addEventListener('click', () => {
    limitBannerEl.classList.add('hidden');
    pendingLimitAlert = null;
  });

  // Usage Dashboard Modal
  document.getElementById('btn-open-usage-dashboard').addEventListener('click', () => {
    openModal('modal-usage');
    renderUsageModal();
  });

  document.getElementById('usage-matrix-tbody').addEventListener('click', async (e) => {
    const resetBtn = e.target.closest('[data-reset-all-acct]');
    if (resetBtn) {
      const accountId = resetBtn.dataset.resetAllAcct;
      for (const pid of ['claude', 'gpt', 'gemini']) {
        await window.aiHub.clearCooldown({ accountId, providerId: pid, resetWindowUsage: true });
      }
      showToast('Reset usage and cooldown timers', 'success');
      return;
    }

    const cell = e.target.closest('[data-jump-account]');
    if (cell) {
      const accountId = cell.dataset.jumpAccount;
      const providerId = cell.dataset.jumpProvider;
      closeModal();
      await window.aiHub.selectProvider(providerId);
      await window.aiHub.selectAccount(accountId, providerId);
    }
  });

  // Bulk Paste Modal
  const bulkTextarea = document.getElementById('bulk-textarea');
  const bulkPreviewCount = document.getElementById('bulk-preview-count');

  document.getElementById('btn-bulk-add').addEventListener('click', () => {
    bulkTextarea.value = '';
    bulkPreviewCount.textContent = '0 accounts detected';
    openModal('modal-bulk');
    setTimeout(() => bulkTextarea.focus(), 50);
  });

  bulkTextarea.addEventListener('input', () => {
    const lines = bulkTextarea.value.split(/[\r\n,;]+/).map((s) => s.trim()).filter(Boolean);
    bulkPreviewCount.textContent = `${lines.length} account${lines.length === 1 ? '' : 's'} detected`;
  });

  document.getElementById('btn-confirm-bulk').addEventListener('click', async () => {
    const raw = bulkTextarea.value.trim();
    if (!raw) return;
    const startWalkthrough = document.getElementById('chk-bulk-walkthrough').checked;
    const res = await window.aiHub.addBulkAccounts(raw);
    closeModal();

    if (res.addedCount > 0) {
      showToast(
        `Added ${res.addedCount} account${res.addedCount === 1 ? '' : 's'}${res.skippedCount ? ` (${res.skippedCount} duplicate skipped)` : ''}`,
        'success'
      );
      if (startWalkthrough && res.added && res.added.length > 0) {
        rapidMode = {
          active: true,
          mode: 'walkthrough',
          queueIds: res.added.map((a) => a.id),
          queueIndex: 0,
          currentAccountId: res.added[0].id
        };
        await window.aiHub.openGoogleSignIn(res.added[0].id);
        renderAll();
      }
    } else {
      showToast('All entered accounts already exist', 'warning');
    }
  });

  // Unified Select Firefox Profile & Multi-Profile Importer Modal
  let firefoxPickerContext = {
    accountId: null,
    targetProvider: 'gemini',
    mode: 'all'
  };

  async function openFirefoxProfileModal({ accountId = null, targetProvider = null, mode = 'all' } = {}) {
    const targetAcct = (accountId && snapshot?.accounts.find((a) => a.id === accountId)) || getActiveAccount();
    firefoxPickerContext = {
      accountId: targetAcct ? targetAcct.id : null,
      targetProvider: targetProvider || snapshot?.activeProvider || 'gemini',
      mode
    };

    const titleEl = document.getElementById('firefox-modal-title');
    const subEl = document.getElementById('firefox-modal-subtitle');
    const listEl = document.getElementById('firefox-list');
    const confirmBtn = document.getElementById('btn-confirm-firefox');

    titleEl.textContent = targetAcct
      ? `Select Firefox Profile for ${targetAcct.label}`
      : 'Select Firefox Profile';
    subEl.textContent =
      'Sync cookies from an existing Firefox profile, open a profile to sign in, or import checked profiles as accounts.';

    listEl.innerHTML = '<div style="padding:16px;color:var(--text-secondary);">Reading Firefox profiles...</div>';
    confirmBtn.disabled = true;
    openModal('modal-firefox');

    const profiles = await window.aiHub.listFirefoxProfiles();
    if (!profiles || profiles.length === 0) {
      listEl.innerHTML = `
        <div class="ff-item">
          <div class="ff-profile-info">
            <div class="ff-title-row">
              <span class="ff-profile-name">New Isolated Firefox Profile</span>
            </div>
            <div class="ff-meta-line">No local Firefox profiles detected. Open an isolated Firefox window to sign in.</div>
          </div>
          <div class="ff-actions">
            <button class="banner-btn primary" data-ff-action="open" data-ff-key="__isolated_blank__">Open Window</button>
          </div>
        </div>
      `;
      return;
    }

    confirmBtn.disabled = false;
    const linkedDir = targetAcct?.firefoxProfile?.dir || '';

    const profileCardsHtml = profiles.map((p) => {
      const isLinked = Boolean(linkedDir && p.dir === linkedDir);
      const authBadges = [
        p.auth.google ? '<span class="sso-pill provider-ok">Google / Gemini</span>' : '',
        p.auth.claude ? '<span class="sso-pill provider-ok">Claude</span>' : '',
        p.auth.gpt ? '<span class="sso-pill provider-ok">ChatGPT</span>' : ''
      ].filter(Boolean).join('');

      const metaParts = [];
      if (p.email) metaParts.push(p.email);
      metaParts.push(p.folderName);
      if (p.cookieCount > 0) metaParts.push(`${p.cookieCount} AI cookies`);

      const containerRows = (p.containers || []).map((c) => {
        const cBadges = [
          c.auth.google ? '<span class="sso-pill provider-ok">Google / Gemini</span>' : '',
          c.auth.claude ? '<span class="sso-pill provider-ok">Claude</span>' : '',
          c.auth.gpt ? '<span class="sso-pill provider-ok">ChatGPT</span>' : ''
        ].filter(Boolean).join('');
        return `
          <div class="ff-item">
            <div class="ff-item-left">
              <input type="checkbox" class="ff-check" value="${escapeHtml(c.key)}" />
              <div class="ff-profile-info">
                <div class="ff-title-row">
                  <span class="ff-profile-name">${escapeHtml(c.label)}</span>
                  <span class="sso-pill">Container</span>
                </div>
                <div class="ff-badges">${cBadges}</div>
              </div>
            </div>
            <div class="ff-actions">
              <button class="banner-btn primary" data-ff-action="sync" data-ff-key="${escapeHtml(c.key)}">Sync Cookies</button>
            </div>
          </div>
        `;
      }).join('');

      return `
        <div class="ff-item ${isLinked ? 'linked' : ''}">
          <div class="ff-item-left">
            <input type="checkbox" class="ff-check" value="${escapeHtml(p.key)}" checked />
            <div class="ff-profile-info">
              <div class="ff-title-row">
                <span class="ff-profile-name">${escapeHtml(p.iniName)}</span>
                ${p.isDefault ? '<span class="sso-pill">Default</span>' : ''}
                ${p.isRunning ? '<span class="sso-pill provider-ok">Open in Firefox</span>' : ''}
                ${isLinked ? '<span class="sso-pill provider-ok">Linked</span>' : ''}
              </div>
              <div class="ff-meta-line">${escapeHtml(metaParts.join(', '))}</div>
              <div class="ff-badges">
                ${authBadges || '<span style="font-size:11px;color:var(--text-muted);">No AI session cookies yet. Click Open &amp; Sign In.</span>'}
              </div>
            </div>
          </div>
          <div class="ff-actions">
            ${p.auth.any ? `<button class="banner-btn" data-ff-action="sync" data-ff-key="${escapeHtml(p.key)}" title="Copy existing AI cookies from ${escapeHtml(p.iniName)} into this account">Sync Cookies</button>` : ''}
            <button class="banner-btn primary" data-ff-action="open" data-ff-key="${escapeHtml(p.key)}" title="Open Firefox profile '${escapeHtml(p.iniName)}' to sign in and sync back">Open &amp; Sign In</button>
          </div>
        </div>
        ${containerRows}
      `;
    }).join('');

    const blankCardHtml = `
      <div class="ff-item">
        <div class="ff-item-left">
          <div class="ff-profile-info">
            <div class="ff-title-row">
              <span class="ff-profile-name">New Isolated Profile</span>
              <span class="sso-pill">Extra Slot</span>
            </div>
            <div class="ff-meta-line">Separate Firefox profile for an additional account</div>
          </div>
        </div>
        <div class="ff-actions">
          <button class="banner-btn" data-ff-action="open" data-ff-key="__isolated_blank__">Open Blank</button>
        </div>
      </div>
    `;

    listEl.innerHTML = profileCardsHtml + blankCardHtml;
  }

  document.getElementById('btn-firefox-import').addEventListener('click', () => {
    openFirefoxProfileModal({
      accountId: getActiveAccount()?.id || null,
      targetProvider: snapshot?.activeProvider || 'gemini',
      mode: 'all'
    });
  });

  document.getElementById('firefox-list').addEventListener('click', async (e) => {
    const actionBtn = e.target.closest('[data-ff-action]');
    if (!actionBtn) return;
    const action = actionBtn.dataset.ffAction;
    const profileKey = actionBtn.dataset.ffKey;
    actionBtn.disabled = true;

    try {
      const res = await window.aiHub.useFirefoxProfileForAccount({
        accountId: firefoxPickerContext.accountId,
        profileKey,
        action,
        targetProvider: firefoxPickerContext.targetProvider,
        mode: firefoxPickerContext.mode
      });
      closeModal();
      if (res && res.action === 'synced') {
        showToast(`Synced session cookies from Firefox (${res.profileName})`, 'success');
      }
    } finally {
      actionBtn.disabled = false;
    }
  });

  document.getElementById('btn-confirm-firefox').addEventListener('click', async () => {
    const keys = [...document.querySelectorAll('.ff-check:checked')].map((el) => el.value);
    if (keys.length === 0) return;
    const btn = document.getElementById('btn-confirm-firefox');
    btn.textContent = 'Importing...';
    btn.disabled = true;
    try {
      const res = await window.aiHub.importFirefoxProfilesAsAccounts(keys);
      closeModal();
      showToast(`Imported ${res.importedCount} Firefox profile${res.importedCount === 1 ? '' : 's'} as accounts`, 'success');
    } finally {
      btn.textContent = 'Import Selected';
      btn.disabled = false;
    }
  });

  // Settings & Limit Durations Modal
  document.getElementById('btn-open-settings').addEventListener('click', () => {
    if (!snapshot) return;
    const grid = document.getElementById('settings-providers-grid');
    grid.innerHTML = Object.keys(snapshot.providers).map((pid) => {
      const p = snapshot.providers[pid];
      const cfg = snapshot.providerSettings[pid];
      return `
        <div class="settings-provider-box">
          <div style="display:flex;align-items:center;gap:8px;font-weight:600;font-size:13px;">
            <span style="color:${p.color}">${PROVIDER_SVGS[pid]}</span>
            <span>${escapeHtml(p.name)}</span>
          </div>
          <label class="field-label">Limit Window (Hours)
            <input type="number" class="mono-input" step="0.5" min="0.5" max="720" data-setting-hours="${pid}" value="${cfg.limitHours}" />
          </label>
          <label class="field-label">Est. Messages / Window
            <input type="number" class="mono-input" step="1" min="1" max="5000" data-setting-budget="${pid}" value="${cfg.messageBudget}" />
          </label>
        </div>
      `;
    }).join('');

    document.getElementById('pref-autofill-email').checked = Boolean(snapshot.preferences.autoFillLoginEmail);
    document.getElementById('pref-autoswitch-limit').checked = Boolean(snapshot.preferences.autoSwitchOnLimitDetected);
    document.getElementById('pref-sync-providers').checked = Boolean(snapshot.preferences.syncAccountSwitchAcrossProviders);

    openModal('modal-settings');
  });

  document.getElementById('btn-save-settings').addEventListener('click', async () => {
    for (const pid of ['claude', 'gpt', 'gemini']) {
      const limitHours = Number(document.querySelector(`[data-setting-hours="${pid}"]`).value);
      const messageBudget = Number(document.querySelector(`[data-setting-budget="${pid}"]`).value);
      await window.aiHub.updateProviderSettings(pid, { limitHours, messageBudget });
    }
    await window.aiHub.updatePreferences({
      autoFillLoginEmail: document.getElementById('pref-autofill-email').checked,
      autoSwitchOnLimitDetected: document.getElementById('pref-autoswitch-limit').checked,
      syncAccountSwitchAcrossProviders: document.getElementById('pref-sync-providers').checked
    });
    closeModal();
    showToast('Saved platform limit durations and preferences', 'success');
  });

  // Edit Account Modal
  document.getElementById('btn-save-account-edit').addEventListener('click', async () => {
    const accountId = document.getElementById('edit-account-id').value;
    const label = document.getElementById('edit-account-label').value.trim();
    const email = document.getElementById('edit-account-email').value.trim();
    if (accountId) {
      await window.aiHub.updateAccount(accountId, { label, email });
      closeModal();
      showToast('Account updated', 'success');
    }
  });

  // Close modal handlers
  document.querySelectorAll('[data-close-modal]').forEach((btn) => {
    btn.addEventListener('click', closeModal);
  });
  overlayBackdropEl.addEventListener('click', (e) => {
    if (e.target === overlayBackdropEl) closeModal();
  });
  window.addEventListener('keydown', (e) => {
    if (e.key === 'Escape' && activeModalId) closeModal();
  });

  // IPC Subscriptions
  window.aiHub.onSnapshot((nextSnap) => {
    snapshot = nextSnap;
    renderAll();
  });

  window.aiHub.onToast((t) => {
    showToast(t.message, t.type);
  });

  window.aiHub.onLimitAlert((alert) => {
    pendingLimitAlert = alert;
    limitBannerTitleEl.textContent = `Rate limit: ${alert.accountLabel} (${alert.providerName})`;
    limitBannerDescEl.textContent = alert.bannerText || 'Mark cooldown and rotate to the next unused account.';
    limitBannerEl.classList.remove('hidden');
    requestAnimationFrame(syncStageBounds);
  });

  window.aiHub.onAuthChanged(({ accountId, previous, current }) => {
    if (!rapidMode.active || accountId !== rapidMode.currentAccountId) return;
    const newlyAuthedGoogle = !previous.google && current.google;
    const newlyAuthedProvider = snapshot && !previous[snapshot.activeProvider] && current[snapshot.activeProvider];
    if (newlyAuthedGoogle || newlyAuthedProvider) {
      showToast('Authentication detected automatically', 'success');
      if (snapshot && snapshot.preferences.autoAdvanceRapidAdd) {
        setTimeout(() => {
          if (rapidMode.active && rapidMode.currentAccountId === accountId) {
            document.getElementById('btn-rapid-next').click();
          }
        }, 1400);
      }
    }
  });

  window.aiHub.onBrowserAuthState((status) => {
    browserAuthStatus = status || { active: false };
    renderBrowserAuthBanner();
    requestAnimationFrame(syncStageBounds);
  });

  window.aiHub.onPromptFirefoxProfile((data) => {
    openFirefoxProfileModal({
      accountId: data?.accountId || null,
      targetProvider: data?.targetProvider || snapshot?.activeProvider || 'gemini',
      mode: data?.mode || 'single'
    });
  });

  window.aiHub.onViewLoading((state) => {
    stageStatusTextEl.textContent = state.loading ? 'Loading session...' : 'Session active';
  });

  window.aiHub.onOpenNewChatModal(() => {
    openNewConversationModal();
  });

  /* Projects tab, new conversation modal, and context inspector */

  function setSidebarTab(tab) {
    activeSidebarTab = tab === 'projects' ? 'projects' : 'accounts';
    renderProjectsTab();
  }

  tabBtnAccounts.addEventListener('click', () => setSidebarTab('accounts'));
  tabBtnProjects.addEventListener('click', () => setSidebarTab('projects'));

  document.getElementById('btn-inline-new-project').addEventListener('click', () => openNewConversationModal());
  document.getElementById('btn-sidebar-new-project').addEventListener('click', () => openNewConversationModal());
  document.getElementById('btn-sidebar-inspect-context').addEventListener('click', () => openProjectInspectorModal());

  activeContextCardEl.addEventListener('click', (e) => {
    const btn = e.target.closest('[data-ctx-card-action]');
    if (!btn) return;
    const act = btn.dataset.ctxCardAction;
    if (act === 'promote') openNewConversationModal({ prefillPromoteCurrent: true });
    else if (act === 'inspect') openProjectInspectorModal();
    else if (act === 'new-chat') openNewConversationModal();
  });

  projectsSidebarListEl.addEventListener('click', async (e) => {
    const actionBtn = e.target.closest('[data-proj-action]');
    if (actionBtn) {
      e.stopPropagation();
      const act = actionBtn.dataset.projAction;
      const projectId = actionBtn.dataset.id;
      if (act === 'inspect') {
        await window.aiHub.selectProject({ projectId, startNewChat: false });
        openProjectInspectorModal();
      } else if (act === 'new-chat') {
        await window.aiHub.selectProject({ projectId, startNewChat: true });
        showToast('Started a new chat linked to this project', 'success');
      } else if (act === 'delete') {
        await window.aiHub.deleteProject(projectId);
        showToast('Deleted project', 'info');
      }
      return;
    }

    const card = e.target.closest('[data-select-project-id]');
    if (!card) return;
    const res = await window.aiHub.selectProject({ projectId: card.dataset.selectProjectId, startNewChat: false });
    if (res && res.project) {
      showToast(`Active project: ${res.project.name}. Context is shared across all accounts and AIs.`, 'success');
    }
  });

  document.getElementById('btn-resume-interrupted').addEventListener('click', async () => {
    const res = await window.aiHub.resumeInterruptedTurn();
    if (res && res.ok) {
      showToast('Injected context and resuming the interrupted task', 'success');
    } else {
      showToast('Load an AI chat view before resuming', 'warning');
    }
  });

  document.getElementById('btn-dismiss-interrupted').addEventListener('click', async () => {
    await window.aiHub.dismissInterruptedTurn();
  });

  function openNewConversationModal({ prefillPromoteCurrent = false } = {}) {
    if (!snapshot) return;
    const ctxSnap = snapshot.context || {};
    const unsaved = ctxSnap.unsavedEphemeral || { hasData: false };
    const projects = ctxSnap.projects || [];

    const warnBox = document.getElementById('unsaved-session-warning');
    const warnDesc = document.getElementById('unsaved-warning-desc');
    const wrapAdopt = document.getElementById('wrap-adopt-ephemeral');
    const chkAdopt = document.getElementById('chk-adopt-current-session');
    const nameInput = document.getElementById('new-conv-project-name');
    const objInput = document.getElementById('new-conv-project-objective');
    const createBtn = document.getElementById('btn-create-project-start');
    const ephBtn = document.getElementById('btn-start-ephemeral-chat');
    const existingSection = document.getElementById('new-conv-projects-section');
    const existingList = document.getElementById('new-conv-projects-list');

    nameInput.value = '';
    objInput.value = prefillPromoteCurrent && ctxSnap.activeContext?.objective ? ctxSnap.activeContext.objective : '';

    if (unsaved.hasData) {
      warnBox.classList.remove('hidden');
      warnDesc.textContent =
        `Your current temporary session contains ${unsaved.turnCount} turn(s), ${unsaved.artifactCount} file(s), ` +
        `and ${unsaved.toolCallCount} tool script(s). Starting another temporary session without saving it as a project will permanently discard this data.`;
      wrapAdopt.classList.remove('hidden');
      chkAdopt.checked = Boolean(prefillPromoteCurrent);
      ephBtn.className = 'banner-btn warning';
      ephBtn.textContent = 'Discard Unsaved Data & Start New Session';
    } else {
      warnBox.classList.add('hidden');
      wrapAdopt.classList.add('hidden');
      chkAdopt.checked = false;
      ephBtn.className = 'banner-btn';
      ephBtn.textContent = 'Track Single Active Session Only';
    }

    createBtn.textContent = prefillPromoteCurrent ? 'Save Current Session as Project' : 'Create Project & Start Chat';
    createBtn.dataset.promoteOnly = prefillPromoteCurrent ? '1' : '0';

    if (projects.length === 0) {
      existingSection.classList.add('hidden');
      existingList.innerHTML = '';
    } else {
      existingSection.classList.remove('hidden');
      existingList.innerHTML = projects.map((p) => `
        <div class="ff-item project-row-clickable" data-pick-existing-project="${p.id}">
          <div class="ff-item-left">
            <span class="provider-dot" style="margin-top:5px;background:${escapeHtml(p.color || '#475569')}"></span>
            <div class="ff-profile-info">
              <div class="ff-title-row">
                <span class="ff-profile-name">${escapeHtml(p.name)}</span>
                ${ctxSnap.activeMode === 'project' && ctxSnap.activeProjectId === p.id ? '<span class="sso-pill provider-ok">Current</span>' : ''}
                ${p.hasInterruptedTurn ? '<span class="sso-pill" style="color:#fcd34d;">Interrupted Script</span>' : ''}
              </div>
              <div class="ff-meta-line">${p.artifactCount} files, ${p.toolCallCount} tool scripts, ${p.turnCount} turns${p.objective ? `, ${escapeHtml(p.objective)}` : ''}</div>
            </div>
          </div>
          <div class="ff-actions">
            <button class="banner-btn primary" type="button" data-pick-existing-project="${p.id}">Use Project</button>
          </div>
        </div>
      `).join('');
    }

    openModal('modal-new-conversation');
    setTimeout(() => nameInput.focus(), 40);
  }

  document.getElementById('btn-promote-unsaved-first').addEventListener('click', () => {
    const nameInput = document.getElementById('new-conv-project-name');
    const createBtn = document.getElementById('btn-create-project-start');
    document.getElementById('chk-adopt-current-session').checked = true;
    createBtn.textContent = 'Save Current Session as Project';
    createBtn.dataset.promoteOnly = '1';
    if (!nameInput.value.trim()) {
      const hint = snapshot?.context?.activeContext?.objective || '';
      if (hint) nameInput.value = hint.slice(0, 42);
    }
    nameInput.focus();
    nameInput.select();
  });

  document.getElementById('btn-create-project-start').addEventListener('click', async () => {
    const createBtn = document.getElementById('btn-create-project-start');
    const name = document.getElementById('new-conv-project-name').value.trim() ||
      `Project ${(snapshot?.context?.projects?.length || 0) + 1}`;
    const objective = document.getElementById('new-conv-project-objective').value.trim();
    const adoptCurrentEphemeral = document.getElementById('chk-adopt-current-session').checked;
    const promoteOnly = createBtn.dataset.promoteOnly === '1';

    const res = await window.aiHub.createProject({
      name,
      objective,
      adoptCurrentEphemeral,
      startNewChat: !promoteOnly
    });
    closeModal();
    setSidebarTab('projects');
    showToast(
      adoptCurrentEphemeral
        ? `Saved current session into project "${res.project.name}"`
        : `Created project "${res.project.name}"`,
      'success'
    );
  });

  document.getElementById('new-conv-projects-list').addEventListener('click', async (e) => {
    const row = e.target.closest('[data-pick-existing-project]');
    if (!row) return;
    const res = await window.aiHub.selectProject({ projectId: row.dataset.pickExistingProject, startNewChat: true });
    closeModal();
    if (res && res.project) {
      showToast(`Attached new conversation to project "${res.project.name}"`, 'success');
    }
  });

  document.getElementById('btn-start-ephemeral-chat').addEventListener('click', async () => {
    await window.aiHub.startEphemeralSession({ resetEphemeral: true, startNewChat: true });
    closeModal();
    showToast('Tracking a single active session across accounts and AIs', 'info');
  });

  function openProjectInspectorModal() {
    if (!snapshot || !snapshot.context) return;
    renderProjectInspectorContent({ populateInputs: true });
    openModal('modal-project-inspector');
    if (activeInspectorTab === 'preview') refreshHandoffPreview();
  }

  function renderProjectInspectorContent({ populateInputs = false } = {}) {
    const activeCtx = snapshot?.context?.activeContext;
    if (!activeCtx) return;

    const isProject = activeCtx.type === 'project';
    document.getElementById('inspect-context-id').value = activeCtx.id;
    document.getElementById('inspector-modal-title').textContent = isProject
      ? `Project Memory: ${activeCtx.name}`
      : 'Single Active Session Memory (Unsaved)';
    document.getElementById('inspector-modal-subtitle').textContent =
      `Revision ${activeCtx.revision}, ${activeCtx.artifactCount} file(s), ${activeCtx.toolCallCount} tool script(s), ${activeCtx.assetCount} asset(s) shared across Claude, ChatGPT, and Gemini.`;

    const nameEl = document.getElementById('inspect-project-name');
    nameEl.disabled = !isProject;
    if (populateInputs) {
      nameEl.value = activeCtx.name || '';
      document.getElementById('inspect-project-objective').value = activeCtx.objective || '';
      document.getElementById('inspect-project-constraints').value = (activeCtx.pinnedConstraints || []).join('\n');
    }
    document.getElementById('btn-promote-from-inspector').classList.toggle('hidden', isProject);

    document.querySelectorAll('[data-inspector-tab]').forEach((btn) => {
      btn.classList.toggle('active', btn.dataset.inspectorTab === activeInspectorTab);
    });
    for (const tab of ['artifacts', 'tools', 'assets', 'preview']) {
      document.getElementById(`inspector-pane-${tab}`).classList.toggle('hidden', activeInspectorTab !== tab);
    }

    const emptyCard = (msg) => `<div class="inspector-item-card" style="color:var(--text-muted);">${msg}</div>`;

    const artPane = document.getElementById('inspector-pane-artifacts');
    artPane.innerHTML = (activeCtx.artifacts && activeCtx.artifacts.length > 0)
      ? activeCtx.artifacts.map((art) => `
        <div class="inspector-item-card">
          <div class="inspector-item-header">
            <div style="display:flex;align-items:center;gap:8px;flex-wrap:wrap;">
              <strong>${escapeHtml(art.filename)}</strong>
              <span class="sso-pill">${escapeHtml(art.language)}, v${art.version}</span>
              <span class="mono-num" style="font-size:11px;color:var(--text-muted);">${art.lineCount} lines via ${escapeHtml(art.providerId)}</span>
              ${art.status === 'interrupted' ? '<span class="sso-pill" style="color:#fcd34d;">INTERRUPTED</span>' : ''}
            </div>
            <div style="display:flex;gap:6px;">
              <button class="banner-btn" style="height:25px;font-size:11px;padding:0 9px;" data-copy-artifact="${escapeHtml(art.key)}" type="button">Copy</button>
              <button class="banner-btn warning" style="height:25px;font-size:11px;padding:0 9px;" data-remove-artifact="${escapeHtml(art.key)}" type="button">Remove</button>
            </div>
          </div>
          <pre class="inspector-code-block">${escapeHtml(art.content || '')}</pre>
        </div>
      `).join('')
      : emptyCard('No files captured yet. As any AI generates HTML, CSS, JS, Python, or other code, the latest deduplicated version appears here.');

    const toolsPane = document.getElementById('inspector-pane-tools');
    toolsPane.innerHTML = (activeCtx.toolCalls && activeCtx.toolCalls.length > 0)
      ? activeCtx.toolCalls.map((tc) => `
        <div class="inspector-item-card">
          <div class="inspector-item-header">
            <div style="display:flex;align-items:center;gap:8px;flex-wrap:wrap;">
              <strong>${escapeHtml(tc.toolName)}${tc.title ? `: ${escapeHtml(tc.title)}` : ''}</strong>
              <span class="sso-pill ${tc.status === 'complete' ? 'provider-ok' : ''}">${escapeHtml(String(tc.status).toUpperCase())}</span>
              <span class="mono-num" style="font-size:11px;color:var(--text-muted);">via ${escapeHtml(tc.providerId)}</span>
            </div>
          </div>
          ${tc.inputScript ? `<pre class="inspector-code-block">${escapeHtml(tc.inputScript)}</pre>` : ''}
          ${tc.output ? `<div class="mono-num" style="font-size:11px;color:var(--text-secondary);">Output: ${escapeHtml(tc.output.slice(0, 500))}</div>` : ''}
        </div>
      `).join('')
      : emptyCard('No tool calls yet. Python/JS REPL scripts, file-creation tool calls, and scripts interrupted by a rate limit are kept here.');

    const assetsHtml = (activeCtx.assets && activeCtx.assets.length > 0)
      ? activeCtx.assets.map((a) => `
        <div class="inspector-item-card">
          <div class="inspector-item-header">
            <strong>${escapeHtml(a.filename)}</strong>
            <span class="sso-pill">${escapeHtml(a.kind)}, ${Math.max(1, Math.round((a.sizeBytes || 0) / 1024))} KB</span>
          </div>
          ${a.textPreview ? `<pre class="inspector-code-block">${escapeHtml(a.textPreview)}</pre>` : ''}
        </div>
      `).join('')
      : emptyCard('No uploaded or generated files yet. Files uploaded or dropped into any AI chat are captured here.');

    const turnsHtml = (activeCtx.recentTurns && activeCtx.recentTurns.length > 0)
      ? `<div class="inspector-item-card">
          <strong>Distilled Turn Milestones</strong>
          <div style="display:flex;flex-direction:column;gap:6px;margin-top:4px;font-size:12px;color:var(--text-secondary);">
            ${activeCtx.recentTurns.map((t) => `<div><span class="sso-pill">${escapeHtml(t.providerId)}</span> ${escapeHtml(t.rawSummary || t.text || '')}</div>`).join('')}
          </div>
        </div>`
      : '';
    document.getElementById('inspector-pane-assets').innerHTML = assetsHtml + turnsHtml;
  }

  async function refreshHandoffPreview() {
    const samplePrompt = document.getElementById('preview-test-prompt').value.trim();
    const res = await window.aiHub.previewContextHandoff({
      userPrompt: samplePrompt,
      providerId: 'preview',
      accountId: 'fresh_target'
    });
    const statsBar = document.getElementById('preview-stats-bar');
    const outEl = document.getElementById('preview-compiled-output');

    if (!res || !res.handoffText) {
      statsBar.textContent = '0 tokens. No context captured yet in this session.';
      outEl.textContent = 'Start chatting on any account or AI to see how the Smart Context Compiler prunes and structures handoffs.';
      return;
    }

    const st = res.stats || {};
    statsBar.textContent =
      `Est. ~${st.estimatedTokens || 0} tokens (${st.savedPercent || 0}% smaller than raw transcript), ` +
      `${st.includedArtifactCount || 0} relevant file(s) included, ${st.omittedArtifactCount || 0} unchanged file(s) compacted to manifest`;
    outEl.textContent = samplePrompt ? res.combinedPrompt : res.handoffText;
  }

  document.querySelectorAll('[data-inspector-tab]').forEach((btn) => {
    btn.addEventListener('click', () => {
      activeInspectorTab = btn.dataset.inspectorTab;
      renderProjectInspectorContent({ populateInputs: false });
      if (activeInspectorTab === 'preview') refreshHandoffPreview();
    });
  });

  document.getElementById('btn-refresh-handoff-preview').addEventListener('click', refreshHandoffPreview);
  document.getElementById('preview-test-prompt').addEventListener('keydown', (e) => {
    if (e.key === 'Enter') refreshHandoffPreview();
  });

  document.getElementById('inspector-pane-artifacts').addEventListener('click', async (e) => {
    const copyBtn = e.target.closest('[data-copy-artifact]');
    if (copyBtn) {
      const art = snapshot?.context?.activeContext?.artifacts?.find((a) => a.key === copyBtn.dataset.copyArtifact);
      if (art && art.content) {
        await navigator.clipboard.writeText(art.content);
        showToast(`Copied ${art.filename} to clipboard`, 'success');
      }
      return;
    }
    const rmBtn = e.target.closest('[data-remove-artifact]');
    if (rmBtn) {
      await window.aiHub.removeContextArtifact(
        document.getElementById('inspect-context-id').value,
        rmBtn.dataset.removeArtifact
      );
      showToast('Removed file from active memory', 'info');
    }
  });

  document.getElementById('btn-save-project-details').addEventListener('click', async () => {
    const pinnedConstraints = document.getElementById('inspect-project-constraints').value
      .split(/\r?\n/)
      .map((s) => s.trim())
      .filter(Boolean);
    await window.aiHub.updateProject(document.getElementById('inspect-context-id').value, {
      name: document.getElementById('inspect-project-name').value.trim(),
      objective: document.getElementById('inspect-project-objective').value.trim(),
      pinnedConstraints
    });
    showToast('Saved context rules and details', 'success');
  });

  document.getElementById('btn-promote-from-inspector').addEventListener('click', () => {
    openNewConversationModal({ prefillPromoteCurrent: true });
  });

  document.getElementById('btn-copy-context-brief').addEventListener('click', async () => {
    const bundle = await window.aiHub.exportProjectBundle(document.getElementById('inspect-context-id').value);
    if (bundle && bundle.markdownBrief) {
      await navigator.clipboard.writeText(bundle.markdownBrief);
      showToast('Copied compiled context brief to clipboard', 'success');
    } else {
      showToast('No context captured to copy yet', 'warning');
    }
  });

  // Keep WebContentsView bounds pixel-aligned on every resize / banner toggle
  const resizeObserver = new ResizeObserver(() => {
    syncStageBounds();
  });
  resizeObserver.observe(stageEl);
  window.addEventListener('resize', syncStageBounds);

  // Live 1-second countdown ticker for cooldown timers
  setInterval(() => {
    if (!snapshot) return;
    const hasActiveTimers = snapshot.accounts.some((a) =>
      ['claude', 'gpt', 'gemini'].some((pid) => a.providerStats[pid]?.status !== 'fresh')
    );
    if (hasActiveTimers) {
      renderAccounts();
      renderTopBar();
      if (activeModalId === 'modal-usage') renderUsageModal();
    }
  }, 1000);

  // Initial snapshot load
  window.aiHub.getSnapshot().then((initialSnap) => {
    snapshot = initialSnap;
    renderAll();
  });
})();
