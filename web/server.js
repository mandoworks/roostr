'use strict';

// The whole public surface: a read-only leaderboard, its JSON twin, a health
// probe, the signed contribution endpoint, and the account dashboard behind an
// email magic link plus a passkey. Node http only; `pg` is the one database
// dependency and it is loaded lazily so the modules stay usable without it.

const fs = require('fs');
const http = require('http');
const path = require('path');
const { ingest, MAX_BODY_BYTES, isUuidV4 } = require('./lib/ingest');
const { rank, parseFilters } = require('./lib/leaderboard');
const patterns = require('./lib/patterns');
const retention = require('./lib/retention');
const migrate = require('./migrate');
const { renderPage, errorPage, escapeHtml, formatDay } = require('./lib/render');
const renderUser = require('./lib/render-user');
const modelPage = require('./lib/model-page');
const renderModel = require('./lib/render-model');
const renderPatterns = require('./lib/render-patterns');
const skillPage = require('./lib/skill-page');
const renderSkill = require('./lib/render-skill');
const userBoard = require('./lib/user-board');
const auth = require('./lib/auth');
const session = require('./lib/session');
const user = require('./lib/user');
const limits = require('./lib/limits');
const responseCache = require('./lib/cache');

const HOST = process.env.ROOSTR_WEB_HOST || '127.0.0.1';
const PORT = Number(process.env.ROOSTR_WEB_PORT) || 8970;
const POOL_MAX = 4;
const PUBLIC_DIR = path.join(__dirname, 'public');
const JSON_BODY_BYTES = 16 * 1024;

const CSP = [
  "default-src 'none'",
  "style-src 'self'",
  "script-src 'self'",
  "img-src 'self'",
  "connect-src 'self'",
  "form-action 'self'",
  "frame-ancestors 'none'",
  "base-uri 'none'",
].join('; ');

function setSecurityHeaders(res) {
  res.setHeader('X-Content-Type-Options', 'nosniff');
  res.setHeader('X-Frame-Options', 'DENY');
  res.setHeader('Referrer-Policy', 'no-referrer');
  res.setHeader('Content-Security-Policy', CSP);
}

function sendJson(res, status, payload, headers = {}) {
  const body = JSON.stringify(payload);
  res.statusCode = status;
  setSecurityHeaders(res);
  res.setHeader('Content-Type', 'application/json; charset=utf-8');
  res.setHeader('Cache-Control', 'no-store');
  for (const [name, value] of Object.entries(headers)) res.setHeader(name, value);
  res.end(body);
}

function sendHtml(res, status, body) {
  res.statusCode = status;
  setSecurityHeaders(res);
  res.setHeader('Content-Type', 'text/html; charset=utf-8');
  res.setHeader('Cache-Control', 'no-store');
  res.end(body);
}

function sendText(res, status, body) {
  res.statusCode = status;
  setSecurityHeaders(res);
  res.setHeader('Content-Type', 'text/plain; charset=utf-8');
  res.setHeader('Cache-Control', 'no-store');
  res.end(body);
}

function redirect(res, location, status = 302) {
  res.statusCode = status;
  setSecurityHeaders(res);
  res.setHeader('Cache-Control', 'no-store');
  res.setHeader('Location', location);
  res.end();
}

function sendAsset(res, status, type, body, method) {
  res.statusCode = status;
  setSecurityHeaders(res);
  res.setHeader('Content-Type', type);
  res.setHeader('Cache-Control', 'public, max-age=300');
  res.end(method === 'HEAD' ? undefined : body);
}

function readBody(req) {
  return new Promise((resolve, reject) => {
    const chunks = [];
    let size = 0;
    req.on('data', (chunk) => {
      if (size > MAX_BODY_BYTES) return;
      chunks.push(chunk);
      size += chunk.length;
    });
    req.on('end', () => resolve(Buffer.concat(chunks)));
    req.on('error', reject);
  });
}

async function readJson(req) {
  const contentType = String(req.headers['content-type'] || '').split(';')[0].trim().toLowerCase();
  if (contentType !== 'application/json') return { ok: false, status: 415, reason: 'Content-Type must be application/json' };
  const body = await readBody(req);
  if (body.length > JSON_BODY_BYTES) return { ok: false, status: 413, reason: 'body too large' };
  let parsed;
  try {
    parsed = JSON.parse(body.toString('utf8') || '{}');
  } catch {
    return { ok: false, status: 400, reason: 'body must be JSON' };
  }
  if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) {
    return { ok: false, status: 400, reason: 'body must be a JSON object' };
  }
  return { ok: true, body: parsed };
}

function addCookie(res, value) {
  const existing = res.getHeader('Set-Cookie');
  if (!existing) res.setHeader('Set-Cookie', value);
  else res.setHeader('Set-Cookie', Array.isArray(existing) ? [...existing, value] : [existing, value]);
}

function csrfOk(req, origin) {
  if (!origin) return false;
  if (req.headers['x-roostr-csrf'] !== '1') return false;
  return req.headers.origin === origin;
}

const AGGREGATE_SQL = `
  select
    pc.tool,
    pc.model,
    pc.effort,
    count(*)::int as runs,
    count(*) filter (where pc.outcome = 'pass' and pc.rework = 0)::int as first_try_pass,
    count(*) filter (where pc.anomaly)::int as anomaly_runs,
    count(pc.cost_usd)::int as cost_runs,
    count(*) filter (where pc.cost_usd is not null and pc.outcome = 'pass' and pc.rework = 0)::int as cost_passes,
    coalesce(sum(pc.cost_usd), 0) as total_cost_usd,
    count(*) filter (where pc.verified)::int as verified_runs,
    max(pc.at) as last_at,
    coalesce(g.logins, '{}') as github_logins
  from public_contributions pc
  left join lateral (
    select array_agg(distinct u.github_login) as logins
    from user_keys uk
    join users u on u.id = uk.user_id
    where uk.key_id = pc.key_id and u.github_login is not null
  ) g on true
`;

// Fold rows keep the same counter names the live group uses, so the arithmetic
// in leaderboard.combineWithFolds does not have to special-case them.
const FOLD_AGGREGATE_SQL = `
  select
    tool,
    model,
    effort,
    runs,
    first_try_pass,
    anomaly_runs,
    cost_runs,
    cost_passes,
    cost_sum as total_cost_usd,
    verified_runs,
    github_logins,
    last_at
  from model_folds
`;

function aggregateQuery(filters, { folds = false } = {}) {
  const where = [];
  const params = [];
  // Folds carry no kind and no per-key handle, so a filter on either leaves
  // nothing for them to add back. Excluding every fold bucket keeps the split
  // exact instead of mixing an unfiltered fold with the filtered live rows.
  if (folds) {
    if (filters.kind || filters.handle) return { text: `${FOLD_AGGREGATE_SQL} where false`, params };
    if (filters.effort) {
      params.push(filters.effort);
      where.push(`effort = $${params.length}`);
    }
    if (filters.tool) {
      params.push(filters.tool);
      where.push(`tool = $${params.length}`);
    }
    const clause = where.length ? `where ${where.join(' and ')}` : '';
    return { text: `${FOLD_AGGREGATE_SQL} ${clause}`, params };
  }
  if (filters.kind) {
    params.push(filters.kind);
    where.push(`pc.kind = $${params.length}`);
  }
  if (filters.effort) {
    params.push(filters.effort);
    where.push(`effort = $${params.length}`);
  }
  if (filters.tool) {
    params.push(filters.tool);
    where.push(`tool = $${params.length}`);
  }
  // A handle filter needs the key row, which the live aggregate does not carry.
  // The join is only added when it is used, so the unfiltered query is unchanged.
  let join = '';
  if (filters.handle) {
    params.push(filters.handle);
    where.push(`k.handle = $${params.length}`);
    join = 'join keys k on k.id = pc.key_id ';
  }
  const clause = where.length ? `where ${where.join(' and ')}` : '';
  return {
    text: `${AGGREGATE_SQL} ${join}${clause} group by pc.tool, pc.model, pc.effort, g.logins`,
    params,
  };
}

// One raw counter row per (tool, model, effort, kind). The bucket's own row
// count and row order are windowed inside the same query, so the trend halves
// and the median never need a second pass.
const PATTERN_SQL = `
  with filtered as (
    select
      pc.tool,
      pc.model,
      pc.effort,
      coalesce(pc.kind, '') as kind,
      pc.outcome,
      pc.rework,
      pc.cost_usd,
      pc.duration_ms,
      pc.anomaly,
      pc.at,
      pc.id
    from public_pattern_rows pc
  ),
  numbered as (
    select
      f.*,
      count(*) over (partition by f.tool, f.model, f.effort, f.kind)::int as bucket_runs,
      row_number() over (partition by f.tool, f.model, f.effort, f.kind order by f.at, f.id) as position
    from filtered f
  )
  select
    tool,
    model,
    effort,
    nullif(kind, '') as kind,
    count(*)::int as runs,
    count(*) filter (where outcome = 'pass' and rework = 0)::int as first_try_pass,
    count(*) filter (where outcome = 'pass')::int as passed,
    count(*) filter (where outcome = 'fail')::int as failed,
    count(*) filter (where outcome = 'blocked')::int as blocked,
    count(*) filter (where anomaly)::int as anomaly_runs,
    count(cost_usd)::int as cost_runs,
    coalesce(sum(cost_usd), 0) as total_cost_usd,
    percentile_cont(0.5) within group (order by duration_ms) as median_duration_ms,
    count(*) filter (where position <= bucket_runs / 2)::int as prior_runs,
    count(*) filter (where position <= bucket_runs / 2 and outcome = 'pass' and rework = 0)::int as prior_first_try_pass,
    count(*) filter (where position > bucket_runs / 2)::int as recent_runs,
    count(*) filter (where position > bucket_runs / 2 and outcome = 'pass' and rework = 0)::int as recent_first_try_pass
  from numbered
`;

function patternQuery(filters) {
  const where = [];
  const params = [];
  if (filters.kind) {
    params.push(filters.kind);
    where.push(`kind = $${params.length}`);
  }
  if (filters.effort) {
    params.push(filters.effort);
    where.push(`effort = $${params.length}`);
  }
  if (filters.tool) {
    params.push(filters.tool);
    where.push(`tool = $${params.length}`);
  }
  if (filters.model) {
    params.push(filters.model);
    where.push(`model = $${params.length}`);
  }
  const clause = where.length ? `where ${where.join(' and ')}` : '';
  return {
    text: `${PATTERN_SQL} ${clause} group by tool, model, effort, kind`,
    params,
  };
}

// One model page needs the same bucket shape as /api/patterns plus the raw
// outcome split and the verified counter for the header. The join-free public
// view already carries both, so only the filter differs.
const MODEL_PATTERN_SQL = `
  with filtered as (
    select
      pc.tool,
      pc.model,
      pc.effort,
      coalesce(pc.kind, '') as kind,
      pc.outcome,
      pc.rework,
      pc.cost_usd,
      pc.duration_ms,
      pc.anomaly,
      pc.verified,
      pc.at,
      pc.id
    from public_contributions pc
    where pc.tool = $1 and pc.model = $2
  ),
  numbered as (
    select
      f.*,
      count(*) over (partition by f.tool, f.model, f.effort, f.kind)::int as bucket_runs,
      row_number() over (partition by f.tool, f.model, f.effort, f.kind order by f.at, f.id) as position
    from filtered f
  )
  select
    tool,
    model,
    effort,
    nullif(kind, '') as kind,
    count(*)::int as runs,
    count(*) filter (where outcome = 'pass' and rework = 0)::int as first_try_pass,
    count(*) filter (where outcome = 'pass')::int as passed,
    count(*) filter (where outcome = 'fail')::int as failed,
    count(*) filter (where outcome = 'blocked')::int as blocked,
    count(*) filter (where anomaly)::int as anomaly_runs,
    count(*) filter (where verified)::int as verified_runs,
    count(cost_usd)::int as cost_runs,
    coalesce(sum(cost_usd), 0) as total_cost_usd,
    percentile_cont(0.5) within group (order by duration_ms) as median_duration_ms,
    max(at) as last_at,
    count(*) filter (where position <= bucket_runs / 2)::int as prior_runs,
    count(*) filter (where position <= bucket_runs / 2 and outcome = 'pass' and rework = 0)::int as prior_first_try_pass,
    count(*) filter (where position > bucket_runs / 2)::int as recent_runs,
    count(*) filter (where position > bucket_runs / 2 and outcome = 'pass' and rework = 0)::int as recent_first_try_pass
  from numbered
  group by tool, model, effort, kind
`;

// Folded buckets keep the counters the model page needs but no rows. The
// outcome split is approximated from first-try passes (the only split a fold
// keeps), and the kind is unknown, so it lands in the no-kind bucket.
const MODEL_FOLD_SQL = `
  select
    tool,
    model,
    effort,
    null::text as kind,
    runs,
    first_try_pass,
    first_try_pass as passed,
    greatest(runs - first_try_pass, 0) as failed,
    0 as blocked,
    anomaly_runs,
    verified_runs,
    cost_runs,
    cost_sum as total_cost_usd,
    null::double precision as median_duration_ms,
    last_at,
    0 as prior_runs,
    0 as prior_first_try_pass,
    0 as recent_runs,
    0 as recent_first_try_pass
  from model_folds
  where tool = $1 and model = $2
`;

const MODEL_RECENT_SQL = `
  select
    c.id,
    c.at,
    c.task_label,
    c.kind,
    c.effort,
    c.outcome,
    c.duration_ms,
    c.cost_usd,
    c.anomaly,
    k.verified,
    k.handle
  from contributions c
  join keys k on k.id = c.key_id
  where not c.private and c.tool = $1 and c.model = $2
  order by c.at desc, c.id
  limit $3
`;

const MODEL_WEEKS_SQL = `
  select
    date_trunc('week', c.at)::date as week_start,
    count(*)::int as runs,
    count(*) filter (where c.outcome = 'pass' and c.rework = 0)::int as first_try_pass
  from contributions c
  join keys k on k.id = c.key_id
  where not c.private and c.tool = $1 and c.model = $2
    and c.at >= date_trunc('week', $3::timestamptz) - ($4::int - 1) * interval '1 week'
  group by 1
  order by 1
`;

const MODEL_CONTRIBUTORS_SQL = `
  select k.handle, count(*)::int as runs
  from contributions c
  join keys k on k.id = c.key_id
  where not c.private and c.tool = $1 and c.model = $2 and k.handle is not null
  group by k.handle
  order by count(*) desc, k.handle
`;

// Skill evidence reads the attached-run view only, so a private row never
// appears. The baseline is the same kind on the public view without the skill;
// both sides share the counters the shaping module already knows.
const SKILL_TOTALS_SQL = `
  select
    count(*)::int as runs,
    count(*) filter (where outcome = 'pass' and rework = 0)::int as first_try_pass,
    count(*) filter (where outcome = 'pass')::int as passed,
    count(*) filter (where outcome = 'fail')::int as failed,
    count(*) filter (where outcome = 'blocked')::int as blocked,
    count(cost_usd)::int as cost_runs,
    coalesce(sum(cost_usd), 0) as total_cost_usd,
    count(*) filter (where read)::int as attached_read,
    max(at) as last_at
  from public_contribution_skills
  where name = $1
`;

const SKILL_KINDS_SQL = `
  select
    coalesce(kind, '') as kind,
    count(*)::int as runs,
    count(*) filter (where outcome = 'pass' and rework = 0)::int as first_try_pass,
    count(*) filter (where outcome = 'pass')::int as passed,
    count(*) filter (where outcome = 'fail')::int as failed,
    count(*) filter (where outcome = 'blocked')::int as blocked,
    count(cost_usd)::int as cost_runs,
    coalesce(sum(cost_usd), 0) as total_cost_usd,
    count(*) filter (where read)::int as attached_read
  from public_contribution_skills
  where name = $1
  group by coalesce(kind, '')
`;

const SKILL_BASELINE_SQL = `
  select
    coalesce(kind, '') as kind,
    count(*)::int as runs,
    count(*) filter (where outcome = 'pass' and rework = 0)::int as first_try_pass,
    count(cost_usd)::int as cost_runs,
    coalesce(sum(cost_usd), 0) as total_cost_usd
  from public_contributions
  where coalesce(kind, '') = any($1::text[])
  group by coalesce(kind, '')
`;

const SKILL_RECENT_SQL = `
  select
    ps.id,
    ps.at,
    ps.task_label,
    ps.tool,
    ps.model,
    ps.kind,
    ps.effort,
    ps.outcome,
    ps.duration_ms,
    ps.cost_usd,
    ps.anomaly,
    ps.read,
    ps.verified,
    k.handle
  from public_contribution_skills ps
  join keys k on k.id = ps.key_id
  where ps.name = $1
  order by ps.at desc, ps.id
  limit $2
`;

const SKILL_CONTRIBUTORS_SQL = `
  select k.handle, count(*)::int as runs
  from public_contribution_skills ps
  join keys k on k.id = ps.key_id
  where ps.name = $1 and k.handle is not null
  group by k.handle
  order by count(*) desc, k.handle
`;

// task_label is not on the view, so the recent read joins the live row.
const SKILL_INDEX_SQL = `
  select ps.name, count(*)::int as uses, count(*) filter (where ps.read)::int as reads, max(ps.at) as last_at
  from public_contribution_skills ps
  group by ps.name
  order by count(*) desc, ps.name
`;

function filterModel(searchParams) {
  const value = String((searchParams && searchParams.get && searchParams.get('model')) || '').trim();
  return value && value.length <= 120 ? value : null;
}

// Everything a leaderboard page and an account page need. One injected object
// keeps the tests free of Postgres.
function createStore(pool) {
  return {
    async getKey(id) {
      const { rows } = await pool.query('select id, secret_hash from keys where id = $1', [id]);
      return rows[0] || null;
    },
    async registerKey({ id, secretHash }) {
      const { rows } = await pool.query(
        'insert into keys (id, secret_hash) values ($1, $2) on conflict (id) do nothing returning id, secret_hash',
        [id, secretHash]
      );
      return rows[0] || null;
    },
    async isDuplicate(keyId, id) {
      const { rows } = await pool.query('select 1 from contributions where key_id = $1 and id = $2', [keyId, id]);
      return rows.length > 0;
    },
    async countSince(keyId, since) {
      const { rows } = await pool.query(
        'select count(*)::int as n from contributions where key_id = $1 and created_at >= $2',
        [keyId, since]
      );
      return rows[0] ? rows[0].n : 0;
    },
    async insertContribution(row) {
      await pool.query(
        `insert into contributions
          (key_id, id, at, host, tool, model, effort, kind, outcome, rework, duration_ms,
           cost_usd, cost_source, task_hash, task_label, tokens, source, private, anomaly)
         values ($1, $2, $3, $4, $5, $6, $7, $8, $9, $10, $11, $12, $13, $14, $15, $16, $17, $18, $19)
         on conflict (key_id, id) do nothing`,
        [
          row.key_id,
          row.id,
          row.at,
          row.host,
          row.tool,
          row.model,
          row.effort,
          row.kind,
          row.outcome,
          row.rework,
          row.duration_ms,
          row.cost_usd,
          row.cost_source,
          row.task_hash,
          row.task_label,
          row.tokens === null ? null : JSON.stringify(row.tokens),
          row.source,
          row.private,
          row.anomaly,
        ]
      );
      // Unknown skill names are stored as sent. A bad row was already dropped
      // in ingest, so a failure here is only a lost attachment, not a lost run.
      if (Array.isArray(row.skills) && row.skills.length) {
        const values = [];
        const params = [];
        for (const skill of row.skills.slice(0, 3)) {
          const at = params.length;
          params.push(row.key_id, row.id, skill.name, skill.hash, skill.read === true);
          values.push(`($${at + 1}, $${at + 2}, $${at + 3}, $${at + 4}, $${at + 5})`);
        }
        await pool.query(
          `insert into contribution_skills (key_id, contribution_id, name, hash, read)
           values ${values.join(', ')} on conflict do nothing`,
          params
        );
      }
    },
    async touchKey(keyId, at) {
      await pool.query(
        'update keys set last_at = greatest(coalesce(last_at, $2::timestamptz), $2::timestamptz) where id = $1',
        [keyId, at]
      );
    },
    async leaderboard(filters) {
      const { text, params } = aggregateQuery(filters);
      const { rows } = await pool.query(text, params);
      return rows;
    },
    async folds(filters) {
      const { text, params } = aggregateQuery(filters, { folds: true });
      const { rows } = await pool.query(text, params);
      return rows;
    },
    async patterns(filters) {
      const { text, params } = patternQuery(filters);
      const { rows } = await pool.query(text, params);
      return rows;
    },
    async modelPatterns(tool, model) {
      const [live, folds] = await Promise.all([
        pool.query(MODEL_PATTERN_SQL, [tool, model]),
        pool.query(MODEL_FOLD_SQL, [tool, model]),
      ]);
      return [...live.rows, ...folds.rows];
    },
    async modelRecent(tool, model, limit) {
      const { rows } = await pool.query(MODEL_RECENT_SQL, [tool, model, limit]);
      return rows;
    },
    async modelWeeks(tool, model, weeks, nowIso) {
      const { rows } = await pool.query(MODEL_WEEKS_SQL, [tool, model, nowIso, weeks]);
      return rows;
    },
    async modelContributors(tool, model) {
      const { rows } = await pool.query(MODEL_CONTRIBUTORS_SQL, [tool, model]);
      return rows;
    },
    async skillKnown(name) {
      const { rows } = await pool.query(
        'select 1 from contribution_skills where name = $1 limit 1',
        [name]
      );
      return rows.length > 0;
    },
    async skillTotals(name) {
      const { rows } = await pool.query(SKILL_TOTALS_SQL, [name]);
      return rows[0] || {};
    },
    async skillKinds(name) {
      const { rows } = await pool.query(SKILL_KINDS_SQL, [name]);
      return rows;
    },
    async skillBaselines(kinds) {
      const { rows } = await pool.query(SKILL_BASELINE_SQL, [kinds]);
      return rows;
    },
    async skillRecent(name, limit) {
      const { rows } = await pool.query(SKILL_RECENT_SQL, [name, limit]);
      return rows;
    },
    async skillContributors(name) {
      const { rows } = await pool.query(SKILL_CONTRIBUTORS_SQL, [name]);
      return rows;
    },
    async skillIndex() {
      const { rows } = await pool.query(SKILL_INDEX_SQL);
      return rows;
    },
    // Expired rows have indexes for exactly this sweep and nothing else did it.
    async sweepExpired(nowMs = Date.now()) {
      const at = new Date(nowMs).toISOString();
      const sessions = await pool.query('delete from sessions where expires_at < $1', [at]);
      const tokens = await pool.query('delete from magic_tokens where expires_at < $1', [at]);
      const requests = await pool.query(
        "delete from email_requests where requested_at < $1::timestamptz - interval '7 days'",
        [at]
      );
      // A key that never uploaded and nobody claimed is abandoned registration
      // noise. Keep a week for a first upload to arrive.
      const keys = await pool.query(
        `delete from keys k
         where k.created_at < $1::timestamptz - interval '7 days'
           and not exists (select 1 from contributions c where c.key_id = k.id)
           and not exists (select 1 from user_keys uk where uk.key_id = k.id)`,
        [at]
      );
      return { sessions: sessions.rowCount, tokens: tokens.rowCount, requests: requests.rowCount, keys: keys.rowCount };
    },
    async lastFoldAt() {
      const { rows } = await pool.query('select last_fold_at from retention_state where id = 1');
      return rows[0] ? rows[0].last_fold_at : null;
    },
    async foldOlderThan({ nowMs, days }) {
      return retention.foldOnce({ connect: () => pool.connect(), nowMs, days });
    },
    async filterOptions() {
      const [efforts, tools, kinds] = await Promise.all([
        pool.query('select distinct effort from public_contributions order by 1'),
        pool.query('select distinct tool from public_contributions order by 1'),
        pool.query(
          "select distinct kind from public_contributions where kind is not null and kind <> '' order by 1"
        ),
      ]);
      return {
        efforts: efforts.rows.map((r) => r.effort),
        tools: tools.rows.map((r) => r.tool),
        kinds: kinds.rows.map((r) => r.kind),
      };
    },
    async health() {
      await pool.query('select 1');
      // Reachability alone hides a deploy that never applied the schema: the
      // leaderboard needs these two objects, both created by later files.
      try {
        await pool.query('select 1 from model_folds limit 1');
        await pool.query('select 1 from public_contributions limit 1');
        return { schema: 'ok' };
      } catch {
        return { schema: 'missing' };
      }
    },

    // Auth
    async getUserByEmail(email) {
      const { rows } = await pool.query('select * from users where email = $1', [email]);
      return rows[0] || null;
    },
    async getUser(id) {
      const { rows } = await pool.query('select * from users where id = $1', [id]);
      return rows[0] || null;
    },
    async createUser(email) {
      const { rows } = await pool.query(
        'insert into users (email) values ($1) on conflict (email) do update set email = excluded.email returning *',
        [email]
      );
      return rows[0];
    },
    async countEmailRequests(ip, since) {
      const { rows } = await pool.query(
        'select count(*)::int as n from email_requests where ip = $1 and requested_at >= $2',
        [ip, since]
      );
      return rows[0] ? rows[0].n : 0;
    },
    async recordEmailRequest(ip, at) {
      await pool.query('insert into email_requests (ip, requested_at) values ($1, $2)', [ip, at]);
    },
    async createMagicToken({ tokenHash, userId, expiresAt }) {
      await pool.query(
        'insert into magic_tokens (token_hash, user_id, expires_at) values ($1, $2, $3)',
        [tokenHash, userId, expiresAt]
      );
    },
    async consumeMagicToken(tokenHash, now) {
      const { rows } = await pool.query(
        `update magic_tokens set used_at = $2
         where token_hash = $1 and used_at is null and expires_at > $2
         returning user_id`,
        [tokenHash, now]
      );
      return rows[0] ? this.getUser(rows[0].user_id) : null;
    },
    async listPasskeys(userId) {
      const { rows } = await pool.query(
        'select credential_id, transports, counter from passkeys where user_id = $1 order by created_at',
        [userId]
      );
      return rows;
    },
    async getPasskey(credentialId) {
      const { rows } = await pool.query('select * from passkeys where credential_id = $1', [credentialId]);
      return rows[0] || null;
    },
    async insertPasskey({ credentialId, userId, publicKey, counter, transports }) {
      await pool.query(
        `insert into passkeys (credential_id, user_id, public_key, counter, transports)
         values ($1, $2, $3, $4, $5) on conflict (credential_id) do nothing`,
        [credentialId, userId, publicKey, counter, transports]
      );
    },
    async updatePasskeyCounter(credentialId, counter) {
      await pool.query('update passkeys set counter = $2 where credential_id = $1', [credentialId, counter]);
    },
    async createSession({ id, userId, expiresAt }) {
      await pool.query('insert into sessions (id, user_id, expires_at) values ($1, $2, $3)', [
        id,
        userId,
        expiresAt,
      ]);
    },
    async getSessionUser(sessionId, now) {
      const { rows } = await pool.query(
        `select u.* from sessions s join users u on u.id = s.user_id
         where s.id = $1 and s.expires_at > $2 and u.delete_requested_at is null`,
        [sessionId, now]
      );
      return rows[0] || null;
    },
    async deleteSession(sessionId) {
      await pool.query('delete from sessions where id = $1', [sessionId]);
    },

    async clearDelete(userId) {
      await pool.query('update users set delete_requested_at = null where id = $1', [userId]);
    },
    // Dashboard
    async getKeyHandle(keyId) {
      const { rows } = await pool.query('select id, handle from keys where id = $1', [keyId]);
      return rows[0] || null;
    },
    async claimedKeys(userId) {
      const { rows } = await pool.query(
        `select k.id, k.handle from user_keys uk
         join keys k on k.id = uk.key_id
         where uk.user_id = $1
         order by uk.claimed_at`,
        [userId]
      );
      return rows;
    },
    async userTotals(userId) {
      const { rows } = await pool.query(
        `select
           count(*)::int as runs,
           count(*) filter (where c.outcome = 'pass' and c.rework = 0)::int as first_try_pass,
           coalesce(sum(c.rework), 0)::int as rework,
           coalesce(sum(c.cost_usd), 0) as spend_usd,
           count(*) filter (where k.verified)::int as verified_runs
         from contributions c
         join user_keys uk on uk.key_id = c.key_id
         join keys k on k.id = c.key_id
         where uk.user_id = $1`,
        [userId]
      );
      return rows[0] || {};
    },
    async userBreakdown(userId) {
      const { rows } = await pool.query(
        `select
           c.tool,
           c.model,
           c.effort,
           count(*)::int as runs,
           count(*) filter (where c.outcome = 'pass' and c.rework = 0)::int as first_try_pass,
           coalesce(sum(c.cost_usd), 0) as spend_usd,
           coalesce(sum(c.rework), 0)::int as rework
         from contributions c
         join user_keys uk on uk.key_id = c.key_id
         where uk.user_id = $1
         group by c.tool, c.model, c.effort
         order by count(*) desc, c.tool, c.model, c.effort`,
        [userId]
      );
      return rows;
    },
    async getContribution(userId, id) {
      const { rows } = await pool.query(
        `select c.*, k.handle, k.verified, coalesce(sk.skills, '[]'::jsonb) as skills from contributions c
         join user_keys uk on uk.key_id = c.key_id
         join keys k on k.id = c.key_id
         left join lateral (
           select jsonb_agg(jsonb_build_object('name', cs.name, 'hash', cs.hash, 'read', cs.read) order by cs.name) as skills
           from contribution_skills cs
           where cs.key_id = c.key_id and cs.contribution_id = c.id
         ) sk on true
         where uk.user_id = $1 and c.id = $2`,
        [userId, id]
      );
      return rows[0] || null;
    },
    async recentContributions(userId, limit) {
      const { rows } = await pool.query(
        `select c.*, k.handle, k.verified, coalesce(sk.skills, '[]'::jsonb) as skills from contributions c
         join user_keys uk on uk.key_id = c.key_id
         join keys k on k.id = c.key_id
         left join lateral (
           select jsonb_agg(jsonb_build_object('name', cs.name, 'hash', cs.hash, 'read', cs.read) order by cs.name) as skills
           from contribution_skills cs
           where cs.key_id = c.key_id and cs.contribution_id = c.id
         ) sk on true
         where uk.user_id = $1
         order by c.at desc, c.id
         limit $2`,
        [userId, limit]
      );
      return rows;
    },
    async claimKey(userId, keyId) {
      await pool.query(
        'insert into user_keys (user_id, key_id) values ($1, $2) on conflict do nothing',
        [userId, keyId]
      );
      await pool.query('update keys set verified = true where id = $1', [keyId]);
    },
    // Folded rows left `contributions`. The export names them as aggregates so
    // a two-year-old account is not handed a file that looks complete.
    async foldedForUser(userId) {
      const { rows } = await pool.query(
        `select f.tool, f.model, f.effort, f.runs, f.first_try_pass, f.cost_sum,
                f.first_at, f.last_at
         from model_folds f
         where exists (
           select 1 from user_keys uk
           where uk.user_id = $1 and uk.key_id in (
             select key_id from contributions c where c.tool = f.tool and c.model = f.model and c.effort = f.effort
           )
         ) or exists (
           select 1 from user_keys uk
           join model_folds mf on mf.tool = f.tool and mf.model = f.model and mf.effort = f.effort
           where uk.user_id = $1
         )
         order by f.last_at desc`,
        [userId]
      );
      return rows;
    },
    async listContributions(userId) {
      const { rows } = await pool.query(
        `select c.*, k.handle, coalesce(sk.skills, '[]'::jsonb) as skills from contributions c
         join user_keys uk on uk.key_id = c.key_id
         join keys k on k.id = c.key_id
         left join lateral (
           select jsonb_agg(jsonb_build_object('name', cs.name, 'hash', cs.hash, 'read', cs.read) order by cs.name) as skills
           from contribution_skills cs
           where cs.key_id = c.key_id and cs.contribution_id = c.id
         ) sk on true
         where uk.user_id = $1
         order by c.at desc, c.id`,
        [userId]
      );
      return rows;
    },
    async setContributionPrivate(userId, contributionId, isPrivate) {
      const result = await pool.query(
        `update contributions c set private = $3
         from user_keys uk
         where uk.key_id = c.key_id and uk.user_id = $1 and c.id = $2`,
        [userId, contributionId, isPrivate]
      );
      return result.rowCount > 0;
    },
    async requestDelete(userId, at) {
      // Delete the live sessions first: a request must end access now, not when
      // the cookie happens to expire.
      await pool.query('delete from sessions where user_id = $1', [userId]);
      const { rows } = await pool.query(
        'update users set delete_requested_at = coalesce(delete_requested_at, $2) where id = $1 returning delete_requested_at',
        [userId, at]
      );
      await pool.query(
        `insert into delete_requests (key_id)
         select uk.key_id from user_keys uk
         where uk.user_id = $1
           and not exists (
             select 1 from delete_requests d where d.key_id = uk.key_id and d.completed_at is null
           )`,
        [userId]
      );
      return rows[0] || null;
    },
    async setDisplayName(userId, name) {
      await pool.query('update users set display_name = $2 where id = $1', [userId, name]);
    },
    async setGithubLogin(userId, login) {
      await pool.query('update users set github_login = $2 where id = $1', [userId, login]);
    },
  };
}

function pageFromStore(store, filters, signedIn = false) {
  return Promise.all([store.leaderboard(filters), store.folds ? store.folds(filters) : []]).then(
    async ([raw, folds]) => {
      const { rows, provisional } = rank(raw, { minRuns: filters.minRuns, folds });
      for (const row of [...rows, ...provisional]) row.href = modelPage.modelPath(row.tool, row.model);
      const options = store.filterOptions ? await store.filterOptions() : { efforts: [], tools: [], kinds: [] };
      return renderPage({ rows, provisional, filters, options, generatedAt: new Date().toISOString(), signedIn });
    }
  );
}

// The public page keeps its own filters. renderPage still targets `/user/`, so
// the two links that go with the filter form are moved to the new path.
async function leaderboardPage(store, filters, signedIn = false) {
  return (await pageFromStore(store, filters, signedIn))
    .replaceAll('action="/user/"', 'action="/leaderboard"')
    .replaceAll('href="/user/"', 'href="/leaderboard"');
}

function panel(title, body) {
  return `<section class="panel"><h2>${escapeHtml(title)}</h2>${body}</section>`;
}

// One `#status` per page: later panels take a plain live region so the id
// stays unique and `getElementById` cannot pick the wrong panel.
function statusLine(id = 'status') {
  const attr = id ? ` id="${id}"` : '';
  return `<p class="status"${attr} role="status" aria-live="polite"></p>`;
}

function signInMain(expired) {
  return [
    panel(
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
    ),
  ].join('');
}

function passkeyMain({ registering, handle }) {
  const title = registering ? 'Add a passkey' : 'Sign in with your passkey';
  const copy = registering
    ? 'The link is confirmed. Register a passkey now: after this, the passkey is how you sign in. Your handle is below.'
    : 'The link is confirmed. Use the passkey on this device to finish signing in.';
  return panel(
    title,
    [
      `<p>${escapeHtml(copy)}</p>`,
      `<p class="hint">Handle <span class="handle">${escapeHtml(handle)}</span></p>`,
      '<div class="actions">',
      `<button type="button" data-action="${registering ? 'register' : 'login'}">${
        registering ? 'Create a passkey' : 'Use my passkey'
      }</button>`,
      '</div>',
      statusLine(),
    ].join('')
  );
}

function runHtml(row, index) {
  const privateFlag = Boolean(row.private);
  const at = formatDay(row.at);
  return [
    `<li class="run${privateFlag ? ' is-private' : ''}">`,
    `<span class="model">${escapeHtml(row.model)}${row.kind ? ` <span class="meta">${escapeHtml(row.kind)}</span>` : ''}</span>`,
    `<span class="tag">${escapeHtml(row.outcome)}</span>`,
    `<span class="meta">${escapeHtml(row.tool)} / ${escapeHtml(row.effort)}</span>`,
    `<span class="meta">${escapeHtml(at)}</span>`,
    `<span class="tag${privateFlag ? ' private' : ''}">${privateFlag ? 'private' : 'public'}</span>`,
    `<button type="button" class="ghost" data-action="private" data-id="${escapeHtml(row.id)}" data-next="${
      privateFlag ? '0' : '1'
    }" aria-label="${
      privateFlag ? 'Make run public' : 'Make run private'
    } run ${index + 1}">${privateFlag ? 'Make public' : 'Make private'}</button>`,
    '</li>',
  ].join('');
}

// A fresh claim lands on settings with `?welcome=1`. The panel is rendered on
// the server, so the page stays script free, and it names the two commands that
// fill the board rather than a generic greeting.
function welcomePanel() {
  return panel(
    'Welcome',
    [
      '<p>Your account is ready. On the machine that shares, <code>roostr share status</code> prints its key id, then <code>roostr share sync</code> uploads the runs.</p>',
      '<p>Claim that key below, then <a href="/user/">open your run list</a> to see the runs it sent.</p>',
    ].join('')
  );
}

function dashboardMain(userRow, rows) {
  const name = userRow.display_name || '';
  const list = rows.length
    ? `<ul class="list">${rows.map(runHtml).join('')}</ul>`
    : '<p class="empty">Nothing yet. Claim a share key below and its runs appear here, newest first.</p>';
  return [
    panel(
      'Display name',
      [
        `<p>Optional, up to ${escapeHtml(user.DISPLAY_NAME_MAX)} characters. Shown on your own pages and in the passkey prompt. The public leaderboard shows the key handle, not this name.</p>`,
        '<form data-form="name">',
        '<div class="form-row">',
        `<label class="field" for="display-name">Display name<input id="display-name" name="displayName" type="text" maxlength="${
          user.DISPLAY_NAME_MAX
        }" value="${escapeHtml(name)}"></label>`,
        '<button type="submit">Save</button>',
        '</div>',
        '</form>',
        statusLine(),
      ].join('')
    ),
    panel(
      'GitHub',
      [
        '<p>Optional. A link back from the leaderboard rows that come from a claimed key. Basic shape only; nothing is fetched from GitHub.</p>',
        userRow.github_login
          ? `<p class="linked">Linked <a href="https://github.com/${escapeHtml(userRow.github_login)}" rel="noopener noreferrer nofollow">@${escapeHtml(userRow.github_login)}</a></p>`
          : '<p class="linked">Not linked.</p>',
        '<form data-form="github">',
        '<div class="form-row">',
        `<label class="field" for="github-login">GitHub login<input id="github-login" name="githubLogin" type="text" maxlength="39" spellcheck="false" autocomplete="off" value="${escapeHtml(
          userRow.github_login || ''
        )}"></label>`,
        '<button type="submit">Save</button>',
        '</div>',
        '</form>',
        '<p class="hint">Empty the field and save to unlink.</p>',
        statusLine(null),
      ].join('')
    ),
    panel(
      'Claim a share key',
      [
        '<p>A key is created by the first signed upload on a machine. Paste its id to attach it to this account. Several people can claim the same key on a shared install.</p>',
        '<form data-form="claim">',
        '<div class="form-row">',
        '<label class="field" for="claim-key">Key id<input id="claim-key" name="keyId" type="text" spellcheck="false" autocomplete="off" placeholder="00000000-0000-4000-8000-000000000000" required></label>',
        '<label class="field" for="claim-secret">Key secret<input id="claim-secret" name="secret" type="password" spellcheck="false" autocomplete="off" placeholder="from roostr share status"></label>',
        '<button type="submit">Claim key</button>',
        '</div>',
        '</form>',
        statusLine(null),
      ].join('')
    ),
    panel(
      `Your runs (${rows.length})`,
      [
        '<p>Newest first. Private runs leave the public leaderboard immediately; they are still in your export.</p>',
        list,
        '<div class="actions">',
        `<a class="button ghost" href="/api/user/export" download>Export JSON</a>`,
        '<button type="button" class="ghost" data-action="delete">Request deletion</button>',
        '</div>',
      ].join('')
    ),
  ].join('');
}

let settingsTemplate = null;
let boardTemplate = null;

function readBoardTemplate() {
  if (!boardTemplate) {
    boardTemplate = fs.readFileSync(path.join(PUBLIC_DIR, 'user', 'board.html'), 'utf8');
  }
  return boardTemplate;
}

function settingsShell({ state, handle, main, signedOut }) {
  if (!settingsTemplate) {
    settingsTemplate = fs.readFileSync(path.join(PUBLIC_DIR, 'user', 'settings.html'), 'utf8');
  }
  return settingsTemplate
    .replace('{{state}}', escapeHtml(state))
    .replace('{{handle}}', escapeHtml(handle || 'no handle yet'))
    .replace('{{signedOut}}', signedOut ? ' hidden' : '')
    .replace('{{main}}', main);
}

function asset(name, type, req, res) {
  if (req.method !== 'GET' && req.method !== 'HEAD') return sendText(res, 405, 'method not allowed');
  let body;
  try {
    body = fs.readFileSync(path.join(PUBLIC_DIR, 'user', name));
  } catch {
    return sendText(res, 500, 'asset missing');
  }
  return sendAsset(res, 200, type, body, req.method);
}

function createServer({
  store,
  cssPath = path.join(PUBLIC_DIR, 'style.css'),
  sessionSecret,
  verifier,
  mailer,
  now = () => Date.now(),
  limiter: injectedLimiter,
  cache: injectedCache,
}) {
  const secret = sessionSecret || session.secretFrom();
  const verifyRegistration = (verifier && verifier.verifyRegistration) || undefined;
  const verifyLogin = (verifier && verifier.verifyLogin) || undefined;
  const limiter = injectedLimiter || limits.createLimiter({ now });
  const cache = injectedCache || responseCache.createCache({ now });

  async function route(req, res, url) {
    const origin = auth.originFrom(req);
    const isGet = req.method === 'GET' || req.method === 'HEAD';

    try {
      // CSRF for every browser write. The signed contribution endpoint is
      // exempt: it authenticates with its own HMAC and no cookie.
      if (!isGet && url.pathname !== '/api/contribute') {
        if (!csrfOk(req, origin)) return sendJson(res, 403, { error: 'CSRF check failed' });
      }

      if (req.method === 'GET' && url.pathname === '/') return redirect(res, '/leaderboard');
      // The arena help and older docs print this plural path.
      if (req.method === 'GET' && (url.pathname === '/leaderboards' || url.pathname === '/leaderboards/')) {
        return redirect(res, '/leaderboard', 301);
      }

      if (req.method === 'GET' && (url.pathname === '/leaderboard/' || url.pathname === '/leaderboard')) {
        if (url.pathname.endsWith('/')) return redirect(res, '/leaderboard');
        const filters = parseFilters(url.searchParams);
        const signedIn = Boolean(await auth.sessionUser(req, store, secret, now()));
        return sendHtml(res, 200, await leaderboardPage(store, filters, signedIn));
      }

      if (req.method === 'GET' && (url.pathname === '/patterns/' || url.pathname === '/patterns')) {
        if (url.pathname.endsWith('/')) return redirect(res, '/patterns');
        const filters = patterns.parseFilters(url.searchParams);
        const raw = await store.patterns(filters);
        const ranked = patterns.rankBuckets(raw, { minRuns: filters.minRuns });
        const options = store.filterOptions ? await store.filterOptions() : { efforts: [], tools: [], kinds: [] };
        return sendHtml(
          res,
          200,
          renderPatterns.renderPatternsPage({
            buckets: ranked.buckets,
            sentences: patterns.buildInsights(ranked.buckets, filters.minRuns),
            filters,
            options,
            generatedAt: new Date(now()).toISOString(),
          })
        );
      }

      if (req.method === 'GET' && (url.pathname === '/skills/' || url.pathname === '/skills')) {
        if (url.pathname.endsWith('/')) return redirect(res, '/skills');
        const rows = store.skillIndex ? skillPage.indexFrom(await store.skillIndex()) : [];
        return sendHtml(res, 200, renderSkill.renderSkillIndex(rows, new Date(now()).toISOString()));
      }

      if (req.method === 'GET' && (url.pathname === '/api/skills/' || url.pathname === '/api/skills')) {
        if (url.pathname.endsWith('/')) return redirect(res, '/api/skills');
        const rows = store.skillIndex ? skillPage.indexFrom(await store.skillIndex()) : [];
        return sendJson(res, 200, { generatedAt: new Date(now()).toISOString(), skills: rows });
      }

      const skillName = skillPage.parseSkillPath(url.pathname);
      if (skillName) {
        if (req.method !== 'GET') return sendText(res, 405, 'method not allowed');
        const isApi = url.pathname.startsWith('/api/skill/');
        const data = await skillPage.load(store, skillName, { nowMs: now() });
        if (isApi) {
          if (!data) return sendJson(res, 404, { error: 'unknown skill' });
          return sendJson(res, 200, data);
        }
        if (!data) return sendHtml(res, 404, renderSkill.renderNotFound(skillName));
        return sendHtml(res, 200, renderSkill.renderSkillPage(data));
      }

      if (req.method === 'GET' && (url.pathname === '/user/' || url.pathname === '/user')) {
        if (url.pathname === '/user') return redirect(res, '/user/');
        const template = readBoardTemplate();
        let signedIn = null;
        try {
          signedIn = await auth.sessionUser(req, store, secret, now());
        } catch (err) {
          process.stderr.write(`roostr-web: board session lookup failed: ${err && err.message ? err.message : err}\n`);
          return sendHtml(res, 200, renderUser.renderError({ template, userRow: { handle: 'unknown' } }));
        }
        if (!signedIn) {
          return sendHtml(
            res,
            200,
            renderUser.renderSignedOut({ template, expired: url.searchParams.get('expired') === '1' })
          );
        }
        let data;
        try {
          data = await userBoard.load(store, signedIn.id);
        } catch (err) {
          process.stderr.write(`roostr-web: board data failed: ${err && err.message ? err.message : err}\n`);
          return sendHtml(res, 200, renderUser.renderError({ template, userRow: signedIn }));
        }
        return sendHtml(res, 200, renderUser.renderSignedIn({ template, userRow: signedIn, data }));
      }

      // One of the caller's own rows. Scoped through user_keys in the store, so
      // another account's id is a plain 404 rather than a peek.
      const runMatch = url.pathname.match(/^\/user\/run\/([^/]+)$/);
      if (runMatch) {
        if (req.method !== 'GET') return sendText(res, 405, 'method not allowed');
        const signedIn = await auth.sessionUser(req, store, secret, now());
        if (!signedIn) return redirect(res, '/user/');
        if (!isUuidV4(runMatch[1])) return sendHtml(res, 404, renderUser.renderRunNotFound());
        const row = store.getContribution ? await store.getContribution(signedIn.id, runMatch[1]) : null;
        if (!row) return sendHtml(res, 404, renderUser.renderRunNotFound());
        return sendHtml(res, 200, renderUser.renderRunDetail({ row }));
      }

      // The community import file `roostr arena import --from` expects. Built
      // from the same aggregate as the page, with no per-run data.
      if (req.method === 'GET' && url.pathname === '/arena/global-summary.json') {
        const filters = parseFilters(new URLSearchParams('minRuns=0'));
        const [raw, folds] = await Promise.all([
          store.leaderboard(filters),
          store.folds ? store.folds(filters) : [],
        ]);
        const ranked = rank(raw, { minRuns: 0, folds });
        const byKindModel = {};
        for (const row of [...ranked.rows, ...ranked.provisional]) {
          const kind = row.kind || 'feature';
          if (!byKindModel[kind]) byKindModel[kind] = {};
          byKindModel[kind][row.model] = {
            count: row.runs,
            first_try_pass_rate: row.runs ? Math.round((row.firstTryPass / row.runs) * 1000) / 10 : null,
            avg_cost_usd: row.costPerPass == null ? null : Math.round(row.costPerPass * 10000) / 10000,
            avg_rework: null,
          };
        }
        return sendJson(res, 200, {
          schema: 1,
          generatedAt: new Date(now()).toISOString(),
          by_kind_model: byKindModel,
        });
      }

      if (req.method === 'GET' && url.pathname === '/api/leaderboard') {
        const filters = parseFilters(url.searchParams);
        const [raw, folds] = await Promise.all([
          store.leaderboard(filters),
          store.folds ? store.folds(filters) : [],
        ]);
        return sendJson(res, 200, { filters, ...rank(raw, { minRuns: filters.minRuns, folds }) });
      }

      if (req.method === 'GET' && url.pathname === '/api/patterns') {
        const filters = patterns.parseFilters(url.searchParams);
        const model = filterModel(url.searchParams);
        if (model) filters.model = model;
        const raw = await store.patterns(filters);
        const ranked = patterns.rankBuckets(raw, { minRuns: filters.minRuns });
        return sendJson(res, 200, {
          filters,
          minRuns: filters.minRuns,
          generatedAt: new Date().toISOString(),
          buckets: ranked.buckets,
          kindCoverage: patterns.kindCoverage(raw, filters.minRuns),
        });
      }

      if (req.method === 'GET' && url.pathname === '/api/patterns/insights') {
        const filters = patterns.parseFilters(url.searchParams);
        const model = filterModel(url.searchParams);
        if (model) filters.model = model;
        const raw = await store.patterns(filters);
        const ranked = patterns.rankBuckets(raw, { minRuns: filters.minRuns });
        return sendJson(res, 200, {
          filters,
          minRuns: filters.minRuns,
          generatedAt: new Date().toISOString(),
          sentences: patterns.buildInsights(ranked.buckets, filters.minRuns),
          kindCoverage: patterns.kindCoverage(raw, filters.minRuns),
        });
      }

      const modelMatch = modelPage.parseModelPath(url.pathname);
      if (modelMatch) {
        if (req.method !== 'GET') return sendText(res, 405, 'method not allowed');
        const isApi = url.pathname.startsWith('/api/model/');
        const minRuns = patterns.parseFilters(url.searchParams).minRuns;
        const data = await modelPage.load(store, modelMatch.tool, modelMatch.model, { minRuns, nowMs: now() });
        if (isApi) {
          if (!data) return sendJson(res, 404, { error: 'unknown model' });
          return sendJson(res, 200, data);
        }
        if (!data) return sendHtml(res, 404, renderModel.renderNotFound(modelMatch.tool, modelMatch.model));
        return sendHtml(res, 200, renderModel.renderModelPage(data));
      }

      if (req.method === 'GET' && url.pathname === '/api/healthz') {
        let db = 'up';
        let schema = 'ok';
        try {
          const state = await store.health();
          schema = state === true ? 'ok' : (state && state.schema) || 'unknown';
        } catch {
          db = 'down';
          schema = 'unknown';
        }
        const ok = db === 'up' && schema === 'ok';
        return sendJson(res, ok ? 200 : 503, { ok, db, schema, queued: 0 });
      }

      if (req.method === 'POST' && url.pathname === '/api/contribute') {
        const contentType = String(req.headers['content-type'] || '').split(';')[0].trim().toLowerCase();
        if (contentType !== 'application/json') {
          return sendJson(res, 415, { error: 'Content-Type must be application/json' });
        }
        const body = await readBody(req);
        const result = await ingest({ headers: req.headers, body, store });
        return sendJson(res, result.status, result.body);
      }

      // ---- auth ----

      if (req.method === 'POST' && url.pathname === '/api/auth/email') {
        const parsed = await readJson(req);
        if (!parsed.ok) return sendJson(res, parsed.status, { error: parsed.reason });
        if (!origin) return sendJson(res, 500, { error: 'no origin' });
        const result = await auth.startEmail({
          store,
          email: parsed.body.email,
          ip: limits.clientIp(req),
          origin,
          nowMs: now(),
          mailer,
        });
        return sendJson(res, result.status, result.body, { 'Cache-Control': 'no-store' });
      }

      if (req.method === 'GET' && url.pathname === '/auth/verify') {
        const consumed = await auth.consumeToken({
          store,
          token: url.searchParams.get('token') || '',
          nowMs: now(),
        });
        if (!consumed) return redirect(res, '/user/settings?expired=1');
        addCookie(res, session.pendingCookie(secret, consumed.id, now() + session.PENDING_TTL_MS));
        return redirect(res, '/user/settings');
      }

      // The pending user holds a magic-link marker; a session holds a passkey
      // already. Both resolve to a user for the passkey endpoints.
      async function awaitingUser() {
        const signedIn = await auth.sessionUser(req, store, secret, now());
        if (signedIn) return signedIn;
        const pending = auth.pendingUser(req, store, secret, now());
        if (!pending) return null;
        return store.getUser(pending.userId);
      }

      if (req.method === 'POST' && url.pathname === '/api/auth/passkey/options') {
        const target = await awaitingUser();
        if (!target) return sendJson(res, 401, { error: 'sign in first' });
        const rpID = auth.rpFrom(req.headers.host, process.env.ROOSTR_WEB_RP_ID);
        // A fresh link on an account that already has a passkey is a login, not
        // a second credential. Only a first enrolment registers.
        const signedIn = await auth.sessionUser(req, store, secret, now());
        const passkeys = await store.listPasskeys(target.id);
        if (!signedIn && passkeys.length) {
          const result = await auth.loginOptions({
            store, email: target.email, secret, rpID, nowMs: now(),
          });
          addCookie(res, result.cookie);
          return sendJson(res, 200, { options: result.options, login: true });
        }
        const result = await auth.registrationOptions({ store, user: target, secret, rpID, nowMs: now() });
        addCookie(res, result.cookie);
        return sendJson(res, 200, { options: result.options });
      }

      if (req.method === 'POST' && url.pathname === '/api/auth/passkey/verify') {
        const target = await awaitingUser();
        if (!target) return sendJson(res, 401, { error: 'sign in first' });
        const parsed = await readJson(req);
        if (!parsed.ok) return sendJson(res, parsed.status, { error: parsed.reason });
        const rpID = auth.rpFrom(req.headers.host, process.env.ROOSTR_WEB_RP_ID);
        const signedIn = await auth.sessionUser(req, store, secret, now());
        const heldPasskeys = await store.listPasskeys(target.id);
        if (!signedIn && heldPasskeys.length) {
          const login = await auth.verifyLogin({
            store, secret, rpID, origin, response: parsed.body,
            cookieValue: session.cookiesOf(req)[session.CHALLENGE_COOKIE],
            nowMs: now(),
            verify: verifyLogin,
          });
          if (!login.ok) return sendJson(res, 401, { error: `passkey failed: ${login.reason}` });
          await startSession(store, res, login.user.id, secret, now());
          addCookie(res, session.clearChallengeCookie());
          addCookie(res, session.clearPendingCookie());
          return sendJson(res, 200, { ok: true });
        }
        const result = await auth.verifyRegistration({
          store,
          user: target,
          secret,
          rpID,
          origin,
          response: parsed.body,
          cookieValue: session.cookiesOf(req)[session.CHALLENGE_COOKIE],
          nowMs: now(),
          verify: verifyRegistration,
        });
        if (!result.ok) return sendJson(res, 400, { error: `passkey failed: ${result.reason}` });
        const sessionId = await startSession(store, res, target.id, secret, now());
        addCookie(res, session.clearChallengeCookie());
        addCookie(res, session.clearPendingCookie());
        return sendJson(res, 200, { ok: true, token: sessionId });
      }

      if (req.method === 'POST' && url.pathname === '/api/auth/login/options') {
        const parsed = await readJson(req);
        if (!parsed.ok) return sendJson(res, parsed.status, { error: parsed.reason });
        const rpID = auth.rpFrom(req.headers.host, process.env.ROOSTR_WEB_RP_ID);
        const result = await auth.loginOptions({
          store,
          email: parsed.body.email,
          secret,
          rpID,
          nowMs: now(),
        });
        addCookie(res, result.cookie);
        return sendJson(res, 200, { options: result.options });
      }

      if (req.method === 'POST' && url.pathname === '/api/auth/login/verify') {
        const parsed = await readJson(req);
        if (!parsed.ok) return sendJson(res, parsed.status, { error: parsed.reason });
        const rpID = auth.rpFrom(req.headers.host, process.env.ROOSTR_WEB_RP_ID);
        const result = await auth.verifyLogin({
          store,
          secret,
          rpID,
          origin,
          response: parsed.body,
          cookieValue: session.cookiesOf(req)[session.CHALLENGE_COOKIE],
          nowMs: now(),
          verify: verifyLogin,
        });
        if (!result.ok) return sendJson(res, 401, { error: `passkey failed: ${result.reason}` });
        await startSession(store, res, result.user.id, secret, now());
        addCookie(res, session.clearChallengeCookie());
        addCookie(res, session.clearPendingCookie());
        return sendJson(res, 200, { ok: true });
      }

      if (req.method === 'POST' && url.pathname === '/api/auth/logout') {
        const id = session.readSessionId(secret, session.cookiesOf(req)[session.SESSION_COOKIE]);
        if (id) await store.deleteSession(id);
        addCookie(res, session.clearSessionCookie());
        return sendJson(res, 200, { ok: true });
      }

      // ---- dashboard ----

      if (
        req.method === 'GET' &&
        (url.pathname === '/user/settings' || url.pathname === '/user/settings/')
      ) {
        if (url.pathname.endsWith('/')) return redirect(res, '/user/settings');
        const signedIn = await auth.sessionUser(req, store, secret, now());
        if (signedIn) {
          const rows = await store.listContributions(signedIn.id);
          const welcome = url.searchParams.get('welcome') === '1';
          return sendHtml(
            res,
            200,
            settingsShell({
              state: 'signed-in',
              handle: signedIn.handle,
              main: (welcome ? welcomePanel() : '') + dashboardMain(signedIn, rows),
              signedOut: false,
            })
          );
        }
        const pending = auth.pendingUser(req, store, secret, now());
        if (!pending) {
          return sendHtml(
            res,
            200,
            settingsShell({
              state: 'signed-out',
              handle: '',
              main: signInMain(url.searchParams.get('expired') === '1'),
              signedOut: true,
            })
          );
        }
        const target = await store.getUser(pending.userId);
        if (!target) return redirect(res, '/user/settings');
        const passkeys = await store.listPasskeys(target.id);
        return sendHtml(
          res,
          200,
          settingsShell({
            state: 'pending',
            handle: target.handle,
            main: passkeyMain({ registering: passkeys.length === 0, handle: target.handle }),
            signedOut: true,
          })
        );
      }

      if (req.method === 'GET' && url.pathname === '/api/user/contributions') {
        const signedIn = await auth.sessionUser(req, store, secret, now());
        if (!signedIn) return sendJson(res, 401, { error: 'sign in first' });
        const rows = await store.listContributions(signedIn.id);
        return sendJson(res, 200, { contributions: rows.map(user.exportable) });
      }

      if (req.method === 'GET' && (url.pathname === '/api/user/export' || url.pathname === '/api/export')) {
        const signedIn = await auth.sessionUser(req, store, secret, now());
        if (!signedIn) return sendJson(res, 401, { error: 'sign in first' });
        const rows = await store.listContributions(signedIn.id);
        return sendJson(
          res,
          200,
          {
            handle: signedIn.handle,
            exportedAt: new Date(now()).toISOString(),
            // Detail is per run only while live; folded history is aggregate.
            retention: {
              days: retention.retentionDays(),
              note: 'runs older than the window appear in folded and have no per-run id',
            },
            folded: typeof store.foldedForUser === 'function' ? await store.foldedForUser(signedIn.id) : [],
            contributions: rows.map(user.exportable),
          },
          { 'Content-Disposition': user.exportFilament(new Date(now())) }
        );
      }

      if (req.method === 'POST' && url.pathname === '/api/user/claim-key') {
        const signedIn = await auth.sessionUser(req, store, secret, now());
        if (!signedIn) return sendJson(res, 401, { error: 'sign in first' });
        const parsed = await readJson(req);
        if (!parsed.ok) return sendJson(res, parsed.status, { error: parsed.reason });
        const result = await user.claimKey(store, signedIn.id, parsed.body.keyId, parsed.body.secret);
        if (!result.ok) return sendJson(res, result.status, { error: result.reason });
        return sendJson(res, 200, result.body);
      }

      const privateMatch = url.pathname.match(/^\/(?:api\/user|api)\/contribution\/([^/]+)\/private$/);
      if (req.method === 'POST' && privateMatch) {
        const signedIn = await auth.sessionUser(req, store, secret, now());
        if (!signedIn) return sendJson(res, 401, { error: 'sign in first' });
        const parsed = await readJson(req);
        if (!parsed.ok) return sendJson(res, parsed.status, { error: parsed.reason });
        const result = await user.setPrivate(store, signedIn.id, privateMatch[1], parsed.body.private);
        if (!result.ok) return sendJson(res, result.status, { error: result.reason });
        return sendJson(res, 200, result.body);
      }

      if (req.method === 'POST' && url.pathname === '/api/user/delete') {
        const signedIn = await auth.sessionUser(req, store, secret, now());
        if (!signedIn) return sendJson(res, 401, { error: 'sign in first' });
        const result = await user.requestDelete(store, signedIn.id, now());
        return sendJson(res, 200, result.body);
      }

      if (req.method === 'POST' && url.pathname === '/api/user/display-name') {
        const signedIn = await auth.sessionUser(req, store, secret, now());
        if (!signedIn) return sendJson(res, 401, { error: 'sign in first' });
        const parsed = await readJson(req);
        if (!parsed.ok) return sendJson(res, parsed.status, { error: parsed.reason });
        const result = await user.setDisplayName(store, signedIn.id, parsed.body.displayName);
        if (!result.ok) return sendJson(res, result.status, { error: result.reason });
        return sendJson(res, 200, result.body);
      }

      if (req.method === 'POST' && url.pathname === '/api/user/github') {
        const signedIn = await auth.sessionUser(req, store, secret, now());
        if (!signedIn) return sendJson(res, 401, { error: 'sign in first' });
        const parsed = await readJson(req);
        if (!parsed.ok) return sendJson(res, parsed.status, { error: parsed.reason });
        const result = await user.setGithub(store, signedIn.id, parsed.body.githubLogin);
        if (!result.ok) return sendJson(res, result.status, { error: result.reason });
        return sendJson(res, 200, result.body);
      }

      // ---- assets ----

      if (url.pathname === '/style.css') {
        if (req.method !== 'GET' && req.method !== 'HEAD') return sendText(res, 405, 'method not allowed');
        let css;
        try {
          css = fs.readFileSync(cssPath, 'utf8');
        } catch {
          return sendText(res, 500, 'style missing');
        }
        return sendAsset(res, 200, 'text/css; charset=utf-8', css, req.method);
      }

      if (url.pathname === '/model.css') {
        if (req.method !== 'GET' && req.method !== 'HEAD') return sendText(res, 405, 'method not allowed');
        let css;
        try {
          css = fs.readFileSync(path.join(PUBLIC_DIR, 'model.css'), 'utf8');
        } catch {
          return sendText(res, 500, 'style missing');
        }
        return sendAsset(res, 200, 'text/css; charset=utf-8', css, req.method);
      }

      if (url.pathname === '/skill.css') {
        if (req.method !== 'GET' && req.method !== 'HEAD') return sendText(res, 405, 'method not allowed');
        let css;
        try {
          css = fs.readFileSync(path.join(PUBLIC_DIR, 'skill.css'), 'utf8');
        } catch {
          return sendText(res, 500, 'style missing');
        }
        return sendAsset(res, 200, 'text/css; charset=utf-8', css, req.method);
      }

      if (url.pathname === '/user/settings.css') {
        return asset('settings.css', 'text/css; charset=utf-8', req, res);
      }

      if (url.pathname === '/user/settings.js') {
        return asset('settings.js', 'text/javascript; charset=utf-8', req, res);
      }

      if (url.pathname === '/user/board.css') {
        return asset('board.css', 'text/css; charset=utf-8', req, res);
      }

      if (url.pathname === '/user/board.js') {
        return asset('board.js', 'text/javascript; charset=utf-8', req, res);
      }

      const known = [
        '/user/',
        '/user',
        '/leaderboard',
        '/leaderboard/',
        '/leaderboards',
        '/arena/global-summary.json',
        '/patterns',
        '/patterns/',
        '/skills',
        '/skills/',
        '/user/settings',
        '/api/leaderboard',
        '/api/patterns',
        '/api/patterns/insights',
        '/api/skills',
        '/api/skills/',
        '/api/skill',
        '/api/healthz',
        '/api/contribute',
        '/api/auth/email',
        '/api/auth/logout',
        '/api/auth/passkey/options',
        '/api/auth/passkey/verify',
        '/api/auth/login/options',
        '/api/auth/login/verify',
        '/api/user/claim-key',
        '/api/user/contributions',
        '/api/user/export',
        '/api/export',
        '/api/user/delete',
        '/api/user/display-name',
        '/api/user/github',
        '/style.css',
        '/model.css',
        '/user/board.css',
        '/user/board.js',
        '/auth/verify',
      ];
      if (url.pathname.startsWith('/api/')) {
        return sendJson(res, known.includes(url.pathname) ? 405 : 404, {
          error: known.includes(url.pathname) ? 'method not allowed' : 'not found',
        });
      }
      if (known.includes(url.pathname)) return sendHtml(res, 405, errorPage('Method not allowed', 'That page exists, but not for this request.'));
      return sendHtml(res, 404, errorPage('Not found', `There is no page at ${url.pathname}.`));
    } catch (err) {
      process.stderr.write(`roostr-web: ${err && err.stack ? err.stack : err}\n`);
      if (!res.headersSent) return sendJson(res, 500, { error: 'internal error' });
      res.end();
    }
  }

  return http.createServer(async (req, res) => {
    let url;
    try {
      url = new URL(req.url, 'http://127.0.0.1');
    } catch {
      return sendText(res, 400, 'bad request');
    }

    const nowMs = now();
    const ip = limits.clientIp(req);

    let verdict;
    if (req.method === 'POST' && url.pathname === '/api/contribute') {
      // The write endpoint carries its own key. A malformed key still falls
      // back to the IP bucket; the envelope check rejects it downstream.
      const keyId = String(req.headers['x-roostr-key'] || '').trim().toLowerCase();
      const caller = isUuidV4(keyId) ? `key:${keyId}` : `ip:${ip}`;
      verdict = limiter.consume(caller, limits.CONTRIBUTE, nowMs);
    } else if (session.cookiesOf(req)[session.SESSION_COOKIE]) {
      let signedIn = null;
      try {
        signedIn = await auth.sessionUser(req, store, secret, nowMs);
      } catch {
        signedIn = null;
      }
      verdict = signedIn
        ? limiter.consume(`user:${signedIn.id}`, limits.USER, nowMs)
        : limiter.consume(`ip:${ip}`, limits.ANON, nowMs);
    } else {
      verdict = limiter.consume(`ip:${ip}`, limits.ANON, nowMs);
    }

    if (!verdict.ok) {
      return sendJson(
        res,
        429,
        { error: 'rate limited', retryAfter: verdict.retryAfter },
        { 'Retry-After': String(verdict.retryAfter) }
      );
    }

    const key = cacheKeyFor(req.method, url);
    const capture = key ? responseCache.createCapture() : null;
    const target = capture || res;

    if (key) {
      const hit = cache.read(key);
      if (hit.state === 'fresh') return responseCache.replay(res, req.method, hit.entry);
      if (hit.state === 'stale') {
        responseCache.replay(res, req.method, hit.entry);
        refresh(key, req, url).catch((err) => {
          process.stderr.write(`roostr-web: cache refresh failed: ${err && err.message ? err.message : err}\n`);
        });
        return;
      }
    }

    await route(req, target, url);

    if (capture) {
      const snapshot = capture.snapshot();
      if (capture.statusCode === 200) cache.write(key, snapshot);
      responseCache.replay(res, req.method, snapshot);
    }
  });

  async function refresh(key, req, url) {
    const capture = responseCache.createCapture();
    await route(req, capture, url);
    if (capture.statusCode === 200) cache.write(key, capture.snapshot());
  }
}

// Only the public aggregate pages are stored. The path plus query is the key,
// so two filters never share an entry.
function cacheKeyFor(method, url) {
  if (method !== 'GET') return null;
  const pathname = url.pathname;
  if (pathname === '/leaderboard' || pathname === '/api/leaderboard') return `${pathname}${url.search}`;
  if (pathname === '/arena/global-summary.json') return pathname;
  if (pathname === '/api/patterns' || pathname === '/api/patterns/insights') return `${pathname}${url.search}`;
  if (pathname === '/skills' || pathname === '/api/skills') return `${pathname}${url.search}`;
  if (skillPage.parseSkillPath(pathname)) return `${pathname}${url.search}`;
  if (modelPage.parseModelPath(pathname)) return `${pathname}${url.search}`;
  return null;
}

async function startSession(store, res, userId, secret, nowMs) {
  const id = user.newSessionId();
  await store.createSession({ id, userId, expiresAt: new Date(nowMs + session.SESSION_TTL_MS) });
  addCookie(res, session.sessionCookie(secret, id));
  return id;
}

function dbUrlFrom(env = process.env) {
  if (env.ROOSTR_WEB_DB_URL) return env.ROOSTR_WEB_DB_URL;
  if (env.ROOSTR_WEB_DB_URL_FILE) {
    return fs.readFileSync(env.ROOSTR_WEB_DB_URL_FILE, 'utf8').trim();
  }
  return null;
}

async function start() {
  let url;
  try {
    url = dbUrlFrom();
  } catch (err) {
    process.stderr.write(`roostr-web: cannot read the database url: ${err.message}\n`);
    process.exit(1);
  }
  if (!url) {
    process.stderr.write('roostr-web: set ROOSTR_WEB_DB_URL or ROOSTR_WEB_DB_URL_FILE\n');
    process.exit(1);
  }
  const { Pool } = require('pg');
  if (!process.env.ROOSTR_WEB_SESSION_SECRET) {
    process.stderr.write('roostr-web: ROOSTR_WEB_SESSION_SECRET unset, sessions end on restart\n');
  }
  if (
    HOST !== '127.0.0.1' &&
    !process.env.ROOSTR_WEB_PUBLIC_HOST &&
    !process.env.ROOSTR_WEB_RP_ID &&
    !process.env.ROOSTR_WEB_ORIGIN
  ) {
    process.stderr.write(
      'roostr-web: ROOSTR_WEB_PUBLIC_HOST unset, link origin and passkey RP follow the request Host\n'
    );
  }
  const pool = new Pool({ connectionString: url, max: POOL_MAX, connectionTimeoutMillis: 5000 });
  // An idle client reset re-emits on the pool; without this the process dies.
  pool.on('error', (err) => {
    process.stderr.write(`roostr-web: idle database client error: ${err && err.message}\n`);
  });
  const store = createStore(pool);
  try {
    const version = await migrate.ensure(pool, { log: (line) => process.stdout.write(`roostr-web: ${line}\n`) });
    if (!Number.isInteger(version)) throw new Error('schema version could not be read');
  } catch (err) {
    process.stderr.write(`roostr-web: migration failed: ${err.message}\n`);
    await pool.end().catch(() => {});
    process.exit(1);
  }
  const server = createServer({ store });
  server.listen(PORT, HOST, () => {
    process.stdout.write(`roostr-web listening on http://${HOST}:${PORT}\n`);
  });

  // Daily retention fold, at startup when the last one is older than 24h and
  // then on a 24h timer. The guard lives in retention.runDailyFold.
  let folding = false;
  const foldNow = async () => {
    if (folding) return;
    folding = true;
    try {
      const result = await retention.runDailyFold(store, { days: retention.retentionDays() });
      if (result.ran && result.folded > 0) {
        process.stdout.write(`roostr-web: folded ${result.folded} rows older than ${result.cutoff}\n`);
      } else if (result.error) {
        process.stderr.write(`roostr-web: retention fold failed: ${result.error}\n`);
      }
      if (typeof store.sweepExpired === 'function') {
        try {
          const swept = await store.sweepExpired();
          if (swept.sessions || swept.tokens || swept.requests || swept.keys) {
            process.stdout.write(`roostr-web: swept ${swept.sessions} sessions, ${swept.tokens} tokens, ${swept.requests} email requests, ${swept.keys} keys\n`);
          }
        } catch (err) {
          process.stderr.write(`roostr-web: expired-row sweep failed: ${err && err.message}\n`);
        }
      }
    } finally {
      folding = false;
    }
  };
  foldNow();
  const foldTimer = setInterval(foldNow, retention.FOLD_INTERVAL_MS);
  if (typeof foldTimer.unref === 'function') foldTimer.unref();
  // Bound the drain: a wedged client must not push systemd into SIGKILL, which
  // can land in the middle of a fold transaction.
  let stopping = false;
  const stop = () => {
    if (stopping) return;
    stopping = true;
    clearInterval(foldTimer);
    const deadline = setTimeout(() => process.exit(0), 10000);
    if (typeof deadline.unref === 'function') deadline.unref();
    server.close(() => pool.end().then(() => process.exit(0)).catch(() => process.exit(0)));
  };
  process.on('SIGTERM', stop);
  process.on('SIGINT', stop);
}

if (require.main === module) start();

module.exports = {
  HOST,
  PORT,
  POOL_MAX,
  CSP,
  createServer,
  cacheKeyFor,
  createStore,
  dbUrlFrom,
  aggregateQuery,
  patternQuery,
  isUuidV4,
};
