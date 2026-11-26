'use strict';

// Server-rendered HTML for the public leaderboard. There is no client script
// and no external asset, so every dynamic value has to be escaped here.

const { DAILY_CAP } = require('./caps');
const { DEFAULT_MIN_RUNS } = require('./leaderboard');

const ESCAPES = {
  '&': '&amp;',
  '<': '&lt;',
  '>': '&gt;',
  '"': '&quot;',
  "'": '&#39;',
};

function escapeHtml(value) {
  if (value === null || value === undefined) return '';
  return String(value).replace(/[&<>"']/g, (ch) => ESCAPES[ch]);
}

function formatInt(value) {
  return Number(value || 0).toLocaleString('en-US');
}

function formatPercent(value) {
  return `${(Number(value || 0) * 100).toFixed(1)}%`;
}

function formatCost(value) {
  if (value === null || value === undefined) return 'n/a';
  const n = Number(value);
  return Number.isFinite(n) ? `$${n.toFixed(4)}` : 'n/a';
}

function formatDay(value) {
  if (!value) return 'n/a';
  const d = new Date(value);
  return Number.isFinite(d.getTime()) ? d.toISOString().slice(0, 10) : 'n/a';
}

// The default public order: pass rate high to low, then cost, then runs. The
// table headers carry it as aria-sort so the order is announced, not implied.
const DEFAULT_SORT = { column: 'passRate', direction: 'desc' };

function ariaSort(sort, column) {
  if (!sort || sort.column !== column) return 'none';
  return sort.direction === 'asc' ? 'ascending' : 'descending';
}

function skipLink(label = 'Skip to content') {
  return `<a class="skip-link" href="#main">${escapeHtml(label)}</a>`;
}

function option(value, label, selected) {
  return `<option value="${escapeHtml(value)}"${value === selected ? ' selected' : ''}>${escapeHtml(label)}</option>`;
}

// A filter link keeps the other active filters, so a click narrows the table
// instead of resetting it.
function filterHref(base, params) {
  const query = new URLSearchParams();
  for (const [name, value] of Object.entries(params)) {
    if (value !== null && value !== undefined && value !== '') query.set(name, value);
  }
  const text = query.toString();
  return text ? `${base}?${text.replace(/&/g, '&amp;')}` : base;
}

function filterSelect(name, label, values, selected) {
  const all = values.slice();
  if (selected && !all.includes(selected)) all.push(selected);
  all.sort((a, b) => a.localeCompare(b));
  return [
    `<label class="field" for="filter-${name}">${escapeHtml(label)}`,
    `<select id="filter-${name}" name="${name}">`,
    option('', `All ${label.toLowerCase()}s`, selected || ''),
    ...all.map((v) => option(v, v, selected || '')),
    '</select>',
    '</label>',
  ].join('');
}

function githubHtml(logins) {
  if (!Array.isArray(logins) || logins.length === 0) return '';
  return [
    ' ',
    ...logins.map(
      (login) =>
        `<a class="github" href="https://github.com/${escapeHtml(login)}" rel="noopener noreferrer nofollow">@${escapeHtml(
          login
        )}</a>`
    ),
  ].join(' ');
}

function anomalyHtml(runs) {
  const n = Number(runs) || 0;
  if (n < 1) return '<span class="anomaly none">0<span class="sr-only"> anomalous runs</span></span>';
  // The tooltip is the only explanation, so the badge takes focus and carries
  // its meaning in text for keyboard and touch users.
  return `<span class="anomaly" title="duration or rework outside the normal range" tabindex="0">${escapeHtml(
    formatInt(n)
  )}<span class="sr-only"> anomalous runs</span></span>`;
}

// Cost per pass never travels alone: the number after it is the coverage, the
// costed runs over all runs. A row with no costed run has nothing to divide, so
// the cost stays n/a and the coverage reads 0/runs.
function costCell(row) {
  const coverage = `${formatInt(row.costRuns)}/${formatInt(row.runs)}`;
  return `${escapeHtml(formatCost(row.costPerPass))}<span class="note coverage" title="costed runs / all runs"> <span class="sr-only">cost coverage </span>${escapeHtml(
    coverage
  )}</span>`;
}

function rowHtml(row, filters = {}) {
  const rowFilters = { kind: filters.kind || null, tool: row.tool, effort: row.effort };
  return [
    '<tr>',
    `<td data-label="Rank" class="num rank">${
      row.rank === null || row.rank === undefined ? 'n/a' : escapeHtml(row.rank)
    }</td>`,
    `<td data-label="Model" class="model">${
      row.href
        ? `<a class="model-link" href="${escapeHtml(row.href)}"><span class="handle">${escapeHtml(row.model)}</span></a>`
        : `<span class="handle">${escapeHtml(row.model)}</span>`
    }${githubHtml(row.githubLogins)}</td>`,
    `<td data-label="Tool"><a class="row-link" href="${filterHref('/leaderboard', rowFilters)}">${escapeHtml(
      row.tool
    )}</a></td>`,
    `<td data-label="Effort"><a class="row-link" href="${filterHref('/leaderboard', rowFilters)}"><span class="tag">${escapeHtml(
      row.effort
    )}</span></a></td>`,
    `<td data-label="Run count" class="num">${escapeHtml(formatInt(row.runs))}</td>`,
    `<td data-label="Pass rate" class="num">${escapeHtml(formatPercent(row.passRate))}</td>`,
    `<td data-label="Anomalies" class="num">${anomalyHtml(row.anomalyRuns)}</td>`,
    `<td data-label="Cost/pass" class="num">${costCell(row)}</td>`,
    `<td data-label="Signed share" class="num">${escapeHtml(formatPercent(row.verifiedShare))}</td>`,
    `<td data-label="Last run" class="num">${escapeHtml(formatDay(row.lastAt))}</td>`,
    '</tr>',
  ].join('');
}

function legendHtml() {
  return [
    '<p class="legend">',
    '<strong>First-try pass</strong> counts a run as passed only when it passed with no rework. ',
    '<strong>Cost/pass</strong> is total cost divided by costed first-try passes; the number beside it is <strong>costed runs / all runs</strong>, its coverage. ',
    '<strong>n/a</strong> means no costed run, so there is no cost to divide. ',
    'A row under the minimum run count is <strong>provisional</strong> and always follows the table. ',
    '<strong>Signed share</strong> is the share of the row\'s runs from a key that is claimed; it is per key, not per person, and a shared install counts several people on one key. ',
    'An <strong>anomaly</strong> is a run whose duration or rework is outside the normal range; it still counts in the row. ',
    'Rows are split by <strong>effort</strong>, so one model can appear more than once. ',
    'Runs can attach a <strong>skill</strong>; each <a href="/skills">skill page</a> compares those runs with the same kind without it, with compliance and an interval.',
    '</p>',
  ].join('');
}

function tableHtml(rows, caption, sort = DEFAULT_SORT, filters = {}) {
  const th = (label, className, column) =>
    `<th scope="col"${className ? ` class="${className}"` : ''} aria-sort="${ariaSort(sort, column)}">${escapeHtml(
      label
    )}</th>`;
  return [
    '<div class="table-wrap">',
    '<table>',
    `<caption>${escapeHtml(caption)}</caption>`,
    '<thead><tr>',
    th('Rank', 'num', 'rank'),
    th('Model', '', 'model'),
    th('Tool', '', 'tool'),
    th('Effort', '', 'effort'),
    th('Run count', 'num', 'runs'),
    th('Pass rate', 'num', 'passRate'),
    th('Anomalies', 'num', 'anomalyRuns'),
    th('Cost/pass', 'num', 'costPerPass'),
    th('Signed share', 'num', 'verifiedShare'),
    th('Last run', 'num', 'lastAt'),
    '</tr></thead>',
    '<tbody>',
    rows.map((row) => rowHtml(row, filters)).join(''),
    '</tbody>',
    '</table>',
    '</div>',
  ].join('');
}

function footerHtml(generatedAt, minRuns = DEFAULT_MIN_RUNS) {
  return [
    '<footer>',
    '<p>Only metrics leave a machine. No prompt, diff or file content is sent or shown.</p>',
    `<p>Ranked by Wilson lower bound, then cost per pass (null last), then runs. Provisional rows are under ${escapeHtml(
      minRuns
    )} runs, carry no rank and always follow the table. Cap: ${escapeHtml(DAILY_CAP)} rows per key per UTC day.</p>`,
    `<p class="generated">Generated ${escapeHtml(generatedAt)}</p>`,
    '</footer>',
  ].join('');
}

// A public empty state is a signpost, not a mood: it names the two share
// commands that fill the page and links the repository that documents them.
function emptyHtml(filtered) {
  if (filtered) {
    return '<p class="empty">No run matches these filters yet. Widen the effort or tool, or lower the minimum runs. <a href="/leaderboard">Reset the filters</a>.</p>';
  }
  return [
    '<p class="empty">No run has been shared yet. On a machine that runs roostr, ',
    '<code>roostr share status</code> prints the key id, then <code>roostr share sync</code> uploads the runs. ',
    '<a href="https://github.com/mandoworks/roostr" rel="noopener noreferrer">Setup in the repository</a>.</p>',
  ].join('');
}

// A quiet, navigable error page. The API keeps JSON; only a browser GET reaches
// this.
function errorPage(title, message) {
  return `<!doctype html>
<html lang="en">
<head>
<meta charset="utf-8">
<meta name="viewport" content="width=device-width, initial-scale=1">
<title>${escapeHtml(title)} · Roostr</title>
<link rel="stylesheet" href="/style.css">
</head>
<body>
<div class="wrap">
<main id="main" tabindex="-1">
<h1>${escapeHtml(title)}</h1>
<p>${escapeHtml(message)}</p>
<p><a href="/leaderboard">Back to the leaderboard</a></p>
</main>
</div>
</body>
</html>
`;
}

// A handle filter is removable and named on the page, so the destination of a
// contributor link shows the identity that was clicked instead of a bare tool.
function handleChip(filters) {
  if (!filters.handle) return '';
  const removeHref = filterHref('/leaderboard', {
    kind: filters.kind,
    effort: filters.effort,
    tool: filters.tool,
    minRuns: filters.minRuns !== DEFAULT_MIN_RUNS ? filters.minRuns : null,
  });
  return `<p class="filter-chip">Handle <span class="handle">${escapeHtml(
    filters.handle
  )}</span> <a class="chip-remove" href="${removeHref}">Remove</a></p>`;
}

function handleHeading(filters) {
  if (!filters.handle) return '';
  return `<h2 class="handle-heading">Runs from handle <span class="handle">${escapeHtml(
    filters.handle
  )}</span></h2>`;
}

function renderPage({
  rows = [],
  provisional = [],
  filters = { kind: null, effort: null, tool: null, minRuns: DEFAULT_MIN_RUNS, handle: null },
  options = { efforts: [], tools: [], kinds: [] },
  sort = DEFAULT_SORT,
  generatedAt = new Date().toISOString(),
  signedIn = false,
} = {}) {
  const filtered = Boolean(
    filters.kind || filters.effort || filters.tool || filters.handle || filters.minRuns !== DEFAULT_MIN_RUNS
  );
  const body = rows.length ? tableHtml(rows, 'Ranked runs', sort, filters) : emptyHtml(filtered);
  const provisionalBlock = provisional.length
    ? [
        '<section class="provisional" aria-labelledby="provisional-heading">',
        `<h2 id="provisional-heading">Provisional (under ${escapeHtml(filters.minRuns)} runs)</h2>`,
        '<p class="note">Shown for direction only. Too few runs to rank against the table.</p>',
        tableHtml(provisional, 'Provisional runs', sort, filters),
        '</section>',
      ].join('')
    : '';

  return `<!doctype html>
<html lang="en">
<head>
<meta charset="utf-8">
<meta name="viewport" content="width=device-width, initial-scale=1">
<meta name="color-scheme" content="light dark">
<title>Roostr leaderboard</title>
<link rel="stylesheet" href="/style.css">
</head>
<body>
${skipLink()}
<div class="wrap">
<header class="masthead">
<p class="eyebrow">Roostr</p>
<h1>Public leaderboard</h1>
<p class="banner" role="status"><strong>Beta.</strong> Metrics only, never prompts. Each install marks a key as a generated handle. ${
  signedIn ? '<a href="/user/">Your board</a> and <a href="/user/settings">settings</a>.' : '<a href="/user/settings">Sign in</a> to claim your runs, export them or make one private.'
}</p>
</header>
<form class="filters" method="get" action="/user/">
${filterSelect('kind', 'Kind', options.kinds || [], filters.kind)}
${filterSelect('effort', 'Effort', options.efforts || [], filters.effort)}
${filterSelect('tool', 'Tool', options.tools || [], filters.tool)}
<label class="field" for="filter-minRuns">Min runs
<input id="filter-minRuns" name="minRuns" type="number" min="0" step="1" inputmode="numeric" value="${escapeHtml(
    filters.minRuns
  )}">
</label>
${filters.handle ? `<input type="hidden" name="handle" value="${escapeHtml(filters.handle)}">` : ''}
<button type="submit">Apply</button>
<a class="reset" href="/user/">Reset</a>
</form>
${handleChip(filters)}
<main id="main" tabindex="-1">
${rows.length || provisional.length ? legendHtml() : ''}
${handleHeading(filters)}
${body}
${provisionalBlock}
</main>
${footerHtml(generatedAt, filters.minRuns)}
</div>
</body>
</html>
`;
}

module.exports = {
  DEFAULT_SORT,
  ariaSort,
  errorPage,
  escapeHtml,
  filterHref,
  formatInt,
  formatPercent,
  formatCost,
  formatDay,
  skipLink,
  renderPage,
};
