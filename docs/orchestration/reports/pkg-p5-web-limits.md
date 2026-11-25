# Report: pkg-p5-web-limits

Owner: dispatched worker.
Task: `docs/orchestration/tasks/pkg-p5-web-limits.md`.
Status: Complete.

## Summary

Closed the unthrottled public tier. Anonymous reads now draw on a per-IP token
bucket, signed-in requests on a per-user bucket, and the contribution endpoint
on a per-key bucket on top of its existing daily cap. The aggregate pages cache
for fifteen seconds with a thirty second stale window, and the deployed host env
name is now the name the code reads.

All thirteen new tests pass, the whole web suite passes, and `verify.sh` passes
with `HERDR_ENV` unset.

## Owned files

- `web/lib/limits.js` (new): `clientIp`, the three rules, and the in-memory
  token bucket with the idle sweep.
- `web/lib/cache.js` (new): the response cache, the response capture used to
  buffer a render, and the replay that writes it with the cache header.
- `web/server.js`: the limiter and cache wiring, the routing split into `route`
  plus a request listener, `cacheKeyFor`, `POOL_MAX`, and the boot warning.
- `web/README.md`: the one public host name and a limits/cache section.
- `web/test/limits.test.js` (new, 13 tests).
- `docs/orchestration/reports/pkg-p5-web-limits.md` (this file).

Incidental, outside the owned list: `web/test/patterns.test.js:267` and
`web/test/model-page.test.js:440` asserted `cache-control: no-store` on two
routes that are now cached, so both now assert the cache header. No other test
changed.

## Limits

- Anonymous: 120 GET per minute per IP, burst 40. The bucket is checked on every
  anonymous request, not only GET, so a write flood from an address is bounded
  by the same bucket.
- Signed-in: 300 per minute per user. The bucket key is the user id, resolved
  from the session cookie; a cookie that fails to resolve falls back to the IP
  bucket.
- `POST /api/contribute`: 30 per minute per `X-Roostr-Key`, burst 10, plus the
  unchanged 500 rows per key per UTC day. A malformed key falls back to the IP
  bucket and is rejected downstream by the envelope check.
- Refusal is `429`, `Retry-After` in whole seconds, `Cache-Control: no-store`,
  JSON `{ error: "rate limited", retryAfter }`.
- Refill is fractional and proportional to elapsed time; the retry hint is
  `ceil(missing / tokens-per-second)` with a floor of one.
- IP is the first `x-forwarded-for` hop, trimmed, then the socket address, then
  `unknown`. The bucket map sweeps entries idle for fifteen minutes, at most
  once a minute.

## Cache

- Stored: `/leaderboard`, `/api/leaderboard`, `/api/patterns`,
  `/api/patterns/insights`, `/m/<tool>/<model>` and `/api/model/<tool>/<model>`.
- Key: pathname plus query string. Two filter sets never share an entry.
- Header: `public, max-age=15, stale-while-revalidate=30`.
- Fresh for 15s, served stale for another 30s while the entry is re-rendered in
  the background, then a miss. Only `200` responses are stored.
- The limiter runs before the cache, so a hit does not reach the store but a
  cached visitor still counts against the bucket. A signed-in visitor therefore
  gets the user bucket even on a public page.
- Auth and user pages stay `no-store`; static assets keep `max-age=300`.
- The map is capped at 500 entries, evicting the oldest write, so arbitrary
  filter combinations cannot grow it without bound.

Buffering a cacheable render uses a capture object that implements the small
part of an `http.ServerResponse` the existing `sendJson`/`sendHtml`/
`sendAsset` calls touch, so no route changed shape. Non-cacheable routes still
write straight to the socket.

## Host name

- `ROOSTR_WEB_PUBLIC_HOST` is canonical for both the mailed link origin and the
  WebAuthn RP ID. `ROOSTR_WEB_RP_ID` remains the fallback for an env rendered
  before the rename; `ROOSTR_WEB_ORIGIN` still wins over a request-derived
  origin when neither is set.
- A scheme on `PUBLIC_HOST` is accepted, a port is stripped for the RP ID, and
  the origin is always built with `https`.
- `cacheKeyFor` and the boot warning are exported/located so the behaviour is
  testable.
- The README documents only `ROOSTR_WEB_PUBLIC_HOST`.
- Booting on a non-loopback host with none of the three names set writes one
  warning line; it does not hard-fail.

## Tests

`web/test/limits.test.js` covers burst then refusal, proportional refill, the
idle sweep, IP extraction order (forwarded hop, socket, unknown), the 429
headers and body, user versus anonymous bucket selection, per-key contribution
limiting, cache hit/miss with no store call, query key separation, auth pages
bypassing the cache, the fresh/stale/miss transitions, the entry cap, host
precedence in both directions, and the pool constant at four.

The 429 and bucket-selection tests inject the limiter or pre-spend a real one,
so neither needs 120 or 300 live requests.

## Verification

```
node --test web/test/limits.test.js   # 13 pass
(cd web && npm test)                  # 159 pass
env -u HERDR_ENV ./verify.sh          # ALL CHECKS PASSED
```

`web/node_modules` and `dashboard/node_modules` were installed with `npm ci` in
the worktree so the root suite could resolve `@simplewebauthn/server`.

## Notes and limits of the work

- `x-forwarded-for` is trusted as sent, so the direct `:8970` path can be
  bypassed by spoofing the header. Behind Caddy that is the intended source;
  hardening it would need the trusted proxy hop count, which the brief does not
  ask for.
- The buckets and cache are per process. One instance is deployed, so that is
  the whole budget today, but a second instance would double both.
- Pool concurrency is unchanged at four, now named `POOL_MAX` and asserted by a
  test so a later edit cannot drift silently.
- The cache deliberately does not vary on cookies. Every cached route renders
  the same page for a signed-in and an anonymous visitor.
