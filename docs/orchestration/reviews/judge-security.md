# Judge: security and privacy

Scope: `web/` (public leaderboard, magic link + passkey, HMAC ingest), `dashboard/`
(passkey gate, approvals, spawn, static serving), `src/` auth-adjacent paths
(`share.json`, registry tokens, `.roostr.toml` trust, t3 remote), and the docs
that promise these properties. Read-only; no code edited, no service touched.

**Verdict: no bypass found, but the trust story around the public numbers is
weaker than the UI and the contract claim, and the public tier has no abuse
control. Not shippable as a "verified" leaderboard without the P1s.**

## Aggregate

| Dimension | Score | Anchor reason |
|---|---|---|
| Data correctness | 2 | Security-adjacent only: `verified` and the write secret are the same self-asserted value (SEC-1, SEC-4) |
| Security and privacy | 1 | Three P1, no P0: unpinned origin/RP (SEC-2), unthrottled public reads (SEC-3), integrity badge is self-asserted (SEC-1). No bypass |
| Reliability and ops | 2 | Origin/CSRF defaults contradict the documented URL (SEC-6); t3 remote cannot run (SEC-8) |
| UX and accessibility | 2 | Not my lane; SEC-9 corrupts two signed-in pages |
| Verification quality | 1 | Tests assert the broken `ssh … -- cmd` vector (SEC-8) and skip the config that makes CSRF work (SEC-6) |
| Clarity and docs | 1 | `SECURITY.md` and the contract claim provenance the code cannot prove (SEC-1, SEC-4); the required env is documented nowhere (SEC-2) |

## Findings

### SEC-1 (P1). The leaderboard's "Signed share" is self-asserted, and the HMAC key is the key id
`web/server.js:617-623`: `claimKey` is `insert into user_keys … on conflict do
nothing` then `update keys set verified = true` — no proof the caller ever held
the key. The badge it feeds is a headline column
(`web/server.js:132-152`, `verified_runs`; `web/lib/render.js:106` "Signed
share"). And the signing secret is the key id itself: `web/lib/ingest.js:60-69`
always puts `Buffer.from(keyId)` in `keyCandidates`, so `secret_hash`
(`schema.sql:40-46`) is never the actual key. `/api/user/export` and
`/api/user/contributions` both hand out `keyId` (`web/lib/user.js:38`), as does
`roostr share status` (`src/share.js:479`).

Consequence: `verified` means "someone pasted this id while logged in", not
"this key's owner". Anyone who sees a key id (screen share, a pasted export, a
colleague's terminal) can both write rows to that key forever and mark it
verified. There is no rotation and no un-verify. `SECURITY.md` and
`public-routing-contract.md:44-46` present the first upload as self-registering a
*secret*; a reader will assume the id is not the secret.

Fix: in v2 store a real random `secret` server-side and keep `secret_hash` of
*that*; accept the id only as a legacy fallback. Make claim require an HMAC-signed
`POST /api/user/claim-key` with the key's secret (so possession is proven), and
let a claim expire/be revoked. Until then, relabel the column "claimed".

Check: a test that registers a key, then claims it from a second account using
only the key id, and asserts `verified` stays false; then the same claim with a
signed body and asserts true.

### SEC-2 (P1). WebAuthn origin and RP ID come from the request Host, and the public tier never pins them
`web/lib/auth.js:85-98` builds `rpFrom`/`originFrom` from `req.headers.host`
(falling back to `x-forwarded-proto`), and `:70` uses that same derived origin to
build the emailed link. `web/server.js:1037,1048,1070,1085` derive `rpID` per
request. `ROOSTR_WEB_ORIGIN`/`ROOSTR_WEB_RP_ID` are honoured but set by nothing:
`web/README.md` never mentions them, and `docs/orchestration/tasks/pkg-p5-ops-hardening.md:16`
lists only the DB URL, session secret and Brevo key for the env render. Boot only
warns about the session secret (`web/server.js:1341-1343`).

Consequence: two failures. (a) Whatever hostname is used to reach the app becomes
the passkey's RP ID and the magic link's origin; a passkey enrolled via a
non-canonical name (Tailscale name, container name, an IP) is silently unusable
later, and the operator gets "passkey failed" with no hint. (b) Any request whose
`Host` Caddy accepts yields a link to that host; if Caddy has a catch-all (not
verifiable from the repo) a forged `Host`/`Origin` pair steers the victim's
single-use token to an attacker's domain, and because registration is open
(SEC-5) the attacker can attach their own authenticator before the victim does.

Fix: require `ROOSTR_WEB_ORIGIN` and `ROOSTR_WEB_RP_ID` at boot when
`ROOSTR_WEB_HOST !== '127.0.0.1'`, hard-fail exactly like the missing DB URL,
and stop deriving either from headers once set. Document both in `web/README.md`.

Check: start with neither set and a non-loopback host, assert exit 1; with both
set, POST `/api/auth/email` with `Host: evil.example` and assert the link still
starts with the configured origin.

### SEC-3 (P1). The public tier has no rate limit and no cache, and the pool is 4
Every unauthenticated read goes straight to Postgres with
`Cache-Control: no-store` (`web/server.js:52,61`). `/api/patterns` runs two
`row_number()`/`count(*) over (…)` window functions over the whole public table
(`web/server.js:194-233`) on each call; `/api/model/…` runs four queries
(`web/server.js:436-451`); the leaderboard HTML does a `distinct` scan for its
filter options (`:459-468`). The pool is `max: 4` (`:1344`). The dashboard has a
limiter (`dashboard/src/ratelimit.js`); the public server has none — the only
throttle anywhere is the per-IP email quota.

Consequence: five concurrent anonymous `/api/patterns` calls occupy all four
connections and every signed-in dashboard request queues behind them. A trivial
loop degrades or down-ticks the whole account surface, including magic-link
sign-in, with no credential.

Fix: one token bucket keyed by IP in front of everything except `/api/healthz`
(reuse `dashboard/src/ratelimit.js`), plus `Cache-Control: public, max-age=30`
on the public GETs and a short in-process result cache for `patterns`/`model`.

Check: 200 sequential `/api/patterns` from one client on a seeded DB, assert a
429 after the configured budget and that a concurrent `/api/user/contributions`
still answers under 1s.

### SEC-4 (P1). Magic link is a permanent-access token, not a login step
`/auth/verify` sets a 15-minute pending marker (`web/server.js:1013-1022`), and
the passkey endpoints accept that marker with no other check (`:1026-1041`).
Nothing server-side limits a pending user to *one* credential: the
`passkeys.length === 0` gate is display-only (`:1153`).

Consequence: a stolen link is not a 15-minute session, it is the ability to
enrol a permanent authenticator on the account. Combined with SEC-2 this is the
account-takeover chain. It also means a link clicked in the wrong tab silently
attaches one person's authenticator to another person's account.

Fix: allow registration from a pending marker only when the account has no
passkey; otherwise require the existing passkey first (an explicit "add a
passkey" step behind a session). Say so in the copy on `signInMain`
(`web/server.js:696-714`).

Check: enrol a passkey, request a fresh link, and assert `POST
/api/auth/passkey/options` with only the pending cookie returns 403 and the page
offers "use my passkey".

### SEC-5 (P2). User verification is optional on the public site
`web/lib/auth.js:149` and `:221` pass `requireUserVerification: false` for both
ceremonies; the dashboard uses `true` (`dashboard/src/auth.js:109,136,180,222`).

Consequence: a presence-only authenticator (a security key with no PIN, a
fingerprint-less platform key) signs into the public tier with a touch. Fine for
reading, weaker than the dashboard for the same person.

Fix: `requireUserVerification: true` and `userVerification: 'required'` in
`generateRegistrationOptions`/`generateAuthenticationOptions`, matching the
dashboard.

Check: the existing auth tests already stub the verifier; assert the option
object passed to it.

### SEC-6 (P2). Dashboard defaults make every write 403 and every passkey fail
`dashboard/src/config.js:29-30` defaults `rpId` to `ovh` and `origin` to
`https://ovh`, while `dashboard/README.md:53` tells the operator to open
`https://ovh.tail5f1fde.ts.net/agents/auth/setup?token=…` and calls the defaults
"match OVH deployment" (`:22`). Every POST compares `origin` to that constant
(`dashboard/src/app.js:356,411,537,570`), and WebAuthn rejects an RP ID that is
not a suffix of the page origin.

Consequence: out of the box with the documented URL, enrolment fails WebAuthn
verification and every control action returns `403 forbidden`, with the CSRF
message in front of an actually-correct session.

Fix: default `origin`/`rpId` from one `ROOSTR_PUBLIC_ORIGIN` and derive the RP
ID from it (`new URL(origin).hostname`), then correct the README example. Fail
closed with a clear message if `origin` is not an absolute https URL.

Check: `loadConfig({})` plus the README URL, assert `origin` and `rpId` agree
with the host the README uses; and an app test that posts with the README origin
against the default config.

### SEC-7 (P2). Passkey signature counters are stored but never compared
`web/lib/auth.js:227-230` and `dashboard/src/auth.js:232-237` write
`newCounter` unconditionally; neither reads the old value first.

Consequence: a cloned authenticator (or a replayed assertion from a
non-counter authenticator whose counter is always 0) is undetectable. The counter
column exists for exactly this and gives false assurance.

Fix: reject when `newCounter !== 0 && newCounter <= stored`; leave 0-forever
authenticators alone.

Check: unit test with `authenticationInfo.newCounter = 5` stored `5`, expect 401.

### SEC-8 (P1). Every remote T3 call is malformed (`ssh host -- cmd`)
`src/t3remote.js:136` builds `['ssh', ...sshBase, host, '--', ...remoteArgs]`.
OpenSSH has no `--` terminator: `--` lands in the *command* position and is
joined into the remote command string, which the remote shell then tries to
execute. Verified locally:

```
$ ssh -- -V             -> hostname contains invalid characters   (-- taken as the host)
$ ssh -o StrictHostKeyChecking=no localhost -- echo HI
                        -> Host key verification failed.           (BatchMode, no known_hosts)
$ sh -c "-- echo HI"    -> sh: 0: Illegal option --
$ bash -c "-- echo HI"  -> bash: --: invalid option
```

`ssh` joins the trailing words into one remote command string and hands it to the
remote shell, so `-- echo HI` becomes `--: invalid option` on the far side. The
`sh -c`/`bash -c` lines above are the decisive proof; no remote login is needed.

`test/t3remote.test.js:129,177,204` assert the argv including `--`, so the tests
pass while the remote side was never exercised (the contract under review is
mocked away).

Consequence: `remoteOk`, `t3 status --remote`, and every remote start fail; the
feature is dead, and the failure reads like an auth problem.

Fix: drop `--`, or put it before the host if a newer OpenSSH locally supports it
after testing. Also add `-o StrictHostKeyChecking=accept-new` (or a pinned
`known_hosts`), because `BatchMode=yes` alone fails the first connect with "Host
key verification failed" — reproduced here.

Check: an integration test that shells out to a real `ssh localhost -- echo hi`
(or a `sh -c` of the built command string) rather than only asserting argv.

### SEC-9 (P2). `$` in a display name or task label corrupts the settings and board pages
`web/server.js:836-840` and `web/lib/render-user.js:246-251` fill HTML templates
with `String.replace('{{main}}', main)`. `main` contains user and contributor
text that is HTML-escaped but not `$`-escaped, so `replace` interprets `$&`,
`` $` ``, `$'` and `$$`. Reproduced:

```
name=$& -> <main><span>{{main}}</span></main><footer>F</footer>
name=$' -> <main><span></span></span></main><footer>F</footer>
```

`$&` leaves a literal `{{main}}`; `$'` splices the template remainder inside the
row. `cleanDisplayName` (`web/lib/user.js:17-25`) and `cleanLabel`
(`web/lib/ingest.js:43-56`) both allow `$`, so a contributor can trigger it in
the owner's dashboard with a task label.

Fix: `.replaceAll('{{main}}', () => main)` (a function replacement is literal),
in both renderers.

Check: render the settings page for a user named `$'` and assert the page ends
with exactly one `</html>`.

### SEC-10 (P2). `X-Forwarded-For` is trusted from anyone, so the email quota is advisory
`web/server.js:1314-1317` takes the first XFF value from any client; that string
is the rate-limit key (`:1005`) and is stored verbatim
(`web/lib/auth.js:60-63`). The dashboard does the opposite and uses the last hop
(`dashboard/src/app.js:67-80`).

Consequence: rotating one header gives unlimited magic links, so the Brevo quota
and the per-address inbox can be flooded; sending one fixed junk XFF also pins a
victim's bucket. Rows are insert-only, so `email_requests` grows without bound.

Fix: trust XFF only when the socket is the loopback proxy (as the dashboard
does) and take the last hop; cap the stored length, and delete rows older than
an hour in the same call.

Check: two requests with the socket loopback and different first-hop XFF under
one `Host`, assert two distinct rate keys; and 6 requests with the same XFF,
expect the 6th to be throttled.

### SEC-11 (P2). Mail failure is invisible
`sendMagicLink` resolves `{sent:false, reason}` and never throws
(`web/lib/mail.js:31-56`); `startEmail` ignores the result (`web/lib/auth.js:71-74`).
With `BREVO_API_KEY` unset it returns `no-key` immediately (`mail.js:34`), and
nothing warns at boot (`web/server.js:1341` only checks the session secret).

Consequence: on a box with the key missing or Brevo down, the UI says "Check your
inbox" (`web/public/user/settings.js:104`) and no mail ever arrives; sign-in looks
like a broken browser.

Fix: log one warning at boot when the API key is absent, and (cheaply) surface
`sent:false` to the UI as "queued but not sent" while keeping the 200.

Check: start without a key, assert a stderr warning, and assert the email route
still returns 200 with a body that says the mail was not sent.

### SEC-12 (P2). Private toggle on a folded run 404s, and a post-fold private run stays public
`setContributionPrivate` updates `contributions` only
(`web/server.js:635-643`) with `rowCount > 0`, while folding deletes those rows
(`web/lib/retention.js:88`) and only keeps aggregate counters. `schema-v3.sql`
folds public rows without ids.

Consequence: past the retention window every "Make private" button answers
`404 not found`, and a run made private after its fold is still counted in the
public aggregate permanently.

Fix: return 200 with `private:true, folded:true` when the update matched 0 rows
but the id is inside `folded_through`, and state in the copy that folded runs
leave the public aggregate only at the next fold (or subtract on toggle).

Check: a retention test that folds a row, toggles it private, and asserts 200 and
an unchanged aggregate until the next fold.

### SEC-13 (P2). `credentials.json` has no lock around its read-modify-write
`dashboard/src/auth.js:147-167` and `:232-237` do `loadCredentials()` → mutate →
`saveCredentials()`; `saveCredentials` (`dashboard/src/secrets.js:112-115`) is a
bare atomic write with no `withFileLock`, unlike `src/state.js:170-178`.

Consequence: two overlapping ceremonies lose one write: a just-registered passkey
disappears, or a counter update is reverted. With `ALLOW_ADD_CREDENTIAL` unset
(registration closed) losing the only credential means recovering by editing
`~/.config/roostr-dashboard/credentials.json` by hand.

Fix: wrap both mutations in `state.withFileLock(paths.credentialsPath, …)`.

Check: two concurrent `finishRegistration` calls with distinct mocked
verifications, assert two credentials on disk.

### SEC-14 (P2). A NUL in a filter reaches a Postgres text parameter and 500s
`cleanParam` (`web/lib/leaderboard.js:138-141`, `web/lib/patterns.js:317-321`)
and `cleanSegment` (`web/lib/model-page.js:36-41`) trim but never reject C0
controls. Ingest rejects control characters in `tool`/`model`
(`web/lib/ingest.js:139-142`), but the *filter* side does not, so `%00` survives
to `pool.query` and `pg` refuses a NUL in a text value.

Consequence: `/api/leaderboard?tool=a%00b` and `/m/foo/a%00b` return a 500 rather
than an empty result. Unauthenticated, cheap to hit, and it looks like an outage.

Fix: reject `/[\u0000-\u001f\u007f]/` in `cleanParam`/`cleanSegment`.

Check: request each route with `%00` and assert 200 with an empty set.

### SEC-15 (P2). `share.json` perms are set once and never re-checked
`src/share.js:71-75` chmods only on create; a pre-existing or restored 0644 file
stays 0644 with no warning, and the file holds the write secret. Compare
`src/webhooks.js:280`, which warns on a permissive secret file.

Fix: `fstat` on load and chmod/`warn` like the webhook path.

Check: create `share.json` 0644, run `roostr share status`, assert a warning and
0600 after the next write.

## Strengths (do not regress)

- Cookie and challenge signing is textbook: HMAC over a purpose- and
  user-bound payload, `timingSafeEqual`, UUID-v4 regex before the MAC, single-use
  magic tokens stored as SHA-256 and consumed by one atomic
  `update … where used_at is null` (`web/lib/session.js:39-59`,
  `web/lib/auth.js:35-37,79-83`, `web/server.js:506-514`).
- CSRF is belt and braces for browser writes: `SameSite=Lax` plus an
  exact-`Origin` compare plus a custom header, applied before routing and
  correctly waived for the cookie-less HMAC endpoint (`web/server.js:126-130,880`,
  `:878-882` comments).
- Static serving in the dashboard is properly hardened: decode once, reject
  `\0`/`\`, reject absolute and dot segments, then a `realpath` prefix check on
  both the candidate and the resolved target (`dashboard/src/validate.js:289-336`).
- Command execution is `execFile`-only with argv arrays and allowlists, verified
  by `verify.sh:155-159`; squash-merge with `on conflict do nothing` everywhere
  the ingest writes.
- Every public URL is parameterized SQL and every dynamic value is escaped; the
  CSP has no `'unsafe-inline'` and no `unsafe-eval`.

## The single worst thing

SEC-1: the badge the product is built to sell, "Signed share", is granted by a
plain `update keys set verified = true` from any logged-in session, and the
material that is supposed to be the signature key is the key id that the export
and the CLI hand out. So an unauthenticated stranger cannot write to your key
without the id, but anyone who ever sees the id has permanent write access marked
as verified, with no rotation and no way to withdraw it.

**One check that proves the fix:** register a key with `POST /api/contribute`,
claim it from a second account sending only `keyId`, and assert
`/api/leaderboard` still reports `verifiedShare: 0`; then re-claim with a body
signed by the key's secret and assert `verifiedShare: 1`. Today the first step
already yields 1.

## Unknowns

- Whether `ROOSTR_WEB_ORIGIN`, `ROOSTR_WEB_RP_ID`, `ORIGIN`, `RP_ID`,
  `ALLOW_ADD_CREDENTIAL` and `BREVO_API_KEY` are set in production. No env file,
  unit or Caddyfile is tracked (`deploy/` is absent, as OPS-10 also found), so
  SEC-2 and SEC-6 severity depends on a box I cannot read.
- Whether Caddy routes an unknown `Host` (catch-all) or 404s it, which decides
  whether SEC-2's token-steering path is live.
- Live row counts and index health, so the real cost of SEC-3 is unmeasured;
  `/api/healthz` only runs `select 1`.
- `@simplewebauthn/server` major version, which decides whether counter
  verification is already partly enforced inside the library; the code stores the
  counter without comparing it either way.
