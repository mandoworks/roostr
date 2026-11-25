# Package Brief: `pkg-p4-web-auth-dashboard`

## Objective
Add email magic-link sign-in, mandatory passkey registration, sessions, and the personal dashboard at `/user/settings`: claim a local share key, see contributions, mark one private, export JSON, request deletion, and set a display name. The public leaderboard stays read-only.

## Owned Files (`owns`)
- `web/schema-v2.sql`
- `web/lib/auth.js`
- `web/lib/session.js`
- `web/lib/mail.js`
- `web/lib/user.js`
- `web/server.js`
- `web/public/user/settings.html`
- `web/public/user/settings.js`
- `web/public/user/settings.css`
- `web/test/auth.test.js`
- `web/test/user.test.js`
- `docs/orchestration/reports/pkg-p4-web-auth-dashboard.md`

## Schema (v2, idempotent)
`users` (id uuid pk, email text unique not null, handle text unique, display_name, created_at, delete_requested_at), `passkeys` (credential_id text pk, user_id fk, public_key bytea, counter bigint, transports text[], created_at), `magic_tokens` (token_hash bytea pk, user_id fk, expires_at, used_at), `sessions` (id uuid pk, user_id fk, expires_at), `user_keys` (user_id fk, key_id fk, claimed_at, pk (user_id, key_id)).

Handle derives from the user id with the same function as keys. Display name optional, max 40, escaped.

## Auth flow
1. `POST /api/auth/email` (JSON email, rate 5/hour/IP) creates a user if absent and a 15-minute single-use token, then sends through Brevo (`BREVO_API_KEY`, sender `hello@mando.works`). Always returns 200.
2. `GET /auth/verify?token=` consumes it and sets a short "pending passkey" cookie.
3. `POST /api/auth/passkey/options` and `/verify` register the first passkey with `@simplewebauthn/server` (RP id from the public host). A user cannot reach settings without one passkey.
4. `POST /api/auth/login/options` and `/verify` are the returning login; success sets a signed session cookie `roostr_user` for 8h, `HttpOnly`, `Secure`, `SameSite=Lax`.
5. `POST /api/auth/logout` clears it. CSRF: `X-Roostr-Csrf: 1` plus Origin check on every non-GET.

## Dashboard
- `GET /user/settings` renders server-side shell plus `settings.js`.
- `POST /api/user/claim-key` body `{ keyId }` claims a share key for the user; a key can belong to more than one user for a shared install.
- `GET /api/user/contributions` lists only owned keys, newest first, with private state.
- `POST /api/user/contribution/:id/private` body `{ private: bool }` toggles.
- `GET /api/user/export` returns all owned contributions as JSON, `Content-Disposition` attachment.
- `POST /api/user/delete` records `delete_requested_at` and returns the operator mailbox; emails are kept until an operator completes it.
- `POST /api/user/display-name` sets or clears it.
- The leaderboard shows the handle; display names are never public without this.

## Tests
Email token single use and expiry, rate limit, passkey happy path with injected verifier, session cookie flags, unauth 401 on user routes, claim and ownership isolation, private toggle, export shape, delete request, display-name escaping, and CSRF/Origin rejection.

## Verification
- `node --test web/test/*.test.js`
- `env -u HERDR_ENV ./verify.sh`

## Constraints
- `@simplewebauthn/server` is allowed in `web/`; nothing new in core.
- Never log an email token or a session value.
- Every user query scoped by `user_keys`, never by a client-supplied key id alone.
