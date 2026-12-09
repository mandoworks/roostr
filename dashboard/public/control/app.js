'use strict';

(function () {
  const STATE_POLL_MS = 5000;
  const PANE_POLL_MS = 1500;
  const COLLAPSED_STORAGE_KEY = 'roostr_collapsed_ws';
  const PAGE_VIEWS = ['monitor', 'approvals', 'sessions', 'models', 'skills', 'workflows'];

  function loadCollapsedState() {
    try {
      const raw = window.localStorage.getItem(COLLAPSED_STORAGE_KEY);
      if (!raw) return {};
      const parsed = JSON.parse(raw);
      return parsed && typeof parsed === 'object' && !Array.isArray(parsed) ? parsed : {};
    } catch {
      return {};
    }
  }

  function saveCollapsedState(map) {
    try {
      window.localStorage.setItem(COLLAPSED_STORAGE_KEY, JSON.stringify(map));
    } catch {
      // Ignore storage quota or private mode errors
    }
  }

  function parseInitialSelect() {
    try {
      const params = new URLSearchParams(window.location.search || '');
      const sel = params.get('select');
      if (!sel) return { paneId: null, museSlug: null };
      if (sel.startsWith('muse:')) {
        return { paneId: null, museSlug: sel.slice(5) || null };
      }
      return { paneId: sel, museSlug: null };
    } catch {
      return { paneId: null, museSlug: null };
    }
  }

  const initialSelect = parseInitialSelect();

  const state = {
    selectedPaneId: null,
    selectedMuseSlug: null,
    pendingSelectPaneId: initialSelect.paneId,
    pendingSelectMuseSlug: initialSelect.museSlug,
    snapshot: null,
    sessionsData: null,
    museData: null,
    registryData: null,
    registryLoaded: false,
    approvalsData: null,
    approvalsSuggestions: [],
    sortByRam: false,
    snapshotTimer: null,
    paneTimer: null,
    lastUpdatedAt: 0,
    lastScreenText: '',
    wrapScreen: false,
    forceRecoveryOpen: false,
    sidebarCollapsed: false,
    viewMode: 'all',
    pageView: 'monitor',
    modelsData: null,
    modelsError: null,
    skillsData: null,
    skillsMarked: new Set(),
    skillsScanData: null,
    skillsScanMarked: new Set(),
    modelsRowErrors: {},
    modelsMinRuns: 0,
    modelsSort: { key: 'runs', dir: 'desc' },
    activeSessions: null,
    activeSessionsError: null,
    sessionsLimit: 100,
    sessionLogId: null,
    filterText: '',
    statusFilter: 'all',
    collapsed: loadCollapsedState(),
  };

  function showError(msg, kind) {
    const banner = document.getElementById('error-banner');
    const text = document.getElementById('error-text');
    if (!banner || !text) return;
    text.textContent = msg;
    banner.className = `banner ${kind || 'error'}`;
    banner.hidden = false;
  }

  function clearError() {
    const banner = document.getElementById('error-banner');
    if (banner) banner.hidden = true;
  }

  async function apiFetch(url, opts) {
    const options = Object.assign({ credentials: 'same-origin' }, opts || {});
    if (options.method === 'POST') {
      options.headers = Object.assign(
        {
          'Content-Type': 'application/json',
          'X-Roostr-CSRF': '1',
        },
        options.headers || {}
      );
    }

    const res = await fetch(url, options);
    if (res.status === 401) {
      window.location.assign(
        '/agents/auth/login?next=' + encodeURIComponent(window.location.pathname + (window.location.search || ''))
      );
      throw new Error('unauthorized');
    }
    if (res.status === 429) {
      showError('slow down', 'warn');
      throw new Error('slow down');
    }

    let data = null;
    try {
      data = await res.json();
    } catch {
      data = null;
    }

    if (!res.ok) {
      const msg = (data && data.error) || `Request failed (${res.status})`;
      showError(msg, 'error');
      throw new Error(msg);
    }

    clearError();
    return data;
  }

  async function optionalGet(url) {
    try {
      const res = await fetch(url, { credentials: 'same-origin' });
      if (res.status === 401) {
        window.location.assign(
          '/agents/auth/login?next=' + encodeURIComponent(window.location.pathname + (window.location.search || ''))
        );
        return null;
      }
      if (!res.ok) return null;
      return await res.json();
    } catch {
      return null;
    }
  }

  function unwrapSnapshot(raw) {
    if (!raw || typeof raw !== 'object') return {};
    if (raw.result && raw.result.snapshot) return raw.result.snapshot;
    if (raw.snapshot) return raw.snapshot;
    return raw;
  }

  function badge(text, cls) {
    const span = document.createElement('span');
    span.className = cls ? `badge ${cls}` : 'badge';
    span.textContent = text;
    return span;
  }

  function shortCwd(cwd) {
    if (typeof cwd !== 'string' || !cwd.trim()) return '';
    const cleaned = cwd.replace(/\s*\(deleted\)\s*$/i, '').trim();
    if (!cleaned) return '';
    const parts = cleaned.split('/').filter(Boolean);
    if (parts.length === 0) return '/';
    if (parts.length <= 2 && cleaned.startsWith('/home/')) return '~';
    return parts[parts.length - 1];
  }

  function paneDisplayName(pane, agent) {
    return (agent && agent.name)
      || (agent && agent.tokens && agent.tokens.name)
      || (pane && pane.label)
      || shortCwd(pane && (pane.foreground_cwd || pane.cwd))
      || 'shell';
  }

  function deriveAgentSlug(pane, agent) {
    const raw = (agent && agent.name)
      || (pane && pane.label)
      || shortCwd(pane && (pane.foreground_cwd || pane.cwd))
      || 'agent';
    const cleaned = String(raw)
      .split(' · ')[0]
      .toLowerCase()
      .replace(/[^a-z0-9_-]+/g, '-')
      .replace(/^[^a-z0-9]+|-+$/g, '')
      .slice(0, 32);
    return cleaned || 'agent';
  }

  function getPaneStatus(pane, agent) {
    if (pane && pane.restore_error) return 'restore error';
    if (agent && agent.agent_status) return agent.agent_status;
    if (pane && pane.agent_status && pane.agent_status !== 'unknown') return pane.agent_status;
    return 'shell';
  }

  function matchesFilter(textFields, statusValue) {
    if (state.statusFilter !== 'all' && statusValue !== state.statusFilter) {
      return false;
    }
    const q = state.filterText.trim().toLowerCase();
    if (!q) return true;
    return textFields.some((val) => val && String(val).toLowerCase().includes(q));
  }

  function matchesPaneFilter(pane, agent) {
    const status = getPaneStatus(pane, agent);
    const name = paneDisplayName(pane, agent);
    const task = (agent && agent.tokens && agent.tokens.task) || '';
    const cwd = (pane && (pane.foreground_cwd || pane.cwd)) || '';
    const title = (agent && agent.terminal_title_stripped) || (pane && pane.terminal_title_stripped) || '';
    return matchesFilter([name, pane.pane_id, task, cwd, title, pane.restore_error], status);
  }

  function buildCollapseHeader(key, labelText, activeCount, blockedCount, totalCount, opts) {
    const isCollapsed = Boolean(state.collapsed[key]);
    const isTab = Boolean(opts && opts.isTab);
    const btn = document.createElement('button');
    btn.type = 'button';
    btn.className = 'collapse-toggle';
    btn.setAttribute('aria-expanded', isCollapsed ? 'false' : 'true');

    const left = document.createElement('span');
    left.className = 'collapse-toggle-left';

    const chev = document.createElement('span');
    chev.className = 'collapse-chevron';
    chev.textContent = isCollapsed ? '\u25B8' : '\u25BE';

    const lbl = document.createElement('span');
    lbl.className = 'collapse-label' + (isTab ? ' tab-title' : '');
    lbl.textContent = labelText;

    left.appendChild(chev);
    left.appendChild(lbl);
    btn.appendChild(left);

    const counts = document.createElement('span');
    counts.className = 'collapse-counts';
    if (blockedCount > 0) {
      counts.appendChild(badge(`${blockedCount} blocked`, 'status-blocked'));
    }
    if (activeCount > 0) {
      counts.appendChild(badge(`${activeCount} active`, 'status-working'));
    }
    if (isTab) {
      counts.appendChild(badge(`${totalCount} ${totalCount === 1 ? 'pane' : 'panes'}`, 'tab-count-badge'));
    } else if (blockedCount === 0 && activeCount === 0) {
      counts.appendChild(badge(`${totalCount}`, ''));
    }
    btn.appendChild(counts);

    btn.addEventListener('click', () => {
      if (state.collapsed[key]) {
        delete state.collapsed[key];
      } else {
        state.collapsed[key] = true;
      }
      saveCollapsedState(state.collapsed);
      renderSidebar();
    });
    return btn;
  }

  function buildPaneButton(pane, agent) {
    const btn = document.createElement('div');
    btn.setAttribute('role', 'button');
    btn.tabIndex = 0;
    const isSelected = pane.pane_id === state.selectedPaneId && !state.selectedMuseSlug;
    btn.className = 'pane-item' + (isSelected ? ' selected' : '');
    if (isSelected) btn.setAttribute('aria-current', 'true');
    btn.setAttribute('data-pane-id', pane.pane_id);

    const top = document.createElement('div');
    top.className = 'pane-row-top';

    const nameEl = document.createElement('span');
    nameEl.className = 'pane-name';
    const agentName = paneDisplayName(pane, agent);
    const agentKind = agent && agent.agent ? ` (${agent.agent})` : '';
    nameEl.textContent = `${agentName}${agentKind}`;

    const idEl = document.createElement('span');
    idEl.className = 'pane-id';
    idEl.textContent = pane.pane_id;

    top.appendChild(nameEl);
    top.appendChild(idEl);
    btn.appendChild(top);

    const meta = document.createElement('div');
    meta.className = 'pane-meta';

    const status = getPaneStatus(pane, agent);
    let statusCls = 'status-shell';
    if (status === 'restore error') statusCls = 'status-error';
    else if (status !== 'shell') statusCls = `status-${status}`;
    meta.appendChild(badge(status, statusCls));

    if (pane.focused || (agent && agent.focused)) {
      meta.appendChild(badge('focused', 'focused'));
    }
    btn.appendChild(meta);

    const cwdHint = shortCwd(pane.foreground_cwd || pane.cwd);
    const taskText = (agent && agent.tokens && agent.tokens.task)
      || pane.restore_error
      || (agent && agent.terminal_title_stripped)
      || (pane.label ? (pane.terminal_title_stripped || cwdHint) : pane.terminal_title_stripped)
      || '';
    if (taskText && taskText !== agentName) {
      const taskEl = document.createElement('div');
      taskEl.className = 'pane-task';
      taskEl.textContent = taskText;
      btn.appendChild(taskEl);
    }

    if (agent && !pane.restore_error) {
      const quick = document.createElement('div');
      quick.className = 'pane-quick-actions';

      const appBtn = document.createElement('button');
      appBtn.type = 'button';
      appBtn.className = 'small approve';
      appBtn.textContent = 'Approve';
      appBtn.addEventListener('click', (evt) => {
        evt.stopPropagation();
        sendKeyToPane(pane.pane_id, 'enter');
      });

      const denBtn = document.createElement('button');
      denBtn.type = 'button';
      denBtn.className = 'small deny';
      denBtn.textContent = 'Deny';
      denBtn.addEventListener('click', (evt) => {
        evt.stopPropagation();
        sendKeyToPane(pane.pane_id, 'esc');
      });

      quick.appendChild(appBtn);
      quick.appendChild(denBtn);
      btn.appendChild(quick);
    }

    btn.addEventListener('click', () => selectPane(pane.pane_id));
    btn.addEventListener('keydown', (evt) => {
      if (evt.target !== btn) return;
      if (evt.key === 'Enter' || evt.key === ' ') {
        evt.preventDefault();
        selectPane(pane.pane_id);
      }
    });
    return btn;
  }

  function getAllPanesFromSnapshot(snap) {
    const panes = Array.isArray(snap && snap.panes) ? snap.panes : [];
    const agents = Array.isArray(snap && snap.agents) ? snap.agents : [];
    const agentByPane = new Map();
    for (const a of agents) {
      if (a && a.pane_id) agentByPane.set(a.pane_id, a);
    }
    const seenPaneIds = new Set(panes.map((p) => p && p.pane_id).filter(Boolean));
    const allPanes = panes.slice();
    for (const a of agents) {
      if (a && a.pane_id && !seenPaneIds.has(a.pane_id)) {
        allPanes.push({
          pane_id: a.pane_id,
          workspace_id: a.workspace_id,
          tab_id: a.tab_id,
          focused: a.focused,
          label: a.name || '',
        });
      }
    }
    return { allPanes, agentByPane };
  }

  function buildOrchHeader(node, visibleChildren) {
    const key = `orch:${node.id}`;
    const isCollapsed = Boolean(state.collapsed[key]);
    const btn = document.createElement('button');
    btn.type = 'button';
    btn.className = 'collapse-toggle orch-toggle';
    btn.setAttribute('aria-expanded', isCollapsed ? 'false' : 'true');

    const left = document.createElement('span');
    left.className = 'collapse-toggle-left';
    const chev = document.createElement('span');
    chev.className = 'collapse-chevron';
    chev.setAttribute('aria-hidden', 'true');
    chev.textContent = isCollapsed ? '\u25B8' : '\u25BE';
    const lbl = document.createElement('span');
    lbl.className = 'collapse-label orch-label';
    lbl.textContent = `\uD83D\uDC13 ${node.name} \uD83D\uDC13`;
    left.appendChild(chev);
    left.appendChild(lbl);
    btn.appendChild(left);

    let total = 0;
    let blocked = 0;
    for (const c of visibleChildren) {
      total += 1;
      if (c.status === 'blocked' || c.status === 'failed') blocked += 1;
    }
    const counts = document.createElement('span');
    counts.className = 'collapse-counts';
    counts.appendChild(badge(`${total} ${total === 1 ? 'worker' : 'workers'}`, 'orch-count'));
    if (blocked > 0) counts.appendChild(badge(`${blocked} blocked/failed`, 'status-blocked'));
    btn.appendChild(counts);

    btn.addEventListener('click', () => {
      if (state.collapsed[key]) delete state.collapsed[key];
      else state.collapsed[key] = true;
      saveCollapsedState(state.collapsed);
      renderSidebar();
    });
    return btn;
  }

  function renderWorkspaceGroups(container, panes, agentByPane, workspaces, tabs) {
    const grouped = new Map();
    for (const p of panes) {
      const wsId = p.workspace_id || 'unknown';
      const tabId = p.tab_id || 'unknown';
      if (!grouped.has(wsId)) grouped.set(wsId, new Map());
      const tabGroups = grouped.get(wsId);
      if (!tabGroups.has(tabId)) tabGroups.set(tabId, []);
      tabGroups.get(tabId).push(p);
    }

    const wsMap = new Map(workspaces.map((w) => [w.workspace_id, w]));
    const tabMap = new Map(tabs.map((t) => [t.tab_id, t]));
    const orderedWsIds = [
      ...workspaces.map((w) => w.workspace_id).filter((id) => grouped.has(id)),
      ...[...grouped.keys()].filter((id) => !wsMap.has(id)),
    ];

    for (const wsId of orderedWsIds) {
      const ws = wsMap.get(wsId);
      const wsKey = `ws:${wsId}`;
      const wsBox = document.createElement('div');
      wsBox.className = 'ws-group' + (state.collapsed[wsKey] ? ' collapsed' : '');

      const tabGroups = grouped.get(wsId);
      let wsActive = 0;
      let wsBlocked = 0;
      let wsTotal = 0;
      for (const paneArr of tabGroups.values()) {
        for (const p of paneArr) {
          wsTotal += 1;
          const st = getPaneStatus(p, agentByPane.get(p.pane_id));
          if (st === 'working') wsActive += 1;
          if (st === 'blocked' || st === 'restore error') wsBlocked += 1;
        }
      }

      const wsLabel = (ws && ws.label ? `${ws.label} (${wsId})` : wsId) + (ws && ws.focused ? ' *' : '');
      wsBox.appendChild(buildCollapseHeader(wsKey, wsLabel, wsActive, wsBlocked, wsTotal));

      const wsChildren = document.createElement('div');
      wsChildren.className = 'ws-children';

      const orderedTabIds = [
        ...tabs.map((t) => t.tab_id).filter((id) => tabGroups.has(id)),
        ...[...tabGroups.keys()].filter((id) => !tabMap.has(id)),
      ];

      for (const tabId of orderedTabIds) {
        const tab = tabMap.get(tabId);
        const tabKey = `tab:${wsId}:${tabId}`;
        const tabPanes = tabGroups.get(tabId);
        let tabActive = 0;
        let tabBlocked = 0;
        for (const p of tabPanes) {
          const st = getPaneStatus(p, agentByPane.get(p.pane_id));
          if (st === 'working') tabActive += 1;
          if (st === 'blocked' || st === 'restore error') tabBlocked += 1;
        }

        const tabBox = document.createElement('div');
        tabBox.className = 'tab-group' + (state.collapsed[tabKey] ? ' collapsed' : '');
        let tabTitle = tabId;
        if (tab) {
          const hasNum = tab.number !== undefined && tab.number !== null && tab.number !== '';
          const rawLabel = (tab.label || '').trim();
          if (hasNum && rawLabel && rawLabel !== String(tab.number) && rawLabel !== `Tab ${tab.number}`) {
            tabTitle = `Tab ${tab.number} \u00B7 ${rawLabel}`;
          } else if (hasNum) {
            tabTitle = `Tab ${tab.number}`;
          } else if (rawLabel) {
            tabTitle = rawLabel.startsWith('Tab ') ? rawLabel : `Tab ${rawLabel}`;
          }
          if (tab.focused) {
            tabTitle += ' (active)';
          }
        }
        tabBox.appendChild(buildCollapseHeader(tabKey, tabTitle, tabActive, tabBlocked, tabPanes.length, { isTab: true }));

        const tabChildren = document.createElement('div');
        tabChildren.className = 'tab-children';
        for (const p of tabPanes) {
          tabChildren.appendChild(buildPaneButton(p, agentByPane.get(p.pane_id)));
        }
        tabBox.appendChild(tabChildren);
        wsChildren.appendChild(tabBox);
      }

      wsBox.appendChild(wsChildren);
      container.appendChild(wsBox);
    }
  }

  function renderPaneList(snap) {
    const container = document.getElementById('pane-list');
    if (!container) return;
    container.textContent = '';

    if (state.viewMode === 'muse') {
      container.hidden = true;
      return;
    }
    container.hidden = false;

    if (!snap) {
      const loading = document.createElement('p');
      loading.className = 'muted';
      loading.textContent = 'Loading panes...';
      container.appendChild(loading);
      return;
    }

    const workspaces = Array.isArray(snap.workspaces) ? snap.workspaces.slice() : [];
    const tabs = Array.isArray(snap.tabs) ? snap.tabs.slice() : [];
    const { allPanes, agentByPane } = getAllPanesFromSnapshot(snap);

    const filteredPanes = allPanes.filter((p) => p && p.pane_id && matchesPaneFilter(p, agentByPane.get(p.pane_id)));

    if (filteredPanes.length === 0) {
      const empty = document.createElement('p');
      empty.className = 'muted';
      empty.textContent = allPanes.length === 0 ? 'No panes reported by Herdr.' : 'No panes match current filter.';
      container.appendChild(empty);
      return;
    }

    workspaces.sort((a, b) => (a.number || 0) - (b.number || 0));
    tabs.sort((a, b) => (a.number || 0) - (b.number || 0));

    const workers = state.registryData && Array.isArray(state.registryData.workers) ? state.registryData.workers : null;
    const treeApi = typeof window !== 'undefined' ? window.RoostrTree : null;
    const tree = workers && treeApi && typeof treeApi.buildOrchTree === 'function'
      ? treeApi.buildOrchTree(snap, workers)
      : null;

    // Every pane the tree owns stays out of the workspace groups below, whether
    // it is shown or hidden by the current filter, so nothing is listed twice.
    const classifiedIds = new Set();
    if (tree) {
      for (const node of tree.orchestrators) {
        classifiedIds.add(node.paneId);
        for (const c of node.children) classifiedIds.add(c.paneId);
      }
    }

    let hasTree = false;
    if (tree && tree.orchestrators.length > 0) {
      const treeWrap = document.createElement('div');
      treeWrap.className = 'orch-tree';
      for (const node of tree.orchestrators) {
        const visibleChildren = node.children.filter((c) => matchesPaneFilter(c.pane, agentByPane.get(c.paneId)));
        const selfMatches = matchesPaneFilter(node.pane, agentByPane.get(node.paneId));
        if (!selfMatches && visibleChildren.length === 0) continue;
        treeWrap.appendChild(buildOrchHeader(node, visibleChildren));
        if (!state.collapsed[`orch:${node.id}`]) {
          const kids = document.createElement('div');
          kids.className = 'orch-children';
          for (const c of visibleChildren) kids.appendChild(buildPaneButton(c.pane, agentByPane.get(c.paneId)));
          treeWrap.appendChild(kids);
        }
        hasTree = true;
      }
      if (hasTree) container.appendChild(treeWrap);
    }

    if (state.registryLoaded && workers === null) {
      const note = document.createElement('p');
      note.className = 'muted orch-note';
      note.textContent = 'Registry offline: showing workspace groups instead of the orchestrator tree.';
      container.appendChild(note);
    }

    const restPanes = filteredPanes.filter((p) => !classifiedIds.has(p.pane_id));
    if (restPanes.length > 0) renderWorkspaceGroups(container, restPanes, agentByPane, workspaces, tabs);
  }

  function getNormalizedMuseAgents() {
    if (!state.museData) return [];
    const list = [];
    const seen = new Set();
    const pushAgent = (a) => {
      if (!a || !a.slug || seen.has(a.slug)) return;
      seen.add(a.slug);
      list.push(a);
    };
    if (state.museData.romanDesk) pushAgent(state.museData.romanDesk);
    if (Array.isArray(state.museData.agents)) {
      for (const a of state.museData.agents) pushAgent(a);
    }
    return list;
  }

  function renderMuseList() {
    const container = document.getElementById('muse-list');
    if (!container) return;
    container.textContent = '';

    if (state.viewMode === 'panes') {
      container.hidden = true;
      return;
    }
    container.hidden = false;

    const allMuse = getNormalizedMuseAgents();
    if (allMuse.length === 0) return;

    const filtered = allMuse.filter((a) => {
      const st = a.state || 'idle';
      return matchesFilter([a.name, a.overrideName, a.sourceName, a.slug, a.role, a.currentTask, a.nextTask], st);
    });

    if (filtered.length === 0 && state.viewMode !== 'muse') return;

    const groupKey = 'muse';
    const wsBox = document.createElement('div');
    wsBox.className = 'ws-group' + (state.collapsed[groupKey] ? ' collapsed' : '');

    let activeCount = 0;
    let blockedCount = 0;
    for (const a of filtered) {
      if (a.state === 'working') activeCount += 1;
      if (a.state === 'blocked') blockedCount += 1;
    }

    wsBox.appendChild(buildCollapseHeader(groupKey, 'Muse Agents (Roman & Desks)', activeCount, blockedCount, filtered.length));

    const children = document.createElement('div');
    children.className = 'ws-children';

    if (filtered.length === 0) {
      const empty = document.createElement('p');
      empty.className = 'muted';
      empty.textContent = 'No Muse agents match current filter.';
      children.appendChild(empty);
    } else {
      for (const a of filtered) {
        const btn = document.createElement('div');
        btn.setAttribute('role', 'button');
        btn.tabIndex = 0;
        const isSelected = state.selectedMuseSlug === a.slug;
        btn.className = 'pane-item' + (isSelected ? ' selected' : '');
        if (isSelected) btn.setAttribute('aria-current', 'true');
        btn.setAttribute('data-muse-slug', a.slug);

        const top = document.createElement('div');
        top.className = 'pane-row-top';

        const nameEl = document.createElement('span');
        nameEl.className = 'pane-name';
        const displayName = a.overrideName || a.name || a.slug;
        nameEl.textContent = `${a.emoji ? a.emoji + ' ' : ''}${displayName}`;

        const idEl = document.createElement('span');
        idEl.className = 'pane-id';
        idEl.textContent = a.slug;

        top.appendChild(nameEl);
        top.appendChild(idEl);
        btn.appendChild(top);

        const meta = document.createElement('div');
        meta.className = 'pane-meta';
        const st = a.state || 'idle';
        meta.appendChild(badge(st, `status-${st}`));
        if (a.isOrchestrator) meta.appendChild(badge('orch', 'focused'));
        if (a.model) meta.appendChild(badge(a.model, ''));
        btn.appendChild(meta);

        if (a.currentTask) {
          const taskEl = document.createElement('div');
          taskEl.className = 'pane-task';
          taskEl.textContent = a.currentTask;
          btn.appendChild(taskEl);
        }

        btn.addEventListener('click', () => selectMuseAgent(a.slug));
        btn.addEventListener('keydown', (evt) => {
          if (evt.target !== btn) return;
          if (evt.key === 'Enter' || evt.key === ' ') {
            evt.preventDefault();
            selectMuseAgent(a.slug);
          }
        });
        children.appendChild(btn);
      }
    }

    wsBox.appendChild(children);
    container.appendChild(wsBox);
  }

  function renderSidebar() {
    renderPaneList(state.snapshot);
    renderMuseList();
  }

  function findSelectedContext() {
    const snap = state.snapshot || {};
    const panes = Array.isArray(snap.panes) ? snap.panes : [];
    const agents = Array.isArray(snap.agents) ? snap.agents : [];
    const workspaces = Array.isArray(snap.workspaces) ? snap.workspaces : [];
    const tabs = Array.isArray(snap.tabs) ? snap.tabs : [];

    const pane = panes.find((p) => p && p.pane_id === state.selectedPaneId) || null;
    const agent = agents.find((a) => a && a.pane_id === state.selectedPaneId) || null;
    const wsId = (pane && pane.workspace_id) || (agent && agent.workspace_id) || null;
    const tabId = (pane && pane.tab_id) || (agent && agent.tab_id) || null;
    const ws = workspaces.find((w) => w && w.workspace_id === wsId) || null;
    const tab = tabs.find((t) => t && t.tab_id === tabId) || null;
    return { pane, agent, ws, tab };
  }

  function getSavedSessionsList() {
    return (state.sessionsData && Array.isArray(state.sessionsData.sessions)) ? state.sessionsData.sessions : [];
  }

  function populateSessionPicker(pane) {
    const sel = document.getElementById('start-agent-session');
    if (!sel) return;
    const prevVal = sel.value;
    sel.textContent = '';

    const defaultOpt = document.createElement('option');
    defaultOpt.value = '';
    defaultOpt.textContent = 'Fresh session (no resume)';
    sel.appendChild(defaultOpt);

    const sessions = getSavedSessionsList();
    if (sessions.length === 0) return;

    const paneCwd = pane && (pane.foreground_cwd || pane.cwd) || '';
    const sorted = sessions.slice().sort((a, b) => {
      const aMatch = paneCwd && a.cwd && paneCwd.startsWith(a.cwd) ? 1 : 0;
      const bMatch = paneCwd && b.cwd && paneCwd.startsWith(b.cwd) ? 1 : 0;
      return bMatch - aMatch;
    });

    for (const s of sorted) {
      const sid = s.sessionId || s.session || s.id;
      if (!sid) continue;
      const opt = document.createElement('option');
      opt.value = sid;
      const labelName = s.name || s.slug || s.kind || s.agent || 'session';
      const dir = shortCwd(s.cwd);
      opt.textContent = `${labelName} (${s.kind || s.agent || 'agent'})${dir ? ' @ ' + dir : ''} [${String(sid).slice(0, 12)}]`;
      sel.appendChild(opt);
    }

    if (prevVal && [...sel.options].some((o) => o.value === prevVal)) {
      sel.value = prevVal;
    }
    updateStartButtonLabel();
  }

  function updateStartButtonLabel() {
    const sel = document.getElementById('start-agent-session');
    const btn = document.getElementById('start-agent-btn');
    if (!sel || !btn) return;
    btn.textContent = sel.value ? 'Resume Saved Session' : 'Start Agent';
  }

  function updateRecoveryPanel(screenText) {
    const panel = document.getElementById('recovery-panel');
    const details = document.getElementById('recovery-details');
    const msgEl = document.getElementById('recovery-msg');
    const startForm = document.getElementById('start-agent-form');
    const nameInput = document.getElementById('start-agent-name');
    const closeBtn = document.getElementById('recovery-close-btn');
    if (!panel || !msgEl || !startForm || !closeBtn) return;

    if (!state.selectedPaneId) {
      panel.hidden = true;
      return;
    }

    const { pane, agent } = findSelectedContext();
    populateSessionPicker(pane);

    const restoreErr = pane && pane.restore_error;
    const missingSession = /Error:\s*Session not found/i.test(screenText || '');

    if (restoreErr) {
      msgEl.textContent = `Restore failed: ${restoreErr}`;
      startForm.hidden = true;
      closeBtn.hidden = false;
      panel.hidden = false;
      if (details) details.open = true;
      return;
    }

    if (missingSession || (!agent && pane) || state.forceRecoveryOpen) {
      if (missingSession) {
        msgEl.textContent = 'Dead session on screen (Session not found). Start or resume an agent in this pane:';
      } else if (!agent && pane) {
        msgEl.textContent = 'Shell pane has no active agent. Start, resume a saved session, or split:';
      } else {
        msgEl.textContent = 'Start a new session, resume a saved session, or split this pane:';
      }
      startForm.hidden = false;
      closeBtn.hidden = true;
      if (nameInput && document.activeElement !== nameInput && !nameInput.dataset.dirty) {
        nameInput.value = deriveAgentSlug(pane, agent);
      }
      panel.hidden = false;
      if (details) details.open = true;
      return;
    }

    panel.hidden = true;
  }

  function updateDetailHeader() {
    const titleEl = document.getElementById('detail-title');
    const metaEl = document.getElementById('detail-meta');
    const toolsEl = document.getElementById('detail-tools');
    if (!titleEl || !metaEl) return;

    if (state.selectedMuseSlug) {
      const agent = getNormalizedMuseAgents().find((a) => a.slug === state.selectedMuseSlug);
      if (toolsEl) toolsEl.hidden = true;
      if (!agent) {
        titleEl.textContent = state.selectedMuseSlug;
        metaEl.textContent = 'Muse agent';
        return;
      }
      const displayName = agent.overrideName || agent.name || agent.slug;
      titleEl.textContent = `${agent.emoji ? agent.emoji + ' ' : ''}${displayName} (${agent.slug})`;
      const parts = [agent.role || 'Muse agent', agent.state || 'idle'];
      if (agent.model) parts.push(agent.model);
      metaEl.textContent = parts.join(' | ');
      return;
    }

    if (!state.selectedPaneId) {
      titleEl.textContent = 'Select a pane';
      metaEl.textContent = '';
      if (toolsEl) toolsEl.hidden = true;
      return;
    }

    const { pane, agent, ws, tab } = findSelectedContext();
    const name = paneDisplayName(pane, agent);
    titleEl.textContent = `${name} (${state.selectedPaneId})`;

    const parts = [];
    const wsLabel = (ws && ws.label) || (pane && pane.workspace_id) || (agent && agent.workspace_id);
    const tabLabel = (tab && tab.label) || (pane && pane.tab_id) || (agent && agent.tab_id);
    if (wsLabel) parts.push(tabLabel ? `${wsLabel} / ${tabLabel}` : wsLabel);

    if (pane && pane.restore_error) {
      parts.push('restore error');
    } else if (agent) {
      parts.push(`${agent.agent || 'agent'} | ${agent.agent_status || 'unknown'}`);
    } else {
      parts.push('shell');
    }

    const dir = shortCwd(pane && (pane.foreground_cwd || pane.cwd));
    if (dir) parts.push(dir);
    metaEl.textContent = parts.join(' | ');
    if (toolsEl) toolsEl.hidden = false;
    updateRecoveryPanel(state.lastScreenText);
  }

  async function refreshPaneScreen() {
    const paneId = state.selectedPaneId;
    if (!paneId) return;
    try {
      const data = await apiFetch(`/agents/api/pane/${encodeURIComponent(paneId)}?lines=40`);
      if (state.selectedPaneId !== paneId) return;
      state.lastScreenText = data.text || '';
      const pre = document.getElementById('pane-screen');
      if (pre) {
        const atBottom = pre.scrollHeight - pre.clientHeight - pre.scrollTop < 32;
        pre.textContent = state.lastScreenText;
        if (atBottom) {
          pre.scrollTop = pre.scrollHeight;
        }
      }
      updateRecoveryPanel(state.lastScreenText);
    } catch {
      // Error banner already updated
    }
  }

  function selectPane(paneId) {
    state.selectedPaneId = paneId;
    state.selectedMuseSlug = null;
    state.lastScreenText = '';
    state.forceRecoveryOpen = false;

    const sessionBtn = document.getElementById('session-panel-toggle-btn');
    if (sessionBtn) sessionBtn.setAttribute('aria-pressed', 'false');

    const emptyEl = document.getElementById('detail-empty');
    const bodyEl = document.getElementById('detail-body');
    const museBody = document.getElementById('muse-detail-body');
    const renameForm = document.getElementById('rename-form');
    const startName = document.getElementById('start-agent-name');

    if (museBody) museBody.hidden = true;
    if (emptyEl) emptyEl.hidden = Boolean(paneId);
    if (bodyEl) bodyEl.hidden = !paneId;
    if (renameForm) renameForm.hidden = true;
    if (startName) delete startName.dataset.dirty;

    updateDetailHeader();
    renderSidebar();

    // A tap on a phone must show that something happened: bring the detail card
    // into view and put focus on its heading.
    if (paneId && window.matchMedia && window.matchMedia('(max-width: 920px)').matches) {
      const title = document.getElementById('detail-title');
      const card = title && (title.closest('.detail-card') || title);
      if (card) {
        if (typeof card.scrollIntoView === 'function') card.scrollIntoView({ block: 'start', behavior: 'smooth' });
        if (title) {
          title.setAttribute('tabindex', '-1');
          title.focus({ preventScroll: true });
        }
      }
    }

    if (state.paneTimer) {
      clearInterval(state.paneTimer);
      state.paneTimer = null;
    }
    if (paneId) {
      refreshPaneScreen();
      state.paneTimer = setInterval(refreshPaneScreen, PANE_POLL_MS);
    }
  }

  function renderMuseDetail(agent) {
    const header = document.getElementById('muse-detail-header');
    const overrideInput = document.getElementById('muse-override-input');
    const orchBtn = document.getElementById('muse-orch-toggle');
    const summaryCard = document.getElementById('muse-summary-card');
    const tasksList = document.getElementById('muse-tasks-list');
    const docsContainer = document.getElementById('muse-docs-container');

    if (header) {
      header.textContent = '';
      const top = document.createElement('div');
      top.className = 'muse-header-top';

      const title = document.createElement('strong');
      const displayName = agent.overrideName || agent.name || agent.slug;
      title.textContent = `${agent.emoji ? agent.emoji + ' ' : ''}${displayName} (@${agent.slug})`;

      const badges = document.createElement('div');
      badges.className = 'pane-meta';
      const st = agent.state || 'idle';
      badges.appendChild(badge(st, `status-${st}`));
      if (agent.isOrchestrator) badges.appendChild(badge('orchestrator', 'focused'));

      top.appendChild(title);
      top.appendChild(badges);
      header.appendChild(top);

      const meta = document.createElement('div');
      meta.className = 'muse-meta-grid';
      const items = [
        ['Model', agent.model || '-'],
        ['Session', agent.session || '-'],
        ['Last Activity', agent.lastActivityAst || '-'],
        ['Bank', agent.bank || '-'],
      ];
      for (const [k, v] of items) {
        const span = document.createElement('span');
        span.textContent = `${k}: ${v}`;
        meta.appendChild(span);
      }
      header.appendChild(meta);
    }

    if (overrideInput) {
      overrideInput.value = agent.overrideName || '';
    }
    if (orchBtn) {
      orchBtn.className = agent.isOrchestrator ? 'small approve' : 'small';
      orchBtn.textContent = agent.isOrchestrator ? 'Orchestrator' : 'Mark Orchestrator';
    }

    if (summaryCard) {
      summaryCard.textContent = '';
      const rows = [
        ['Current Task', agent.currentTask || 'None'],
        ['Next Task', agent.nextTask || 'None'],
        ['Blocker', agent.blocker || 'None'],
      ];
      for (const [label, val] of rows) {
        const div = document.createElement('div');
        div.className = 'muse-task-row';
        const strong = document.createElement('strong');
        strong.textContent = label + ':';
        const text = document.createElement('span');
        text.textContent = val;
        div.appendChild(strong);
        div.appendChild(text);
        summaryCard.appendChild(div);
      }
    }

    if (tasksList) {
      tasksList.textContent = '';
      const tasks = Array.isArray(agent.tasks) ? agent.tasks : [];
      if (tasks.length === 0) {
        const empty = document.createElement('span');
        empty.className = 'muted';
        empty.textContent = 'No tasks listed.';
        tasksList.appendChild(empty);
      } else {
        for (const t of tasks) {
          const row = document.createElement('div');
          row.className = 'muse-task-row';
          const text = document.createElement('span');
          text.textContent = typeof t === 'string' ? t : (t.title || t.text || t.id || JSON.stringify(t));
          const tStatus = (t && t.status) || 'pending';
          const cls = tStatus === 'done' ? 'status-done'
            : tStatus === 'blocked' ? 'status-blocked'
              : (tStatus === 'in-progress' || tStatus === 'working') ? 'status-working'
                : 'status-idle';
          row.appendChild(text);
          row.appendChild(badge(tStatus, cls));
          tasksList.appendChild(row);
        }
      }
    }

    if (docsContainer) {
      docsContainer.textContent = '';
      const docs = agent.docs || {};
      const docEntries = [
        ['SOUL.md', docs['SOUL.md'] || docs.soul || ''],
        ['AGENT.md', docs['AGENT.md'] || docs.agent || ''],
        ['STATE.md', docs['STATE.md'] || docs.state || ''],
      ];
      let anyDoc = false;
      for (const [fname, content] of docEntries) {
        if (!content) continue;
        anyDoc = true;
        const det = document.createElement('details');
        det.className = 'muse-doc-item';
        const sum = document.createElement('summary');
        sum.textContent = fname;
        const pre = document.createElement('pre');
        pre.className = 'muse-doc-pre';
        pre.textContent = content;
        det.appendChild(sum);
        det.appendChild(pre);
        docsContainer.appendChild(det);
      }
      if (!anyDoc) {
        const empty = document.createElement('span');
        empty.className = 'muted';
        empty.textContent = 'No agent docs available.';
        docsContainer.appendChild(empty);
      }
    }
  }

  function renderMuseInboxStatus(text) {
    const list = document.getElementById('muse-inbox-list');
    if (!list) return;
    list.textContent = '';
    const msg = document.createElement('span');
    msg.className = 'muted';
    msg.textContent = text;
    list.appendChild(msg);
  }

  function renderMuseInboxMessages(messages) {
    const list = document.getElementById('muse-inbox-list');
    if (!list) return;
    list.textContent = '';

    if (!Array.isArray(messages) || messages.length === 0) {
      renderMuseInboxStatus('No recent PioRelay messages.');
      return;
    }

    for (const m of messages) {
      const item = document.createElement('div');
      item.className = 'muse-inbox-item';

      const head = document.createElement('div');
      head.className = 'muse-inbox-head';

      const badges = document.createElement('div');
      badges.className = 'muse-inbox-badges';
      const fromAgent = m.from_agent || m.from || '?';
      const toAgent = m.to_agent || m.to || '?';
      badges.appendChild(badge(`${fromAgent} -> ${toAgent}`, 'status-idle'));
      if (m.project) {
        badges.appendChild(badge(m.project, 'focused'));
      }

      const ts = document.createElement('span');
      ts.className = 'muted';
      ts.textContent = m.created_at || m.timestamp || m.ts || '';

      head.appendChild(badges);
      head.appendChild(ts);
      item.appendChild(head);

      const subj = document.createElement('div');
      subj.className = 'muse-inbox-subject';
      const strong = document.createElement('strong');
      strong.textContent = m.subject || '(no subject)';
      subj.appendChild(strong);
      item.appendChild(subj);

      const bodyText = m.body || m.message || m.text || '';
      if (bodyText) {
        const bodyEl = document.createElement('div');
        bodyEl.className = 'muse-inbox-body';
        bodyEl.textContent = bodyText;
        item.appendChild(bodyEl);
      }

      const actions = document.createElement('div');
      actions.className = 'muse-inbox-actions';
      const replyBtn = document.createElement('button');
      replyBtn.type = 'button';
      replyBtn.className = 'small';
      replyBtn.textContent = 'Reply in Form';
      replyBtn.addEventListener('click', () => {
        const subjInput = document.getElementById('muse-msg-subject');
        const projInput = document.getElementById('muse-msg-project');
        const bodyInput = document.getElementById('muse-msg-body');
        const msgDetails = document.getElementById('muse-message-details');
        if (msgDetails) msgDetails.open = true;
        if (subjInput) {
          const rawSubj = (m.subject || '').trim();
          subjInput.value = /^re:/i.test(rawSubj) ? rawSubj : `Re: ${rawSubj}`;
        }
        if (projInput) {
          projInput.value = m.project || 'muse';
        }
        if (bodyInput) {
          bodyInput.focus();
          bodyInput.scrollIntoView({ behavior: 'smooth', block: 'nearest' });
        }
      });
      actions.appendChild(replyBtn);
      item.appendChild(actions);

      list.appendChild(item);
    }
  }

  async function loadMuseInbox(slug) {
    if (!slug) return;
    const refreshBtn = document.getElementById('muse-inbox-refresh-btn');
    const statusEl = document.getElementById('muse-inbox-status');
    if (refreshBtn) refreshBtn.disabled = true;
    if (statusEl) statusEl.textContent = 'Loading...';

    try {
      const res = await fetch(`/agents/api/muse/messages?agent=${encodeURIComponent(slug)}&limit=20`, {
        credentials: 'same-origin',
      });
      if (res.status === 401) {
        window.location.assign(
          '/agents/auth/login?next=' + encodeURIComponent(window.location.pathname + (window.location.search || ''))
        );
        return;
      }
      if (state.selectedMuseSlug !== slug) return;
      if (res.status === 502) {
        renderMuseInboxStatus('PioRelay inbox unavailable (502).');
        if (statusEl) statusEl.textContent = 'Relay unavailable';
        return;
      }
      if (!res.ok) {
        renderMuseInboxStatus(`Could not load inbox (${res.status}).`);
        if (statusEl) statusEl.textContent = '';
        return;
      }
      const data = await res.json();
      if (state.selectedMuseSlug !== slug) return;
      const messages = Array.isArray(data) ? data : (Array.isArray(data && data.messages) ? data.messages : []);
      renderMuseInboxMessages(messages);
      if (statusEl) statusEl.textContent = `${messages.length} message${messages.length === 1 ? '' : 's'}`;
    } catch {
      if (state.selectedMuseSlug === slug) {
        renderMuseInboxStatus('PioRelay inbox unavailable.');
        if (statusEl) statusEl.textContent = '';
      }
    } finally {
      if (refreshBtn) refreshBtn.disabled = false;
    }
  }

  function selectMuseAgent(slug) {
    state.selectedMuseSlug = slug;
    state.selectedPaneId = null;
    if (state.paneTimer) {
      clearInterval(state.paneTimer);
      state.paneTimer = null;
    }

    const emptyEl = document.getElementById('detail-empty');
    const bodyEl = document.getElementById('detail-body');
    const museBody = document.getElementById('muse-detail-body');
    const renameForm = document.getElementById('rename-form');

    if (renameForm) renameForm.hidden = true;
    if (bodyEl) bodyEl.hidden = true;

    const agent = getNormalizedMuseAgents().find((a) => a.slug === slug);
    if (!agent) {
      if (museBody) museBody.hidden = true;
      if (emptyEl) emptyEl.hidden = false;
    } else {
      if (emptyEl) emptyEl.hidden = true;
      if (museBody) museBody.hidden = false;
      renderMuseDetail(agent);
      loadMuseInbox(slug);
    }

    updateDetailHeader();
    renderSidebar();
  }

  function populateRestoreWorkspaceSelect() {
    const select = document.getElementById('restore-workspace-select');
    if (!select) return;
    const prev = select.value || 'all';
    const seen = new Map();

    const data = state.sessionsData;
    const backups = data && Array.isArray(data.backups) ? data.backups : [];
    for (const b of backups) {
      const wsId = b && (b.workspaceId || b.label);
      if (!wsId || wsId === 'all') continue;
      const label = b.label && b.workspaceId && b.label !== b.workspaceId
        ? `${b.label} (${b.workspaceId})`
        : String(wsId);
      if (!seen.has(String(wsId))) seen.set(String(wsId), label);
    }

    for (const s of getSavedSessionsList()) {
      const wsId = s && (s.workspaceId || s.workspace);
      if (!wsId || wsId === 'all') continue;
      if (!seen.has(String(wsId))) {
        const label = s.workspaceLabel && s.workspaceLabel !== wsId
          ? `${s.workspaceLabel} (${wsId})`
          : String(wsId);
        seen.set(String(wsId), label);
      }
    }

    select.textContent = '';
    const allOpt = document.createElement('option');
    allOpt.value = 'all';
    allOpt.textContent = 'All workspaces (all)';
    select.appendChild(allOpt);

    for (const [wsId, label] of seen.entries()) {
      const opt = document.createElement('option');
      opt.value = wsId;
      opt.textContent = label;
      select.appendChild(opt);
    }

    if ([...select.options].some((o) => o.value === prev)) {
      select.value = prev;
    }
  }

  async function captureBackupNow() {
    const btn = document.getElementById('capture-backup-btn');
    const statusEl = document.getElementById('orchestration-status');
    if (btn) btn.disabled = true;
    if (statusEl) statusEl.textContent = 'Capturing backup...';
    try {
      await apiFetch('/agents/api/backups/capture', {
        method: 'POST',
        body: '{}',
      });
      await refreshSessions();
      refreshAuditIfOpen();
      if (statusEl) statusEl.textContent = `Backup captured at ${new Date().toLocaleTimeString()}`;
    } catch {
      if (statusEl) statusEl.textContent = 'Backup capture failed.';
    } finally {
      if (btn) btn.disabled = false;
    }
  }

  async function restoreWorkspace(workspace, mode, triggerBtn) {
    const targetWs = (workspace || '').trim() || 'all';
    const targetMode = mode === 'backup' ? 'backup' : 'sessions';
    const statusEl = document.getElementById('orchestration-status');
    if (triggerBtn) triggerBtn.disabled = true;
    if (statusEl) statusEl.textContent = `Restoring ${targetWs} (${targetMode})...`;
    try {
      await apiFetch('/agents/api/sessions/restore', {
        method: 'POST',
        body: JSON.stringify({ workspace: targetWs, mode: targetMode }),
      });
      await refreshState();
      await refreshSessions();
      refreshAuditIfOpen();
      if (statusEl) statusEl.textContent = `Restored ${targetWs} (${targetMode}) at ${new Date().toLocaleTimeString()}`;
    } catch {
      if (statusEl) statusEl.textContent = `Restore failed for ${targetWs}.`;
    } finally {
      if (triggerBtn) triggerBtn.disabled = false;
    }
  }

  function renderOrchestrationDrawer() {
    populateRestoreWorkspaceSelect();
    const details = document.getElementById('orchestration-details');
    const content = document.getElementById('orchestration-content');
    if (!details || !details.open || !content) return;
    content.textContent = '';

    const data = state.sessionsData;
    if (!data) {
      const msg = document.createElement('span');
      msg.className = 'muted';
      msg.textContent = 'Session recovery & orchestration endpoint unavailable.';
      content.appendChild(msg);
      return;
    }

    // 1. Saved Sessions
    const sessTitle = document.createElement('div');
    sessTitle.className = 'orch-section-title';
    sessTitle.textContent = 'Saved Sessions (~/.roostr/sessions.json)';
    content.appendChild(sessTitle);

    const sessions = getSavedSessionsList();
    if (sessions.length === 0) {
      const none = document.createElement('span');
      none.className = 'muted';
      none.textContent = 'No saved sessions found.';
      content.appendChild(none);
    } else {
      for (const s of sessions) {
        const sid = s.sessionId || s.session || s.id || '';
        const row = document.createElement('div');
        row.className = 'orch-row';
        const info = document.createElement('div');
        info.className = 'orch-row-info';
        const label = s.name || s.slug || s.kind || s.agent || 'session';
        const parts = [label, s.kind || s.agent, s.model, shortCwd(s.cwd), sid ? sid.slice(0, 14) : ''].filter(Boolean);
        const textSpan = document.createElement('span');
        textSpan.textContent = parts.join(' | ');
        info.appendChild(textSpan);

        const tabVal = s.tab && s.tabId && s.tab !== s.tabId
          ? `${s.tab} (${s.tabId})`
          : (s.tab || s.tabId || '');
        if (tabVal) {
          info.appendChild(badge(`tab: ${tabVal}`, 'tab-count-badge'));
        }

        const actions = document.createElement('div');
        actions.className = 'orch-row-actions';

        const loadBtn = document.createElement('button');
        loadBtn.type = 'button';
        loadBtn.className = 'small';
        loadBtn.textContent = 'Load into Start Form';
        loadBtn.addEventListener('click', () => {
          loadSessionIntoForm(s);
        });

        const resumeBtn = document.createElement('button');
        resumeBtn.type = 'button';
        resumeBtn.className = 'small primary';
        resumeBtn.textContent = 'Resume in Selected Pane';
        resumeBtn.addEventListener('click', () => {
          resumeSessionInSelectedPane(s);
        });

        actions.appendChild(loadBtn);
        actions.appendChild(resumeBtn);
        row.appendChild(info);
        row.appendChild(actions);
        content.appendChild(row);
      }
    }

    // 2. Workspace Backups
    const bkpTitle = document.createElement('div');
    bkpTitle.className = 'orch-section-title';
    bkpTitle.textContent = 'Workspace Backups (~/.roostr/backups/)';
    content.appendChild(bkpTitle);

    const backupsList = document.createElement('div');
    backupsList.id = 'backups-list';
    backupsList.className = 'orch-list';
    const backups = Array.isArray(data.backups) ? data.backups : [];
    if (backups.length === 0) {
      const none = document.createElement('span');
      none.className = 'muted';
      none.textContent = 'No workspace backups found.';
      backupsList.appendChild(none);
    } else {
      for (const b of backups) {
        const row = document.createElement('div');
        row.className = 'orch-row';
        const info = document.createElement('div');
        const label = b.label || b.workspaceId || 'workspace';
        const ver = b.version !== undefined ? `v${b.version}` : '';
        const count = b.paneCount !== undefined ? `${b.paneCount} panes` : '';
        info.textContent = [label, ver, count, b.capturedAt || ''].filter(Boolean).join(' | ');

        const actions = document.createElement('div');
        actions.className = 'orch-row-actions';
        const restoreBtn = document.createElement('button');
        restoreBtn.type = 'button';
        restoreBtn.className = 'small';
        restoreBtn.textContent = 'Restore Backup';
        restoreBtn.addEventListener('click', () => {
          restoreWorkspace(b.workspaceId || b.label, 'backup', restoreBtn);
        });
        actions.appendChild(restoreBtn);

        row.appendChild(info);
        row.appendChild(actions);
        backupsList.appendChild(row);
      }
    }
    content.appendChild(backupsList);

    // 3. Orchestration Tasks
    const orchTitle = document.createElement('div');
    orchTitle.className = 'orch-section-title';
    orchTitle.textContent = 'Orchestration Tasks (tasks.json)';
    content.appendChild(orchTitle);

    const orch = data.orchestration || {};
    const tasks = Array.isArray(orch.tasks) ? orch.tasks
      : (orch.tasks && Array.isArray(orch.tasks.tasks)) ? orch.tasks.tasks
        : [];
    if (tasks.length === 0) {
      const none = document.createElement('span');
      none.className = 'muted';
      none.textContent = 'No orchestration tasks found.';
      content.appendChild(none);
    } else {
      for (const t of tasks) {
        const row = document.createElement('div');
        row.className = 'orch-row';
        const left = document.createElement('div');
        left.textContent = `${t.id}: ${t.title || ''} (${[t.tool, t.model, t.effort].filter(Boolean).join(', ')})`;

        const right = document.createElement('div');
        right.className = 'orch-row-actions';
        const st = t.status || 'pending';
        const cls = st === 'done' ? 'status-done'
          : st === 'blocked' ? 'status-blocked'
            : (st === 'working' || st === 'in_progress') ? 'status-working'
              : 'status-idle';
        right.appendChild(badge(st, cls));
        if (t.report) {
          const rep = document.createElement('span');
          rep.className = 'muted';
          rep.textContent = t.report;
          right.appendChild(rep);
        }

        row.appendChild(left);
        row.appendChild(right);
        content.appendChild(row);
      }
    }
  }

  function applySessionFieldsToForm(s) {
    const nameInput = document.getElementById('start-agent-name');
    const kindSelect = document.getElementById('start-agent-kind');
    const modelInput = document.getElementById('start-agent-model');
    const effortSelect = document.getElementById('start-agent-effort');
    const sessionSelect = document.getElementById('start-agent-session');

    const sid = s.sessionId || s.session || s.id || '';
    if (nameInput && (s.name || s.slug)) {
      nameInput.value = s.name || s.slug;
      nameInput.dataset.dirty = '1';
    }
    if (kindSelect && (s.kind || s.agent)) {
      const k = s.kind || s.agent;
      if ([...kindSelect.options].some((o) => o.value === k)) kindSelect.value = k;
    }
    if (modelInput && s.model) modelInput.value = s.model;
    if (effortSelect && s.effort) {
      if ([...effortSelect.options].some((o) => o.value === s.effort)) effortSelect.value = s.effort;
    }
    if (sessionSelect && sid) {
      if ([...sessionSelect.options].some((o) => o.value === sid)) {
        sessionSelect.value = sid;
      }
    }
    updateStartButtonLabel();
  }

  function loadSessionIntoForm(s) {
    if (!state.selectedPaneId) {
      showError('Select a Herdr pane first to load a saved session into its start form.', 'warn');
      return;
    }
    state.forceRecoveryOpen = true;
    const sessionBtn = document.getElementById('session-panel-toggle-btn');
    if (sessionBtn) sessionBtn.setAttribute('aria-pressed', 'true');
    updateRecoveryPanel(state.lastScreenText);
    applySessionFieldsToForm(s);
    const panel = document.getElementById('recovery-panel');
    if (panel) panel.scrollIntoView({ behavior: 'smooth', block: 'nearest' });
  }

  async function resumeSessionInSelectedPane(s) {
    const paneId = state.selectedPaneId;
    if (!paneId) {
      showError('Select a Herdr pane first to resume a session.', 'warn');
      return;
    }
    const sid = s.sessionId || s.session || s.id;
    const name = s.name || s.slug || deriveAgentSlug(findSelectedContext().pane, null);
    const kind = s.kind || s.agent || 'opencode';
    const payload = { name, kind };
    if (s.model) payload.model = s.model;
    if (s.effort) payload.effort = s.effort;
    if (sid) payload.session = sid;

    try {
      await apiFetch(`/agents/api/pane/${encodeURIComponent(paneId)}/start`, {
        method: 'POST',
        body: JSON.stringify(payload),
      });
      await refreshState();
      setTimeout(refreshPaneScreen, 300);
      refreshAuditIfOpen();
    } catch {
      // Error banner handled
    }
  }

  async function refreshSessions() {
    const data = await optionalGet('/agents/api/sessions');
    if (!data) return;
    state.sessionsData = data;
    if (state.selectedPaneId) {
      const { pane } = findSelectedContext();
      populateSessionPicker(pane);
    }
    renderOrchestrationDrawer();
  }

  function formatAge(iso) {
    if (!iso) return 'n/a';
    const ts = Date.parse(iso);
    if (!Number.isFinite(ts)) return 'n/a';
    const diffSec = Math.max(0, Math.round((Date.now() - ts) / 1000));
    if (diffSec < 60) return `${diffSec}s`;
    if (diffSec < 3600) return `${Math.floor(diffSec / 60)}m`;
    if (diffSec < 86400) return `${Math.floor(diffSec / 3600)}h`;
    return `${Math.floor(diffSec / 86400)}d`;
  }

  function formatRamMb(rssKb) {
    if (!Number.isFinite(rssKb) || rssKb < 0) return '-';
    return (rssKb / 1024).toFixed(1);
  }

  function formatMemKb(kb) {
    if (!Number.isFinite(kb)) return '-';
    const mb = kb / 1024;
    if (mb >= 1024) return `${(mb / 1024).toFixed(1)} GB`;
    return `${Math.round(mb)} MB`;
  }

  function renderHostMemSummary(hostMem) {
    const el = document.getElementById('host-mem-summary');
    if (!el) return;
    if (!hostMem) {
      el.textContent = 'Host RAM unavailable';
      return;
    }
    const host = hostMem.host ? `${hostMem.host}: ` : '';
    el.textContent = `${host}PhysMem free ${formatMemKb(hostMem.physFreeKb)} | Swap used ${formatMemKb(hostMem.swapUsedKb)} / ${formatMemKb(hostMem.swapTotalKb)}`;
  }

  function buildWorkerAction(label, cls, onClick) {
    const btn = document.createElement('button');
    btn.type = 'button';
    btn.className = `small ${cls || ''}`.trim();
    btn.textContent = label;
    btn.addEventListener('click', onClick);
    return btn;
  }

  async function showWorkerLog(id) {
    const preview = document.getElementById('worker-log-preview');
    if (preview) preview.textContent = `Loading log for ${id}...`;
    try {
      const data = await apiFetch(`/agents/api/registry/${encodeURIComponent(id)}/log?lines=40`);
      if (preview) preview.textContent = (data && data.text) ? data.text : `(no log output for ${id})`;
    } catch {
      if (preview) preview.textContent = `Failed to load log for ${id}.`;
    }
  }

  async function reapWorkerRow(worker) {
    if (!worker || !Number.isFinite(worker.pid) || !worker.command) {
      showError('This worker has no PID/command to reap.', 'warn');
      return;
    }
    if (!window.confirm(`Reap ${worker.id} (pid ${worker.pid})?`)) return;
    try {
      await apiFetch(`/agents/api/registry/${encodeURIComponent(worker.id)}/reap`, {
        method: 'POST',
        body: JSON.stringify({ pid: worker.pid, command: worker.command }),
      });
      await refreshRegistry();
      refreshAuditIfOpen();
    } catch {
      // Error banner handled by apiFetch.
    }
  }

  function renderRegistry() {
    const content = document.getElementById('registry-content');
    const statusEl = document.getElementById('registry-status');
    if (!content) return;
    content.textContent = '';

    const data = state.registryData;
    if (!data) {
      renderHostMemSummary(null);
      if (statusEl) statusEl.textContent = 'Registry unavailable (herdr stopped is fine, Roostr state is not).';
      const msg = document.createElement('span');
      msg.className = 'muted';
      msg.textContent = 'Standalone registry endpoint unavailable.';
      content.appendChild(msg);
      return;
    }

    renderHostMemSummary(data.hostMem);

    const workers = Array.isArray(data.workers) ? data.workers.slice() : [];
    if (state.sortByRam) {
      workers.sort((a, b) => {
        const av = Number.isFinite(a && a.rssKb) ? a.rssKb : -1;
        const bv = Number.isFinite(b && b.rssKb) ? b.rssKb : -1;
        return bv - av;
      });
    }

    if (statusEl) {
      statusEl.textContent = `${workers.length} worker${workers.length === 1 ? '' : 's'} at ${new Date().toLocaleTimeString()}`;
    }

    if (workers.length === 0) {
      const empty = document.createElement('span');
      empty.className = 'muted';
      empty.textContent = 'No standalone workers registered.';
      content.appendChild(empty);
      return;
    }

    const wrap = document.createElement('div');
    wrap.className = 'monitor-table-wrap';
    const table = document.createElement('table');
    table.className = 'monitor-table';

    const thead = document.createElement('thead');
    const headRow = document.createElement('tr');
    for (const heading of ['ID', 'Owner', 'Host', 'Mode', 'State', 'Heartbeat', 'Session', 'RAM (MB)', 'Actions']) {
      const th = document.createElement('th');
      th.textContent = heading;
      headRow.appendChild(th);
    }
    thead.appendChild(headRow);
    table.appendChild(thead);

    const tbody = document.createElement('tbody');
    for (const w of workers) {
      const row = document.createElement('tr');
      const values = [
        w.id || '',
        w.owner || '-',
        w.host || '-',
        w.mode || '-',
        w.state || '-',
        formatAge(w.lastHeartbeat || w.updatedAt),
        w.session ? String(w.session).slice(0, 18) : '-',
        formatRamMb(w.rssKb),
      ];
      for (const value of values) {
        const td = document.createElement('td');
        td.textContent = value;
        row.appendChild(td);
      }
      const actionsTd = document.createElement('td');
      const actions = document.createElement('div');
      actions.className = 'monitor-actions';
      actions.appendChild(buildWorkerAction('Log Tail', '', () => { showWorkerLog(w.id); }));
      actions.appendChild(buildWorkerAction('Reap', 'danger', () => { reapWorkerRow(w); }));
      actionsTd.appendChild(actions);
      row.appendChild(actionsTd);
      tbody.appendChild(row);
    }
    table.appendChild(tbody);
    wrap.appendChild(table);
    content.appendChild(wrap);
  }

  async function refreshRegistry() {
    const data = await optionalGet('/agents/api/registry');
    state.registryData = data || null;
    state.registryLoaded = true;
    renderRegistry();
    renderSidebar();
  }

  // ---- + Spawn Headless Worker drawer -----------------------------------
  const SPAWN_FALLBACK = {
    tools: ['opencode', 'claude', 'kilo', 'agy'],
    efforts: ['low', 'medium', 'high', 'xhigh'],
    hosts: ['ovh', 'mac'],
    modelsByTool: {},
    t3Providers: [],
  };
  const SPAWN_KINDS = ['feature', 'docs', 'review', 'tests', 'tooling', 'complex'];
  const T3_EFFORT_OPTIONS = { claudeAgent: 'effort', codex: 'reasoningEffort' };
  const spawnUi = { open: false, rec: null, overrides: {}, timer: null, reason: null, t3Providers: [] };

  function ensureSpawnStyles() {
    if (document.getElementById('spawn-worker-styles')) return;
    const style = document.createElement('style');
    style.id = 'spawn-worker-styles';
    style.textContent = [
      '#spawn-dialog{min-width:min(420px,92vw)}',
      '#spawn-dialog .spawn-badge{margin:0 0 10px;padding:6px 8px;border-radius:6px;background:rgba(80,200,120,.12);color:inherit;font-size:.85rem}',
      '#spawn-dialog .spawn-reason{display:block;margin-top:8px}',
      '#spawn-dialog .spawn-actions{display:flex;gap:8px;justify-content:flex-end;margin-top:14px}',
      '#spawn-dialog .spawn-status{margin-top:8px;font-size:.85rem}',
      '.spawn-form-row{display:flex;gap:8px;flex-wrap:wrap}',
      '.spawn-form-row label{display:flex;flex-direction:column;gap:3px;flex:1 1 110px;font-size:.8rem}',
    ].join('\n');
    document.head.appendChild(style);
  }

  function spawnControl(labelText, tag, id) {
    const wrap = document.createElement('label');
    wrap.textContent = labelText;
    const control = document.createElement(tag);
    control.id = id;
    wrap.appendChild(control);
    return { wrap, control };
  }

  function ensureSpawnUi() {
    const toolbar = document.querySelector('#registry-details .orch-toolbar');
    if (!toolbar || document.getElementById('spawn-worker-btn')) return;
    const btn = document.createElement('button');
    btn.id = 'spawn-worker-btn';
    btn.type = 'button';
    btn.className = 'small';
    btn.textContent = '+ Spawn Headless Worker';
    btn.addEventListener('click', openSpawnDialog);
    toolbar.appendChild(btn);
  }

  function buildSpawnDialog() {
    const existing = document.getElementById('spawn-dialog');
    if (existing) return existing;
    const dialog = document.createElement('dialog');
    dialog.id = 'spawn-dialog';
    const heading = document.createElement('h3');
    heading.textContent = '+ Spawn Headless Worker';
    dialog.appendChild(heading);

    const badge = document.createElement('div');
    badge.id = 'spawn-recommendation';
    badge.className = 'spawn-badge';
    badge.textContent = 'recommendation: type a task';
    dialog.appendChild(badge);

    const row1 = document.createElement('div');
    row1.className = 'spawn-form-row';
    const task = spawnControl('Task', 'textarea', 'spawn-task');
    task.control.rows = 2;
    task.control.placeholder = 'What should the worker do?';
    row1.appendChild(task.wrap);
    dialog.appendChild(row1);

    const row2 = document.createElement('div');
    row2.className = 'spawn-form-row';
    const kind = spawnControl('Kind', 'select', 'spawn-kind');
    for (const k of SPAWN_KINDS) {
      const opt = document.createElement('option');
      opt.value = k;
      opt.textContent = k;
      kind.control.appendChild(opt);
    }
    const tool = spawnControl('Tool', 'select', 'spawn-tool');
    const effort = spawnControl('Effort', 'select', 'spawn-effort');
    row2.appendChild(kind.wrap);
    row2.appendChild(tool.wrap);
    row2.appendChild(effort.wrap);
    dialog.appendChild(row2);

    const row3 = document.createElement('div');
    row3.className = 'spawn-form-row';
    const provider = spawnControl('Provider', 'select', 'spawn-provider');
    provider.wrap.id = 'spawn-provider-wrap';
    provider.wrap.hidden = true;
    const model = spawnControl('Model', 'input', 'spawn-model');
    model.control.type = 'text';
    model.control.setAttribute('list', 'spawn-model-list');
    const list = document.createElement('datalist');
    list.id = 'spawn-model-list';
    model.wrap.appendChild(list);
    const host = spawnControl('Host', 'select', 'spawn-host');
    row3.appendChild(provider.wrap);
    row3.appendChild(model.wrap);
    row3.appendChild(host.wrap);
    dialog.appendChild(row3);

    const reasonLabel = document.createElement('label');
    reasonLabel.className = 'spawn-reason';
    reasonLabel.id = 'spawn-reason-wrap';
    reasonLabel.hidden = true;
    reasonLabel.textContent = 'Mac reason (required)';
    const reason = document.createElement('input');
    reason.id = 'spawn-reason';
    reason.type = 'text';
    reasonLabel.appendChild(reason);
    dialog.appendChild(reasonLabel);

    const status = document.createElement('div');
    status.id = 'spawn-status';
    status.className = 'spawn-status';
    status.setAttribute('role', 'status');
    dialog.appendChild(status);

    const actions = document.createElement('div');
    actions.className = 'spawn-actions';
    const cancel = document.createElement('button');
    cancel.type = 'button';
    cancel.id = 'spawn-cancel';
    cancel.textContent = 'Cancel';
    const launch = document.createElement('button');
    launch.type = 'button';
    launch.id = 'spawn-launch';
    launch.textContent = 'Spawn Headless';
    actions.appendChild(cancel);
    actions.appendChild(launch);
    dialog.appendChild(actions);

    document.body.appendChild(dialog);
    return dialog;
  }

  function spawnFillOptions(control, values, selected) {
    control.textContent = '';
    for (const value of values) {
      const opt = document.createElement('option');
      opt.value = value;
      opt.textContent = value;
      control.appendChild(opt);
    }
    if (selected && values.includes(selected)) control.value = selected;
  }

  function spawnT3ProviderEntry(name) {
    return (spawnUi.t3Providers || []).find((entry) => entry && entry.provider === name) || null;
  }

  // Map effort onto the provider's option id; antigravity keeps it in the slug
  // and an unknown provider gets no option.
  function spawnT3Options(provider, effort, modelSlug) {
    const id = T3_EFFORT_OPTIONS[provider];
    if (!id || !effort) return [];
    const entry = spawnT3ProviderEntry(provider);
    const model = entry && (entry.models || []).find((m) => m && m.slug === modelSlug);
    const descriptor = model && (model.options || []).find((o) => o && o.id === id);
    const values = descriptor && Array.isArray(descriptor.values) ? descriptor.values : [];
    const value = values.length ? (values.includes(effort) ? effort : values[0]) : effort;
    return value ? [`${id}=${value}`] : [];
  }

  // Filter the model menu to the selected t3 provider, or fall back to the
  // configured models for a direct tool.
  function spawnFillModels() {
    const tool = document.getElementById('spawn-tool');
    const provider = document.getElementById('spawn-provider');
    const model = document.getElementById('spawn-model');
    const list = document.getElementById('spawn-model-list');
    if (!list) return;
    list.textContent = '';
    const isT3 = Boolean(tool && tool.value === 't3');
    let models = [];
    if (isT3) {
      const entry = spawnT3ProviderEntry(provider ? provider.value : '');
      models = entry ? entry.models : [];
    } else {
      const byTool = (spawnUi.rec && spawnUi.rec.choices && spawnUi.rec.choices.modelsByTool) || {};
      models = byTool[tool ? tool.value : ''] || [];
    }
    for (const m of models) {
      const value = typeof m === 'string' ? m : (m && m.slug) || '';
      if (!value) continue;
      const opt = document.createElement('option');
      opt.value = value;
      list.appendChild(opt);
    }
    if (isT3 && model) {
      const slugs = models.map((m) => (typeof m === 'string' ? m : (m && m.slug) || '')).filter(Boolean);
      if (!slugs.includes(model.value.trim())) model.value = slugs[0] || '';
    }
  }

  // The provider row exists only for t3, inserted between Tool and Model.
  function updateSpawnT3Visibility() {
    const tool = document.getElementById('spawn-tool');
    const wrap = document.getElementById('spawn-provider-wrap');
    const provider = document.getElementById('spawn-provider');
    if (!wrap || !provider) return;
    const isT3 = Boolean(tool && tool.value === 't3');
    wrap.hidden = !isT3;
    if (!isT3) {
      if (provider) provider.textContent = '';
      spawnFillModels();
      return;
    }
    const providers = (spawnUi.t3Providers || []).map((entry) => entry.provider);
    spawnFillOptions(provider, providers, spawnUi.overrides.provider ? provider.value : (spawnUi.rec && spawnUi.rec.recommended && spawnUi.rec.recommended.t3Provider));
    if (!provider.value && providers.length) provider.value = providers[0];
    spawnFillModels();
  }

  function pinnedModelForKind(kind) {
    const cfg = state.modelsData && state.modelsData.config;
    const entry = cfg && cfg.kinds && cfg.kinds[kind];
    return entry && entry.model ? entry.model : null;
  }

  function spawnApplyRecommendation(rec) {
    spawnUi.rec = rec;
    const badge = document.getElementById('spawn-recommendation');
    const recommended = (rec && rec.recommended) || {};
    const choices = (rec && rec.choices) || SPAWN_FALLBACK;
    spawnUi.t3Providers = Array.isArray(choices.t3Providers) ? choices.t3Providers : (SPAWN_FALLBACK.t3Providers || []);
    if (badge) {
      const pass = recommended.passRate === null || recommended.passRate === undefined ? '?' : recommended.passRate;
      const cost = recommended.avgCostUsd === null || recommended.avgCostUsd === undefined ? '?' : recommended.avgCostUsd;
      const kindEl = document.getElementById('spawn-kind');
      const pinned = Boolean(recommended.model && kindEl && pinnedModelForKind(kindEl.value) === recommended.model);
      badge.textContent = recommended.tool
        ? `${pinned ? '[pinned] ' : ''}Recommended: ${recommended.tool} / ${recommended.model || '?'} / ${recommended.effort || '?'} [${pass}% 1st-try pass, $${cost}/pass]`
        : 'recommendation: type a task';
    }

    const tool = document.getElementById('spawn-tool');
    const effort = document.getElementById('spawn-effort');
    const host = document.getElementById('spawn-host');
    const model = document.getElementById('spawn-model');
    if (tool) spawnFillOptions(tool, choices.tools || SPAWN_FALLBACK.tools, spawnUi.overrides.tool ? tool.value : recommended.tool);
    if (effort) spawnFillOptions(effort, choices.efforts || SPAWN_FALLBACK.efforts, spawnUi.overrides.effort ? effort.value : recommended.effort);
    if (host && !spawnUi.overrides.host) spawnFillOptions(host, choices.hosts || SPAWN_FALLBACK.hosts, 'ovh');
    updateSpawnT3Visibility();
    if (model && !spawnUi.overrides.model && recommended.tool !== 't3') model.value = recommended.model || '';
    if (model && !spawnUi.overrides.model && recommended.tool === 't3') {
      model.value = recommended.model || '';
      spawnFillModels();
    }
  }

  async function spawnFetchRecommendation() {
    const task = document.getElementById('spawn-task');
    const kind = document.getElementById('spawn-kind');
    const tool = document.getElementById('spawn-tool');
    if (!task || !kind) return;
    const params = new URLSearchParams();
    if (task.value.trim()) params.set('task', task.value.trim());
    if (kind.value) params.set('kind', kind.value);
    if (tool && tool.value) params.set('tool', tool.value);
    const rec = await optionalGet(`/agents/api/recommend?${params.toString()}`);
    if (rec && rec.recommended) spawnApplyRecommendation(rec);
  }

  function spawnScheduleRecommendation() {
    clearTimeout(spawnUi.timer);
    spawnUi.timer = setTimeout(() => { spawnFetchRecommendation(); }, 300);
  }

  function updateSpawnReasonVisibility() {
    const host = document.getElementById('spawn-host');
    const wrap = document.getElementById('spawn-reason-wrap');
    if (!host || !wrap) return;
    wrap.hidden = host.value !== 'mac';
  }

  function openSpawnDialog() {
    ensureSpawnStyles();
    const dialog = buildSpawnDialog();
    spawnUi.overrides = {};

    const task = document.getElementById('spawn-task');
    const kind = document.getElementById('spawn-kind');
    const tool = document.getElementById('spawn-tool');
    const effort = document.getElementById('spawn-effort');
    const host = document.getElementById('spawn-host');
    const status = document.getElementById('spawn-status');
    if (status) status.textContent = '';
    if (!spawnUi.bound) {
      spawnUi.bound = true;
      if (task) task.addEventListener('input', spawnScheduleRecommendation);
      if (kind) kind.addEventListener('change', spawnScheduleRecommendation);
      if (tool) tool.addEventListener('change', () => { spawnUi.overrides.tool = true; updateSpawnT3Visibility(); spawnFetchRecommendation(); });
      if (effort) effort.addEventListener('change', () => { spawnUi.overrides.effort = true; });
      if (host) host.addEventListener('change', () => { spawnUi.overrides.host = true; updateSpawnReasonVisibility(); });
      const provider = document.getElementById('spawn-provider');
      if (provider) provider.addEventListener('change', () => { spawnUi.overrides.provider = true; spawnFillModels(); });
      const modelInput = document.getElementById('spawn-model');
      if (modelInput) modelInput.addEventListener('input', () => { spawnUi.overrides.model = true; });
      const launch = document.getElementById('spawn-launch');
      if (launch) launch.addEventListener('click', submitSpawn);
      const cancel = document.getElementById('spawn-cancel');
      if (cancel) cancel.addEventListener('click', () => dialog.close());
    }
    updateSpawnReasonVisibility();
    updateSpawnT3Visibility();
    if (typeof dialog.showModal === 'function') dialog.showModal();
    else dialog.setAttribute('open', '');
    spawnFetchRecommendation();
  }

  async function submitSpawn() {
    const status = document.getElementById('spawn-status');
    const task = document.getElementById('spawn-task');
    const kind = document.getElementById('spawn-kind');
    const tool = document.getElementById('spawn-tool');
    const model = document.getElementById('spawn-model');
    const effort = document.getElementById('spawn-effort');
    const host = document.getElementById('spawn-host');
    const provider = document.getElementById('spawn-provider');
    const reason = document.getElementById('spawn-reason');
    if (!task || !task.value.trim()) {
      if (status) status.textContent = 'task is required';
      return;
    }
    const payload = {
      task: task.value.trim(),
      kind: kind ? kind.value : null,
      tool: tool ? tool.value : null,
      model: model && model.value.trim() ? model.value.trim() : null,
      effort: effort ? effort.value : null,
      host: host ? host.value : 'ovh',
      owner: (state.user && state.user.label) || null,
    };
    if (payload.tool === 't3') {
      payload.t3Provider = provider ? provider.value : '';
      if (!payload.t3Provider) {
        if (status) status.textContent = 'provider is required for t3';
        return;
      }
      if (!payload.model) {
        if (status) status.textContent = 'model is required for t3';
        return;
      }
      payload.t3Options = spawnT3Options(payload.t3Provider, payload.effort, payload.model);
    }
    if (payload.host === 'mac') {
      payload.macReason = reason && reason.value.trim() ? reason.value.trim() : '';
      if (!payload.macReason) {
        if (status) status.textContent = 'macReason is required for host=mac';
        return;
      }
    }
    if (status) status.textContent = 'spawning…';
    try {
      const data = await apiFetch('/agents/api/spawn', { method: 'POST', body: JSON.stringify(payload) });
      if (status) status.textContent = `spawned ${data && data.worker ? data.worker.id : ''}`;
      const dialog = document.getElementById('spawn-dialog');
      if (dialog && dialog.close) dialog.close();
      await refreshRegistry();
    } catch (err) {
      if (status) status.textContent = `spawn failed: ${err.message}`;
    }
  }

  // ----------------------------------------------------------- sessions view

  const SESSION_STATE_BADGE = {
    working: 'state-working',
    'waiting-approval': 'state-waiting',
    idle: 'state-idle',
    failed: 'state-failed',
  };

  async function copyText(text, label) {
    if (!text) return;
    let copied = false;
    try {
      if (navigator.clipboard && navigator.clipboard.writeText) {
        await navigator.clipboard.writeText(text);
        copied = true;
      }
    } catch {
      copied = false;
    }
    if (!copied) {
      try {
        const area = document.createElement('textarea');
        area.value = text;
        area.setAttribute('readonly', '');
        area.style.position = 'fixed';
        area.style.opacity = '0';
        document.body.appendChild(area);
        area.select();
        copied = document.execCommand('copy');
        area.remove();
      } catch {
        copied = false;
      }
    }
    const status = document.getElementById('sessions-status');
    if (status) status.textContent = copied ? `copied ${label}` : `copy failed for ${label}`;
  }

  async function showSessionLog(id) {
    const preview = document.getElementById('session-log-preview');
    state.sessionLogId = id;
    if (preview) preview.textContent = `Loading log for ${id}...`;
    const data = await optionalGet(`/agents/api/registry/${encodeURIComponent(id)}/log?lines=40`);
    if (preview) preview.textContent = (data && data.text) ? data.text : `(no log output for ${id})`;
  }

  function sessionAction(label, cls, onClick, disabled = false) {
    const btn = document.createElement('button');
    btn.type = 'button';
    btn.className = `small ${cls || ''}`.trim();
    btn.textContent = label;
    btn.disabled = disabled;
    btn.addEventListener('click', onClick);
    return btn;
  }

  function renderActiveSessions() {
    const content = document.getElementById('sessions-content');
    const statusEl = document.getElementById('sessions-status');
    const countEl = document.getElementById('sessions-count');
    if (!content) return;
    content.textContent = '';

    if (countEl) {
      const rows = state.activeSessions && Array.isArray(state.activeSessions.sessions)
        ? state.activeSessions.sessions.length
        : 0;
      countEl.textContent = String(rows);
    }

    if (state.activeSessionsError) {
      if (statusEl) statusEl.textContent = 'sessions unavailable';
      const err = document.createElement('span');
      err.className = 'models-error';
      err.textContent = state.activeSessionsError;
      content.appendChild(err);
      return;
    }

    const data = state.activeSessions;
    if (!data) {
      if (statusEl) statusEl.textContent = 'loading...';
      return;
    }

    const sessions = Array.isArray(data.sessions) ? data.sessions : [];
    if (statusEl) {
      const total = Number.isFinite(data.total) ? data.total : sessions.length;
      statusEl.textContent = `${sessions.length} of ${total} at ${new Date().toLocaleTimeString()}`;
    }

    if (sessions.length === 0) {
      const empty = document.createElement('span');
      empty.className = 'muted';
      empty.textContent = 'No active sessions in the last 24 hours. Start one with roostr attach, or run roostr spawn.';
      content.appendChild(empty);
      return;
    }

    const wrap = document.createElement('div');
    wrap.className = 'monitor-table-wrap';
    const table = document.createElement('table');
    table.className = 'monitor-table sessions-table';

    const thead = document.createElement('thead');
    const headRow = document.createElement('tr');
    for (const heading of ['Owner', 'Tool', 'Host', 'State', 'Task', 'Session', 'Resume', 'Actions']) {
      const th = document.createElement('th');
      th.textContent = heading;
      headRow.appendChild(th);
    }
    thead.appendChild(headRow);
    table.appendChild(thead);

    const tbody = document.createElement('tbody');
    for (const s of sessions) {
      const tr = document.createElement('tr');

      const ownerTd = document.createElement('td');
      const owner = document.createElement('strong');
      owner.textContent = s.name || s.id;
      ownerTd.appendChild(owner);
      if (s.owner && s.owner !== s.id) {
        const idNote = document.createElement('span');
        idNote.className = 'muted';
        idNote.textContent = ` ${s.id}`;
        ownerTd.appendChild(idNote);
      }
      tr.appendChild(ownerTd);

      for (const value of [s.tool || '-', s.host || '-']) {
        const td = document.createElement('td');
        td.textContent = value;
        tr.appendChild(td);
      }

      const stateTd = document.createElement('td');
      stateTd.appendChild(badge(s.state || '-', SESSION_STATE_BADGE[s.state] || ''));
      tr.appendChild(stateTd);

      const taskTd = document.createElement('td');
      taskTd.textContent = s.taskLabel || '-';
      tr.appendChild(taskTd);

      const sessionTd = document.createElement('td');
      const sessionCode = document.createElement('code');
      sessionCode.className = s.resumable ? 'session-command' : 'session-fresh';
      sessionCode.textContent = s.session || 'fresh';
      sessionTd.appendChild(sessionCode);
      tr.appendChild(sessionTd);

      const resumeTd = document.createElement('td');
      if (s.resumeCommand) {
        const command = document.createElement('code');
        command.className = 'session-command';
        command.textContent = s.resumeCommand;
        resumeTd.appendChild(command);
      } else {
        const fresh = document.createElement('span');
        fresh.className = 'session-fresh';
        fresh.textContent = 'fresh';
        resumeTd.appendChild(fresh);
      }
      tr.appendChild(resumeTd);

      const actionsTd = document.createElement('td');
      const actions = document.createElement('div');
      actions.className = 'monitor-actions';
      actions.appendChild(sessionAction('Copy command', '', () => copyText(s.resumeCommand, 'command'), !s.resumeCommand));
      actions.appendChild(sessionAction('Copy id', '', () => copyText(s.id, 'id')));
      if (s.threadLink) {
        actions.appendChild(sessionAction('Open T3', '', () => {
          window.open(s.threadLink, '_blank', 'noopener');
        }));
      }
      actions.appendChild(sessionAction('Log tail', '', () => { showSessionLog(s.id); }));
      actionsTd.appendChild(actions);
      tr.appendChild(actionsTd);

      tbody.appendChild(tr);
    }
    table.appendChild(tbody);
    wrap.appendChild(table);
    content.appendChild(wrap);
  }

  async function refreshActiveSessions() {
    const limitEl = document.getElementById('sessions-limit');
    const raw = limitEl ? Number(limitEl.value) : state.sessionsLimit;
    state.sessionsLimit = Number.isFinite(raw) && raw > 0 ? Math.min(500, Math.trunc(raw)) : 100;
    try {
      const data = await optionalGet(`/agents/api/active-sessions?limit=${state.sessionsLimit}`);
      if (data) {
        state.activeSessions = data;
        state.activeSessionsError = null;
      } else if (state.activeSessions === null) {
        state.activeSessionsError = 'Active sessions endpoint unavailable.';
      }
    } catch (err) {
      state.activeSessionsError = `Active sessions request failed: ${(err && err.message) || 'network error'}.`;
    }
    renderActiveSessions();
  }

  // ------------------------------------------------------------- models view

  const MODEL_SORTS = ['runs', 'pass', 'cost', 'confidence'];

  function confidenceBadge(confidence) {
    const level = ['high', 'medium', 'low'].includes(confidence) ? confidence : 'low';
    return badge(`${level} confidence`, `confidence-${level}`);
  }

  function normalizeModelConfig(raw) {
    const c = raw && typeof raw === 'object' ? raw : {};
    const pick = (v) => (v && typeof v === 'object' && !Array.isArray(v) ? v : {});
    return {
      tiers: pick(c.tiers || c.models),
      kinds: pick(c.kinds || c.taskKinds),
      roles: pick(c.roles),
      disabledModels: Array.isArray(c.disabledModels) ? c.disabledModels.slice() : [],
    };
  }

  function normalizeModelStat(raw) {
    const r = raw && typeof raw === 'object' ? raw : {};
    let tool = r.tool;
    let model = r.model;
    let effort = r.effort;
    if (typeof r.key === 'string') {
      const parts = r.key.split(/[|:]/).map((p) => p.trim()).filter(Boolean);
      if (!tool && parts.length >= 3) tool = parts[0];
      if (!model) model = parts.length >= 2 ? parts[parts.length - 2] : parts[0];
      if (!effort) effort = parts[parts.length - 1];
    }
    const runs = Number.isFinite(r.runs) ? Math.max(0, r.runs) : 0;
    const firstTryPass = Number.isFinite(r.firstTryPass) ? Math.max(0, r.firstTryPass) : null;
    const passRate = Number.isFinite(r.passRate)
      ? r.passRate
      : (firstTryPass !== null && runs > 0 ? (firstTryPass / runs) * 100 : null);
    return {
      tool: typeof tool === 'string' && tool ? tool : 'auto',
      model: typeof model === 'string' ? model : '',
      effort: typeof effort === 'string' && effort ? effort : '?',
      runs,
      firstTryPass,
      passRate,
      avgCostUsd: Number.isFinite(r.avgCostUsd) ? r.avgCostUsd : null,
      rework: Number.isFinite(r.rework) ? r.rework : 0,
      lastUsedAt: r.lastUsedAt || null,
      confidence: r.confidence || (runs >= 10 ? 'high' : runs >= 3 ? 'medium' : 'low'),
      evidence: true,
    };
  }

  function configModelRows(config) {
    const rows = [];
    const seen = new Set();
    const add = (tool, model, effort) => {
      if (!model || seen.has(`${tool || 'auto'}\u0000${model}`)) return;
      seen.add(`${tool || 'auto'}\u0000${model}`);
      rows.push({
        tool: tool || 'auto', model, effort: effort || '?', runs: 0, firstTryPass: null, passRate: null,
        avgCostUsd: null, rework: 0, lastUsedAt: null, confidence: 'low', evidence: false,
      });
    };
    for (const [tier, model] of Object.entries(config.tiers)) add('auto', model, { fast: 'low', balanced: 'medium', reasoning: 'high' }[tier]);
    for (const [kind, entry] of Object.entries(config.kinds)) add(entry && entry.tool, entry && entry.model, entry && entry.effort);
    for (const [role, entry] of Object.entries(config.roles)) add(entry && entry.tool, entry && entry.model, entry && entry.effort);
    return rows;
  }

  function normalizeModelsPayload(raw) {
    const r = raw && typeof raw === 'object' ? raw : {};
    const list = Array.isArray(r.stats) ? r.stats : (r.stats && Array.isArray(r.stats.tuples) ? r.stats.tuples : []);
    const config = normalizeModelConfig(r.config);
    const stats = list.map(normalizeModelStat).filter((x) => x.model);
    const rows = stats.length ? stats : configModelRows(config);
    const providersRaw = Array.isArray(r.providers) ? r.providers : [];
    const providers = providersRaw.map((p) => ({
      name: String((p && (p.name || p.tool || p.provider)) || '?'),
      ok: Boolean(p && (p.available === true || p.ok === true || p.authenticated === true)),
      authenticated: Boolean(p && p.authenticated === true),
      reason: (p && p.reason) ? String(p.reason) : '',
    }));
    return {
      config,
      rows,
      providers,
      generatedAt: r.generatedAt || r.generated_at || null,
      empty: !stats.length,
      totals: (r.stats && r.stats.totals) || r.totals || null,
    };
  }

  function confidenceRank(confidence) {
    return ['low', 'medium', 'high'].indexOf(confidence);
  }

  function costPerPass(row) {
    if (row.avgCostUsd === null || !row.passRate) return null;
    return row.avgCostUsd / (row.passRate / 100);
  }

  function pinTargets(config) {
    const out = [];
    for (const tier of ['fast', 'balanced', 'reasoning']) out.push({ scope: 'tier', key: tier, label: `tier ${tier}` });
    for (const kind of Object.keys(config.kinds)) out.push({ scope: 'kind', key: kind, label: `kind ${kind}` });
    for (const role of Object.keys(config.roles)) out.push({ scope: 'role', key: role, label: `role ${role}` });
    return out;
  }

  function pinnedTargets(config, model) {
    const out = [];
    for (const tier of ['fast', 'balanced', 'reasoning']) if (config.tiers[tier] === model) out.push(`tier:${tier}`);
    for (const kind of Object.keys(config.kinds)) if (config.kinds[kind] && config.kinds[kind].model === model) out.push(`kind:${kind}`);
    for (const role of Object.keys(config.roles)) if (config.roles[role] && config.roles[role].model === model) out.push(`role:${role}`);
    return out;
  }

  function modelsRows(payload, filters) {
    const f = filters || {};
    const minRuns = Number(f.minRuns) || 0;
    const tool = f.tool && f.tool !== 'all' ? f.tool : null;
    const effort = f.effort && f.effort !== 'all' ? f.effort : null;
    const rows = payload.rows
      .filter((r) => r.runs >= minRuns)
      .filter((r) => !tool || r.tool === tool)
      .filter((r) => !effort || r.effort === effort);
    const sort = MODEL_SORTS.includes(f.sort) ? f.sort : 'runs';
    const dir = f.dir === 'asc' ? 1 : -1;
    const value = (r) => {
      if (sort === 'pass') return r.passRate === null ? -1 : r.passRate;
      if (sort === 'cost') {
        const c = costPerPass(r);
        return c === null ? Number.POSITIVE_INFINITY : c;
      }
      if (sort === 'confidence') return confidenceRank(r.confidence);
      return r.runs;
    };
    rows.sort((a, b) => {
      const av = value(a);
      const bv = value(b);
      const cmp = av === bv ? 0 : (av < bv ? -1 : 1);
      return (cmp * dir) || a.model.localeCompare(b.model);
    });
    return { rows, total: payload.rows.length, sort };
  }

  function pageFromHash() {
    const raw = String(window.location.hash || '').replace(/^#/, '').trim().toLowerCase();
    return PAGE_VIEWS.includes(raw) ? raw : 'monitor';
  }

  function setPageView(view, opts) {
    const fromHash = Boolean(opts && opts.fromHash);
    const initial = Boolean(opts && opts.initial);
    state.pageView = PAGE_VIEWS.includes(view) ? view : 'monitor';
    document.body.classList.remove('page-monitor', 'page-approvals', 'page-sessions', 'page-models', 'page-skills');
    document.body.classList.add(`page-${state.pageView}`);
    let activeBtn = null;
    document.querySelectorAll('#page-tabs [data-page]').forEach((btn) => {
      const active = btn.getAttribute('data-page') === state.pageView;
      btn.classList.toggle('active', active);
      btn.setAttribute('aria-pressed', active ? 'true' : 'false');
      if (active) activeBtn = btn;
    });
    if (activeBtn && typeof activeBtn.scrollIntoView === 'function') {
      activeBtn.scrollIntoView({ block: 'nearest', inline: 'nearest' });
    }

    // Keep the active page in the URL so reload, a direct link and Back all
    // land on the same view. `initial` replaces instead of pushing, so a plain
    // load does not add a history entry.
    if (!fromHash) {
      const target = `#${state.pageView}`;
      if (window.location.hash !== target) {
        if (initial && window.history && typeof window.history.replaceState === 'function') {
          window.history.replaceState(null, '', target);
        } else {
          window.location.hash = target;
        }
      }
    }

    if (state.pageView === 'models') {
      const card = document.getElementById('models-details');
      if (card) card.open = true;
      refreshModels();
    } else if (state.pageView === 'sessions') {
      const card = document.getElementById('sessions-details');
      if (card) card.open = true;
      refreshActiveSessions();
    } else if (state.pageView === 'approvals') {
      const card = document.getElementById('approvals-details');
      if (card) card.open = true;
      refreshApprovals();
    } else if (state.pageView === 'skills') {
      const card = document.getElementById('skills-details');
      if (card) card.open = true;
      refreshSkills();
    } else if (state.pageView === 'workflows') {
      const card = document.getElementById('workflows-details');
      if (card) card.open = true;
      refreshWorkflows();
    }
  }

  function renderProviderStrip(providers) {
    const strip = document.getElementById('provider-health');
    if (!strip) return;
    strip.textContent = '';
    if (!providers.length) {
      const none = document.createElement('span');
      none.className = 'muted';
      none.textContent = 'provider health: no report';
      strip.appendChild(none);
      return;
    }
    for (const p of providers) {
      const span = badge(p.authenticated ? `${p.name} verified` : p.ok ? `${p.name} up` : `${p.name} down`,
        p.authenticated ? 'provider-ok' : p.ok ? 'provider-warn' : 'provider-down');
      if (p.reason) span.title = p.reason;
      strip.appendChild(span);
    }
  }

  function modelRowKey(row) {
    return `${row.tool}\u0000${row.model}\u0000${row.effort}`;
  }

  function buildModelRow(row, payload, targets) {
    const tr = document.createElement('tr');
    const config = payload.config;
    const key = modelRowKey(row);

    const modelTd = document.createElement('td');
    modelTd.className = 'models-model';
    const name = document.createElement('strong');
    name.textContent = row.model;
    modelTd.appendChild(name);
    const pins = pinnedTargets(config, row.model);
    if (config.disabledModels.includes(row.model)) modelTd.appendChild(badge('disabled', 'model-disabled'));
    else if (pins.length) modelTd.appendChild(badge('pinned', 'model-pinned'));
    if (pins.length) {
      const note = document.createElement('span');
      note.className = 'muted model-pins';
      note.textContent = pins.join(', ');
      modelTd.appendChild(note);
    }
    tr.appendChild(modelTd);

    for (const value of [row.tool, row.effort, String(row.runs)]) {
      const td = document.createElement('td');
      td.textContent = value;
      tr.appendChild(td);
    }
    const passTd = document.createElement('td');
    passTd.textContent = row.passRate === null ? '?' : `${Math.round(row.passRate)}%`;
    tr.appendChild(passTd);
    const costTd = document.createElement('td');
    const perPass = costPerPass(row);
    costTd.textContent = perPass === null ? '?' : `$${perPass.toFixed(2)}`;
    tr.appendChild(costTd);
    const confTd = document.createElement('td');
    confTd.appendChild(confidenceBadge(row.confidence));
    if (!row.evidence) {
      const hint = document.createElement('span');
      hint.className = 'muted model-no-evidence';
      hint.textContent = ' no evidence yet';
      confTd.appendChild(hint);
    }
    tr.appendChild(confTd);

    const actionsTd = document.createElement('td');
    actionsTd.className = 'models-actions';
    const select = document.createElement('select');
    select.className = 'model-pin-target';
    select.setAttribute('aria-label', `Pin ${row.model} to`);
    for (const target of targets) {
      const opt = document.createElement('option');
      opt.value = `${target.scope}:${target.key}`;
      opt.textContent = target.label;
      select.appendChild(opt);
    }
    const pinBtn = document.createElement('button');
    pinBtn.type = 'button';
    pinBtn.className = 'small';
    pinBtn.textContent = 'Pin';
    pinBtn.addEventListener('click', () => pinModel(row, select.value, key));
    const toggleBtn = document.createElement('button');
    toggleBtn.type = 'button';
    const isDisabled = config.disabledModels.includes(row.model);
    toggleBtn.className = isDisabled ? 'small' : 'small danger';
    toggleBtn.textContent = isDisabled ? 'Enable' : 'Disable';
    toggleBtn.addEventListener('click', () => toggleModelDisabled(row, !isDisabled));
    actionsTd.appendChild(select);
    actionsTd.appendChild(pinBtn);
    actionsTd.appendChild(toggleBtn);
    tr.appendChild(actionsTd);

    if (state.modelsRowErrors[key]) {
      const errTr = document.createElement('tr');
      errTr.className = 'model-error-row';
      const errTd = document.createElement('td');
      errTd.colSpan = 8;
      errTd.textContent = state.modelsRowErrors[key];
      errTr.appendChild(errTd);
      return [tr, errTr];
    }
    return [tr];
  }

  function renderModels() {
    const content = document.getElementById('models-content');
    const statusEl = document.getElementById('models-status');
    const countEl = document.getElementById('models-count');
    if (!content) return;
    content.textContent = '';

    if (!state.modelsData) {
      if (countEl) countEl.textContent = '0';
      const err = document.createElement('div');
      err.className = 'models-error';
      err.textContent = state.modelsError || 'Models endpoint unavailable.';
      const retry = document.createElement('button');
      retry.type = 'button';
      retry.className = 'small';
      retry.textContent = 'Retry';
      retry.addEventListener('click', refreshModels);
      err.appendChild(retry);
      content.appendChild(err);
      if (statusEl) statusEl.textContent = 'models unavailable';
      renderProviderStrip([]);
      return;
    }

    const payload = state.modelsData;
    renderProviderStrip(payload.providers);
    const filters = {
      minRuns: state.modelsMinRuns,
      tool: document.getElementById('models-tool-filter') ? document.getElementById('models-tool-filter').value : 'all',
      effort: document.getElementById('models-effort-filter') ? document.getElementById('models-effort-filter').value : 'all',
      sort: state.modelsSort.key,
      dir: state.modelsSort.dir,
    };
    const { rows, total } = modelsRows(payload, filters);
    if (countEl) countEl.textContent = String(total);
    if (statusEl) {
      statusEl.textContent = payload.empty
        ? 'no evidence yet'
        : `${rows.length} of ${total} tuples · updated ${payload.generatedAt ? new Date(payload.generatedAt).toLocaleTimeString() : new Date().toLocaleTimeString()}`;
    }

    if (payload.empty) {
      const hint = document.createElement('p');
      hint.className = 'muted models-empty-hint';
      hint.textContent = 'No evidence yet. These are the configured models with 0 runs; pin one to route the next spawn.';
      content.appendChild(hint);
    }

    if (!rows.length) {
      const empty = document.createElement('span');
      empty.className = 'muted';
      empty.textContent = total ? 'No model matches these filters.' : 'No model configured.';
      content.appendChild(empty);
      return;
    }

    const targets = pinTargets(payload.config);
    const wrap = document.createElement('div');
    wrap.className = 'monitor-table-wrap';
    const table = document.createElement('table');
    table.className = 'monitor-table models-table';
    const thead = document.createElement('thead');
    const headRow = document.createElement('tr');
    const columns = [
      ['model', 'model'],
      ['tool', 'tool'],
      ['effort', 'effort'],
      ['runs', 'runs'],
      ['first-try', 'pass'],
      ['$/pass', 'cost'],
      ['confidence', 'confidence'],
      ['pin / disable', null],
    ];
    for (const [label, sortKey] of columns) {
      const th = document.createElement('th');
      if (sortKey) {
        const btn = document.createElement('button');
        btn.type = 'button';
        btn.className = 'sort-button';
        btn.textContent = state.modelsSort.key === sortKey
          ? `${label} ${state.modelsSort.dir === 'asc' ? '↑' : '↓'}`
          : label;
        btn.addEventListener('click', () => {
          if (state.modelsSort.key === sortKey) state.modelsSort.dir = state.modelsSort.dir === 'asc' ? 'desc' : 'asc';
          else state.modelsSort = { key: sortKey, dir: sortKey === 'cost' ? 'asc' : 'desc' };
          renderModels();
        });
        th.appendChild(btn);
      } else {
        th.textContent = label;
      }
      headRow.appendChild(th);
    }
    thead.appendChild(headRow);
    table.appendChild(thead);
    const tbody = document.createElement('tbody');
    for (const row of rows) {
      const trs = buildModelRow(row, payload, targets);
      for (const tr of trs) tbody.appendChild(tr);
    }
    table.appendChild(tbody);
    wrap.appendChild(table);
    content.appendChild(wrap);
  }

  async function refreshModels() {
    try {
      const res = await fetch('/agents/api/models', { credentials: 'same-origin' });
      if (res.status === 401) {
        window.location.assign('/agents/auth/login?next=' + encodeURIComponent(window.location.pathname));
        return;
      }
      let data = null;
      try { data = await res.json(); } catch { data = null; }
      if (!res.ok) {
        state.modelsData = null;
        state.modelsError = (data && data.error) || `Models request failed (${res.status}).`;
        renderModels();
        return;
      }
      state.modelsError = null;
      state.modelsRowErrors = {};
      state.modelsData = normalizeModelsPayload(data);
      syncModelFilters();
      renderModels();
    } catch (err) {
      state.modelsData = null;
      state.modelsError = `Models request failed: ${(err && err.message) || 'network error'}.`;
      renderModels();
    }
  }

  function syncModelFilters() {
    const toolSelect = document.getElementById('models-tool-filter');
    const effortSelect = document.getElementById('models-effort-filter');
    if (!toolSelect || !effortSelect || !state.modelsData) return;
    const tools = [...new Set(state.modelsData.rows.map((r) => r.tool))].sort();
    const efforts = [...new Set(state.modelsData.rows.map((r) => r.effort))].filter((e) => e && e !== '?').sort();
    const fill = (select, values) => {
      const current = select.value;
      select.textContent = '';
      for (const value of ['all', ...values]) {
        const opt = document.createElement('option');
        opt.value = value;
        opt.textContent = value;
        select.appendChild(opt);
      }
      select.value = values.includes(current) || current === 'all' ? current : 'all';
    };
    fill(toolSelect, tools);
    fill(effortSelect, efforts);
  }

  async function postModels(path, body) {
    const res = await fetch(path, {
      method: 'POST',
      credentials: 'same-origin',
      headers: { 'Content-Type': 'application/json', 'X-Roostr-CSRF': '1' },
      body: JSON.stringify(body),
    });
    let data = null;
    try { data = await res.json(); } catch { data = null; }
    if (res.status === 401) {
      window.location.assign('/agents/auth/login?next=' + encodeURIComponent(window.location.pathname));
      return { ok: false, error: 'unauthorized' };
    }
    if (!res.ok) return { ok: false, error: (data && data.error) || `Request failed (${res.status})` };
    return { ok: true, data };
  }

  async function pinModel(row, value, key) {
    const [scope, targetKey] = String(value || '').split(':');
    if (!scope || !targetKey) return;
    const res = await postModels('/agents/api/models/pin', { scope, key: targetKey, model: row.model });
    if (!res.ok) {
      state.modelsRowErrors[key] = `Pin refused: ${res.error}`;
      renderModels();
      return;
    }
    await refreshModels();
    if (res.data && res.data.warning) {
      state.modelsRowErrors[key] = `Pinned with warning: ${res.data.warning}`;
      renderModels();
    }
  }

  async function toggleModelDisabled(row, disabled) {
    const key = modelRowKey(row);
    const res = await postModels('/agents/api/models/disable', { model: row.model, disabled });
    if (!res.ok) {
      state.modelsRowErrors[key] = `Disable refused: ${res.error}`;
      renderModels();
      return;
    }
    delete state.modelsRowErrors[key];
    await refreshModels();
  }

  function riskBadge(riskClass) {
    const span = document.createElement('span');
    const big = riskClass === 'big-decision';
    span.className = `risk-badge ${big ? 'risk-big' : 'risk-routine'}`;
    span.textContent = big ? 'BIG-DECISION' : 'ROUTINE';
    return span;
  }

  function hostBadge(host) {
    const span = document.createElement('span');
    const mac = host === 'mac';
    span.className = `host-badge ${mac ? 'host-mac' : 'host-ovh'}`;
    span.textContent = mac ? 'MAC' : 'OVH';
    return span;
  }

  function approvalCommandPreview(a) {
    const cmd = Array.isArray(a.command) ? a.command.join(' ') : String(a.command || '');
    return cmd || a.action || '';
  }

  function renderDecisionLog(decisions) {
    const container = document.getElementById('decision-log-content');
    if (!container) return;
    container.textContent = '';
    const rows = Array.isArray(decisions) ? decisions.slice().reverse() : [];
    if (rows.length === 0) {
      const empty = document.createElement('span');
      empty.className = 'muted';
      empty.textContent = 'No decisions recorded yet.';
      container.appendChild(empty);
      return;
    }
    const table = document.createElement('table');
    table.className = 'monitor-table';
    const thead = document.createElement('thead');
    const headRow = document.createElement('tr');
    for (const heading of ['Time', 'ID', 'Status', 'Decided by', 'Note']) {
      const th = document.createElement('th');
      th.textContent = heading;
      headRow.appendChild(th);
    }
    thead.appendChild(headRow);
    table.appendChild(thead);
    const tbody = document.createElement('tbody');
    for (const d of rows) {
      const row = document.createElement('tr');
      const values = [
        d.decidedAt ? new Date(d.decidedAt).toLocaleTimeString() : '-',
        d.id || '-',
        d.status || '-',
        d.decidedBy || '-',
        d.decisionNote || '-',
      ];
      for (const value of values) {
        const td = document.createElement('td');
        td.textContent = value;
        row.appendChild(td);
      }
      tbody.appendChild(row);
    }
    table.appendChild(tbody);
    container.appendChild(table);
  }

  function buildApprovalCard(a) {
    const card = document.createElement('div');
    card.className = 'approval-card';

    const head = document.createElement('div');
    head.className = 'approval-head';
    head.appendChild(riskBadge(a.riskClass));
    head.appendChild(hostBadge(a.host));
    const agent = document.createElement('span');
    agent.className = 'approval-agent';
    agent.textContent = a.agentId || '-';
    head.appendChild(agent);
    const when = document.createElement('span');
    when.className = 'muted';
    when.textContent = `${a.status || '-'} · ${formatAge(a.requestedAt)} ago`;
    head.appendChild(when);
    card.appendChild(head);

    const action = document.createElement('div');
    action.className = 'approval-action';
    action.textContent = a.action || '';
    card.appendChild(action);

    const isPlan = Boolean(a.context && a.context.kind === 'plan');
    if (isPlan) {
      card.classList.add('approval-card-plan');
      card.appendChild(buildPlanApprovalSection(a));
    } else {
      const detail = document.createElement('pre');
      detail.className = 'approval-detail';
      detail.textContent = `command: ${approvalCommandPreview(a)}\ncwd: ${a.cwd || '-'}`;
      card.appendChild(detail);
    }

    if (!isPlan && a.context && a.context.summary) {
      const ctx = document.createElement('div');
      ctx.className = 'muted approval-context';
      ctx.textContent = a.context.summary;
      card.appendChild(ctx);
    }

    if (a.grillSessionId) {
      const grill = document.createElement('div');
      grill.className = 'muted';
      grill.textContent = `Chicken-Grill session: ${a.grillSessionId}${a.grillSpecPath ? ` (spec: ${a.grillSpecPath})` : ''}`;
      card.appendChild(grill);
    }

    if (a.status === 'pending') {
      const actions = document.createElement('div');
      actions.className = 'approval-actions';
      const note = document.createElement('input');
      note.type = 'text';
      note.className = 'approval-note';
      note.maxLength = 280;
      note.placeholder = 'Optional note';
      actions.appendChild(note);
      actions.appendChild(buildWorkerAction('Approve', 'primary', () => decideApprovalRequest(a.id, 'approved', note.value)));
      actions.appendChild(buildWorkerAction('Deny', 'danger', () => decideApprovalRequest(a.id, 'denied', note.value)));
      actions.appendChild(buildWorkerAction('Grill First', '', () => grillApproval(a.id)));
      card.appendChild(actions);
    } else {
      const decided = document.createElement('div');
      decided.className = 'muted';
      decided.textContent = `decided by ${a.decidedBy || '-'}${a.decisionNote ? `: ${a.decisionNote}` : ''}`;
      card.appendChild(decided);
      if (isPlan && a.planApply) {
        const applied = document.createElement('div');
        applied.className = a.planApply.applied ? 'plan-apply plan-apply-ok' : 'plan-apply plan-apply-bad';
        applied.textContent = a.planApply.applied
          ? 'Approval written into the tasks file; dispatch can run.'
          : `Not written: ${a.planApply.reason || 'unknown reason'}`;
        card.appendChild(applied);
      }
    }

    return card;
  }

  // A plan request: what the plan is, where it lives, and per task the tool,
  // model, effort, dependencies, brief and the files it may change. Every value
  // is set as text on a created node; nothing from the request is parsed as HTML.
  function buildPlanApprovalSection(a) {
    const ctx = a.context || {};
    const tasks = Array.isArray(ctx.tasks) ? ctx.tasks : [];
    const section = document.createElement('div');
    section.className = 'plan-approval';

    const meta = document.createElement('div');
    meta.className = 'plan-meta';
    const lines = [
      ctx.plan ? `plan: ${ctx.plan}` : null,
      `file: ${ctx.tasksFile || '-'}`,
      `hash: ${String(ctx.planHash || '').slice(0, 12) || '-'} · ${tasks.length} task${tasks.length === 1 ? '' : 's'}`,
    ].filter(Boolean);
    for (const line of lines) {
      const row = document.createElement('div');
      row.textContent = line;
      meta.appendChild(row);
    }
    section.appendChild(meta);

    if (a.status === 'pending' && a.planCheck && a.planCheck.ok === false) {
      const warn = document.createElement('div');
      warn.className = 'plan-warning';
      warn.textContent = `This request no longer matches the file (${a.planCheck.reason || 'changed'}). Approving it will not write anything; deny it and request again.`;
      section.appendChild(warn);
    }

    const table = document.createElement('table');
    table.className = 'plan-table';
    const thead = document.createElement('thead');
    const headRow = document.createElement('tr');
    const headings = ['Task', 'Runs on', 'After', 'May change'];
    for (const heading of headings) {
      const th = document.createElement('th');
      th.textContent = heading;
      headRow.appendChild(th);
    }
    thead.appendChild(headRow);
    table.appendChild(thead);
    const tbody = document.createElement('tbody');
    for (const t of tasks) {
      if (!t || typeof t !== 'object') continue;
      const row = document.createElement('tr');

      const task = document.createElement('td');
      task.setAttribute('data-label', headings[0]);
      const id = document.createElement('strong');
      id.textContent = String(t.id || '-');
      task.appendChild(id);
      const title = document.createElement('div');
      title.textContent = String(t.title || '');
      task.appendChild(title);
      const check = document.createElement('div');
      check.className = 'plan-verify';
      check.textContent = t.verify ? `check command: ${t.verify}` : 'check command: the repo verify.sh';
      task.appendChild(check);
      if (Array.isArray(t.skills) && t.skills.length) {
        const skills = document.createElement('div');
        skills.className = 'muted';
        skills.textContent = `skills: ${t.skills.join(', ')}`;
        task.appendChild(skills);
      }
      if (t.brief) {
        const brief = document.createElement('div');
        brief.className = 'muted plan-brief';
        brief.textContent = `brief: ${t.brief}`;
        task.appendChild(brief);
      }
      if (t.kind || t.report) {
        const more = document.createElement('div');
        more.className = 'muted';
        more.textContent = [t.kind ? `kind: ${t.kind}` : null, t.report ? `report: ${t.report}` : null].filter(Boolean).join(' · ');
        task.appendChild(more);
      }
      row.appendChild(task);

      const runs = document.createElement('td');
      runs.setAttribute('data-label', headings[1]);
      const parts = [t.tool || 'auto', t.model || 'default model', t.effort || 'default effort'];
      if (t.placement && t.placement !== 'ovh') parts.push(`on ${t.placement}`);
      if (Array.isArray(t.fallbacks) && t.fallbacks.length) parts.push(`fallbacks: ${t.fallbacks.join(', ')}`);
      runs.textContent = parts.join(' · ');
      row.appendChild(runs);

      const after = document.createElement('td');
      after.setAttribute('data-label', headings[2]);
      after.textContent = Array.isArray(t.depends_on) && t.depends_on.length ? t.depends_on.join(', ') : '-';
      row.appendChild(after);

      const owns = document.createElement('td');
      owns.setAttribute('data-label', headings[3]);
      const files = Array.isArray(t.owns) ? t.owns : [];
      if (files.length) {
        const list = document.createElement('ul');
        list.className = 'plan-owns';
        for (const f of files) {
          const li = document.createElement('li');
          li.textContent = String(f);
          list.appendChild(li);
        }
        owns.appendChild(list);
      } else {
        owns.textContent = 'no list (any file)';
      }
      row.appendChild(owns);
      tbody.appendChild(row);
    }
    table.appendChild(tbody);
    section.appendChild(table);
    return section;
  }

  function renderApprovalSuggestions() {
    const content = document.getElementById('approvals-content');
    if (!content) return;
    const list = Array.isArray(state.approvalsSuggestions) ? state.approvalsSuggestions : [];
    const section = document.createElement('div');
    section.className = 'approval-suggestions';
    const head = document.createElement('div');
    head.className = 'approval-suggestions-head';
    head.textContent = `Suggested allows (${list.length})`;
    section.appendChild(head);
    if (list.length === 0) {
      const empty = document.createElement('span');
      empty.className = 'muted';
      empty.textContent = 'Nothing is suggested yet.';
      section.appendChild(empty);
      content.appendChild(section);
      return;
    }
    for (const s of list) {
      const row = document.createElement('div');
      row.className = 'approval-suggestion';
      const text = document.createElement('span');
      text.className = 'approval-suggestion-match';
      const pct = `${Math.round((Number(s.confidence) || 0) * 100)}%`;
      text.textContent = `${s.match} (${s.approvals} approval${s.approvals === 1 ? '' : 's'}${s.denials ? `, ${s.denials} denial${s.denials === 1 ? '' : 's'}` : ''} · confidence ${pct})`;
      row.appendChild(text);
      const actions = document.createElement('span');
      actions.className = 'approval-suggestion-actions';
      actions.appendChild(buildWorkerAction('Accept', 'primary', () => acceptSuggestion(s.match)));
      actions.appendChild(buildWorkerAction('Ignore', '', () => ignoreSuggestion(s.match)));
      row.appendChild(actions);
      section.appendChild(row);
    }
    content.appendChild(section);
  }

  async function acceptSuggestion(match) {
    try {
      await apiFetch('/agents/api/approvals/suggestions/accept', {
        method: 'POST',
        body: JSON.stringify({ match }),
      });
      await refreshApprovals();
      refreshAuditIfOpen();
    } catch {
      // Error banner handled by apiFetch.
    }
  }

  async function ignoreSuggestion(match) {
    try {
      await apiFetch('/agents/api/approvals/suggestions/ignore', {
        method: 'POST',
        body: JSON.stringify({ match }),
      });
      await refreshApprovals();
      refreshAuditIfOpen();
    } catch {
      // Error banner handled by apiFetch.
    }
  }

  function renderApprovals() {
    const content = document.getElementById('approvals-content');
    const statusEl = document.getElementById('approvals-status');
    const countEl = document.getElementById('approvals-count');
    if (!content) return;
    content.textContent = '';

    const data = state.approvalsData;
    if (!data) {
      if (countEl) countEl.textContent = '0';
      if (statusEl) statusEl.textContent = 'Approvals endpoint unavailable.';
      const msg = document.createElement('span');
      msg.className = 'muted';
      msg.textContent = 'Approvals unavailable.';
      content.appendChild(msg);
      renderDecisionLog([]);
      renderApprovalSuggestions();
      return;
    }

    const approvals = Array.isArray(data.approvals) ? data.approvals.slice() : [];
    const pending = approvals.filter((a) => a.status === 'pending');
    if (countEl) countEl.textContent = String(pending.length);
    if (statusEl) {
      statusEl.textContent = `${pending.length} pending / ${approvals.length} shown at ${new Date().toLocaleTimeString()}`;
    }
    renderDecisionLog(data.decisions);

    if (approvals.length === 0) {
      const empty = document.createElement('span');
      empty.className = 'muted';
      empty.textContent = 'No approvals.';
      content.appendChild(empty);
    } else {
      for (const a of approvals) {
        // The request body is untrusted: one that cannot be drawn must not
        // hide the others.
        try {
          content.appendChild(buildApprovalCard(a));
        } catch {
          const broken = document.createElement('div');
          broken.className = 'approval-card';
          broken.textContent = `This request is malformed and cannot be shown (${typeof a.id === 'string' ? a.id : 'no id'}). Do not approve it.`;
          content.appendChild(broken);
        }
      }
    }
    renderApprovalSuggestions();
  }

  async function decideApprovalRequest(id, decision, note) {
    try {
      await apiFetch(`/agents/api/approvals/${encodeURIComponent(id)}/decide`, {
        method: 'POST',
        body: JSON.stringify({ decision, note: note || null }),
      });
      await refreshApprovals();
      refreshAuditIfOpen();
    } catch {
      // Error banner handled by apiFetch.
    }
  }

  async function grillApproval(id) {
    try {
      const res = await apiFetch(`/agents/api/approvals/${encodeURIComponent(id)}/grill`, {
        method: 'POST',
        body: '{}',
      });
      await refreshApprovals();
      if (res && res.coopBoardUrl) {
        window.open(res.coopBoardUrl, '_blank', 'noopener');
      }
    } catch {
      // Error banner handled by apiFetch.
    }
  }

  // ---------------------------------------------------------------- skills

  function b64uToBytes(b64u) {
    const pad = (4 - (b64u.length % 4)) % 4;
    const b64 = b64u.replace(/-/g, '+').replace(/_/g, '/') + '='.repeat(pad);
    const bin = atob(b64);
    const out = new Uint8Array(bin.length);
    for (let i = 0; i < bin.length; i += 1) out[i] = bin.charCodeAt(i);
    return out;
  }

  function bytesToB64u(buf) {
    const bytes = new Uint8Array(buf);
    let bin = '';
    for (let i = 0; i < bytes.length; i += 1) bin += String.fromCharCode(bytes[i]);
    return btoa(bin).replace(/\+/g, '-').replace(/\//g, '_').replace(/=+$/, '');
  }

  // A fresh passkey assertion. The server trades it for a 2 minute step-up
  // token that a verify call must present, so the session alone is not enough.
  async function requestStepUp() {
    if (!navigator.credentials || !window.PublicKeyCredential) {
      throw new Error('passkeys are unavailable in this browser (HTTPS required)');
    }
    const start = await apiFetch('/agents/api/skills/step-up/options', { method: 'POST', body: '{}' });
    const opts = start.options;
    const publicKey = Object.assign({}, opts, {
      challenge: b64uToBytes(opts.challenge),
      allowCredentials: (opts.allowCredentials || []).map((c) => Object.assign({}, c, { id: b64uToBytes(c.id) })),
    });
    const cred = await navigator.credentials.get({ publicKey });
    if (!cred) throw new Error('passkey prompt cancelled');
    const response = {
      id: cred.id,
      rawId: bytesToB64u(cred.rawId),
      type: cred.type,
      clientExtensionResults: cred.getClientExtensionResults(),
      response: {
        clientDataJSON: bytesToB64u(cred.response.clientDataJSON),
        authenticatorData: bytesToB64u(cred.response.authenticatorData),
        signature: bytesToB64u(cred.response.signature),
        userHandle: cred.response.userHandle ? bytesToB64u(cred.response.userHandle) : undefined,
      },
    };
    const verified = await apiFetch('/agents/api/skills/step-up/verify', {
      method: 'POST',
      body: JSON.stringify({ challengeId: start.challengeId, response }),
    });
    return verified.stepUpToken;
  }

  function workflowsStatus(text) {
    const el = document.getElementById('workflows-status');
    if (el) el.textContent = text;
  }

  function renderWorkflows(payload) {
    const container = document.getElementById('workflows-content');
    const countEl = document.getElementById('workflows-count');
    const syncEl = document.getElementById('workflows-sync-status');
    if (!container) return;
    const workflows = Array.isArray(payload && payload.workflows) ? payload.workflows : [];
    if (countEl) countEl.textContent = String(workflows.length);
    if (syncEl) {
      const s = payload && payload.syncStatus;
      syncEl.textContent = s && s.at ? `Last sync: ${s.at} (${s.ok ? 'ok' : s.message || 'error'})` : '';
    }
    container.textContent = '';
    if (!workflows.length) {
      const empty = document.createElement('span');
      empty.className = 'muted';
      empty.textContent = 'No workflows imported yet.';
      container.appendChild(empty);
      return;
    }
    for (const wf of workflows) {
      const row = document.createElement('div');
      row.className = 'skill-card';
      const head = document.createElement('div');
      head.className = 'skill-head';
      const title = document.createElement('strong');
      title.textContent = `${wf.name} `;
      const kindBadge = document.createElement('span');
      kindBadge.className = 'badge';
      kindBadge.textContent = String(wf.kind || 'sop').toUpperCase();
      const stateBadge = document.createElement('span');
      stateBadge.className = 'badge';
      stateBadge.textContent = wf.state;
      head.append(title, kindBadge, document.createTextNode(' '), stateBadge);

      const actions = document.createElement('div');
      actions.className = 'skill-actions';
      const rev = wf.latest || wf.active;
      if (rev) {
        const diffBtn = document.createElement('button');
        diffBtn.type = 'button';
        diffBtn.className = 'small';
        diffBtn.textContent = 'Diff';
        diffBtn.addEventListener('click', async () => {
          const out = await apiFetch(`/agents/api/workflows/diff?name=${encodeURIComponent(wf.name)}&hash=${encodeURIComponent(rev.hash)}`);
          const pre = document.getElementById('workflows-output');
          if (pre) pre.textContent = out.diff || '(no diff)';
        });
        actions.appendChild(diffBtn);
      }
      if (wf.latest && wf.latest.state === 'unverified') {
        const verBtn = document.createElement('button');
        verBtn.type = 'button';
        verBtn.className = 'small primary';
        verBtn.textContent = 'Verify';
        verBtn.addEventListener('click', async () => {
          try {
            const stepUpToken = await requestStepUp();
            await apiFetch('/agents/api/workflows/verify', {
              method: 'POST',
              body: JSON.stringify({ name: wf.name, hash: wf.latest.hash, stepUpToken }),
            });
            workflowsStatus(`verified ${wf.name}`);
            refreshWorkflows();
          } catch (e) {
            workflowsStatus(e.message || 'verify failed');
          }
        });
        actions.appendChild(verBtn);
      }
      if (wf.active) {
        const launchBtn = document.createElement('button');
        launchBtn.type = 'button';
        launchBtn.className = 'small primary';
        launchBtn.textContent = wf.grantActive ? 'Launch' : 'Launch (passkey)';
        launchBtn.addEventListener('click', async () => {
          const cwd = window.prompt(`Target cwd for ${wf.name}:`, '');
          if (!cwd) return;
          try {
            const stepUpToken = wf.grantActive ? undefined : await requestStepUp();
            const out = await apiFetch('/agents/api/workflows/launch', {
              method: 'POST',
              body: JSON.stringify({ workflow: wf.name, hash: wf.active.hash, cwd, stepUpToken }),
            });
            const pre = document.getElementById('workflows-output');
            if (pre) pre.textContent = JSON.stringify(out, null, 2);
            workflowsStatus(`launched ${wf.name}`);
            refreshWorkflows();
          } catch (e) {
            workflowsStatus(e.message || 'launch failed');
          }
        });
        actions.appendChild(launchBtn);
      }
      const toggleBtn = document.createElement('button');
      toggleBtn.type = 'button';
      toggleBtn.className = 'small';
      toggleBtn.textContent = wf.state === 'disabled' ? 'Enable' : 'Disable';
      toggleBtn.addEventListener('click', async () => {
        await apiFetch(`/agents/api/workflows/${wf.state === 'disabled' ? 'enable' : 'disable'}`, {
          method: 'POST',
          body: JSON.stringify({ name: wf.name }),
        });
        refreshWorkflows();
      });
      actions.appendChild(toggleBtn);
      row.append(head, actions);
      container.appendChild(row);
    }
  }

  async function refreshWorkflows() {
    try {
      const data = await apiFetch('/agents/api/workflows');
      renderWorkflows(data);
    } catch (e) {
      workflowsStatus((e && e.message) || 'failed to load workflows');
    }
  }

  function skillsStatus(text) {
    const el = document.getElementById('skills-status');
    if (el) el.textContent = text;
  }

  async function verifySkillItems(items, note) {
    if (!items.length) {
      showError('tick a pending revision or verify a single one', 'warn');
      return;
    }
    try {
      const stepUpToken = await requestStepUp();
      await apiFetch('/agents/api/skills/verify', {
        method: 'POST',
        body: JSON.stringify({ items, note: note || '', stepUpToken }),
      });
      state.skillsMarked.clear();
      skillsStatus(`verified ${items.length} revision${items.length === 1 ? '' : 's'}`);
      await refreshSkills();
    } catch (err) {
      showError(err.message || 'verify failed', 'error');
    }
  }

  async function postSkill(path, payload, options) {
    try {
      const body = { ...(payload || {}) };
      // Trust and an unverified attach are step-up acts, same as verify.
      if (options && options.stepUp) body.stepUpToken = await requestStepUp();
      await apiFetch(`/agents/api/skills/${path}`, { method: 'POST', body: JSON.stringify(body) });
      await refreshSkills();
    } catch {
      // The banner is handled by apiFetch.
    }
  }

  function skillButton(label, cls, fn) {
    const btn = document.createElement('button');
    btn.type = 'button';
    btn.className = `small ${cls || ''}`.trim();
    btn.textContent = label;
    btn.addEventListener('click', fn);
    return btn;
  }

  function buildSkillCard(skill, tasks) {
    const card = document.createElement('div');
    card.className = 'skill-card';
    const head = document.createElement('div');
    head.className = 'skill-head';
    const pending = skill.latest && skill.latest.state === 'unverified';
    if (pending) {
      const tick = document.createElement('input');
      tick.type = 'checkbox';
      tick.setAttribute('aria-label', `Tick ${skill.name} for bulk verify`);
      tick.checked = state.skillsMarked.has(skill.name);
      tick.addEventListener('change', () => {
        if (tick.checked) state.skillsMarked.add(skill.name);
        else state.skillsMarked.delete(skill.name);
      });
      head.appendChild(tick);
    }
    const name = document.createElement('strong');
    name.textContent = skill.name;
    head.appendChild(name);
    head.appendChild(badge(skill.state, skill.state === 'verified' ? 'provider-ok' : skill.state === 'disabled' ? 'model-disabled' : 'provider-warn'));
    if (skill.trustedSource) head.appendChild(badge('trusted source', 'provider-ok'));
    const hash = document.createElement('span');
    hash.className = 'muted skill-hash';
    hash.textContent = skill.latest ? skill.latest.hash.slice(0, 12) : '-';
    head.appendChild(hash);
    card.appendChild(head);

    const meta = document.createElement('div');
    meta.className = 'muted skill-meta';
    meta.textContent = `${skill.source} · ${skill.latest ? skill.latest.bytes : 0} bytes${skill.usedBy.length ? ` · used by ${skill.usedBy.join(', ')}` : ''}`;
    card.appendChild(meta);

    const checks = document.createElement('div');
    checks.className = 'skill-checks';
    for (const c of (skill.latest && skill.latest.checks) || []) {
      checks.appendChild(badge(`${c.id}: ${c.ok ? 'ok' : 'fail'}`, c.ok ? 'provider-ok' : 'provider-down'));
    }
    card.appendChild(checks);

    // Compliance is local evidence: checks are the runs that attached this
    // skill, reads are the ones whose log named the pointer in time. The
    // pointer line is what a dry run injects into the worker prompt.
    const compliance = skill.compliance || { checks: 0, reads: 0, unread: 0, readRate: 0, lastUsedAt: '' };
    const comp = document.createElement('div');
    comp.className = 'muted skill-compliance';
    const rate = Math.round((compliance.readRate || 0) * 100);
    comp.textContent = compliance.checks
      ? `compliance ${rate}% (${compliance.reads}/${compliance.checks} runs) · last used ${
        compliance.lastUsedAt ? compliance.lastUsedAt.slice(0, 16).replace('T', ' ') : 'never'
      }${compliance.unread ? ` · ${compliance.unread} unread` : ''}`
      : 'no attached run checked yet';
    card.appendChild(comp);

    const pointerLine = (skill.active && skill.active.path) || (skill.latest && skill.latest.path);
    if (pointerLine) {
      const line = document.createElement('code');
      line.className = 'skill-pointer';
      line.textContent = `Skills: read ${pointerLine} for ${skill.name}`;
      card.appendChild(line);
    }

    const actions = document.createElement('div');
    actions.className = 'skill-actions';
    actions.appendChild(skillButton('Diff / Detail', '', () => toggleSkillDetail(card, skill)));
    const pointer = (skill.active && skill.active.path) || (skill.latest && skill.latest.path);
    actions.appendChild(skillButton('Copy pointer', '', () => copyPointer(pointer)));
    if (pending) {
      const note = document.createElement('input');
      note.className = 'skill-note';
      note.maxLength = 280;
      note.placeholder = 'Review note (optional)';
      actions.appendChild(note);
      actions.appendChild(skillButton('Verify passkey', 'primary', () => verifySkillItems([{ name: skill.name, hash: skill.latest.hash }], note.value)));
    }
    actions.appendChild(skillButton(skill.state === 'disabled' ? 'Enable' : 'Disable', skill.state === 'disabled' ? '' : 'danger', () => postSkill(skill.state === 'disabled' ? 'enable' : 'disable', { name: skill.name })));
    actions.appendChild(skillButton(skill.trustedSource ? 'Untrust source' : 'Trust source', '', () => postSkill('trust', { source: skill.source, trusted: !skill.trustedSource }, { stepUp: !skill.trustedSource })));
    card.appendChild(actions);

    if (tasks.length) {
      const attach = document.createElement('div');
      attach.className = 'skill-actions';
      const select = document.createElement('select');
      const empty = document.createElement('option');
      empty.value = '';
      empty.textContent = 'Attach to pending task...';
      select.appendChild(empty);
      for (const t of tasks) {
        const opt = document.createElement('option');
        opt.value = t.id;
        opt.textContent = `${t.id} ${t.title || ''}`.slice(0, 90);
        select.appendChild(opt);
      }
      attach.appendChild(select);
      const unverified = checkboxPair('allow unverified');
      attach.appendChild(unverified.label);
      attach.appendChild(skillButton('Attach', '', () => {
        if (!select.value) {
          showError('pick a task to attach', 'warn');
          return;
        }
        postSkill('attach', { name: skill.name, taskId: select.value, allowUnverified: unverified.input.checked }, { stepUp: unverified.input.checked });
      }));
      attach.appendChild(skillButton('Dry run', '', () => dryRunSkill(select.value)));
      card.appendChild(attach);
    }
    return card;
  }

  function checkboxPair(labelText) {
    const label = document.createElement('label');
    label.className = 'muted skill-check-label';
    const input = document.createElement('input');
    input.type = 'checkbox';
    label.appendChild(input);
    label.appendChild(document.createTextNode(` ${labelText}`));
    return { label, input };
  }

  async function toggleSkillDetail(card, skill) {
    const existing = card.querySelector('.skill-detail');
    if (existing) {
      existing.remove();
      return;
    }
    const detail = document.createElement('pre');
    detail.className = 'skill-detail worker-log-preview';
    detail.textContent = 'Loading diff...';
    card.appendChild(detail);
    try {
      const params = new URLSearchParams({ name: skill.name, hash: skill.latest ? skill.latest.hash : '' });
      const data = await apiFetch(`/agents/api/skills/diff?${params.toString()}`);
      detail.textContent = data.diff || '(identical to the previous revision)';
    } catch {
      detail.textContent = 'diff unavailable';
    }
  }

  async function copyPointer(path) {
    if (!path) return;
    try {
      await navigator.clipboard.writeText(path);
      skillsStatus(`copied ${path}`);
    } catch {
      skillsStatus(path);
    }
  }

  async function dryRunSkill(taskId) {
    const out = document.getElementById('skills-dry-run');
    if (!out) return;
    if (!taskId) {
      out.textContent = 'Pick a task in the select above first.';
      return;
    }
    try {
      const data = await apiFetch(`/agents/api/skills/dry-run?taskId=${encodeURIComponent(taskId)}`);
      const lines = data.lines || [];
      out.textContent = lines.length
        ? `${lines.join('\n')}${(data.unverified || []).length ? `\n\nunverified: ${data.unverified.join(', ')}` : ''}`
        : 'no skills attached to this task';
    } catch {
      out.textContent = 'dry run unavailable';
    }
  }

  function renderSkills() {
    const content = document.getElementById('skills-content');
    const countEl = document.getElementById('skills-count');
    if (!content) return;
    content.textContent = '';
    const data = state.skillsData;
    if (!data) {
      if (countEl) countEl.textContent = '0';
      const empty = document.createElement('span');
      empty.className = 'muted';
      empty.textContent = 'Skill library unavailable.';
      content.appendChild(empty);
      return;
    }
    const skills = Array.isArray(data.skills) ? data.skills : [];
    const tasks = Array.isArray(data.tasks) ? data.tasks : [];
    const pending = skills.reduce((n, s) => n + (s.latest && s.latest.state === 'unverified' ? 1 : 0), 0);
    if (countEl) countEl.textContent = String(pending);
    if (!skills.length) {
      const empty = document.createElement('span');
      empty.className = 'muted';
      empty.textContent = 'The library is empty. Import a local skill directory or an https git URL.';
      content.appendChild(empty);
      return;
    }
    for (const s of skills) content.appendChild(buildSkillCard(s, tasks));
  }

  async function refreshSkills() {
    const data = await optionalGet('/agents/api/skills');
    state.skillsData = data || null;
    renderSkills();
  }

  function renderSkillsScan() {
    const container = document.getElementById('skills-scan-results');
    if (!container) return;
    const scan = state.skillsScanData;
    if (!scan || !Array.isArray(scan.items)) {
      container.hidden = true;
      container.textContent = '';
      return;
    }
    container.hidden = false;
    container.textContent = '';
    if (!scan.items.length) {
      const empty = document.createElement('span');
      empty.className = 'muted';
      empty.textContent = `No SKILL.md directories found in ${scan.dir}.`;
      container.appendChild(empty);
      return;
    }

    const toolbar = document.createElement('div');
    toolbar.className = 'orch-toolbar skills-toolbar';
    const summary = document.createElement('span');
    summary.className = 'muted';
    summary.textContent = `Found ${scan.items.length} skill(s) in ${scan.dir}`;
    toolbar.appendChild(summary);
    toolbar.appendChild(skillButton('Select all new', '', () => {
      state.skillsScanMarked.clear();
      for (const item of scan.items) {
        if (!item.imported) state.skillsScanMarked.add(item.path);
      }
      renderSkillsScan();
    }));
    toolbar.appendChild(skillButton('Clear', '', () => {
      state.skillsScanMarked.clear();
      renderSkillsScan();
    }));
    toolbar.appendChild(skillButton('Import selected', 'primary', async () => {
      const paths = [...state.skillsScanMarked];
      if (!paths.length) {
        showError('tick at least one skill to import', 'warn');
        return;
      }
      skillsStatus(`importing ${paths.length} skill(s)...`);
      try {
        const out = await apiFetch('/agents/api/skills/import-batch', {
          method: 'POST',
          body: JSON.stringify({ paths }),
        });
        const importedCount = Array.isArray(out.imported) ? out.imported.length : 0;
        const errCount = Array.isArray(out.errors) ? out.errors.length : 0;
        state.skillsScanMarked.clear();
        state.skillsScanData = null;
        renderSkillsScan();
        skillsStatus(errCount ? `imported ${importedCount}, ${errCount} failed` : `imported ${importedCount} skill(s)`);
        await refreshSkills();
      } catch (err) {
        skillsStatus(err.message || 'batch import failed');
      }
    }));
    container.appendChild(toolbar);

    for (const item of scan.items) {
      const row = document.createElement('div');
      row.className = 'skill-card';
      const head = document.createElement('div');
      head.className = 'skill-head';
      const tick = document.createElement('input');
      tick.type = 'checkbox';
      tick.setAttribute('aria-label', `Select ${item.name} for import`);
      tick.checked = state.skillsScanMarked.has(item.path);
      tick.addEventListener('change', () => {
        if (tick.checked) state.skillsScanMarked.add(item.path);
        else state.skillsScanMarked.delete(item.path);
      });
      head.appendChild(tick);
      const name = document.createElement('strong');
      name.textContent = item.name;
      head.appendChild(name);
      if (item.imported) {
        head.appendChild(badge(`imported (${item.state || 'known'})`, item.state === 'verified' ? 'provider-ok' : 'provider-warn'));
      }
      const size = document.createElement('span');
      size.className = 'muted skill-hash';
      size.textContent = `${item.bytes} bytes`;
      head.appendChild(size);
      row.appendChild(head);
      if (item.description) {
        const desc = document.createElement('div');
        desc.className = 'muted skill-meta';
        desc.textContent = item.description.slice(0, 180);
        row.appendChild(desc);
      }
      container.appendChild(row);
    }
  }

  async function refreshApprovals() {
    const data = await optionalGet('/agents/api/approvals?status=all');
    state.approvalsData = data || null;
    const sug = await optionalGet('/agents/api/approvals/suggestions');
    state.approvalsSuggestions = sug && Array.isArray(sug.suggestions) ? sug.suggestions : [];
    renderApprovals();
  }

  async function refreshMuse() {
    const data = await optionalGet('/agents/api/muse');
    if (!data) return;
    state.museData = data;
    if (state.pendingSelectMuseSlug) {
      const target = state.pendingSelectMuseSlug;
      state.pendingSelectMuseSlug = null;
      selectMuseAgent(target);
      return;
    }
    if (state.selectedMuseSlug) {
      const agent = getNormalizedMuseAgents().find((a) => a.slug === state.selectedMuseSlug);
      if (agent) renderMuseDetail(agent);
      updateDetailHeader();
    }
    renderMuseList();
  }

  async function refreshState() {
    try {
      const raw = await apiFetch('/agents/api/state');
      const snap = unwrapSnapshot(raw);
      state.snapshot = snap;
      state.lastUpdatedAt = Date.now();
      const ageEl = document.getElementById('snapshot-age');
      if (ageEl) ageEl.textContent = new Date().toLocaleTimeString();

      if (state.pendingSelectPaneId) {
        const target = state.pendingSelectPaneId;
        state.pendingSelectPaneId = null;
        const { allPanes } = getAllPanesFromSnapshot(snap);
        if (allPanes.some((p) => p && p.pane_id === target)) {
          selectPane(target);
          return;
        }
      }

      if (state.selectedPaneId) {
        const panes = Array.isArray(snap.panes) ? snap.panes : [];
        const agents = Array.isArray(snap.agents) ? snap.agents : [];
        const exists = panes.some((p) => p && p.pane_id === state.selectedPaneId)
          || agents.some((a) => a && a.pane_id === state.selectedPaneId);
        if (!exists) {
          selectPane(null);
        } else {
          updateDetailHeader();
        }
      }
      renderSidebar();
    } catch {
      // Error banner handled in apiFetch
    }
  }

  async function refreshAuditIfOpen() {
    const details = document.getElementById('audit-details');
    if (!details || !details.open) return;
    const list = document.getElementById('audit-list');
    if (!list) return;
    try {
      const data = await apiFetch('/agents/api/audit');
      list.textContent = '';
      const entries = Array.isArray(data.entries) ? data.entries : [];
      if (entries.length === 0) {
        const empty = document.createElement('span');
        empty.className = 'muted';
        empty.textContent = 'No audit entries yet.';
        list.appendChild(empty);
        return;
      }
      for (const e of entries) {
        const row = document.createElement('div');
        row.className = 'audit-row';
        const status = e.ok ? 'ok' : 'err';
        const panePart = e.paneId ? ` [${e.paneId}]` : '';
        row.textContent = `${e.ts} | ${e.ip} | ${e.action}${panePart} | ${status} | ${e.summary || ''}`;
        list.appendChild(row);
      }
    } catch {
      // Error banner handled
    }
  }

  async function sendKeyToPane(paneId, key) {
    if (!paneId) return;
    try {
      await apiFetch(`/agents/api/pane/${encodeURIComponent(paneId)}/keys`, {
        method: 'POST',
        body: JSON.stringify({ keys: [key] }),
      });
      if (state.selectedPaneId === paneId) {
        setTimeout(refreshPaneScreen, 200);
      }
      refreshState();
      refreshAuditIfOpen();
    } catch {
      // Error banner handled
    }
  }

  async function sendKey(key) {
    return sendKeyToPane(state.selectedPaneId, key);
  }

  async function sendPromptText(text) {
    const paneId = state.selectedPaneId;
    if (!paneId || !text || !text.trim()) return;
    await apiFetch(`/agents/api/pane/${encodeURIComponent(paneId)}/prompt`, {
      method: 'POST',
      body: JSON.stringify({ text }),
    });
    setTimeout(refreshPaneScreen, 300);
    refreshAuditIfOpen();
  }

  async function sendPrompt(evt) {
    evt.preventDefault();
    const paneId = state.selectedPaneId;
    const input = document.getElementById('prompt-input');
    const sendBtn = document.getElementById('prompt-send');
    if (!paneId || !input) return;

    const text = input.value;
    if (!text.trim()) {
      showError('Prompt cannot be empty', 'warn');
      return;
    }

    if (sendBtn) sendBtn.disabled = true;
    try {
      await sendPromptText(text);
      input.value = '';
    } catch {
      // Error banner handled
    } finally {
      if (sendBtn) sendBtn.disabled = false;
    }
  }

  function openCloseDialog() {
    const paneId = state.selectedPaneId;
    const dialog = document.getElementById('close-dialog');
    const msg = document.getElementById('close-dialog-msg');
    const input = document.getElementById('close-confirm-input');
    const submit = document.getElementById('close-submit');
    if (!paneId || !dialog || !msg || !input || !submit) return;

    msg.textContent = `Type "${paneId}" to permanently close this pane.`;
    input.value = '';
    submit.disabled = true;
    dialog.showModal();
    input.focus();
  }

  async function confirmClosePane() {
    const paneId = state.selectedPaneId;
    const dialog = document.getElementById('close-dialog');
    const input = document.getElementById('close-confirm-input');
    if (!paneId || !input || input.value !== paneId) return;

    try {
      await apiFetch(`/agents/api/pane/${encodeURIComponent(paneId)}/close`, {
        method: 'POST',
        body: JSON.stringify({ confirm: paneId }),
      });
      if (dialog && dialog.open) dialog.close();
      selectPane(null);
      refreshState();
      refreshAuditIfOpen();
    } catch {
      if (dialog && dialog.open) dialog.close();
    }
  }

  function findDeadShells() {
    if (!state.snapshot) return [];
    const { allPanes, agentByPane } = getAllPanesFromSnapshot(state.snapshot);
    return allPanes.filter((p) => {
      if (!p || !p.pane_id) return false;
      if (p.restore_error) return true;
      const agent = agentByPane.get(p.pane_id);
      const cwd = p.foreground_cwd || p.cwd || '';
      return !agent && /\(deleted\)\s*$/i.test(cwd);
    });
  }

  function openCleanShellsDialog() {
    const dead = findDeadShells();
    if (dead.length === 0) {
      showError('No dead shell panes found.', 'warn');
      return;
    }
    const dialog = document.getElementById('clean-shells-dialog');
    const msg = document.getElementById('clean-shells-msg');
    const list = document.getElementById('clean-shells-list');
    if (!dialog || !msg || !list) return;

    msg.textContent = `Close ${dead.length} dead shell pane(s)?`;
    list.textContent = '';
    for (const p of dead) {
      const row = document.createElement('div');
      row.className = 'audit-row';
      row.textContent = `${p.pane_id} | ${p.restore_error || p.foreground_cwd || p.cwd || 'dead shell'}`;
      list.appendChild(row);
    }
    dialog.showModal();
  }

  async function confirmCleanDeadShells() {
    const dead = findDeadShells();
    const dialog = document.getElementById('clean-shells-dialog');
    const btn = document.getElementById('clean-shells-confirm');
    if (btn) btn.disabled = true;
    try {
      for (const p of dead) {
        await apiFetch(`/agents/api/pane/${encodeURIComponent(p.pane_id)}/close`, {
          method: 'POST',
          body: JSON.stringify({ confirm: p.pane_id }),
        });
        if (state.selectedPaneId === p.pane_id) {
          selectPane(null);
        }
      }
      if (dialog && dialog.open) dialog.close();
      await refreshState();
      refreshAuditIfOpen();
    } catch {
      if (dialog && dialog.open) dialog.close();
    } finally {
      if (btn) btn.disabled = false;
    }
  }

  async function loadUser() {
    try {
      const me = await apiFetch('/agents/api/auth/me');
      const el = document.getElementById('user-info');
      if (el) {
        el.textContent = `${me.user} (${me.label || 'Passkey'})`;
      }
    } catch {
      // Handled by apiFetch
    }
  }

  async function savePaneRename(evt) {
    evt.preventDefault();
    const paneId = state.selectedPaneId;
    const input = document.getElementById('rename-input');
    const form = document.getElementById('rename-form');
    if (!paneId || !input) return;

    try {
      await apiFetch(`/agents/api/pane/${encodeURIComponent(paneId)}/rename`, {
        method: 'POST',
        body: JSON.stringify({ label: input.value }),
      });
      if (form) form.hidden = true;
      await refreshState();
      refreshAuditIfOpen();
    } catch {
      // Error banner handled
    }
  }

  async function startFreshAgent(evt) {
    evt.preventDefault();
    const paneId = state.selectedPaneId;
    const nameInput = document.getElementById('start-agent-name');
    const kindSelect = document.getElementById('start-agent-kind');
    const modelInput = document.getElementById('start-agent-model');
    const effortSelect = document.getElementById('start-agent-effort');
    const sessionSelect = document.getElementById('start-agent-session');
    const btn = document.getElementById('start-agent-btn');
    if (!paneId || !nameInput || !kindSelect) return;

    const name = nameInput.value.trim();
    const kind = kindSelect.value;
    if (!name) {
      showError('Agent slug is required', 'warn');
      return;
    }

    const payload = { name, kind };
    const model = modelInput ? modelInput.value.trim() : '';
    const effort = effortSelect ? effortSelect.value.trim() : '';
    const session = sessionSelect ? sessionSelect.value.trim() : '';
    if (model) payload.model = model;
    if (effort) payload.effort = effort;
    if (session) payload.session = session;

    if (btn) btn.disabled = true;
    try {
      await apiFetch(`/agents/api/pane/${encodeURIComponent(paneId)}/start`, {
        method: 'POST',
        body: JSON.stringify(payload),
      });
      delete nameInput.dataset.dirty;
      state.forceRecoveryOpen = false;
      const sessionBtn = document.getElementById('session-panel-toggle-btn');
      if (sessionBtn) sessionBtn.setAttribute('aria-pressed', 'false');
      await refreshState();
      setTimeout(refreshPaneScreen, 300);
      refreshAuditIfOpen();
    } catch {
      // Error banner handled
    } finally {
      if (btn) btn.disabled = false;
    }
  }

  async function splitCurrentPane(direction) {
    const paneId = state.selectedPaneId;
    if (!paneId) return;
    const { pane } = findSelectedContext();
    const cwd = pane && (pane.foreground_cwd || pane.cwd);
    const payload = { direction };
    if (cwd && !/\(deleted\)\s*$/i.test(cwd)) {
      payload.cwd = cwd.trim();
    }

    try {
      const res = await apiFetch(`/agents/api/pane/${encodeURIComponent(paneId)}/split`, {
        method: 'POST',
        body: JSON.stringify(payload),
      });
      await refreshState();
      if (res && res.paneId) {
        selectPane(res.paneId);
      }
      refreshAuditIfOpen();
    } catch {
      // Error banner handled
    }
  }

  async function saveMuseOverride(evt) {
    evt.preventDefault();
    const slug = state.selectedMuseSlug;
    const input = document.getElementById('muse-override-input');
    const btn = document.getElementById('muse-override-save');
    if (!slug || !input) return;
    if (btn) btn.disabled = true;
    try {
      await apiFetch('/agents/api/names/override', {
        method: 'POST',
        body: JSON.stringify({ slug, name: input.value }),
      });
      await refreshMuse();
    } catch {
      // Error banner handled
    } finally {
      if (btn) btn.disabled = false;
    }
  }

  async function toggleMuseOrchestrator() {
    const slug = state.selectedMuseSlug;
    const agent = getNormalizedMuseAgents().find((a) => a.slug === slug);
    const btn = document.getElementById('muse-orch-toggle');
    if (!slug || !agent) return;
    if (btn) btn.disabled = true;
    try {
      await apiFetch('/agents/api/names/orchestrator', {
        method: 'POST',
        body: JSON.stringify({ slug, enabled: !agent.isOrchestrator }),
      });
      await refreshMuse();
    } catch {
      // Error banner handled
    } finally {
      if (btn) btn.disabled = false;
    }
  }

  async function sendMuseMessage(evt) {
    evt.preventDefault();
    const slug = state.selectedMuseSlug;
    const subjectEl = document.getElementById('muse-msg-subject');
    const projectEl = document.getElementById('muse-msg-project');
    const bodyEl = document.getElementById('muse-msg-body');
    const sendBtn = document.getElementById('muse-msg-send');
    const statusEl = document.getElementById('muse-msg-status');
    if (!slug || !subjectEl || !bodyEl) return;

    const subject = subjectEl.value.trim();
    const body = bodyEl.value.trim();
    const project = (projectEl && projectEl.value.trim()) || 'muse';
    if (!subject || !body) {
      showError('Subject and message body are required.', 'warn');
      return;
    }

    if (sendBtn) sendBtn.disabled = true;
    try {
      await apiFetch('/agents/api/muse/message', {
        method: 'POST',
        body: JSON.stringify({ to: slug, subject, body, project }),
      });
      subjectEl.value = '';
      bodyEl.value = '';
      if (statusEl) statusEl.textContent = `Sent to ${slug} at ${new Date().toLocaleTimeString()}`;
      loadMuseInbox(slug);
      refreshAuditIfOpen();
    } catch {
      // Error banner handled
    } finally {
      if (sendBtn) sendBtn.disabled = false;
    }
  }

  function collapseAllGroups() {
    const { allPanes } = getAllPanesFromSnapshot(state.snapshot || {});
    const next = { muse: true };
    for (const p of allPanes) {
      if (!p) continue;
      const wsId = p.workspace_id || 'unknown';
      const tabId = p.tab_id || 'unknown';
      next[`ws:${wsId}`] = true;
      next[`tab:${wsId}:${tabId}`] = true;
    }
    const workers = state.registryData && Array.isArray(state.registryData.workers) ? state.registryData.workers : null;
    const treeApi = typeof window !== 'undefined' ? window.RoostrTree : null;
    if (workers && treeApi && typeof treeApi.buildOrchTree === 'function') {
      const tree = treeApi.buildOrchTree(state.snapshot || {}, workers);
      for (const node of tree.orchestrators) next[`orch:${node.id}`] = true;
    }
    state.collapsed = next;
    saveCollapsedState(state.collapsed);
    renderSidebar();
  }

  function expandAllGroups() {
    state.collapsed = {};
    saveCollapsedState(state.collapsed);
    renderSidebar();
  }

  async function signOut() {
    try {
      await apiFetch('/agents/api/auth/logout', { method: 'POST', body: '{}' });
    } catch {
      // Redirect regardless
    }
    window.location.assign('/agents/auth/login');
  }

  document.addEventListener('DOMContentLoaded', () => {
    const dismiss = document.getElementById('error-dismiss');
    if (dismiss) dismiss.addEventListener('click', clearError);

    const signOutBtn = document.getElementById('sign-out-btn');
    if (signOutBtn) signOutBtn.addEventListener('click', signOut);

    const sidebarToggle = document.getElementById('sidebar-toggle-btn');
    const mainLayout = document.getElementById('main-layout');
    if (sidebarToggle && mainLayout) {
      sidebarToggle.addEventListener('click', () => {
        state.sidebarCollapsed = !state.sidebarCollapsed;
        mainLayout.classList.toggle('sidebar-collapsed', state.sidebarCollapsed);
        sidebarToggle.setAttribute('aria-expanded', state.sidebarCollapsed ? 'false' : 'true');
      });
    }

    document.querySelectorAll('#view-tabs [data-view]').forEach((tabBtn) => {
      tabBtn.addEventListener('click', () => {
        state.viewMode = tabBtn.getAttribute('data-view') || 'all';
        document.querySelectorAll('#view-tabs [data-view]').forEach((b) => {
          const active = b === tabBtn;
          b.classList.toggle('active', active);
          b.setAttribute('aria-selected', active ? 'true' : 'false');
        });
        renderSidebar();
      });
    });

    const paneFilter = document.getElementById('pane-filter');
    if (paneFilter) {
      paneFilter.addEventListener('input', () => {
        state.filterText = paneFilter.value;
        renderSidebar();
      });
    }

    const statusFilter = document.getElementById('status-filter');
    if (statusFilter) {
      statusFilter.addEventListener('change', () => {
        state.statusFilter = statusFilter.value;
        renderSidebar();
      });
    }

    const collapseAllBtn = document.getElementById('collapse-all-btn');
    if (collapseAllBtn) collapseAllBtn.addEventListener('click', collapseAllGroups);

    const expandAllBtn = document.getElementById('expand-all-btn');
    if (expandAllBtn) expandAllBtn.addEventListener('click', expandAllGroups);

    const cleanShellsBtn = document.getElementById('clean-dead-shells-btn');
    if (cleanShellsBtn) cleanShellsBtn.addEventListener('click', openCleanShellsDialog);

    const cleanShellsCancel = document.getElementById('clean-shells-cancel');
    const cleanShellsDialog = document.getElementById('clean-shells-dialog');
    if (cleanShellsCancel && cleanShellsDialog) {
      cleanShellsCancel.addEventListener('click', () => cleanShellsDialog.close());
    }
    const cleanShellsConfirm = document.getElementById('clean-shells-confirm');
    if (cleanShellsConfirm) cleanShellsConfirm.addEventListener('click', confirmCleanDeadShells);

    document.querySelectorAll('[data-key]').forEach((btn) => {
      btn.addEventListener('click', () => {
        const key = btn.getAttribute('data-key');
        if (key) sendKey(key);
      });
    });

    document.querySelectorAll('[data-prompt]').forEach((btn) => {
      btn.addEventListener('click', () => {
        const text = btn.getAttribute('data-prompt');
        if (text) sendPromptText(text).catch(() => {});
      });
    });

    const promptForm = document.getElementById('prompt-form');
    if (promptForm) promptForm.addEventListener('submit', sendPrompt);

    const closeBtn = document.getElementById('close-pane-btn');
    if (closeBtn) closeBtn.addEventListener('click', openCloseDialog);

    const recoveryCloseBtn = document.getElementById('recovery-close-btn');
    if (recoveryCloseBtn) recoveryCloseBtn.addEventListener('click', openCloseDialog);

    const sessionToggleBtn = document.getElementById('session-panel-toggle-btn');
    if (sessionToggleBtn) {
      sessionToggleBtn.addEventListener('click', () => {
        state.forceRecoveryOpen = !state.forceRecoveryOpen;
        sessionToggleBtn.setAttribute('aria-pressed', state.forceRecoveryOpen ? 'true' : 'false');
        updateRecoveryPanel(state.lastScreenText);
      });
    }

    const sessionSelect = document.getElementById('start-agent-session');
    if (sessionSelect) {
      sessionSelect.addEventListener('change', () => {
        updateStartButtonLabel();
        const sid = sessionSelect.value;
        if (sid) {
          const found = getSavedSessionsList().find((s) => (s.sessionId || s.session || s.id) === sid);
          if (found) applySessionFieldsToForm(found);
        }
      });
    }

    const splitRightBtn = document.getElementById('split-right-btn');
    if (splitRightBtn) splitRightBtn.addEventListener('click', () => splitCurrentPane('right'));

    const splitDownBtn = document.getElementById('split-down-btn');
    if (splitDownBtn) splitDownBtn.addEventListener('click', () => splitCurrentPane('down'));

    const renameToggle = document.getElementById('rename-toggle-btn');
    const renameForm = document.getElementById('rename-form');
    const renameInput = document.getElementById('rename-input');
    const renameCancel = document.getElementById('rename-cancel');
    if (renameToggle && renameForm && renameInput) {
      renameToggle.addEventListener('click', () => {
        const { pane } = findSelectedContext();
        renameInput.value = (pane && pane.label) || '';
        renameForm.hidden = !renameForm.hidden;
        if (!renameForm.hidden) renameInput.focus();
      });
      renameForm.addEventListener('submit', savePaneRename);
    }
    if (renameCancel && renameForm) {
      renameCancel.addEventListener('click', () => {
        renameForm.hidden = true;
      });
    }

    const wrapToggle = document.getElementById('wrap-toggle-btn');
    const paneScreen = document.getElementById('pane-screen');
    if (wrapToggle && paneScreen) {
      wrapToggle.addEventListener('click', () => {
        state.wrapScreen = !state.wrapScreen;
        paneScreen.classList.toggle('wrap', state.wrapScreen);
        wrapToggle.textContent = state.wrapScreen ? 'Wrap: On' : 'Wrap: Off';
        wrapToggle.setAttribute('aria-pressed', state.wrapScreen ? 'true' : 'false');
      });
    }

    const startForm = document.getElementById('start-agent-form');
    const startName = document.getElementById('start-agent-name');
    if (startName) {
      startName.addEventListener('input', () => {
        startName.dataset.dirty = '1';
      });
    }
    if (startForm) startForm.addEventListener('submit', startFreshAgent);

    const closeInput = document.getElementById('close-confirm-input');
    const closeSubmit = document.getElementById('close-submit');
    if (closeInput && closeSubmit) {
      closeInput.addEventListener('input', () => {
        closeSubmit.disabled = closeInput.value !== state.selectedPaneId;
      });
      closeSubmit.addEventListener('click', confirmClosePane);
    }

    const closeCancel = document.getElementById('close-cancel');
    const closeDialog = document.getElementById('close-dialog');
    if (closeCancel && closeDialog) {
      closeCancel.addEventListener('click', () => closeDialog.close());
    }

    const museOverrideForm = document.getElementById('muse-override-form');
    if (museOverrideForm) museOverrideForm.addEventListener('submit', saveMuseOverride);

    const museOrchToggle = document.getElementById('muse-orch-toggle');
    if (museOrchToggle) museOrchToggle.addEventListener('click', toggleMuseOrchestrator);

    const museMessageForm = document.getElementById('muse-message-form');
    if (museMessageForm) museMessageForm.addEventListener('submit', sendMuseMessage);

    const museInboxRefreshBtn = document.getElementById('muse-inbox-refresh-btn');
    if (museInboxRefreshBtn) {
      museInboxRefreshBtn.addEventListener('click', () => {
        if (state.selectedMuseSlug) loadMuseInbox(state.selectedMuseSlug);
      });
    }

    const captureBackupBtn = document.getElementById('capture-backup-btn');
    if (captureBackupBtn) {
      captureBackupBtn.addEventListener('click', captureBackupNow);
    }

    const restoreWorkspaceForm = document.getElementById('restore-workspace-form');
    if (restoreWorkspaceForm) {
      restoreWorkspaceForm.addEventListener('submit', (evt) => {
        evt.preventDefault();
        const wsSelect = document.getElementById('restore-workspace-select');
        const modeSelect = document.getElementById('restore-mode-select');
        const restoreBtn = document.getElementById('restore-workspace-btn');
        const ws = wsSelect ? wsSelect.value : 'all';
        const mode = modeSelect ? modeSelect.value : 'sessions';
        restoreWorkspace(ws, mode, restoreBtn);
      });
    }

    const orchDetails = document.getElementById('orchestration-details');
    if (orchDetails) {
      orchDetails.addEventListener('toggle', () => {
        if (orchDetails.open) renderOrchestrationDrawer();
      });
    }

    const auditDetails = document.getElementById('audit-details');
    if (auditDetails) {
      auditDetails.addEventListener('toggle', () => {
        if (auditDetails.open) refreshAuditIfOpen();
      });
    }

    const registryDetails = document.getElementById('registry-details');
    if (registryDetails) {
      registryDetails.addEventListener('toggle', () => {
        if (registryDetails.open) refreshRegistry();
      });
    }

    ensureSpawnStyles();
    ensureSpawnUi();

    const approvalsDetails = document.getElementById('approvals-details');
    if (approvalsDetails) {
      approvalsDetails.addEventListener('toggle', () => {
        if (approvalsDetails.open) refreshApprovals();
      });
    }

    const approvalsRefreshBtn = document.getElementById('approvals-refresh-btn');
    if (approvalsRefreshBtn) {
      approvalsRefreshBtn.addEventListener('click', refreshApprovals);
    }

    const skillsDetails = document.getElementById('skills-details');
    if (skillsDetails) {
      skillsDetails.addEventListener('toggle', () => {
        if (skillsDetails.open) refreshSkills();
      });
    }
    const workflowsDetails = document.getElementById('workflows-details');
    if (workflowsDetails) {
      workflowsDetails.addEventListener('toggle', () => {
        if (workflowsDetails.open) refreshWorkflows();
      });
    }
    const workflowsRefreshBtn = document.getElementById('workflows-refresh-btn');
    if (workflowsRefreshBtn) workflowsRefreshBtn.addEventListener('click', refreshWorkflows);
    const workflowsSyncIndexBtn = document.getElementById('workflows-sync-index-btn');
    if (workflowsSyncIndexBtn) {
      workflowsSyncIndexBtn.addEventListener('click', async () => {
        workflowsStatus('syncing context index...');
        try {
          const out = await apiFetch('/agents/api/workflows/sync-index', { method: 'POST', body: '{}' });
          workflowsStatus(`indexed ${out.counts.skills} skills, ${out.counts.workflows} workflows`);
        } catch (e) {
          workflowsStatus((e && e.message) || 'sync index failed');
        }
      });
    }
    const workflowsIntakeForm = document.getElementById('workflows-intake-form');
    if (workflowsIntakeForm) {
      workflowsIntakeForm.addEventListener('submit', async (evt) => {
        evt.preventDefault();
        const inputEl = document.getElementById('workflows-intake-input');
        const resultsEl = document.getElementById('workflows-intake-results');
        const target = inputEl ? inputEl.value.trim() : '';
        if (!target) return;
        workflowsStatus('evaluating repo...');
        try {
          const stepUpToken = await requestStepUp();
          const out = await apiFetch('/agents/api/workflows/intake', {
            method: 'POST',
            body: JSON.stringify({ path: target, stepUpToken }),
          });
          const ev = out.evaluation || { summary: {}, items: [] };
          workflowsStatus(`evaluated ${ev.summary.total || 0}: ${ev.summary.keep || 0} keep, ${ev.summary.overlap || 0} overlap, ${ev.summary.skip || 0} skip`);
          if (resultsEl) {
            resultsEl.hidden = false;
            resultsEl.textContent = '';
            for (const item of ev.items || []) {
              const card = document.createElement('div');
              card.className = 'skill-card';
              const label = document.createElement('span');
              label.textContent = `[${item.verdict}] ${item.name} (${item.kind}, ${item.bytes}B) — ${item.reason}`;
              card.appendChild(label);
              if (item.verdict !== 'skip') {
                const btn = document.createElement('button');
                btn.type = 'button';
                btn.className = 'small primary';
                btn.textContent = 'Import';
                btn.addEventListener('click', async () => {
                  const endpoint = item.kind === 'skill' ? '/agents/api/skills/import' : '/agents/api/workflows/import';
                  const tok = item.kind === 'skill' ? undefined : await requestStepUp();
                  await apiFetch(endpoint, { method: 'POST', body: JSON.stringify({ path: item.path, stepUpToken: tok }) });
                  workflowsStatus(`imported ${item.name}`);
                  refreshWorkflows();
                  refreshSkills();
                });
                card.appendChild(btn);
              }
              resultsEl.appendChild(card);
            }
          }
        } catch (e) {
          workflowsStatus((e && e.message) || 'evaluation failed');
        }
      });
    }
    const workflowsImportForm = document.getElementById('workflows-import-form');
    if (workflowsImportForm) {
      workflowsImportForm.addEventListener('submit', async (evt) => {
        evt.preventDefault();
        const pathEl = document.getElementById('workflows-import-path');
        const subdirEl = document.getElementById('workflows-import-subdir');
        const p = pathEl ? pathEl.value.trim() : '';
        if (!p) return;
        workflowsStatus('importing...');
        try {
          const stepUpToken = await requestStepUp();
          const out = await apiFetch('/agents/api/workflows/import', {
            method: 'POST',
            body: JSON.stringify({ path: p, subdir: subdirEl ? subdirEl.value.trim() : '', stepUpToken }),
          });
          workflowsStatus(`imported ${out.name} (${out.kind}) ${out.hash.slice(0, 10)}`);
          if (pathEl) pathEl.value = '';
          refreshWorkflows();
        } catch (e) {
          workflowsStatus((e && e.message) || 'import failed');
        }
      });
    }
    const skillsRefreshBtn = document.getElementById('skills-refresh-btn');
    if (skillsRefreshBtn) skillsRefreshBtn.addEventListener('click', refreshSkills);
    const skillsBulkBtn = document.getElementById('skills-bulk-btn');
    if (skillsBulkBtn) {
      skillsBulkBtn.addEventListener('click', () => {
        const items = (Array.isArray(state.skillsData && state.skillsData.skills) ? state.skillsData.skills : [])
          .filter((s) => state.skillsMarked.has(s.name) && s.latest && s.latest.state === 'unverified')
          .map((s) => ({ name: s.name, hash: s.latest.hash }));
        verifySkillItems(items, 'bulk verification');
      });
    }
    const skillsImportForm = document.getElementById('skills-import-form');
    if (skillsImportForm) {
      skillsImportForm.addEventListener('submit', async (evt) => {
        evt.preventDefault();
        const pathEl = document.getElementById('skills-import-path');
        const subdirEl = document.getElementById('skills-import-subdir');
        const btn = document.getElementById('skills-import-btn');
        const path = pathEl ? pathEl.value.trim() : '';
        if (!path) return;
        if (btn) btn.disabled = true;
        skillsStatus('importing...');
        try {
          const out = await apiFetch('/agents/api/skills/import', {
            method: 'POST',
            body: JSON.stringify({ path, subdir: subdirEl ? subdirEl.value.trim() : '' }),
          });
          skillsStatus(`imported ${out.name} ${out.hash.slice(0, 10)} (${out.state})`);
          if (pathEl) pathEl.value = '';
          if (subdirEl) subdirEl.value = '';
          await refreshSkills();
        } catch {
          // The banner is handled by apiFetch.
        } finally {
          if (btn) btn.disabled = false;
        }
      });
    }
    const skillsScanForm = document.getElementById('skills-scan-form');
    if (skillsScanForm) {
      skillsScanForm.addEventListener('submit', async (evt) => {
        evt.preventDefault();
        const dirEl = document.getElementById('skills-scan-dir');
        const btn = document.getElementById('skills-scan-btn');
        const dir = dirEl ? dirEl.value.trim() : '';
        if (!dir) return;
        if (btn) btn.disabled = true;
        skillsStatus('scanning...');
        try {
          const out = await apiFetch('/agents/api/skills/scan', {
            method: 'POST',
            body: JSON.stringify({ dir }),
          });
          state.skillsScanData = out;
          state.skillsScanMarked.clear();
          for (const item of (out && Array.isArray(out.items) ? out.items : [])) {
            if (!item.imported) state.skillsScanMarked.add(item.path);
          }
          renderSkillsScan();
          skillsStatus(`found ${out.items ? out.items.length : 0} skill(s)`);
        } catch (err) {
          skillsStatus(err.message || 'scan failed');
        } finally {
          if (btn) btn.disabled = false;
        }
      });
    }

    const sessionsDetails = document.getElementById('sessions-details');
    if (sessionsDetails) {
      sessionsDetails.addEventListener('toggle', () => {
        if (sessionsDetails.open) refreshActiveSessions();
      });
    }
    const sessionsRefreshBtn = document.getElementById('sessions-refresh-btn');
    if (sessionsRefreshBtn) {
      sessionsRefreshBtn.addEventListener('click', refreshActiveSessions);
    }
    const sessionsLimit = document.getElementById('sessions-limit');
    if (sessionsLimit) {
      sessionsLimit.addEventListener('change', refreshActiveSessions);
    }

    const decisionLogDetails = document.getElementById('decision-log-details');
    if (decisionLogDetails) {
      decisionLogDetails.addEventListener('toggle', () => {
        if (decisionLogDetails.open) {
          renderDecisionLog(state.approvalsData ? state.approvalsData.decisions : []);
        }
      });
    }

    const registryRefreshBtn = document.getElementById('registry-refresh-btn');
    if (registryRefreshBtn) {
      registryRefreshBtn.addEventListener('click', refreshRegistry);
    }

    const sortRamBtn = document.getElementById('sort-ram-btn');
    if (sortRamBtn) {
      sortRamBtn.addEventListener('click', () => {
        state.sortByRam = !state.sortByRam;
        sortRamBtn.textContent = state.sortByRam ? 'Sort by RAM: On' : 'Sort by RAM: Off';
        sortRamBtn.setAttribute('aria-pressed', state.sortByRam ? 'true' : 'false');
        renderRegistry();
      });
    }

    document.querySelectorAll('#page-tabs [data-page]').forEach((btn) => {
      btn.addEventListener('click', () => setPageView(btn.getAttribute('data-page')));
    });

    window.addEventListener('hashchange', () => setPageView(pageFromHash(), { fromHash: true }));

    const modelsMinRuns = document.getElementById('models-min-runs');
    if (modelsMinRuns) {
      modelsMinRuns.addEventListener('change', () => {
        state.modelsMinRuns = Number(modelsMinRuns.value) || 0;
        renderModels();
      });
    }
    for (const id of ['models-tool-filter', 'models-effort-filter']) {
      const el = document.getElementById(id);
      if (el) el.addEventListener('change', renderModels);
    }
    const modelsRefreshBtn = document.getElementById('models-refresh-btn');
    if (modelsRefreshBtn) modelsRefreshBtn.addEventListener('click', refreshModels);
    const modelsDetails = document.getElementById('models-details');
    if (modelsDetails) {
      modelsDetails.addEventListener('toggle', () => {
        if (modelsDetails.open) refreshModels();
      });
    }

    setPageView(pageFromHash(), { initial: true });
    refreshModels();

    loadUser();
    refreshState();
    refreshSessions();
    refreshMuse();
    refreshRegistry();
    refreshApprovals();
    refreshActiveSessions();
    refreshSkills();
    state.snapshotTimer = setInterval(() => {
      refreshState();
      refreshSessions();
      refreshMuse();
      refreshRegistry();
      refreshApprovals();
      if (state.pageView === 'sessions') refreshActiveSessions();
      if (state.pageView === 'skills') refreshSkills();
      if (state.pageView === 'workflows') refreshWorkflows();
    }, STATE_POLL_MS);
  });

  if (typeof window !== 'undefined') {
    window.__roostrModels = {
      state,
      normalizeModelsPayload,
      modelsRows,
      costPerPass,
      pinTargets,
      pinnedTargets,
      renderModels,
      refreshModels,
    };
  }
})();
