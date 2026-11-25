'use strict';

// Server-rendered HTML for the personal board. Every dynamic value goes through
// escapeHtml; the only client behaviour is the wiring in board.js.

const { escapeHtml, formatInt, formatPercent, formatCost, formatDay } = require('./render');

function statusLine() {
  return '<p class="status" id="status" role="status" aria-live="polite"></p>';
}

function panel(title, body, className) {
  return `<section class="panel${className ? ` ${className}` : ''}"><h2>${escapeHtml(title)}</h2>${body}</section>`;
}

function formatDuration(value) {
  if (value === null || value === undefined) return 'n/a';
  const seconds = Number(value) / 1000;
  if (!Number.isFinite(seconds) || seconds < 0) return 'n/a';
  if (seconds < 60) return `${seconds.toFixed(1)}s`;
  const whole = Math.round(seconds);
  return `${Math.floor(whole / 60)}m ${whole % 60}s`;
}

function signInMain(expired) {
  return panel(
    'Sign in with email',
    [
      expired ? '<p class="status" data-tone="bad">That link was already used or has expired. Ask for a new one.</p>' : '',
      '<p>We send a one-time link that is valid for 15 minutes. No password, and no account exists until you ask for it.</p>',
      '<form data-form="email">',
      '<div class="form-row">',
      '<label class="field" for="signin-email">Email<input id="signin-email" type="email" data-email autocomplete="email" required></label>',
      '<button type="submit">Email me a link</button>',
      '</div>',
      '</form>',
      '<p class="hint">Five links per hour per address.</p>',
      statusLine(),
    ].join('')
  );
}

function errorMain(message) {
  return panel(
    'Your runs',
    [
      `<p class="status" data-tone="bad">${escapeHtml(message)}</p>`,
      '<p>The page still works: the public leaderboard, settings, export and sign-out are in the bar above. Reload to try the runs again.</p>',
    ].join('')
  );
}

function stat(label, value) {
  return `<div class="stat"><dt>${escapeHtml(label)}</dt><dd>${escapeHtml(value)}</dd></div>`;
}

function statsPanel(totals) {
  return panel(
    'Totals',
    [
      '<dl class="stats">',
      stat('Runs', formatInt(totals.runs)),
      stat('First-try pass rate', formatPercent(totals.passRate)),
      stat('Rework', formatInt(totals.rework)),
      stat('Spend', formatCost(totals.spendUsd)),
      stat('Verified share', formatPercent(totals.verifiedShare)),
      '</dl>',
      '<p class="hint">First-try pass is a pass with no rework. Verified share is runs on a key some account claimed.</p>',
    ].join('')
  );
}

function keysPanel(keys) {
  const list = keys.length
    ? `<ul class="keys">${keys
        .map(
          (key) =>
            `<li><span class="handle" title="${escapeHtml(key.id)}">${escapeHtml(key.handle || key.id)}</span></li>`
        )
        .join('')}</ul>`
    : '<p class="empty">No key is claimed yet. Everything below stays empty until one is.</p>';
  return panel(
    'Claimed keys',
    [
      '<p>Runs are counted only through these keys. Several people can claim the same key on a shared install.</p>',
      list,
      '<form data-form="claim">',
      '<div class="form-row">',
      '<label class="field" for="claim-key">Claim another by key id<input id="claim-key" name="keyId" type="text" spellcheck="false" autocomplete="off" placeholder="00000000-0000-4000-8000-000000000000" required></label>',
      '<button type="submit">Claim key</button>',
      '</div>',
      '</form>',
      statusLine(),
    ].join('')
  );
}

function breakdownRow(row) {
  return [
    '<tr>',
    `<td data-label="Tool">${escapeHtml(row.tool)}</td>`,
    `<td data-label="Model" class="model">${escapeHtml(row.model)}</td>`,
    `<td data-label="Effort"><span class="tag">${escapeHtml(row.effort)}</span></td>`,
    `<td data-label="Runs" class="num">${escapeHtml(formatInt(row.runs))}</td>`,
    `<td data-label="Pass rate" class="num">${escapeHtml(formatPercent(row.passRate))}</td>`,
    `<td data-label="Spend" class="num">${escapeHtml(formatCost(row.spendUsd))}</td>`,
    `<td data-label="Rework" class="num">${escapeHtml(formatInt(row.rework))}</td>`,
    '</tr>',
  ].join('');
}

function breakdownPanel(breakdown) {
  const body = breakdown.length
    ? [
        '<div class="scroll">',
        '<table>',
        '<caption>Your runs by tool, model and effort</caption>',
        '<thead><tr>',
        '<th scope="col" aria-sort="none">Tool</th>',
        '<th scope="col" aria-sort="none">Model</th>',
        '<th scope="col" aria-sort="none">Effort</th>',
        '<th scope="col" class="num" aria-sort="descending">Runs</th>',
        '<th scope="col" class="num" aria-sort="none">Pass rate</th>',
        '<th scope="col" class="num" aria-sort="none">Spend</th>',
        '<th scope="col" class="num" aria-sort="none">Rework</th>',
        '</tr></thead>',
        '<tbody>',
        breakdown.map(breakdownRow).join(''),
        '</tbody>',
        '</table>',
        '</div>',
      ].join('')
    : '<p class="empty">Nothing to break down yet.</p>';
  return panel('Breakdown', body);
}

function cell(value) {
  const empty = value === null || value === undefined || value === '';
  return `<span class="${empty ? 'muted' : ''}">${escapeHtml(empty ? 'n/a' : value)}</span>`;
}

function muted(value) {
  return `<span class="muted">${escapeHtml(value)}</span>`;
}

function runRow(row) {
  const isPrivate = row.private;
  const label = row.taskLabel
    ? `<span class="task-label">${escapeHtml(row.taskLabel)}</span>`
    : muted('(no label)');
  const anomaly = row.anomaly
    ? '<span class="tag anomaly" title="duration or rework outside the normal range">anomaly<span class="sr-only"> run</span></span>'
    : muted('none');
  const signed = row.signed
    ? '<span class="tag signed" title="the key is claimed by an account">signed<span class="sr-only"> by a claimed key</span></span>'
    : muted('unsigned');
  return [
    `<tr class="run${isPrivate ? ' is-private' : ''}">`,
    `<td data-label="Date" class="num">${escapeHtml(formatDay(row.at))}</td>`,
    `<td data-label="Tool">${cell(row.tool)}</td>`,
    `<td data-label="Host">${cell(row.host)}</td>`,
    `<td data-label="Model" class="model">${cell(row.model)}</td>`,
    `<td data-label="Effort"><span class="tag">${escapeHtml(row.effort || 'n/a')}</span></td>`,
    `<td data-label="Kind">${cell(row.kind)}</td>`,
    `<td data-label="Task label">${label}</td>`,
    `<td data-label="Outcome"><span class="tag ${escapeHtml(row.outcome)}">${escapeHtml(row.outcome)}</span></td>`,
    `<td data-label="Duration" class="num">${escapeHtml(formatDuration(row.durationMs))}</td>`,
    `<td data-label="Rework" class="num">${escapeHtml(formatInt(row.rework))}</td>`,
    `<td data-label="Tokens" class="num">${row.tokens === null ? muted('n/a') : escapeHtml(formatInt(row.tokens))}</td>`,
    `<td data-label="Cost" class="num">${escapeHtml(formatCost(row.costUsd))}</td>`,
    `<td data-label="Anomaly">${anomaly}</td>`,
    `<td data-label="Signed">${signed}</td>`,
    `<td data-label="State"><span class="tag${isPrivate ? ' private' : ''}">${isPrivate ? 'private' : 'public'}</span></td>`,
    `<td data-label="Change"><button type="button" class="ghost" data-action="private" data-id="${escapeHtml(
      row.id
    )}" data-next="${isPrivate ? '0' : '1'}">${isPrivate ? 'Make public' : 'Make private'}</button></td>`,
    '</tr>',
  ].join('');
}

function recentPanel(rows) {
  if (!rows.length) {
    return panel(
      'Recent runs',
      [
        '<p class="empty" data-empty>No runs yet. On the machine that shares, <code>roostr share status</code> prints the key id, then <code>roostr share sync</code> uploads its runs. <a href="/user/settings">Open settings to claim that key</a>.</p>',
      ].join('')
    );
  }
  return panel(
    `Last ${rows.length} runs`,
    [
      '<p>Newest first, capped at 50. Private runs leave the public leaderboard at once and stay in your export. A task label is the first 80 characters of the title, never the prompt.</p>',
      '<div class="scroll">',
      '<table>',
      '<caption>Your recent runs</caption>',
      '<thead><tr>',
      '<th scope="col" class="num" aria-sort="descending">Date</th>',
      '<th scope="col" aria-sort="none">Tool</th>',
      '<th scope="col" aria-sort="none">Host</th>',
      '<th scope="col" aria-sort="none">Model</th>',
      '<th scope="col" aria-sort="none">Effort</th>',
      '<th scope="col" aria-sort="none">Kind</th>',
      '<th scope="col" aria-sort="none">Task label</th>',
      '<th scope="col" aria-sort="none">Outcome</th>',
      '<th scope="col" class="num" aria-sort="none">Duration</th>',
      '<th scope="col" class="num" aria-sort="none">Rework</th>',
      '<th scope="col" class="num" aria-sort="none">Tokens</th>',
      '<th scope="col" class="num" aria-sort="none">Cost</th>',
      '<th scope="col" aria-sort="none">Anomaly</th>',
      '<th scope="col" aria-sort="none">Signed</th>',
      '<th scope="col" aria-sort="none">State</th>',
      '<th scope="col" aria-sort="none">Change</th>',
      '</tr></thead>',
      '<tbody>',
      rows.map(runRow).join(''),
      '</tbody>',
      '</table>',
      '</div>',
      statusLine(),
    ].join('')
  );
}

function signedInMain(userRow, data) {
  return [
    statsPanel(data.totals),
    keysPanel(data.keys),
    breakdownPanel(data.breakdown),
    recentPanel(data.recent),
  ].join('');
}

function actions(userRow) {
  const name = userRow.display_name || '';
  return [
    name ? `<span class="name">${escapeHtml(name)}</span>` : '',
    '<a class="button ghost" href="/api/user/export" download>Export JSON</a>',
    '<a class="button ghost" href="/user/settings">Settings</a>',
    '<button type="button" class="ghost" data-action="delete">Delete account</button>',
    '<button type="button" class="ghost" data-action="logout">Sign out</button>',
  ].join('');
}

function renderBoard({ template, state, handle, signedOut, actionsHtml, main }) {
  return String(template)
    .replace('{{state}}', escapeHtml(state))
    .replace('{{handle}}', escapeHtml(handle || 'signed out'))
    .replace('{{actions}}', actionsHtml)
    .replace('{{signedOut}}', signedOut ? '' : ' hidden')
    .replace('{{main}}', main);
}

function renderSignedOut({ template, expired }) {
  return renderBoard({
    template,
    state: 'signed-out',
    handle: '',
    signedOut: true,
    actionsHtml: '',
    main: signInMain(expired),
  });
}

function renderSignedIn({ template, userRow, data }) {
  return renderBoard({
    template,
    state: 'signed-in',
    handle: userRow.handle,
    signedOut: false,
    actionsHtml: actions(userRow),
    main: signedInMain(userRow, data),
  });
}

function renderError({ template, userRow }) {
  return renderBoard({
    template,
    state: 'signed-in',
    handle: userRow.handle,
    signedOut: false,
    actionsHtml: actions(userRow),
    main: errorMain('Could not load your runs.'),
  });
}

module.exports = {
  formatDuration,
  signInMain,
  renderBoard,
  renderSignedOut,
  renderSignedIn,
  renderError,
};
