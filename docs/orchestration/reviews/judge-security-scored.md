# Judge: security and privacy — scored

Re-score of `docs/orchestration/reviews/judge-security.md` (SEC-1…SEC-15), read
after `RUBRIC.md` and `analysis-2026-11-25.md`. Every SEC finding was re-checked
against the code and, where it depended on the box, against the live deployment
(`ovh`, repo `a19716c` + working tree). New findings are prefixed **NEW-**.

The source report is strong: 13 of its 15 findings reproduce unchanged, the two
that need correction are still real defects, and its hardest calls (SEC-1, SEC-8)
were both right. The corrections:

- **SEC-6 is not P2. It is P0 and it is live.** The report scored it from the repo
  alone and filed the env vars as unknown. The unit on the box
  (`/home/ubuntu/.config/systemd/user/roostr-dashboard.service`, mtime 13:04,
  process started 16:58:13) sets `PORT` and `GRILLD_PUBLIC_URL` only — no
  `ORIGIN`, no `RP_ID`. So the served origin `https://ovh.tail5f1fde.ts.net` never
  equals `config.origin` (`https://ovh`), and every browser write is a 403. The
  board has been unloginnable since 16:58 and `audit.jsonl` holds **zero**
  `auth.login` rows since the 2026-11-15 enrolment.
- **SEC-7 is weaker than claimed.** `@simplewebauthn/server@14.1.0` already
  enforces the counter (`esm/authentication/verifyAuthenticationResponse.js:177-183`
  throws on `counter <= credential.counter`), and both call sites pass
  `credential.counter`. The "cloned authenticator is undetectable" consequence is
  wrong. Kept as P2 for the missing local pin only.

Also new since the report: the secret-handling P0 landed at runtime while I was
reviewing (env re-rendered from `secra` at 17:35:18), and the render emits
`ROOSTR_WEB_PUBLIC_HOST` — **a name no code reads**. The intended origin pin is
therefore inert, which is what keeps SEC-2 at P1 rather than P2.

**Verdict: fails at 1.20.** One verified P0 (the authenticated board cannot be
used from a browser at all) plus an inert fix for the origin, a public write
secret, and a step-up control that a session alone can walk around. The public
tier is also unthrottled on both reads and writes.

## Aggregate

| Dimension | Weight | Score | Anchor reason | Evidence |
|---|---:|---:|---|---|
| Data correctness | 25% | 1 | P0 from the data panel carries over (cost/pass biased by partial coverage), and the security-adjacent headline number is self-asserted. | `web/lib/leaderboard.js:104`; `web/server.js:617-623`; `web/lib/render.js:106` |
| Security and privacy | 20% | 1 | P0 (origin lockout) caps at 1; four P1 behind it: request-derived auth origin with an inert fix (SEC-2), key id as the write secret (SEC-1), account-chosen `verified` (SEC-1/SEC-4), step-up bypass on `/skills/trust` (NEW-1). No unauthenticated session bypass. | below |
| Reliability and ops | 20% | 2 | Two P1: the public tier has no limiter and no cache on a pool of 4, and the deployed fix contract (`ROOSTR_WEB_PUBLIC_HOST`) matches no code. Several P2. | `web/server.js:1344`; `/home/ubuntu/.secrets/roostr_web.env:1-6`; `web/lib/auth.js:92` |
| UX and accessibility | 15% | 1 | P0 by consequence: nobody can reach the control board. Also a shared filter link with `%00` renders a 500 instead of an empty table. | `dashboard/src/app.js:356,411,537,570`; `web/lib/leaderboard.js:138-141` |
| Verification quality | 10% | 1 | Two P1: a test asserts the malformed `ssh … -- cmd` vector, and the config that makes CSRF work is always injected so the shipped defaults are never exercised. | `test/t3remote.test.js:129,177,204`; `dashboard/test/app.test.js:99-100` |
| Clarity and docs | 10% | 1 | Docs promise what the code cannot show: `dashboard/README.md:22` "defaults match OVH deployment" is false on the box, and the env comment points at `scripts/render-web-env.sh`, which is not in the repo. | below |

Aggregate = 1(0.25) + 1(0.20) + 2(0.20) + 1(0.15) + 1(0.10) + 1(0.10) = **1.20**.
Pass mark 2.5. **Failed review.**

## Findings

Sorted P0, then P1, then P2. `[confirmed]` = reproduced by this pass,
`[reasoned]` = from code only, `[corrected]` = source report adjusted.

### P0

**SEC-6 `[confirmed] [corrected to P0]`. The deployed dashboard origin is not
configured, so every browser write is 403 and nobody can sign in.**
`dashboard/src/config.js:30` falls back to `https://${primaryHost}` = `https://ovh`.
`dashboard/src/app.js:356,411,537,570` compare `req.headers.origin` to that
constant before anything else. The unit that is actually running supplies no
`ORIGIN`, and the URL `dashboard/README.md:53` tells the operator to open is
`https://ovh.tail5f1fde.ts.net/agents/auth/setup`, which is not `https://ovh`.
Observed:

```
POST /agents/api/auth/login/options   Origin: https://ovh.tail5f1fde.ts.net -> 403
POST /agents/api/auth/login/options   Origin: https://ovh                    -> 200
```

and the same 403 through Tailscale Serve, so it is the real path, not the
loopback. `audit.jsonl` has one `auth.enroll` (2026-11-15) and **no `auth.login`**;
the last browser action was a passkey session on 2026-11-16, before the unit was
rewritten.

Consequence: the entire authenticated surface — approvals, spawn, skills, pane
control — returns `forbidden` in front of an otherwise valid session, and the
failure reads like a session problem.

Fix: one `ROOSTR_PUBLIC_ORIGIN` for both processes, `origin` from it, `rpId` from
`new URL(origin).hostname`, and a boot refusal when it is not an absolute `https`
URL. Put it in `roostr-dashboard.service` and `roostr_web.env` in the same change.

Check: `curl -o /dev/null -w '%{http_code}' -X POST
https://ovh.tail5f1fde.ts.net/agents/api/auth/login/options -H 'origin:
https://ovh.tail5f1fde.ts.net' -H 'x-roostr-csrf: 1' -H 'content-type:
application/json' -d '{}'` returns 200 with a `challengeId`, and one real
`auth.login` row appears in `audit.jsonl`.

### P1

**SEC-1 `[confirmed]`. The ingest signing key is the key id, and `verified` is
granted to whoever pastes that id.**
`web/lib/ingest.js:60-68` always offers `Buffer.from(keyId)` as an HMAC candidate,
so the "secret" is the value sent in the `X-Roostr-Key` header; `keys.secret_hash`
(`web/schema.sql:40-43`) is only `sha256(keyId)` and is never read as the key.
`web/server.js:617-623` claims a key with `on conflict do nothing` and then
`update keys set verified = true`, with no proof of possession. Reproduced against
production with a fresh random id and no prior registration:

```
POST /api/contribute  (HMAC keyed with the key id) -> 201 {"accepted":true,...}
```

The id is not hypothetical to obtain: `/api/user/export` returns `keyId`
(`web/lib/user.js:38`), `roostr share status` prints it (`src/share.js:479`), and
the owner's settings page puts it in a `title` attribute
(`web/lib/render-user.js:78`).

Consequence: anyone who ever sees an id can write rows to that key for good, mark
it verified, exhaust its 500/day cap, and (by claiming it) read its private rows
and flip them public. "Signed share" (`web/lib/render.js:106`) measures "an id was
pasted", not "the install signed this".

Fix: a real random secret per key in v2, id accepted only as a legacy fallback;
make claim require a body signed with the secret; allow rotation. Until then
relabel the column "claimed".

Check: register a key, claim it from a second account with the id only, assert
`verifiedShare` stays 0; re-claim signed, assert 1. Today the first step already
yields 1.

**SEC-2 `[confirmed] [corrected]`. The auth origin is derived from the request
`Host` and the deployed pin is inert.**
`web/lib/auth.js:91-98` builds the origin from `x-forwarded-proto` + `Host`, and
`:70` puts that origin into the emailed link. `web/server.js:874` uses the same
value for the CSRF compare, so the accepted origin is whatever `Host` arrived:

```
direct :8970, Host=evil.example, Origin=http://evil.example        -> 200
direct :8970, Host=evil.example, Origin=http://127.0.0.1:8970      -> 403
via Caddy h1.1, Host=evil.example, Origin=https://evil.example     -> 200
```

The fix that was supposed to stop this shipped at 17:35 and does nothing: the
rendered env has `ROOSTR_WEB_PUBLIC_HOST=roostr.mando.works`
(`/home/ubuntu/.secrets/roostr_web.env:6`) while the code reads
`ROOSTR_WEB_ORIGIN` (`web/lib/auth.js:92`); the running process
(`/proc/3711681/environ`) has the former and not the latter.

Consequence, two live ones. (a) The public IP path, which is open
(`ROOSTR_WEB_HOST=0.0.0.0`, `iptables-save` INPUT only admits the bridge), mints
`http://54.39.111.3:8970/auth/verify?token=…` links: the token is cleartext, the
cookie is `Secure` so it is not returned, and `ROOSTR_WEB_RP_ID` is
`roostr.mando.works` which is not a suffix of an IP origin — so passkey
registration fails too. Sign-in on that path dead-ends. (b) Any future route that
lets another `Host` through silently becomes a trusted auth origin.

Fix: require `ROOSTR_WEB_ORIGIN` at boot when the bind is not loopback, hard-fail
like a missing DB URL, and make the render emit the name the code reads.

Check: boot with `ROOSTR_WEB_HOST=0.0.0.0` and no `ROOSTR_WEB_ORIGIN` → exit 1;
with it set, `POST /api/auth/email -H 'Host: evil.example'` and assert the link
still starts `https://roostr.mando.works`.

**SEC-3 `[confirmed, extended]`. Nothing throttles the public tier; each accepted
write also inserts rows.**
No limiter exists in `web/server.js` (the only throttle anywhere is the per-IP
email quota, `web/lib/auth.js:60-63`), every response is `no-store`
(`web/server.js:52,61`), `/api/patterns` runs two window functions over the whole
table (`:194-233`) and the pool is `max: 4` (`:1344`). The report covered reads;
the write side is the same hole: `/api/contribute` needs only a self-chosen UUID,
and an accepted request inserts a `keys` row before the envelope is even validated
(`web/lib/ingest.js:291-295`), so a loop grows `keys` without bound — nothing
prunes it (`web/lib/retention.js:88` folds `contributions` only).

Consequence: five anonymous `/api/patterns` calls occupy every connection and
queue sign-in behind them; a trivial write loop is a disk and index liability with
no credential. Measured base: 2 keys, 61 rows.

Fix: one token bucket per IP in front of everything except `/api/healthz`, a short
`max-age` on public GETs plus an in-process cache, and a prune of `keys` with no
rows.

Check: N sequential `/api/patterns` from one client return 429 while a concurrent
`/api/user/contributions` still answers under 1s; and 5 minutes of `/api/contribute`
with random ids grows `keys` by no more than the budget.

**SEC-4 `[confirmed]`. A magic link is permanent access, not a login step.**
`/auth/verify` sets a 15-minute pending marker (`web/server.js:1013-1022`) and
`awaitingUser` (`:1026-1032`) accepts it with no other condition. Nothing limits a
pending user to one credential — the `passkeys.length === 0` check is display copy
(`:1153`).

Consequence: a link seen by the wrong person (forwarded mail, shared screen) is a
permanent authenticator on the account, not a 15-minute session. With SEC-2 this
is the takeover chain, and it makes SEC-1's claim path unbounded: any passer-by can
attach a passkey and then claim arbitrary keys.

Fix: allow registration from a pending marker only while the account has no
passkey; otherwise require the existing passkey behind a session.

Check: enrol, request a fresh link, `POST /api/auth/passkey/options` with only the
pending cookie → 403 and the page offers "use my passkey".

**SEC-8 `[confirmed]`. Every remote T3 call is malformed.**
`src/t3remote.js:136` builds `['ssh', ...sshBase, host, '--', ...remoteArgs]`.
OpenSSH has no `--` terminator, so `--` becomes the first word of the remote
command string and the remote shell rejects it. Reproduced:

```
$ ssh -- -V                 -> hostname contains invalid characters
$ sh  -c "-- echo HI"       -> sh: 0: Illegal option --
$ bash -c "-- echo HI"      -> bash: --: invalid option
$ bash -c "echo HI"         -> HI
```

`ssh -o BatchMode=yes localhost -- echo HI` gets as far as `Permission denied
(publickey)`, i.e. the invocation is accepted and `-- echo HI` is the command.
`test/t3remote.test.js:129,177,204` assert the argv *including* `--`, so CI is
green while the remote side was never exercised — a test that mocks the contract
under review.

Consequence: `remoteOk`, `t3 status --remote` and every mac run fail with an error
that looks like auth. `BatchMode=yes` alone also fails the first connect without
`StrictHostKeyChecking=accept-new` or a pinned `known_hosts`.

Fix: drop `--`; add `-o StrictHostKeyChecking=accept-new`.

Check: an integration test that runs the built command through `sh -c` (or a real
`ssh localhost`) instead of comparing argv.

**NEW-1 `[confirmed]`. `/skills/trust` grants "verified" without the passkey
step-up that `/verify` demands.**
`dashboard/src/app.js:874-878` reads a step-up token only for
`/agents/api/skills/verify`. `/trust` arrives as a plain session POST
(`dashboard/src/skills-bridge.js:106-111`), and `src/skill-library.js:620-635`
promotes the latest unverified revision of the whole source to `state:'verified'`
with `reviewedBy:'trusted-source'`. The module header claims the opposite
(`skills-bridge.js:2-4`), and `docs/orchestration/skill-library-design.md:47-51`
says a session alone cannot bless content.

Consequence: import from any https repo, press trust, and unreviewed — possibly
prompt-injected — content is live. A stolen session is enough; the step-up is
decorative. `/attach` is worse: `allowUnverified` is read from the request body
(`skills-bridge.js:113-117`), so a session can attach unverified content too.

Fix: require `steppedUp` on `/trust`, and default `/attach` to verified-only unless
the step-up token is present.

Check: `POST /agents/api/skills/trust` with a cookie and no token → 403; with a
fresh token → 200 and an unverified revision flips to verified.

**NEW-2 `[confirmed]`. Account deletion is a timestamp; sessions and passkeys stay
live.**
`web/server.js:1199-1203` only calls `requestDelete`, which sets
`users.delete_requested_at` (`:644-647`) and inserts a row into `delete_requests`.
Nothing reads either afterwards: `getSessionUser` (`:543-550`) filters on
`expires_at` only, `getUserByEmail` on the address only, and `startEmail` creates
a new token for a deleted user.

Consequence: "Delete account" changes nothing observable. The user, passkeys,
sessions and rows persist indefinitely, and the requester is still signed in until
the 8-hour cookie expires. For a public data controller that is the GDPR-shaped
claim failing.

Fix: on request, delete sessions immediately and mark the account so
`startEmail`/`loginOptions` refuse; give the operator a `roostr web delete-user`
that finishes the cascade.

Check: request deletion, then assert `/api/user/contributions` with the old cookie
is 401 and a fresh magic link replies `deleted`.

### P2

All confirmed against code; SEC-7 carries the correction.

- **SEC-5 `[confirmed]`.** `requireUserVerification:false` on both public
  ceremonies (`web/lib/auth.js:149,221`) while the dashboard requires it
  (`dashboard/src/auth.js:109,136,180,222`). Presence-only authenticators sign in.
- **SEC-7 `[corrected]`.** The library enforces the counter
  (`@simplewebauthn/server@14.1.0`, `verifyAuthenticationResponse.js:177-183`) and
  both call sites pass `credential.counter` (`web/lib/auth.js:218`,
  `dashboard/src/auth.js:219`). Residual: no local test pins it, so an upstream
  default change removes it silently.
- **SEC-9 `[confirmed]`.** `String.replace('{{main}}', main)` at
  `web/server.js:836-840` and `web/lib/render-user.js:246-251` interprets `$&`,
  `` $` ``, `$'`. Reproduced: a display name of `$&` leaves a literal `{{main}}`,
  `$'` splices the footer inside the row. Both cleaners allow `$`
  (`web/lib/user.js:20`, `web/lib/ingest.js:49`), so a contributor's task label can
  corrupt the owner's board. Fix: `.replaceAll('{{main}}', () => main)`.
- **SEC-10 `[confirmed, scope narrowed]`.** `web/server.js:1314-1317` takes the
  first `X-Forwarded-For` from anyone. A forged value is stored as the quota key
  (verified: `198.51.100.9` landed in `email_requests`). Through Caddy the client
  value is replaced by Caddy's own, so it only bypasses via the direct `:8970`
  path, which is open. Fix: trust XFF only when the peer is loopback, as
  `dashboard/src/app.js:67-80` already does. Rows are never pruned.
- **SEC-11 `[confirmed]`.** `sendMagicLink` resolves `{sent:false}` and never
  throws (`web/lib/mail.js:31-56`); `startEmail` drops the result
  (`web/lib/auth.js:71-73`); boot warns only about the session secret
  (`web/server.js:1341-1343`). The UI says "check your inbox"
  (`web/public/user/settings.js:104`) whether or not anything was sent.
- **SEC-12 `[confirmed]`.** `setContributionPrivate` updates `contributions` only
  (`web/server.js:635-643`) while the fold deletes those rows
  (`web/lib/retention.js:88`) and keeps counters. Past the window "Make private"
  is a 404; a post-fold private row stays counted publicly forever.
- **SEC-13 `[confirmed]`.** `loadCredentials`→mutate→`saveCredentials` with no
  lock (`dashboard/src/auth.js:147-167,232-237`;
  `dashboard/src/secrets.js:112-115`), unlike `src/state.js:170-178`. Two
  ceremonies can drop a credential or revert a counter; losing the only credential
  means hand-editing `credentials.json`.
- **SEC-14 `[confirmed]`.** No C0 rejection in `web/lib/leaderboard.js:138-141`,
  `web/lib/patterns.js:317-321`, `web/lib/model-page.js:36-41`; `%00` reaches a
  text parameter. Live: `/api/leaderboard?tool=a%00b` → 500 and `/m/foo/a%00b` →
  500.
- **SEC-15 `[confirmed]`.** `src/share.js:71-75` chmods only on create, so a
  restored 0644 `share.json` stays 0644 with no warning, while `src/webhooks.js:280`
  warns for its own secret file.
- **NEW-3.** `/api/user/github` stores an unverified login
  (`web/lib/user.js:101-106`) that the leaderboard then renders as a byline link
  to `github.com/<login>` (`web/lib/render.js:58-68`). Attribution is
  self-asserted, same family as SEC-1, and a wrong handle points at a stranger.
- **NEW-4.** Skill import has no total size cap: `collectTree` walks to depth 24
  and `applyImport` copies every file (`src/skill-library.js:250-295`, `:400-410`),
  synchronously inside the request, with only `SKILL.md` bounded at 8 KB. Importing
  a checkout is a whole-event-loop stall and a disk fill.

## Strengths (do not regress)

- **Cookie and challenge signing is textbook.** HMAC over a purpose-, user- and
  expiry-bound payload, `timingSafeEqual` on equal-length buffers, a UUID-v4 regex
  before the MAC, magic tokens stored as SHA-256 and consumed by one atomic
  `update … where used_at is null` (`web/lib/session.js:39-59`,
  `web/lib/auth.js:35-37,79-83`, `web/server.js:506-514`).
- **CSRF is belt and braces on every browser write**, and fails closed: exact
  `Origin` compare, custom header, `SameSite=Lax`, applied before routing, with the
  cookie-less HMAC endpoint correctly exempted (`web/server.js:126-130,880-882`).
  `.github`-less sanity: a bad `Host` yields `null` origin, not a pass.
- **The dashboard validates before it executes**: decode once, reject `\0`/`\`,
  reject absolute and dot segments, then a `realpath` prefix check on candidate and
  target (`dashboard/src/validate.js:289-336`); argv allowlists everywhere and
  `execFile` only, no shell (`verify.sh:155-159`); the CSP has no `unsafe-inline`
  and no `eval` (`web/server.js:29-38`, `dashboard/src/app.js:86-89`).

## The single worst thing

SEC-6. The product's control plane is reachable, serves its login page, and
rejects every credential it is offered — because the origin it compares against is
a hardcoded guess (`https://ovh`) that does not match the URL the README and the
Tailscale Serve config actually publish. Confirmed, not theoretical: 403 on the
real path, zero successful logins in the audit log since the unit was rewritten.
It also explains why nobody noticed the SEC-1/SEC-2 family: nothing has exercised
the write surface since.

**One check that proves the fix:**
`curl -o /dev/null -w '%{http_code}' -X POST https://ovh.tail5f1fde.ts.net/agents/api/auth/login/options -H 'origin: https://ovh.tail5f1fde.ts.net' -H 'x-roostr-csrf: 1' -H 'content-type: application/json' -d '{}'`
must return 200 with a `challengeId`, and a following real sign-in must append an
`auth.login` row to `audit.jsonl`.

## Unknowns

- **Real WebAuthn ceremony.** Every test mocks the verifier, and no authenticator
  was available here, so RP-ID acceptance and attestation are reasoned from the
  spec, not observed. The `rpId` default `ovh` (`dashboard/src/config.js:29`) is
  not a suffix of `ovh.tail5f1fde.ts.net`; a browser should refuse
  `navigator.credentials.create` even once SEC-6 is fixed.
- **Whether the open `:8970` port is deliberate.** The INPUT rule admits only
  `172.18.0.0/16`, yet the socket is `0.0.0.0` and `http://54.39.111.3:8970`
  answers from the box's own egress, so it is reachable. Whether the operator
  knows, and whether the rule survives reboot, is SEC-2's blast radius.
- **`ROOSTR_WEB_ORIGIN` / `ORIGIN` intent.** The render script the env file names
  (`scripts/render-web-env.sh`) is not in the repo, so which name is authoritative
  is undecidable from the tree; `ROOSTR_WEB_PUBLIC_HOST` is currently dead.
- **`ALLOW_ADD_CREDENTIAL`** is unset, so extra-passkey enrolment is closed; a lost
  or dropped credential (SEC-13) is a hand-edit recovery.
- **Live abuse cost.** `keys`=2 / `contributions`=61 is too small to project
  SEC-3's real effect, and `/api/healthz` only runs `select 1`, so index growth is
  unmetered.
- **`EMAIL_PER_HOUR` sizing.** Five per IP-hour (`web/lib/auth.js:13`) is not
  tied to any Brevo quota. Not exercised.
- **grilld.** The callback HMAC is sound (per-approval random secret, raw body,
  timing-safe, `dashboard/src/approvals-bridge.js:406-419`) but the *caller* auth,
  SSRF and `callback_url` allowlisting inside grilld were out of scope here.
