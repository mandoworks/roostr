'use strict';

// The whole public surface: a read-only leaderboard, its JSON twin, a health
// probe and the signed contribution endpoint. Node http only, `pg` is the one
// dependency and it is loaded lazily so the modules stay usable without it.

const fs = require('fs');
const http = require('http');
const path = require('path');
const { ingest, MAX_BODY_BYTES } = require('./lib/ingest');
const { rank, parseFilters } = require('./lib/leaderboard');
const { renderPage } = require('./lib/render');

const HOST = process.env.ROOSTR_WEB_HOST || '127.0.0.1';
const PORT = Number(process.env.ROOSTR_WEB_PORT) || 8970;
const PUBLIC_DIR = path.join(__dirname, 'public');

const CSP = [
  "default-src 'none'",
  "style-src 'self'",
  "img-src 'self'",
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

function redirect(res, location) {
  res.statusCode = 302;
  setSecurityHeaders(res);
  res.setHeader('Cache-Control', 'no-store');
  res.setHeader('Location', location);
  res.end();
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

const AGGREGATE_SQL = `
  select
    tool,
    model,
    effort,
    count(*)::int as runs,
    count(*) filter (where outcome = 'pass' and rework = 0)::int as first_try_pass,
    count(*) filter (where anomaly)::int as anomaly_runs,
    count(cost_usd)::int as cost_runs,
    coalesce(sum(cost_usd), 0) as total_cost_usd,
    count(*) filter (where verified)::int as verified_runs,
    max(at) as last_at
  from public_contributions
`;

function aggregateQuery(filters) {
  const where = [];
  const params = [];
  if (filters.effort) {
    params.push(filters.effort);
    where.push(`effort = $${params.length}`);
  }
  if (filters.tool) {
    params.push(filters.tool);
    where.push(`tool = $${params.length}`);
  }
  const clause = where.length ? `where ${where.join(' and ')}` : '';
  return { text: `${AGGREGATE_SQL} ${clause} group by tool, model, effort`, params };
}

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
           cost_usd, task_hash, tokens, source, private, anomaly)
         values ($1, $2, $3, $4, $5, $6, $7, $8, $9, $10, $11, $12, $13, $14, $15, $16, $17)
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
          row.task_hash,
          row.tokens === null ? null : JSON.stringify(row.tokens),
          row.source,
          row.private,
          row.anomaly,
        ]
      );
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
    async filterOptions() {
      const [efforts, tools] = await Promise.all([
        pool.query('select distinct effort from public_contributions order by 1'),
        pool.query('select distinct tool from public_contributions order by 1'),
      ]);
      return {
        efforts: efforts.rows.map((r) => r.effort),
        tools: tools.rows.map((r) => r.tool),
      };
    },
    async health() {
      await pool.query('select 1');
      return true;
    },
  };
}

function pageFromStore(store, filters) {
  return store.leaderboard(filters).then(async (raw) => {
    const { rows, provisional } = rank(raw, { minRuns: filters.minRuns });
    const options = store.filterOptions ? await store.filterOptions() : { efforts: [], tools: [] };
    return renderPage({ rows, provisional, filters, options, generatedAt: new Date().toISOString() });
  });
}

function createServer({ store, cssPath = path.join(PUBLIC_DIR, 'style.css') }) {
  return http.createServer(async (req, res) => {
    let url;
    try {
      url = new URL(req.url, 'http://127.0.0.1');
    } catch {
      return sendText(res, 400, 'bad request');
    }

    try {
      if (req.method === 'GET' && url.pathname === '/') return redirect(res, '/user/');

      if (req.method === 'GET' && (url.pathname === '/user/' || url.pathname === '/user')) {
        const filters = parseFilters(url.searchParams);
        return sendHtml(res, 200, await pageFromStore(store, filters));
      }

      if (req.method === 'GET' && url.pathname === '/api/leaderboard') {
        const filters = parseFilters(url.searchParams);
        const raw = await store.leaderboard(filters);
        return sendJson(res, 200, { filters, ...rank(raw, { minRuns: filters.minRuns }) });
      }

      if (req.method === 'GET' && url.pathname === '/api/healthz') {
        let db = 'up';
        try {
          await store.health();
        } catch {
          db = 'down';
        }
        return sendJson(res, db === 'up' ? 200 : 503, {
          ok: db === 'up',
          db,
          queued: 0,
        });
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

      if (url.pathname === '/style.css') {
        if (req.method !== 'GET' && req.method !== 'HEAD') return sendText(res, 405, 'method not allowed');
        let css;
        try {
          css = fs.readFileSync(cssPath, 'utf8');
        } catch {
          return sendText(res, 500, 'style missing');
        }
        res.statusCode = 200;
        setSecurityHeaders(res);
        res.setHeader('Content-Type', 'text/css; charset=utf-8');
        res.setHeader('Cache-Control', 'public, max-age=300');
        return res.end(req.method === 'HEAD' ? undefined : css);
      }

      if (['/user/', '/api/leaderboard', '/api/healthz', '/api/contribute', '/style.css'].includes(url.pathname)) {
        return sendText(res, 405, 'method not allowed');
      }

      return sendText(res, 404, 'not found');
    } catch (err) {
      process.stderr.write(`roostr-web: ${err && err.stack ? err.stack : err}\n`);
      if (!res.headersSent) return sendJson(res, 500, { error: 'internal error' });
      res.end();
    }
  });
}

function dbUrlFrom(env = process.env) {
  if (env.ROOSTR_WEB_DB_URL) return env.ROOSTR_WEB_DB_URL;
  if (env.ROOSTR_WEB_DB_URL_FILE) {
    return fs.readFileSync(env.ROOSTR_WEB_DB_URL_FILE, 'utf8').trim();
  }
  return null;
}

function start() {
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
  const pool = new Pool({ connectionString: url, max: 4, connectionTimeoutMillis: 5000 });
  const server = createServer({ store: createStore(pool) });
  server.listen(PORT, HOST, () => {
    process.stdout.write(`roostr-web listening on http://${HOST}:${PORT}\n`);
  });
  const stop = () => {
    server.close(() => pool.end().then(() => process.exit(0)));
  };
  process.on('SIGTERM', stop);
  process.on('SIGINT', stop);
}

if (require.main === module) start();

module.exports = {
  HOST,
  PORT,
  CSP,
  createServer,
  createStore,
  dbUrlFrom,
  aggregateQuery,
};
