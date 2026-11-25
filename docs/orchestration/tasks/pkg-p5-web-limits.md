# Package Brief: `pkg-p5-web-limits`

## Objective
Protect the public tier: per-IP anonymous rate limit, short response cache for aggregate pages, bounded pool work, and a consistent public-host env name.

## Owned Files (`owns`)
- `web/lib/limits.js`
- `web/lib/cache.js`
- `web/server.js`
- `web/README.md`
- `web/test/limits.test.js`
- `docs/orchestration/reports/pkg-p5-web-limits.md`

## Limits
- Anonymous token bucket: 120 GET/min per IP, burst 40; `/api/contribute` keeps its per-key daily cap and adds 30/min per key.
- Signed-in user routes 300/min.
- On refusal: `429`, `Retry-After` seconds, JSON error.
- IP from `x-forwarded-for` first hop, falling back to the socket; trimmed.
- In-memory map with a 15-minute idle sweep; no dependency.

## Cache
- Leaderboard, `/api/leaderboard`, model pages, `/api/model`, patterns and insights cached 15 seconds keyed by path plus query, `Cache-Control: public, max-age=15`, `stale-while-revalidate=30`.
- Auth and user pages stay uncached except static files.

## Host name
Accept `ROOSTR_WEB_PUBLIC_HOST` as the canonical RP/origin host, with `ROOSTR_WEB_RP_ID` as a fallback, so the deployed env name matches the code. Document one name only.

## Tests
Bucket refill and burst, 429 headers, user vs anonymous, IP extraction order, cache hit/miss and key separation, auth bypassing cache, host precedence, and pool concurrency unchanged.

## Verification
- `node --test web/test/limits.test.js`
- `(cd web && npm test)`
- `env -u HERDR_ENV ./verify.sh`
