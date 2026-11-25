# Report: pkg-p4-web-auth-dashboard

Owner: dispatched worker.
Task: `docs/orchestration/tasks/pkg-p4-web-auth-dashboard.md`.
Status: Complete.

## Summary

Added email magic-link sign-in, mandatory passkey registration, signed sessions
and the personal dashboard at `/user/settings`. The public leaderboard stays
read-only and unchanged. A user can claim a local share key, see only the runs
from keys they claimed, mark a run private, export their runs as a JSON
attachment, ask an operator to delete the account, and set or clear a display
name.

Nothing in core changed. `@simplewebauthn/server` is the second dependency and
it stays inside `web/`.

## Owned files

- `web/schema-v2.sql` (new): `users`, `passkeys`, `magic_tokens`, `sessions`,
  `user_keys`, plus the email request counter, indexes and a re-declaration of
  the handle function.
- `web/lib/session.js` (new): cookie parsing, HMAC-signed session ids, signed
  passkey challenges, the pending sign-in marker, and the cookie builders.
- `web/lib/mail.js` (new): the Brevo transactional call with the fixed sender.
- `web/lib/auth.js` (new): email normalisation, token minting and single use,
  the per-IP limit, registration and login ceremonies, session and pending
  lookups.
- `web/lib/user.js` (new): display-name cleaning, claim, private toggle, export
  shape and the delete request. Every query is scoped by `user_keys`.
- `web/server.js`: the auth and dashboard routes, CSRF and Origin checks, the
  settings shell, static assets, and the store methods behind all of it.
- `web/public/user/settings.html` (new): the server-side shell.
- `web/public/user/settings.js` (new): WebAuthn browser calls and form wiring.
- `web/public/user/settings.css` (new): the dashboard styling.
- `web/test/auth.test.js` (new): 12 tests.
- `web/test/user.test.js` (new): 8 tests.
- `docs/orchestration/reports/pkg-p4-web-auth-dashboard.md` (this file).
- `web/package.json` and `web/package-lock.json` gain
  `@simplewebauthn/server ^14.1.0`. Those two are formally owned by the
  foundation package; the brief allows the dependency in `web/`, so the change
  is limited to adding it.

## Schema

All of v2 is idempotent and applies after `schema.sql`. Re-running it is clean.

- `users.id` is a uuid and `handle` is a generated column calling the same
  `roostr_key_handle` function as `keys`, so the two identities look alike. The
  function is re-declared with `create or replace` so v2 stands on its own.
- `email` is stored lowercased and capped at 254 with a check, so the unique
  index means what it says.
- `display_name` is capped at 40 by a check as well as in the app. Rendering
  escapes it.
- `delete_requested_at` sits on the user. The email stays until an operator
  finishes the request.
- `passkeys` stores the credential id, the COSE public key, the counter and the
  transports, cascading from the user.
- `magic_tokens` stores only `sha256(token)` so a database read cannot replay a
  link. `used_at` makes single use a property of the row, not of the caller.
- `sessions` is server side; the cookie carries only an opaque id.
- `user_keys` has `(user_id, key_id)` as its primary key, so a shared key can
  belong to several users without duplicating a claim.
- `email_requests` feeds the five-per-hour-per-IP counter.

Claiming a key sets `keys.verified = true`. The leaderboard's verified share
already existed and now means account-verified.

## Auth flow

1. `POST /api/auth/email` normalises the address, counts requests from the IP
   in the last hour, records the request, creates the user when absent, stores a
   15-minute token and sends the Brevo message. It answers `200 { ok: true }` for
   a malformed address, a throttled address and a mail failure alike.
2. `GET /auth/verify?token=` consumes the token through one conditional
   `update ... where used_at is null and expires_at > now`, so two clicks cannot
   both win. It sets a signed 15-minute `roostr_pending` cookie and redirects to
   the dashboard. An invalid, used or expired token goes to
   `/user/settings?expired=1`.
3. With a pending marker the dashboard shows the passkey step: registration for
   a user with no passkey, login for a user who already has one. A session is
   never issued from the link alone.
4. `POST /api/auth/passkey/options` and `/verify` register the first passkey with
   `@simplewebauthn/server`. The RP id is the request hostname unless
   `ROOSTR_WEB_RP_ID` overrides it, and the expected origin is the request
   origin. Success sets the session and clears the pending and challenge cookies.
5. `POST /api/auth/login/options` and `/verify` are the returning flow. The
   challenge is bound to the user when an email is supplied and to the credential
   owner otherwise, and the counter is updated after a successful assertion.
6. `POST /api/auth/logout` deletes the session row and clears the cookie.

The session cookie is `roostr_user`, an HMAC-signed uuid, `HttpOnly`, `Secure`,
`SameSite=Lax`, `Path=/`, `Max-Age=28800`. The secret comes from
`ROOSTR_WEB_SESSION_SECRET`; without it a random secret is minted per process
and the server warns at start that sessions end on restart.

CSRF is an `X-Roostr-Csrf: 1` header plus an exact `Origin` match on every
non-GET under `/api/auth/` and `/api/user/`. Missing header, missing Origin and
a foreign Origin are all `403`. `/api/contribute` is exempt because it
authenticates with its own HMAC and no cookie.

## Dashboard

`GET /user/settings` renders the shell and `settings.js`. The three states are
server-rendered: signed out (email form), pending (passkey step) and signed in
(dashboard). The dashboard shows the handle, a display-name form, a claim form,
the claimed runs with their private state, an export link and a delete button.
Every dynamic value goes through `escapeHtml`, including the display name in the
`value` attribute and in the page.

- `POST /api/user/claim-key` validates a uuid v4, looks the key up and inserts
  the claim with `on conflict do nothing`. A missing key is `404`.
- `GET /api/user/contributions` joins `user_keys` on the session user and orders
  by `at` descending.
- `POST /api/user/contribution/:id/private` (the contract's
  `/api/contribution/:id/private` also works) uses an `update ... from user_keys`
  scoped by both the user and the id, so another account's row is `404`.
- `GET /api/user/export` (and `/api/export`) returns the owned rows with
  `Content-Disposition: attachment`, a dated filename and the same shape the
  contributions list uses.
- `POST /api/user/delete` records `delete_requested_at`, opens one pending
  `delete_requests` row per owned key, keeps the email and returns the operator
  mailbox (`ROOSTR_OPERATOR_MAILBOX`, default `hello@mando.works`).
- `POST /api/user/display-name` trims, collapses whitespace, caps at 40 and
  treats `null` or an empty string as a clear.

Settings and every `/api/user/*` route are `401` without a session.

## Tests

`web/test/auth.test.js` (12) covers token single use, token expiry, the sixth
email from an IP, malformed email, email normalisation, session cookie flags and
tamper rejection, challenge binding and expiry, CSRF and Origin rejection, 401 on
every user route, the full passkey happy path with an injected verifier (register,
then login with the real assertion shape), the three settings states, and logout.

`web/test/user.test.js` (8) covers a claim, a shared key claimed by two users,
per-user listing isolation, a private toggle that cannot reach a foreign row,
the export shape and attachment header, the delete request (timestamp, mailbox,
email retained), display-name trimming, escaping and the 40-character bound, the
signed-in dashboard contents, and the asset routes.

## Verification

- `node --test web/test/*.test.js`: 55 tests, 55 pass, 0 fail (20 new, 35
  existing).
- Schema v1 then v2 applied clean to a throwaway `postgres:16-alpine`; v2
  re-applied clean; the user handle derived and the uppercase email check fired.
- Live end-to-end against that database through the real store: email `200`,
  verify `302` with a pending cookie, options `200`, registration `200` with a
  correctly flagged session cookie, claim `200`, list `200`, private toggle
  `200`, export `200` with the attachment header and the private flag, display
  name `200` and escaped on the page, delete `200` with the mailbox, logout `200`.
- `env -u HERDR_ENV ./verify.sh`: `ALL CHECKS PASSED`.

`dashboard/node_modules` was installed in the worktree so the main suite reaches
the dashboard tests; both nested `node_modules` stay ignored.

## Decisions and notes

- Magic link, then passkey, then session: the link is one factor and the passkey
  is the account credential. A returning user is asked for the passkey even
  though the link already proved the mailbox.
- Tokens and sessions are never written to a log. The only logged line for auth
  is the start-up warning about a missing session secret.
- The rate limit records an attempt only when a message is actually attempted,
  so a throttled request does not extend the window.
- `claim-key` accepts a key that another account already claimed, per the shared
  install rule. It does not expose the key secret, only the handle.
- The brief says the leaderboard shows the handle and that display names are
  never public without this feature. The leaderboard rows are still aggregates of
  `(tool, model, effort)`, so the handle is surfaced on the account and in the
  export, and the display name stays account-side. Putting either on the public
  aggregate table would mean changing the unowned `render.js` and the v1 view,
  which is left for a follow-up rather than forked here.
- A malformed email answers `200`, matching the "always 200" rule, so there is
  no way to enumerate accounts from that endpoint.
- Session rows are not swept periodically; an expired row fails the expiry
  comparison in the lookup. A sweep can be added with the operator tooling.
- `x-forwarded-for` is trusted for the rate-limit key. It is correct behind the
  expected proxy and spoofable on a direct connection, which only shifts the
  limit.
- `ROOSTR_WEB_ORIGIN` pins the expected origin and mail links when the proxy does
  not forward the original proto or host. `ROOSTR_WEB_RP_ID` pins the WebAuthn RP
  id for the production hostname.
