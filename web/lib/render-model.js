'use strict';

// Server-rendered HTML for one public model page. There is no client script, so
// every dynamic value is escaped here and every link is built from encoded
// segments.

const { escapeHtml, formatInt, formatPercent, formatCost, formatDay, ariaSort, skipLink } = require('./render');
const { formatDuration } = require('./render-user');

function percent(value) {
  return formatPercent(value);
}

function interval(bucket) {
  return `${(Number(bucket.wilsonLow || 0) * 100).toFixed(1)}-${(Number(bucket.wilsonHigh || 0) * 100).toFixed(
    1
  )}%`;
}

function leaderboardHref(tool, params = {}) {
  const query = new URLSearchParams();
  query.set('tool', tool);
  for (const [name, value] of Object.entries(params)) {
    if (value !== null && value !== undefined && value !== '') query.set(name, value);
  }
  return `/leaderboard?${query.toString().replace(/&/g, '&amp;')}`;
}

function apiPatternsHref(tool, params = {}) {
  const query = new URLSearchParams();
  query.set('tool', tool);
  for (const [name, value] of Object.entries(params)) {
    if (value !== null && value !== undefined && value !== '') query.set(name, value);
  }
  return `/api/patterns?${query.toString().replace(/&/g, '&amp;')}`;
}

function rankCell(row) {
  if (row.provisional) {
    return '<span class="tag provisional-tag" title="under the minimum run count">provisional<span class="sr-only"> row, under the minimum run count</span></span>';
  }
  return `<span class="rank">#${escapeHtml(Number(row.rank) + 1)}</span>`;
}

function anomalyCell(runs) {
  const n = Number(runs) || 0;
  if (n < 1) return '<span class="anomaly none">0<span class="sr-only"> anomalies</span></span>';
  return `<span class="anomaly" title="duration or rework outside the normal range" tabindex="0">${escapeHtml(
    formatInt(n)
  )}<span class="sr-only"> anomalies</span></span>`;
}

function effortRow(row, tool) {
  const href = leaderboardHref(tool, { effort: row.effort });
  return [
    '<tr>',
    `<td data-label="Rank" class="num">${rankCell(row)}</td>`,
    `<td data-label="Effort"><a class="row-link" href="${href}"><span class="tag">${escapeHtml(
      row.effort
    )}</span></a></td>`,
    `<td data-label="Runs" class="num">${escapeHtml(formatInt(row.runs))}</td>`,
    `<td data-label="Passed" class="num">${escapeHtml(formatInt(row.passed))}</td>`,
    `<td data-label="Failed" class="num">${escapeHtml(formatInt(row.failed))}</td>`,
    `<td data-label="Blocked" class="num">${escapeHtml(formatInt(row.blocked))}</td>`,
    `<td data-label="Pass rate" class="num">${escapeHtml(percent(row.passRate))}</td>`,
    `<td data-label="95% interval" class="num">${escapeHtml(interval(row))}</td>`,
    `<td data-label="Cost/pass" class="num">${escapeHtml(formatCost(row.costPerPass))}</td>`,
    `<td data-label="Median duration" class="num">${escapeHtml(formatDuration(row.medianDurationMs))}</td>`,
    `<td data-label="Anomalies" class="num">${anomalyCell(row.anomalyRuns)}</td>`,
    '</tr>',
  ].join('');
}

function kindRow(row, tool) {
  const label = row.kind === null || row.kind === '' ? '(no kind)' : row.kind;
  const href = leaderboardHref(tool, { kind: row.kind });
  return [
    '<tr>',
    `<td data-label="Rank" class="num">${rankCell(row)}</td>`,
    `<td data-label="Kind"><a class="row-link${row.kind === null ? ' muted' : ''}" href="${href}">${escapeHtml(
      label
    )}</a></td>`,
    `<td data-label="Runs" class="num">${escapeHtml(formatInt(row.runs))}</td>`,
    `<td data-label="Passed" class="num">${escapeHtml(formatInt(row.passed))}</td>`,
    `<td data-label="Failed" class="num">${escapeHtml(formatInt(row.failed))}</td>`,
    `<td data-label="Blocked" class="num">${escapeHtml(formatInt(row.blocked))}</td>`,
    `<td data-label="Pass rate" class="num">${escapeHtml(percent(row.passRate))}</td>`,
    `<td data-label="95% interval" class="num">${escapeHtml(interval(row))}</td>`,
    `<td data-label="Cost/pass" class="num">${escapeHtml(formatCost(row.costPerPass))}</td>`,
    `<td data-label="Anomalies" class="num">${anomalyCell(row.anomalyRuns)}</td>`,
    '</tr>',
  ].join('');
}

function splitTable(rows, renderRow, tool, caption, emptyText, options = {}) {
  if (!rows.length) {
    return `<p class="empty">${escapeHtml(emptyText)}</p>`;
  }
  // Ranked rows are the one sort this table has: rank ascending, provisional
  // rows after the ranked block.
  const sort = { column: 'rank', direction: 'asc' };
  const th = (label, column, numeric = true) =>
    `<th scope="col"${numeric ? ' class="num"' : ''} aria-sort="${ariaSort(sort, column)}">${escapeHtml(label)}</th>`;
  return [
    '<div class="table-wrap">',
    '<table>',
    `<caption>${escapeHtml(caption)}</caption>`,
    '<thead><tr>',
    th('Rank', 'rank'),
    th(options.group || 'Group', 'group', false),
    th('Runs', 'runs'),
    th('Passed', 'passed'),
    th('Failed', 'failed'),
    th('Blocked', 'blocked'),
    th('Pass rate', 'passRate'),
    th('95% interval', 'interval'),
    th('Cost/pass', 'costPerPass'),
    ...(options.duration === false ? [] : [th('Median duration', 'medianDuration')]),
    th('Anomalies', 'anomalyRuns'),
    '</tr></thead>',
    '<tbody>',
    rows.map((row) => renderRow(row, tool)).join(''),
    '</tbody>',
    '</table>',
    '</div>',
  ].join('');
}

function recentTable(rows, tool) {
  if (!rows.length) return '<p class="empty">No public run for this model yet.</p>';
  const body = rows
    .map((row) => {
      const label = row.taskLabel
        ? `<span class="task-label">${escapeHtml(row.taskLabel)}</span>`
        : '<span class="muted">(no label)</span>';
      const handle = row.handle
        ? `<a class="handle" href="${leaderboardHref(tool, { handle: row.handle })}">${escapeHtml(row.handle)}</a>`
        : '<span class="muted">n/a</span>';
      const anomaly = row.anomaly
        ? '<span class="tag anomaly" tabindex="0" title="duration or rework outside the normal range">anomaly<span class="sr-only"> run</span></span>'
        : '<span class="tag none">none</span>';
      const signed = row.signed
        ? '<span class="tag signed" title="the key is claimed by an account">signed<span class="sr-only"> by a claimed key</span></span>'
        : '<span class="tag none">unsigned</span>';
      return [
        '<tr>',
        `<td data-label="Date" class="num">${escapeHtml(formatDay(row.at))}</td>`,
        `<td data-label="Task label">${label}</td>`,
        `<td data-label="Kind">${row.kind ? escapeHtml(row.kind) : '<span class="muted">n/a</span>'}</td>`,
        `<td data-label="Effort">${row.effort ? escapeHtml(row.effort) : '<span class="muted">n/a</span>'}</td>`,
        `<td data-label="Outcome"><span class="tag ${escapeHtml(row.outcome)}">${escapeHtml(row.outcome)}</span></td>`,
        `<td data-label="Duration" class="num">${escapeHtml(formatDuration(row.durationMs))}</td>`,
        `<td data-label="Cost" class="num">${escapeHtml(formatCost(row.costUsd))}</td>`,
        `<td data-label="Anomaly">${anomaly}</td>`,
        `<td data-label="Signed">${signed}</td>`,
        `<td data-label="Contributor">${handle}</td>`,
        '</tr>',
      ].join('');
    })
    .join('');
  return [
    '<p class="note">Newest first, capped at 50. A task label is the title prefix, never the prompt.</p>',
    '<div class="table-wrap">',
    '<table>',
    '<caption>Recent public runs</caption>',
    '<thead><tr>',
    '<th scope="col" class="num" aria-sort="descending">Date</th>',
    '<th scope="col" aria-sort="none">Task label</th>',
    '<th scope="col" aria-sort="none">Kind</th>',
    '<th scope="col" aria-sort="none">Effort</th>',
    '<th scope="col" aria-sort="none">Outcome</th>',
    '<th scope="col" class="num" aria-sort="none">Duration</th>',
    '<th scope="col" class="num" aria-sort="none">Cost</th>',
    '<th scope="col" aria-sort="none">Anomaly</th>',
    '<th scope="col" aria-sort="none">Signed</th>',
    '<th scope="col" aria-sort="none">Contributor</th>',
    '</tr></thead>',
    `<tbody>${body}</tbody>`,
    '</table>',
    '</div>',
  ].join('');
}

const CHART_WIDTH = 12 * 44 + 16;
const CHART_BASE = 128;
const CHART_MAX = 96;

// Inline SVG only: one bar per week, the run count under the bar, and the week
// and rate in the tooltip. A zero-run week draws a baseline tick.
function trendSvg(weeks) {
  const bars = weeks
    .map((week, index) => {
      const x = 8 + index * 44;
      const height = week.runs ? Math.max(2, Math.round(week.passRate * CHART_MAX)) : 0;
      const y = CHART_BASE - height;
      const tick = week.runs ? '' : `<line class="tick" x1="${x}" y1="${CHART_BASE}" x2="${x + 32}" y2="${CHART_BASE}"></line>`;
      const bar = week.runs
        ? `<rect class="bar" x="${x}" y="${y}" width="32" height="${height}"></rect>`
        : '';
      return [
        `<g class="week" data-week="${week.week}" data-runs="${week.runs}" data-rate="${week.passRate}">`,
        `<title>Week ${week.week}: ${week.firstTryPass} of ${week.runs} first-try passes</title>`,
        tick,
        bar,
        `<text class="count" x="${x + 16}" y="${CHART_BASE + 16}" text-anchor="middle">${week.runs}</text>`,
        `<text class="label" x="${x + 16}" y="${CHART_BASE + 30}" text-anchor="middle">${week.week.slice(5)}</text>`,
        '</g>',
      ].join('');
    })
    .join('');
  return [
    `<svg class="trend" viewBox="0 0 ${CHART_WIDTH} 166" role="img" aria-label="First-try pass rate over the last 12 ISO weeks, with run counts">`,
    `<line class="axis" x1="8" y1="${CHART_BASE}" x2="${CHART_WIDTH - 8}" y2="${CHART_BASE}"></line>`,
    bars,
    '</svg>',
  ].join('');
}

function contributorsPanel(contributors, tool) {
  if (!contributors.count) {
    return '<p class="empty">No handle is set on any contributing key yet.</p>';
  }
  const items = contributors.top
    .map(
      (row) =>
        `<li><a class="handle" href="${leaderboardHref(tool, { handle: row.handle })}">${escapeHtml(row.handle)}</a> <span class="num">${escapeHtml(
          formatInt(row.runs)
        )} runs</span></li>`
    )
    .join('');
  return [
    `<p><strong>${escapeHtml(formatInt(contributors.count))}</strong> distinct handle${
      contributors.count === 1 ? '' : 's'
    }. Top five by runs for this model:</p>`,
    `<ul class="contributors">${items}</ul>`,
  ].join('');
}

function bannerHtml() {
  return [
    '<p class="banner" role="status"><strong>Beta.</strong> Metrics only, never prompts. Each install marks a key as a generated handle. ',
    '<a href="/user/settings">Sign in</a> to claim your runs, export them or make one private.</p>',
  ].join('');
}

function legendHtml() {
  return [
    '<p class="legend">',
    '<strong>First-try pass</strong> counts a run as passed only when it passed with no rework. ',
    'A row under the minimum run count is <strong>provisional</strong> and always follows the table. ',
    '<strong>Signed share</strong> is the share of the row\'s runs from a key that is claimed; it is per key, not per person, and a shared install counts several people on one key. ',
    'An <strong>anomaly</strong> is a run whose duration or rework is outside the normal range; it still counts in the row. ',
    'Rows are split by <strong>effort</strong>, so one model can appear more than once.',
    ' A run can attach a <strong>skill</strong>; each <a href="/skills">skill page</a> has the compliance and same-kind delta.',
    '</p>',
  ].join('');
}

function countsHtml(totals) {
  return [
    '<dl class="counts">',
    `<div class="count pass"><dt>PASS</dt><dd>${escapeHtml(formatInt(totals.passed))}</dd></div>`,
    `<div class="count fail"><dt>FAIL</dt><dd>${escapeHtml(formatInt(totals.failed))}</dd></div>`,
    `<div class="count blocked"><dt>BLOCKED</dt><dd>${escapeHtml(formatInt(totals.blocked))}</dd></div>`,
    '</dl>',
  ].join('');
}

const QUALITY_AMBER_ABOVE = 0.1;

// Every page states the share of its runs that is questionable: anomalies, an
// unknown tool and a missing cost. The line turns amber as soon as any share is
// above ten percent, so a thin number is never silent.
function qualityHtml(totals) {
  const runs = Number(totals.runs) || 0;
  const share = (count) => (runs ? count / runs : 0);
  const anomalies = share(Number(totals.anomalyRuns) || 0);
  const unknownTool = share(Number(totals.unknownToolRuns) || 0);
  const noCost = share(Number(totals.noCostRuns) || 0);
  const amber = anomalies > QUALITY_AMBER_ABOVE || unknownTool > QUALITY_AMBER_ABOVE || noCost > QUALITY_AMBER_ABOVE;
  return [
    `<p class="quality${amber ? ' quality-amber' : ''}">`,
    '<strong>Data quality</strong>, as a share of runs: ',
    `${escapeHtml(formatInt(totals.anomalyRuns))} anomal${Number(totals.anomalyRuns) === 1 ? 'y' : 'ies'} (${escapeHtml(
      percent(anomalies)
    )}), `,
    `${escapeHtml(formatInt(totals.unknownToolRuns))} unknown tool (${escapeHtml(percent(unknownTool))}), `,
    `${escapeHtml(formatInt(totals.noCostRuns))} no cost (${escapeHtml(percent(noCost))}).`,
    '</p>',
  ].join('');
}

function headerHtml(data) {
  const totals = data.totals;
  return [
    '<header class="masthead model-head">',
    '<p class="eyebrow">',
    '<a href="/leaderboard">Leaderboard</a> / ',
    `<a href="${leaderboardHref(data.tool)}">${escapeHtml(data.tool)}</a>`,
    '</p>',
    `<h1><span class="tool">${escapeHtml(data.tool)}</span> / <span class="model-name">${escapeHtml(
      data.model
    )}</span></h1>`,
    bannerHtml(),
    '<dl class="facts">',
    `<div class="fact"><dt>Runs</dt><dd>${escapeHtml(formatInt(totals.runs))}</dd></div>`,
    `<div class="fact"><dt>First-try rate</dt><dd>${escapeHtml(percent(totals.passRate))}</dd></div>`,
    `<div class="fact"><dt>95% interval</dt><dd>${escapeHtml(interval(totals))}</dd></div>`,
    `<div class="fact"><dt>Signed share</dt><dd>${escapeHtml(percent(totals.verifiedShare))}</dd></div>`,
    `<div class="fact"><dt>Anomalies</dt><dd>${escapeHtml(formatInt(totals.anomalyRuns))}</dd></div>`,
    `<div class="fact"><dt>Last seen</dt><dd>${escapeHtml(formatDay(totals.lastSeen))}</dd></div>`,
    '</dl>',
    countsHtml(totals),
    qualityHtml(totals),
    '<p class="head-links">',
    `<a href="/patterns?tool=${encodeURIComponent(data.tool)}">Patterns for ${escapeHtml(data.tool)}</a> `,
    `<a href="${leaderboardHref(data.tool)}">Leaderboard rows for ${escapeHtml(data.tool)}</a> `,
    `<a href="${apiPatternsHref(data.tool, { model: data.model })}">Patterns JSON for this model</a> `,
    `<a href="${escapeHtml(data.apiPath)}">This page as JSON</a>`,
    '</p>',
    '</header>',
  ].join('');
}

function renderModelPage(data) {
  const provisionalEfforts = data.efforts.filter((row) => row.provisional).length;
  const provisionalKinds = data.kinds.filter((row) => row.provisional).length;
  const effortNote = provisionalEfforts
    ? `${escapeHtml(provisionalEfforts)} provisional row${provisionalEfforts === 1 ? '' : 's'} follow the ranked rows.`
    : 'No row is provisional.';
  const kindNote = provisionalKinds
    ? `${escapeHtml(provisionalKinds)} provisional row${provisionalKinds === 1 ? '' : 's'} follow the ranked rows.`
    : 'No row is provisional.';
  return `<!doctype html>
<html lang="en">
<head>
<meta charset="utf-8">
<meta name="viewport" content="width=device-width, initial-scale=1">
<meta name="color-scheme" content="light dark">
<title>${escapeHtml(data.tool)} / ${escapeHtml(data.model)} - Roostr</title>
<link rel="canonical" href="${escapeHtml(data.path)}">
<link rel="stylesheet" href="/style.css">
<link rel="stylesheet" href="/model.css">
</head>
<body>
${skipLink()}
<div class="wrap">
${headerHtml(data)}
<main id="main" tabindex="-1">
${legendHtml()}
<section class="panel" aria-labelledby="effort-heading">
<h2 id="effort-heading">Effort</h2>
<p class="note">Every effort on its own. Sufficient rows are ranked first. ${effortNote}</p>
${splitTable(data.efforts, effortRow, data.tool, 'Runs by effort', 'No effort row yet.', { group: 'Effort' })}
</section>
<section class="panel" aria-labelledby="kind-heading">
<h2 id="kind-heading">Kind</h2>
<p class="note">Every kind on its own, never mixed with an effort. Sufficient rows are ranked first. ${kindNote}</p>
${splitTable(data.kinds, kindRow, data.tool, 'Runs by kind', 'No kind row yet.', { group: 'Kind', duration: false })}
</section>
<section class="panel" aria-labelledby="recent-heading">
<h2 id="recent-heading">Recent runs</h2>
${recentTable(data.recent, data.tool)}
</section>
<section class="panel" aria-labelledby="trend-heading">
<h2 id="trend-heading">Weekly trend</h2>
<p class="note">First-try pass rate for the last ${escapeHtml(data.weeks.length)} ISO weeks. The count under each bar is that week's runs.</p>
${trendSvg(data.weeks)}
</section>
<section class="panel" aria-labelledby="contributors-heading">
<h2 id="contributors-heading">Contributors</h2>
${contributorsPanel(data.contributors, data.tool)}
</section>
</main>
<footer>
<p>Only metrics leave a machine. No prompt, diff or file content is sent or shown.</p>
<p>Ranked by Wilson lower bound, then cost per pass (null last), then runs. A null cost renders n/a. Provisional rows are under ${escapeHtml(
    data.minRuns
  )} runs, carry no rank and always follow the table.</p>
<p class="generated">Generated ${escapeHtml(data.generatedAt)}</p>
</footer>
</div>
</body>
</html>
`;
}

function renderNotFound(tool, model) {
  const known = tool && model;
  return `<!doctype html>
<html lang="en">
<head>
<meta charset="utf-8">
<meta name="viewport" content="width=device-width, initial-scale=1">
<meta name="color-scheme" content="light dark">
<title>Unknown model - Roostr</title>
<link rel="stylesheet" href="/style.css">
<link rel="stylesheet" href="/model.css">
</head>
<body>
${skipLink()}
<div class="wrap">
<header class="masthead">
<p class="eyebrow">Roostr</p>
<h1>Unknown model</h1>
${bannerHtml()}
</header>
<main id="main" tabindex="-1">
<p class="empty">${
    known
      ? `No public run for <strong>${escapeHtml(tool)}</strong> / <strong>${escapeHtml(model)}</strong> yet.`
      : 'That model path has no tool and model segment.'
  } <a href="/leaderboard">Back to the leaderboard</a>.</p>
</main>
</div>
</body>
</html>
`;
}

module.exports = {
  bannerHtml,
  legendHtml,
  interval,
  trendSvg,
  renderModelPage,
  renderNotFound,
};
