'use strict';

const { describe, it } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');

const { buildOrchTree, isOrchestratorRole } = require('../public/control/tree.js');

const CONTROL_DIR = path.join(__dirname, '..', 'public', 'control');

function pane(id, extra = {}) {
  return Object.assign({ pane_id: id, workspace_id: 'ws1', tab_id: 'tab1' }, extra);
}

function worker(id, extra = {}) {
  return Object.assign({ id, owner: null, orchestrator: null, role: 'worker', parentId: null, state: 'working' }, extra);
}

describe('isOrchestratorRole', () => {
  it('accepts orchestrator and head-honcho, case insensitive', () => {
    assert.equal(isOrchestratorRole('orchestrator'), true);
    assert.equal(isOrchestratorRole('Head-Honcho'), true);
    assert.equal(isOrchestratorRole('worker'), false);
    assert.equal(isOrchestratorRole(null), false);
  });
});

describe('buildOrchTree', () => {
  it('groups one orchestrator with two workers and counts the blocked one', () => {
    const snapshot = { panes: [pane('lead'), pane('w1'), pane('w2')] };
    const workers = [
      worker('lead', { role: 'orchestrator', owner: 'Danny' }),
      worker('w1', { parentId: 'lead', state: 'working' }),
      worker('w2', { parentId: 'lead', state: 'waiting-approval' }),
    ];

    const tree = buildOrchTree(snapshot, workers);

    assert.equal(tree.orchestrators.length, 1);
    const node = tree.orchestrators[0];
    assert.equal(node.paneId, 'lead');
    assert.equal(node.name, 'Danny');
    assert.equal(node.counts.total, 2);
    assert.equal(node.counts.blocked, 1);
    assert.deepEqual(node.children.map((c) => c.paneId).sort(), ['w1', 'w2']);
    assert.equal(node.children.find((c) => c.paneId === 'w2').status, 'blocked');
    assert.equal(tree.unclassified.length, 0);
  });

  it('keeps two orchestrators separate, with no worker leak', () => {
    const snapshot = { panes: [pane('lead-a'), pane('lead-b'), pane('wa'), pane('wb')] };
    const workers = [
      worker('lead-a', { role: 'orchestrator', owner: 'Alpha' }),
      worker('lead-b', { role: 'orchestrator', owner: 'Bravo' }),
      worker('wa', { parentId: 'lead-a' }),
      worker('wb', { parentId: 'lead-b' }),
    ];

    const tree = buildOrchTree(snapshot, workers);

    assert.equal(tree.orchestrators.length, 2);
    const a = tree.orchestrators.find((n) => n.paneId === 'lead-a');
    const b = tree.orchestrators.find((n) => n.paneId === 'lead-b');
    assert.deepEqual(a.children.map((c) => c.paneId), ['wa']);
    assert.deepEqual(b.children.map((c) => c.paneId), ['wb']);
  });

  it('matches a parent by the orchestrator or owner string when parentId is missing', () => {
    const snapshot = { panes: [pane('lead'), pane('w1'), pane('w2')] };
    const workers = [
      worker('lead', { role: 'orchestrator', owner: 'Chief' }),
      worker('w1', { orchestrator: 'Chief' }),
      worker('w2', { owner: 'lead' }),
    ];

    const tree = buildOrchTree(snapshot, workers);

    const node = tree.orchestrators[0];
    assert.deepEqual(node.children.map((c) => c.paneId).sort(), ['w1', 'w2']);
  });

  it('keeps a pane with no registry row visible as unclassified', () => {
    const snapshot = { panes: [pane('lead'), pane('orphan')] };
    const workers = [worker('lead', { role: 'orchestrator', owner: 'Chief' })];

    const tree = buildOrchTree(snapshot, workers);

    assert.equal(tree.orchestrators.length, 1);
    assert.deepEqual(tree.unclassified.map((p) => p.paneId), ['orphan']);
  });

  it('does not invent a registry worker that has no pane', () => {
    const snapshot = { panes: [pane('lead')] };
    const workers = [
      worker('lead', { role: 'orchestrator', owner: 'Chief' }),
      worker('ghost', { parentId: 'lead', state: 'working' }),
    ];

    const tree = buildOrchTree(snapshot, workers);

    const node = tree.orchestrators[0];
    assert.deepEqual(node.children, []);
    assert.equal(tree.unclassified.some((p) => p.paneId === 'ghost'), false);
    assert.equal(node.counts.total, 0);
  });

  it('sorts an orchestrator with blocked children first', () => {
    const snapshot = { panes: [pane('quiet'), pane('busy'), pane('w1'), pane('w2')] };
    const workers = [
      worker('quiet', { role: 'orchestrator', owner: 'Zeta' }),
      worker('busy', { role: 'orchestrator', owner: 'Alpha' }),
      worker('w1', { parentId: 'busy', state: 'failed' }),
      worker('w2', { parentId: 'quiet', state: 'working' }),
    ];

    const tree = buildOrchTree(snapshot, workers);

    assert.deepEqual(tree.orchestrators.map((n) => n.paneId), ['busy', 'quiet']);
  });
});

describe('control index.html wiring', () => {
  const html = fs.readFileSync(path.join(CONTROL_DIR, 'index.html'), 'utf8');

  it('loads tree.js before app.js', () => {
    const treeIdx = html.indexOf('/agents/control/tree.js');
    const appIdx = html.indexOf('/agents/control/app.js');
    assert.ok(treeIdx !== -1, 'tree.js script tag is present');
    assert.ok(appIdx !== -1, 'app.js script tag is present');
    assert.ok(treeIdx < appIdx, 'tree.js loads before app.js');
  });

  it('keeps every page pill with a data-page value', () => {
    const pages = [...html.matchAll(/data-page="([a-z]+)"/g)].map((m) => m[1]);
    assert.deepEqual(pages.sort(), ['approvals', 'models', 'monitor', 'sessions', 'skills', 'workflows']);
  });
});
