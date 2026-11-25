'use strict';

// Server-rendered HTML for the public Patterns page. There is no client script,
// so every value is escaped here and every filter link keeps the other filters.

const { escapeHtml, formatInt, formatPercent, formatCost, filterHref } = require('./render');

function percent(value) {
  return formatPercent(value);
}

function interval(bucket) {
  return `${(Number(bucket.wilsonLow || 0) * 100).toFixed(1)}-${(Number(bucket.wilsonHigh || 0) * 100).toFixed(
    1
  )}%`;
}

function modelHref(bucket) {
  return `/m/${encodeURIComponent(bucket.tool)}/${encodeURIComponent(bucket.model)}`;
}

function option(value, label, selected) {
  return `<option value="${escapeHtml(value)}"${value === selected ? ' selected' : ''}>${escapeHtml(label)}</option>`;
}

function selectField(name, label, values, selected) {
  const all = values.slice();
  if (selected && !all.includes(selected)) all.push(selected);
  all.sort((a, b) => a.localeCompare(b));
  return [
    `<label class="field" for="filter-${name}">${escapeHtml(label)}`,
    `<select id="filter-${name}" name="${name}">`,
    option('', `All ${label.toLowerCase()}s`, selected || ''),
    ...all.map((value) => option(value, value, selected || '')),
    '</select>',
    '</label>',
  ].join('');
}

function rankCell(bucket) {
  if (bucket.provisional) return '<span class="tag provisional-tag">provisional</span>';
  return `<span class="rank">#${escapeHtml(Number(bucket.rank) + 1)}</span>`;
}

function anomalyCell(runs) {
  const n = Number(runs) || 0;
  if (n < 1) return '<span class="anomaly none">0</span>';
  return `<span class="anomaly" title="duration or rework outside the normal range">${escapeHtml(formatInt(n))}</span>`;
}

function bucketRow(bucket) {
  const kind = bucket.kind === null || bucket.kind === '' ? '(no kind)' : bucket.kind;
  const kindHref = filterHref('/patterns', {
    kind: bucket.kind,
    effort: bucket.effort,
    tool: bucket.tool,
  });
  return [
    '<tr>',
    `<td data-label="Rank" class="num">${rankCell(bucket)}</td>`,
    `<td data-label="Model" class="model"><a class="model-link" href="${modelHref(
      bucket
    )}"><span class="handle">${escapeHtml(bucket.model)}</span></a></td>`,
    `<td data-label="Tool"><a class="row-link" href="${filterHref('/patterns', {
      tool: bucket.tool,
      effort: bucket.effort,
      kind: bucket.kind,
    })}">${escapeHtml(bucket.tool)}</a></td>`,
    `<td data-label="Effort"><a class="row-link" href="${filterHref('/patterns', {
      effort: bucket.effort,
      tool: bucket.tool,
      kind: bucket.kind,
    })}"><span class="tag">${escapeHtml(bucket.effort)}</span></a></td>`,
    `<td data-label="Kind"><a class="row-link${bucket.kind === null ? ' muted' : ''}" href="${kindHref}">${escapeHtml(
      kind
    )}</a></td>`,
    `<td data-label="Runs" class="num">${escapeHtml(formatInt(bucket.runs))}</td>`,
    `<td data-label="Passed" class="num">${escapeHtml(formatInt(bucket.passed))}</td>`,
    `<td data-label="Failed" class="num">${escapeHtml(formatInt(bucket.failed))}</td>`,
    `<td data-label="Blocked" class="num">${escapeHtml(formatInt(bucket.blocked))}</td>`,
    `<td data-label="Pass rate" class="num">${escapeHtml(percent(bucket.passRate))}</td>`,
    `<td data-label="95% interval" class="num">${escapeHtml(interval(bucket))}</td>`,
    `<td data-label="Cost/pass" class="num">${escapeHtml(formatCost(bucket.costPerPass))}</td>`,
    `<td data-label="Anomalies" class="num">${anomalyCell(bucket.anomalyRuns)}</td>`,
    '<td data-label="Confidence">',
    `<span class="confidence confidence-${escapeHtml(bucket.confidence)}">${escapeHtml(bucket.confidence)}</span>`,
    '</td>',
    '</tr>',
  ].join('');
}

function tableHtml(buckets) {
  return [
    '<div class="table-wrap">',
    '<table>',
    '<caption>Pattern buckets by tool, model, effort and kind</caption>',
    '<thead><tr>',
    '<th scope="col" class="num">Rank</th>',
    '<th scope="col">Model</th>',
    '<th scope="col">Tool</th>',
    '<th scope="col">Effort</th>',
    '<th scope="col">Kind</th>',
    '<th scope="col" class="num">Runs</th>',
    '<th scope="col" class="num">Passed</th>',
    '<th scope="col" class="num">Failed</th>',
    '<th scope="col" class="num">Blocked</th>',
    '<th scope="col" class="num">Pass rate</th>',
    '<th scope="col" class="num">95% interval</th>',
    '<th scope="col" class="num">Cost/pass</th>',
    '<th scope="col" class="num">Anomalies</th>',
    '<th scope="col">Confidence</th>',
    '</tr></thead>',
    '<tbody>',
    buckets.map(bucketRow).join(''),
    '</tbody>',
    '</table>',
    '</div>',
  ].join('');
}

function filterLabel(filters) {
  const parts = [];
  if (filters.kind) parts.push(`kind "${filters.kind}"`);
  if (filters.effort) parts.push(`effort "${filters.effort}"`);
  if (filters.tool) parts.push(`tool "${filters.tool}"`);
  return parts.join(', ');
}

function emptyHtml(filters) {
  const named = filterLabel(filters);
  const message = named
    ? `No pattern bucket matches ${named}. Widen the filter, or wait for more runs to reach the ${filters.minRuns}-run sample.`
    : `No pattern bucket has a public run yet. The first signed upload creates its own key.`;
  return `<p class="empty">${escapeHtml(message)}</p>`;
}

function insightsHtml(sentences) {
  if (!sentences.length) return '';
  return [
    '<section class="panel" aria-labelledby="insights-heading">',
    '<h2 id="insights-heading">Insight</h2>',
    '<ul class="insights">',
    ...sentences.map((sentence) => `<li>${escapeHtml(sentence)}</li>`),
    '</ul>',
    '</section>',
  ].join('');
}

function bannerHtml() {
  return [
    '<p class="banner" role="status"><strong>Beta.</strong> Metrics only, never prompts. ',
    '<a href="/user/settings">Sign in</a> to claim your runs, export them or make one private.</p>',
  ].join('');
}

function legendHtml() {
  return [
    '<p class="legend">',
    '<strong>First-try pass</strong> counts a run as passed only when it passed with no rework. ',
    'A bucket under the minimum run count is <strong>provisional</strong> and always follows the table. ',
    'An <strong>anomaly</strong> is a run whose duration or rework is outside the normal range; it still counts in the bucket. ',
    'Buckets are split by <strong>effort</strong> and <strong>kind</strong>, so one model can appear more than once.',
    '</p>',
  ].join('');
}

function filterForm(filters, options) {
  return [
    '<form class="filters" method="get" action="/patterns">',
    `<label class="field" for="filter-kind">Kind<input id="filter-kind" name="kind" type="text" spellcheck="false" value="${escapeHtml(
      filters.kind || ''
    )}" placeholder="any"></label>`,
    selectField('effort', 'Effort', options.efforts || [], filters.effort),
    selectField('tool', 'Tool', options.tools || [], filters.tool),
    '<button type="submit">Apply</button>',
    '<a class="reset" href="/patterns">Reset</a>',
    '</form>',
  ].join('');
}

function renderPatternsPage({
  buckets = [],
  sentences = [],
  filters = { kind: null, effort: null, tool: null, minRuns: 20 },
  options = { efforts: [], tools: [] },
  generatedAt = new Date().toISOString(),
} = {}) {
  const body = buckets.length ? tableHtml(buckets) : emptyHtml(filters);
  return `<!doctype html>
<html lang="en">
<head>
<meta charset="utf-8">
<meta name="viewport" content="width=device-width, initial-scale=1">
<meta name="color-scheme" content="light dark">
<title>Roostr patterns</title>
<link rel="stylesheet" href="/style.css">
</head>
<body>
<div class="wrap">
<header class="masthead">
<p class="eyebrow"><a href="/leaderboard">Roostr</a> / Patterns</p>
<h1>Patterns</h1>
<p class="note">One bucket per tool, model, effort and kind. Every ratio carries its 95% interval.</p>
${bannerHtml()}
</header>
${filterForm(filters, options)}
<main>
${legendHtml()}
${insightsHtml(sentences)}
${body}
</main>
<footer>
<p>Only metrics leave a machine. No prompt, diff or file content is sent or shown.</p>
<p>Ranked by Wilson lower bound, then cost per pass, then runs. Provisional buckets are under ${escapeHtml(
    filters.minRuns
  )} runs and always follow the table.</p>
<p class="generated">Generated ${escapeHtml(generatedAt)}</p>
</footer>
</div>
</body>
</html>
`;
}

module.exports = {
  renderPatternsPage,
};
