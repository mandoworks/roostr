'use strict';

// Server-rendered HTML for one public skill page and the skill index. No client
// script: every dynamic value is escaped here and every link is encoded.

const { escapeHtml, formatInt, formatPercent, formatCost, formatDay, skipLink } = require('./render');
const { formatDuration } = require('./render-user');

function pct(value) {
  return formatPercent(value);
}

function signedPoints(value) {
  if (value === null || value === undefined) return 'n/a';
  const n = Number(value);
  if (!Number.isFinite(n)) return 'n/a';
  const points = (n * 100).toFixed(1);
  return n > 0 ? `+${points} pp` : `${points} pp`;
}

function signedCost(value) {
  if (value === null || value === undefined) return 'n/a';
  const n = Number(value);
  if (!Number.isFinite(n)) return 'n/a';
  return n > 0 ? `+$${n.toFixed(4)}` : `-$${Math.abs(n).toFixed(4)}`;
}

function interval(row) {
  return `${(Number(row.wilsonLow || 0) * 100).toFixed(1)}-${(Number(row.wilsonHigh || 0) * 100).toFixed(1)}%`;
}

function baselineInterval(row) {
  return `${(Number(row.baselineLow || 0) * 100).toFixed(1)}-${(Number(row.baselineHigh || 0) * 100).toFixed(1)}%`;
}

function kindLabel(kind) {
  return kind === null || kind === '' ? '(no kind)' : kind;
}

function stateBadge(data) {
  if (data.state === 'no-evidence') return '<span class="tag no-evidence">no evidence</span>';
  if (data.state === 'provisional') {
    return `<span class="tag provisional-tag" title="under ${data.minRuns} attached samples">provisional<span class="sr-only">, under ${data.minRuns} attached samples</span></span>`;
  }
  return '<span class="tag evidence">evidence</span>';
}

function comp(value) {
  return `<span class="comp${value && value < 0 ? ' comp-low' : ''}">${escapeHtml(signedPoints(value))}</span>`;
}

function bannerHtml() {
  return [
    '<p class="banner" role="status"><strong>Beta.</strong> Metrics only, never prompts. ',
    'A skill page compares runs that attached the skill with the same kind of run without it. ',
    'The comparison is observational: an attached run may also be the kind of run that needs it.</p>',
  ].join('');
}

function legendHtml(data) {
  return [
    '<p class="legend">',
    '<strong>Pass delta</strong> is the attached first-try pass rate minus the same-kind baseline, in percentage points; the interval is on the attached sample. ',
    '<strong>Compliance</strong> is the share of attached runs whose worker log mentioned the skill pointer within two minutes of the spawn. ',
    'A negative compliance means the worker did not read what was attached. ',
    `Below ${escapeHtml(String(data.minRuns))} attached samples the page is <strong>provisional</strong>; with none it is the explicit <strong>no evidence</strong> state.`,
    '</p>',
  ].join('');
}

function noEvidenceHtml() {
  return [
    '<section class="panel no-evidence-panel" aria-labelledby="no-evidence-heading">',
    '<h2 id="no-evidence-heading">No evidence yet</h2>',
    '<p>No public run has attached this skill. The page will fill in from the first such run: compliance, an interval, a same-kind delta and the kinds where it helps.</p>',
    '<p class="note">The name is known to the leaderboard because another run or an index already carries it. Attaching does not prove an effect, and no number here is causal.</p>',
    '</section>',
  ].join('');
}

function factsHtml(totals, data) {
  return [
    '<dl class="facts">',
    `<div class="fact"><dt>Attached runs</dt><dd>${escapeHtml(formatInt(totals.uses))}</dd></div>`,
    `<div class="fact"><dt>Compliance</dt><dd>${escapeHtml(pct(totals.compliance))} <span class="muted">(${escapeHtml(
      formatInt(totals.reads)
    )}/${escapeHtml(formatInt(totals.uses))} read)</span></dd></div>`,
    `<div class="fact"><dt>Attached pass rate</dt><dd>${escapeHtml(pct(totals.passRate))}</dd></div>`,
    `<div class="fact"><dt>95% interval</dt><dd>${escapeHtml(interval(totals))}</dd></div>`,
    `<div class="fact"><dt>Pass delta vs same kind</dt><dd>${comp(totals.passDelta)}</dd></div>`,
    `<div class="fact"><dt>Cost delta vs same kind</dt><dd>${escapeHtml(signedCost(totals.costDelta))}</dd></div>`,
    `<div class="fact"><dt>Last attached</dt><dd>${escapeHtml(formatDay(totals.lastAt))}</dd></div>`,
    '</dl>',
    `<p class="note">Minimum evidence is ${escapeHtml(String(data.minRuns))} attached samples. A kind needs at least 3 attached runs and 5 baseline runs before it can appear as helpful.</p>`,
  ].join('');
}

function kindRow(row) {
  const delta = row.delta === null
    ? '<span class="muted">no baseline</span>'
    : comp(row.delta);
  return [
    '<tr>',
    `<td data-label="Kind">${row.kind === null ? '<span class="muted">(no kind)</span>' : escapeHtml(kindLabel(row.kind))}</td>`,
    `<td data-label="Attached runs" class="num">${escapeHtml(formatInt(row.runs))}</td>`,
    `<td data-label="Attached pass rate" class="num">${escapeHtml(pct(row.passRate))}</td>`,
    `<td data-label="Attached interval" class="num">${escapeHtml(interval(row))}</td>`,
    `<td data-label="Same-kind baseline" class="num">${escapeHtml(formatInt(row.baselineRuns))}</td>`,
    `<td data-label="Baseline pass rate" class="num">${escapeHtml(pct(row.baselineRate))}</td>`,
    `<td data-label="Baseline interval" class="num">${escapeHtml(baselineInterval(row))}</td>`,
    `<td data-label="Delta" class="num">${delta}</td>`,
    `<td data-label="Cost delta" class="num">${escapeHtml(signedCost(row.costDelta))}</td>`,
    `<td data-label="Compliance" class="num">${escapeHtml(pct(row.runs ? row.attachedRead / row.runs : 0))}</td>`,
    '</tr>',
  ].join('');
}

function kindsTable(rows) {
  if (!rows.length) return '<p class="empty">No attached run yet, so there is no kind row.</p>';
  const provisional = rows.filter((row) => row.provisional).length;
  const note = provisional
    ? `${provisional} row${provisional === 1 ? '' : 's'} under the evidence minimum follows the ranked rows.`
    : 'Every row has enough attached runs to read without a provisional tag.';
  return [
    `<p class="note">${escapeHtml(note)}</p>`,
    '<div class="table-wrap">',
    '<table>',
    '<caption>Attached runs by kind, against the same kind without the skill</caption>',
    '<thead><tr>',
    '<th scope="col">Kind</th>',
    '<th scope="col" class="num">Attached runs</th>',
    '<th scope="col" class="num">Attached rate</th>',
    '<th scope="col" class="num">Attached 95%</th>',
    '<th scope="col" class="num">Baseline runs</th>',
    '<th scope="col" class="num">Baseline rate</th>',
    '<th scope="col" class="num">Baseline 95%</th>',
    '<th scope="col" class="num">Delta</th>',
    '<th scope="col" class="num">Cost delta</th>',
    '<th scope="col" class="num">Compliance</th>',
    '</tr></thead>',
    `<tbody>${rows.map(kindRow).join('')}</tbody>`,
    '</table>',
    '</div>',
  ].join('');
}

function helpsHtml(rows) {
  if (!rows.length) {
    return '<p class="empty">No kind has both a positive delta and enough runs on either side yet. That is the absence of evidence, not proof of no effect.</p>';
  }
  return [
    '<ul class="helps">',
    ...rows.map(
      (row) =>
        `<li><strong>${escapeHtml(kindLabel(row.kind))}</strong>: ${comp(row.delta)} over ${escapeHtml(
          formatInt(row.baselineRuns)
        )} baseline runs (attached ${escapeHtml(formatInt(row.runs))}, interval ${escapeHtml(interval(row))}).</li>`
    ),
    '</ul>',
  ].join('');
}

function recentTable(rows) {
  if (!rows.length) return '<p class="empty">No attached public run yet.</p>';
  const body = rows
    .map((row) => {
      const label = row.taskLabel
        ? `<span class="task-label">${escapeHtml(row.taskLabel)}</span>`
        : '<span class="muted">(no label)</span>';
      const read = row.read
        ? '<span class="tag read" title="the worker log mentioned the pointer in time">read</span>'
        : '<span class="tag unread" title="the worker log never mentioned the pointer within two minutes">not read</span>';
      return [
        '<tr>',
        `<td data-label="Date" class="num">${escapeHtml(formatDay(row.at))}</td>`,
        `<td data-label="Task label">${label}</td>`,
        `<td data-label="Tool">${escapeHtml(row.tool || 'n/a')}</td>`,
        `<td data-label="Model" class="model">${escapeHtml(row.model || 'n/a')}</td>`,
        `<td data-label="Kind">${escapeHtml(row.kind || 'n/a')}</td>`,
        `<td data-label="Effort">${escapeHtml(row.effort || 'n/a')}</td>`,
        `<td data-label="Outcome"><span class="tag ${escapeHtml(row.outcome)}">${escapeHtml(row.outcome)}</span></td>`,
        `<td data-label="Duration" class="num">${escapeHtml(formatDuration(row.durationMs))}</td>`,
        `<td data-label="Cost" class="num">${escapeHtml(formatCost(row.costUsd))}</td>`,
        `<td data-label="Compliance">${read}</td>`,
        '</tr>',
      ].join('');
    })
    .join('');
  return [
    '<p class="note">Newest first, capped at 50. Read means the pointer appeared in the worker log inside the compliance window.</p>',
    '<div class="table-wrap">',
    '<table>',
    '<caption>Recent public runs with this skill</caption>',
    '<thead><tr>',
    '<th scope="col" class="num">Date</th>',
    '<th scope="col">Task label</th>',
    '<th scope="col">Tool</th>',
    '<th scope="col">Model</th>',
    '<th scope="col">Kind</th>',
    '<th scope="col">Effort</th>',
    '<th scope="col">Outcome</th>',
    '<th scope="col" class="num">Duration</th>',
    '<th scope="col" class="num">Cost</th>',
    '<th scope="col">Compliance</th>',
    '</tr></thead>',
    `<tbody>${body}</tbody>`,
    '</table>',
    '</div>',
  ].join('');
}

function contributorsHtml(contributors) {
  if (!contributors.count) return '<p class="empty">No handle is set on any key that attached this skill.</p>';
  return [
    `<p><strong>${escapeHtml(formatInt(contributors.count))}</strong> distinct handle${
      contributors.count === 1 ? '' : 's'
    }. Top five by attached runs:</p>`,
    `<ul class="contributors">${contributors.top
      .map((row) => `<li><span class="handle">${escapeHtml(row.handle)}</span> <span class="num">${escapeHtml(formatInt(row.runs))} runs</span></li>`)
      .join('')}</ul>`,
  ].join('');
}

function headerHtml(data) {
  return [
    '<header class="masthead skill-head">',
    '<p class="eyebrow"><a href="/leaderboard">Leaderboard</a> / <a href="/skills">Skills</a></p>',
    `<h1><span class="skill-name">${escapeHtml(data.name)}</span> ${stateBadge(data)}</h1>`,
    bannerHtml(),
    '<p class="head-links">',
    `<a href="${escapeHtml(data.apiPath)}">This page as JSON</a> `,
    '<a href="/skills">All skills</a> ',
    '<a href="/leaderboard">Leaderboard</a>',
    '</p>',
    '</header>',
  ].join('');
}

function renderSkillPage(data) {
  return `<!doctype html>
<html lang="en">
<head>
<meta charset="utf-8">
<meta name="viewport" content="width=device-width, initial-scale=1">
<meta name="color-scheme" content="light dark">
<title>${escapeHtml(data.name)} skill - Roostr</title>
<link rel="canonical" href="${escapeHtml(data.path)}">
<link rel="stylesheet" href="/style.css">
<link rel="stylesheet" href="/skill.css">
</head>
<body>
${skipLink()}
<div class="wrap">
${headerHtml(data)}
<main id="main" tabindex="-1">
${legendHtml(data)}
${data.state === 'no-evidence' ? noEvidenceHtml() : `<section class="panel" aria-labelledby="facts-heading"><h2 id="facts-heading">Evidence</h2>${factsHtml(data.totals, data)}</section>`}
<section class="panel" aria-labelledby="kinds-heading">
<h2 id="kinds-heading">Kinds</h2>
${kindsTable(data.kinds)}
</section>
<section class="panel" aria-labelledby="helps-heading">
<h2 id="helps-heading">Where it helps</h2>
${helpsHtml(data.helps)}
</section>
<section class="panel" aria-labelledby="recent-heading">
<h2 id="recent-heading">Recent attached runs</h2>
${recentTable(data.recent)}
</section>
<section class="panel" aria-labelledby="contributors-heading">
<h2 id="contributors-heading">Contributors</h2>
${contributorsHtml(data.contributors)}
</section>
</main>
<footer>
<p>Only metrics leave a machine. No prompt, diff or file content is shown.</p>
<p>Delta is observational, not causal. Compliance is a log check inside two minutes of spawn; a compliant run still may not have used the skill well.</p>
<p class="generated">Generated ${escapeHtml(data.generatedAt)}</p>
</footer>
</div>
</body>
</html>
`;
}

function renderSkillIndex(rows, generatedAt) {
  const body = rows.length
    ? [
        '<div class="table-wrap">',
        '<table>',
        '<caption>Skills seen in public runs</caption>',
        '<thead><tr><th scope="col">Skill</th><th scope="col" class="num">Attached runs</th><th scope="col" class="num">Compliance</th><th scope="col" class="num">Last attached</th></tr></thead>',
        '<tbody>',
        ...rows.map(
          (row) =>
            `<tr><td><a class="row-link" href="${escapeHtml(`/s/${encodeURIComponent(row.name)}`)}">${escapeHtml(
              row.name
            )}</a></td><td class="num">${escapeHtml(formatInt(row.uses))}</td><td class="num">${escapeHtml(
              pct(row.compliance)
            )}</td><td class="num">${escapeHtml(formatDay(row.lastAt))}</td></tr>`
        ),
        '</tbody>',
        '</table>',
        '</div>',
      ].join('')
    : '<p class="empty">No public run has attached a skill yet.</p>';
  return `<!doctype html>
<html lang="en">
<head>
<meta charset="utf-8">
<meta name="viewport" content="width=device-width, initial-scale=1">
<meta name="color-scheme" content="light dark">
<title>Skills - Roostr</title>
<link rel="stylesheet" href="/style.css">
<link rel="stylesheet" href="/skill.css">
</head>
<body>
${skipLink()}
<div class="wrap">
<header class="masthead">
<p class="eyebrow"><a href="/leaderboard">Leaderboard</a></p>
<h1>Skills</h1>
${bannerHtml()}
</header>
<main id="main" tabindex="-1">
${body}
</main>
<footer><p class="generated">Generated ${escapeHtml(generatedAt)}</p></footer>
</div>
</body>
</html>
`;
}

function renderNotFound(name) {
  return `<!doctype html>
<html lang="en">
<head>
<meta charset="utf-8">
<meta name="viewport" content="width=device-width, initial-scale=1">
<meta name="color-scheme" content="light dark">
<title>Unknown skill - Roostr</title>
<link rel="stylesheet" href="/style.css">
<link rel="stylesheet" href="/skill.css">
</head>
<body>
${skipLink()}
<div class="wrap">
<header class="masthead"><p class="eyebrow">Roostr</p><h1>Unknown skill</h1></header>
<main id="main" tabindex="-1">
${name ? `<p class="empty">No public run has attached <strong>${escapeHtml(name)}</strong> yet. <a href="/skills">All skills</a>.</p>` : '<p class="empty">That skill path has no name segment. <a href="/skills">All skills</a>.</p>'}
</main>
</div>
</body>
</html>
`;
}

module.exports = {
  signedPoints,
  signedCost,
  stateBadge,
  renderSkillPage,
  renderSkillIndex,
  renderNotFound,
  kindLabel,
};
