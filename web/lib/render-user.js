'use strict';

// Server-rendered HTML for the personal board. Every dynamic value goes through
// escapeHtml; the only client behaviour is the wiring in board.js.

const { escapeHtml, formatInt, formatPercent, formatCost, formatDay, filterHref } = require('./render');
const { labelFrom, tokensFrom, tokenProvenanceFrom, costSourceFrom, skillsFrom } = require('./user-board');
const { resumeArgs } = require('../../src/viewers/herdr');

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
        '<div class="table-wrap">',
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

// A figure never stands alone: measured is what the agent reported, estimated
// is roostr's own pricing, and anything missing says unknown rather than
// leaving the reader to guess. The tag is text, not color alone.
function provenanceTag(kind, source) {
  const value = source || 'unknown';
  return `<span class="tag provenance ${kind}" data-provenance="${kind}">${escapeHtml(value)}</span>`;
}

function skillCell(skills) {
  if (!skills || !skills.length) return muted('n/a');
  return skills
    .map(
      (skill) =>
        `<a class="tag skill-tag${skill.read ? ' read' : ' unread'}" href="/s/${encodeURIComponent(skill.name)}" title="${
          skill.read ? 'the worker read this pointer' : 'the worker did not read this pointer'
        }">${escapeHtml(skill.name)}</a>`
    )
    .join(' ');
}

function runRow(row) {
  const isPrivate = row.private;
  const label = row.taskLabel
    ? `<a class="task-label" href="/user/run/${encodeURIComponent(row.id)}">${escapeHtml(row.taskLabel)}</a>`
    : `<a class="task-label muted" href="/user/run/${encodeURIComponent(row.id)}">(no label)</a>`;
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
    `<td data-label="Tokens" class="num">${row.tokens === null ? muted('n/a') : escapeHtml(formatInt(row.tokens))} ${provenanceTag('tokens', row.tokenProvenance)}</td>`,
    `<td data-label="Cost" class="num">${escapeHtml(formatCost(row.costUsd))} ${provenanceTag('cost', row.costSource)}</td>`,
    `<td data-label="Skills">${skillCell(row.skills)}</td>`,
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
      '<div class="table-wrap">',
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
      '<th scope="col" aria-sort="none">Skills</th>',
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

function skillsPanel(rows) {
  const counts = new Map();
  for (const row of rows) {
    for (const skill of row.skills || []) {
      const entry = counts.get(skill.name) || { reads: 0, total: 0 };
      entry.total += 1;
      if (skill.read) entry.reads += 1;
      counts.set(skill.name, entry);
    }
  }
  const body = counts.size
    ? `<ul class="skills-used">${[...counts.entries()]
        .sort((a, b) => b[1].total - a[1].total || a[0].localeCompare(b[0]))
        .map(
          ([name, entry]) =>
            `<li><a class="tag skill-tag${entry.reads === entry.total ? ' read' : ' unread'}" href="/s/${encodeURIComponent(
              name
            )}">${escapeHtml(name)}</a> <span class="num">${escapeHtml(formatInt(entry.reads))}/${escapeHtml(
              formatInt(entry.total)
            )} read</span></li>`
        )
        .join('')}</ul>`
    : '<p class="empty">No attached skill in these runs. A skill is attached on a dispatched task and appears on the public skill page.</p>';
  return panel(
    'Skills',
    [
      '<p>Attached skills in your recent runs. Read is the worker log mentioning the pointer within two minutes; a link opens the public evidence page.</p>',
      body,
    ].join('')
  );
}

function signedInMain(userRow, data) {
  return [
    statsPanel(data.totals),
    keysPanel(data.keys),
    skillsPanel(data.recent),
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
    .replace('{{signedOut}}', signedOut ? ' hidden' : '')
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

// ---- run detail ------------------------------------------------------------

function detailValue(value, className) {
  const empty = value === null || value === undefined || value === '';
  return `<dd${className ? ` class="${className}"` : ''}>${
    empty ? '<span class="muted">n/a</span>' : escapeHtml(value)
  }</dd>`;
}

function detailRow(label, value) {
  return `<div class="detail-row"><dt>${escapeHtml(label)}</dt>${value}</div>`;
}

// A resume command is the tool name plus the resume args its own CLI accepts.
// The session id is not stored for every row yet, so a missing one is stated
// plainly instead of guessed.
function resumeCommandFor(row) {
  if (!row.session) return null;
  const args = resumeArgs(row.tool, row.session);
  if (!args) return null;
  return [String(row.tool || 'opencode'), ...args].join(' ');
}

function runDetailMain(row) {
  const label = row.task_label ? labelFrom(row.task_label) : null;
  const tokens = tokensFrom(row.tokens);
  const threadLink = row.thread_link || row.threadLink || null;
  const command = resumeCommandFor(row);
  const signed = Boolean(row.verified);
  const anomaly = Boolean(row.anomaly);
  const model = row.model
    ? `<a class="model-link" href="/m/${encodeURIComponent(row.tool || 'unknown')}/${encodeURIComponent(
        row.model
      )}">${escapeHtml(row.model)}</a>`
    : '<span class="muted">n/a</span>';
  return [
    '<main>',
    '<p class="back"><a href="/user/">&larr; Back to the board</a></p>',
    '<section class="panel">',
    `<h2>${label ? escapeHtml(label) : '<span class="muted">(no label)</span>'}</h2>`,
    '<dl class="detail">',
    detailRow('Task label', detailValue(label)),
    detailRow('Date', detailValue(formatDay(row.at))),
    detailRow('Tool', detailValue(row.tool)),
    detailRow('Host', detailValue(row.host)),
    detailRow('Model', `<dd>${model}</dd>`),
    detailRow(
      'Effort',
      `<dd>${row.effort ? `<span class="tag">${escapeHtml(row.effort)}</span>` : '<span class="muted">n/a</span>'}</dd>`
    ),
    detailRow('Kind', detailValue(row.kind)),
    detailRow(
      'Outcome',
      `<dd><span class="tag ${escapeHtml(row.outcome)}">${escapeHtml(row.outcome)}</span></dd>`
    ),
    detailRow('Rework', detailValue(formatInt(row.rework))),
    detailRow(
      'Tokens',
      `<dd class="num">${tokens === null ? '<span class="muted">n/a</span>' : escapeHtml(formatInt(tokens))} ${provenanceTag(
        'tokens',
        tokenProvenanceFrom(row.tokens)
      )}</dd>`
    ),
    detailRow(
      'Cost',
      `<dd class="num">${escapeHtml(formatCost(row.cost_usd))} ${provenanceTag('cost', costSourceFrom(row.cost_source))}</dd>`
    ),
    detailRow('Skills', `<dd>${skillCell(skillsFrom(row.skills))}</dd>`),
    detailRow('Duration', detailValue(formatDuration(row.duration_ms))),
    detailRow(
      'Anomaly',
      `<dd>${
        anomaly
          ? '<span class="tag anomaly">anomaly</span>'
          : '<span class="muted">none</span>'
      }</dd>`
    ),
    detailRow(
      'Signed',
      `<dd>${
        signed ? '<span class="tag signed">signed</span>' : '<span class="muted">unsigned</span>'
      }</dd>`
    ),
    detailRow(
      'State',
      `<dd><span class="tag${row.private ? ' private' : ''}">${row.private ? 'private' : 'public'}</span></dd>`
    ),
    detailRow('Log path', detailValue(row.log_path || row.logPath, 'path')),
    detailRow(
      'Resume command',
      command
        ? `<dd><code>${escapeHtml(command)}</code></dd>`
        : '<dd><span class="muted">not recorded</span></dd>'
    ),
    detailRow(
      'T3 thread',
      threadLink
        ? `<dd><a href="${escapeHtml(threadLink)}" rel="noopener noreferrer">Open thread</a></dd>`
        : '<dd><span class="muted">n/a</span></dd>'
    ),
    '</dl>',
    '</section>',
    '</main>',
  ].join('');
}

function runShell(title, body) {
  return `<!doctype html>
<html lang="en">
<head>
<meta charset="utf-8">
<meta name="viewport" content="width=device-width, initial-scale=1">
<meta name="color-scheme" content="light dark">
<title>${escapeHtml(title)}</title>
<link rel="stylesheet" href="/user/board.css">
</head>
<body data-state="signed-in">
<div class="wrap">
<header class="masthead">
<p class="eyebrow">Roostr / Your board</p>
<h1>${escapeHtml(title)}</h1>
</header>
${body}
<footer class="foot"><p>Only metrics leave a machine. No prompt, diff or file content is shown.</p></footer>
</div>
</body>
</html>
`;
}

function renderRunDetail({ row }) {
  return runShell('Run detail', runDetailMain(row));
}

function renderRunNotFound() {
  return runShell(
    'Run not found',
    [
      '<main>',
      '<section class="panel">',
      '<p>No run of yours has that id. It may belong to another account, or the id is wrong.</p>',
      '<p class="back"><a href="/user/">&larr; Back to the board</a></p>',
      '</section>',
      '</main>',
    ].join('')
  );
}

module.exports = {
  formatDuration,
  signInMain,
  renderBoard,
  renderSignedOut,
  renderSignedIn,
  renderError,
  renderRunDetail,
  renderRunNotFound,
  resumeCommandFor,
};
