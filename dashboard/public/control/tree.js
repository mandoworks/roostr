'use strict';

// Orchestrator tree builder for the control dashboard sidebar.
//
// Pure: a Herdr snapshot plus the standalone registry workers in, an ordered
// tree out. It runs unchanged in the browser (attached to window.RoostrTree)
// and under node:test (exported through module.exports). This mirrors the join
// rules in src/board/model.js::buildTree without editing it:
//
//   - a pane is an orchestrator when its registry row (or the pane itself)
//     carries role `orchestrator` or `head-honcho`;
//   - a worker belongs to the orchestrator named by `parentId`, else by an
//     `orchestrator` or `owner` string matching the orchestrator's id or name,
//     case insensitive;
//   - a pane with no registry row stays visible as an unclassified pane, and a
//     registry worker with no pane is never invented into the tree.

(function () {
  const ORCH_ROLES = ['orchestrator', 'head-honcho'];
  const BAD_STATUSES = ['blocked', 'failed'];

  function normalizeKey(value) {
    return String(value == null ? '' : value).trim().toLowerCase();
  }

  function isOrchestratorRole(role) {
    return ORCH_ROLES.includes(normalizeKey(role));
  }

  function paneIdOf(pane) {
    return pane && typeof pane.pane_id === 'string' ? pane.pane_id : (pane && pane.pane_id ? String(pane.pane_id) : null);
  }

  function paneName(pane, agent, worker) {
    const agentName = agent && (agent.name || (agent.tokens && agent.tokens.name));
    const raw = agentName
      || (pane && pane.label)
      || (worker && worker.owner)
      || (pane && paneIdOf(pane))
      || (worker && worker.id)
      || '';
    return String(raw).trim();
  }

  // The one status word a row shows. A registry row is authoritative when the
  // pane is silent; a waiting approval is blocked, never working.
  function paneStatus(pane, worker) {
    if (worker && worker.state === 'waiting-approval') return 'blocked';
    if (pane && pane.restore_error) return 'restore error';
    if (pane && pane.agent_status && pane.agent_status !== 'unknown') return pane.agent_status;
    if (worker && worker.state) return worker.state;
    return 'shell';
  }

  function isBadStatus(status) {
    return BAD_STATUSES.includes(status);
  }

  // Gather the panes the sidebar can show: every snapshot pane plus an agent
  // that has no pane record, so nothing Herdr knows about is dropped.
  function gatherPanes(snapshot) {
    const snap = snapshot && typeof snapshot === 'object' ? snapshot : {};
    const panes = Array.isArray(snap.panes) ? snap.panes.filter((p) => p && paneIdOf(p)) : [];
    const agents = Array.isArray(snap.agents) ? snap.agents.filter((a) => a && a.pane_id) : [];
    const seen = new Set(panes.map((p) => paneIdOf(p)));
    for (const a of agents) {
      if (!seen.has(String(a.pane_id))) {
        panes.push({ pane_id: String(a.pane_id), workspace_id: a.workspace_id, tab_id: a.tab_id });
        seen.add(String(a.pane_id));
      }
    }
    const agentByPane = new Map();
    for (const a of agents) agentByPane.set(String(a.pane_id), a);
    return { panes, agentByPane };
  }

  function buildOrchTree(snapshot, workers) {
    const { panes, agentByPane } = gatherPanes(snapshot);
    const list = Array.isArray(workers) ? workers.filter((w) => w && w.id) : [];

    // A registry row's id is the pane id for pane-mode records; match on it.
    const workerById = new Map();
    for (const w of list) workerById.set(String(w.id), w);
    const workerByPane = new Map();
    for (const p of panes) {
      const w = workerById.get(String(paneIdOf(p)));
      if (w) workerByPane.set(String(paneIdOf(p)), w);
    }

    const roleOf = (pane, worker) => normalizeKey((worker && worker.role) || (pane && pane.role));

    // Index every orchestrator by pane id, registry id, name and owner so a
    // parentId, `orchestrator` or `owner` string can find it.
    const orchestrators = [];
    const nodeByKey = new Map();
    const indexNode = (node, key) => {
      const k = normalizeKey(key);
      if (k && !nodeByKey.has(k)) nodeByKey.set(k, node);
    };
    for (const p of panes) {
      const pid = String(paneIdOf(p));
      const worker = workerByPane.get(pid) || null;
      if (!isOrchestratorRole(roleOf(p, worker))) continue;
      const node = {
        id: pid,
        paneId: pid,
        pane: p,
        worker,
        role: normalizeKey((worker && worker.role) || (p && p.role)),
        name: paneName(p, agentByPane.get(pid), worker),
        status: paneStatus(p, worker),
        children: [],
      };
      orchestrators.push(node);
      indexNode(node, pid);
      if (worker && worker.id) indexNode(node, worker.id);
      indexNode(node, node.name);
      if (worker && worker.owner) indexNode(node, worker.owner);
    }

    const unclassified = [];
    for (const p of panes) {
      const pid = String(paneIdOf(p));
      const worker = workerByPane.get(pid) || null;
      if (isOrchestratorRole(roleOf(p, worker))) continue;

      let parent = null;
      if (worker && worker.parentId) parent = nodeByKey.get(normalizeKey(worker.parentId)) || null;
      if (!parent && worker) {
        const ownerKey = normalizeKey(worker.orchestrator || worker.owner);
        if (ownerKey) parent = nodeByKey.get(ownerKey) || null;
      }

      const entry = {
        paneId: pid,
        pane: p,
        worker,
        name: paneName(p, agentByPane.get(pid), worker),
        status: paneStatus(p, worker),
      };
      if (parent) parent.children.push(entry);
      else unclassified.push(entry);
    }

    for (const node of orchestrators) {
      let blocked = 0;
      let active = 0;
      for (const c of node.children) {
        if (isBadStatus(c.status)) blocked += 1;
        else if (c.status === 'working') active += 1;
      }
      node.counts = { total: node.children.length, blocked, active };
    }

    // A lead in trouble sorts first, then by name, so the operator sees the
    // orchestrator that needs a human before the quiet ones.
    orchestrators.sort((a, b) => (b.counts.blocked > 0 ? 1 : 0) - (a.counts.blocked > 0 ? 1 : 0)
      || a.name.localeCompare(b.name));

    return { orchestrators, unclassified };
  }

  const api = { ORCH_ROLES, buildOrchTree, isOrchestratorRole, paneStatus };

  if (typeof window !== 'undefined') window.RoostrTree = api;
  if (typeof module !== 'undefined' && module.exports) module.exports = api;
})();
