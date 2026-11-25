# Architecture Review: Roostr & Chicken-Grill (`grilld`)

**Date:** 2026-11-25  
**Scope:** Read-only architecture and workflow fault review of `/home/ubuntu/workspace/roostr` and `/home/ubuntu/chicken-grill` (including live systemd units, state directories, deploy configs, git history, and test suites on OVH).  
**Headline Recommendation:** **Keep the two engines separate (Option i)** — fix the broken 4-layer Approval-to-Grill HTTP/webhook contract and remediate P0 concurrency/auth bugs in each daemon first; do **not** merge runtimes or rewrite into a shared engine.

---

## Executive Summary

1. **The existing Approval-to-Grill integration is 100% non-functional against live `grilld`.** `roostr/dashboard/src/approvals-bridge.js:210-241` calls `POST http://127.0.0.1:7433/api/v1/sessions` with **no Bearer token** (`grilld` returns `401`), an **incompatible JSON payload** (`{action, command, context, meta}` instead of `GrillRequest`'s required `title`, `goal_summary`, `decision_list` → `422`), a **broken fallback URL** (`http://127.0.0.1:7433/coop/<id>` — unreachable loopback + nonexistent route), and **no return path** (no `callback_url`, no wakeup watcher, and `POST /agents/api/approvals/:id/decide` at `dashboard/src/app.js:392-399` silently drops `grillSpecPath`). Mocked tests in `dashboard/test/app.test.js:1750-1763` masked all four breaks.
2. **Both systems have severe internal state/concurrency and auth defects** that make premature merger dangerous:
   - In **Roostr**, `roostrd` was designed to be the single writer (`docs/roostr-standalone.md:22-23`), but in reality `roostrd.sock` has **zero clients**, `withFileLock` (`src/state.js:111-171`) has **zero production callers**, `registry.json` has **4 lockless writers** with conflicting schema allowlists (silently wiping `hibernated`, `pendingApprovalId`, `threadLink`), and `registry.updateStatus` (`src/registry.js:25-28`) drops the exact fields `roostrd` writes for T3 question unblock reconciliation. Furthermore, any worker token in `tokens.json` can self-approve `routine` OVH approvals (`dashboard/src/app.js:387-390`).
   - In **Chicken-Grill**, `_advance_round` (`grilld/state_machine.py:1974-2125`) performs non-transactional finalization while holding a SQLite handle across 10s network I/O and has a TOCTOU race across 30s LLM awaits; `127.0.0.1` has unauthenticated `head-honcho` access with zero CSRF/Origin checks (`grilld/app.py:145-146`); `export_spec` has an unvalidated `repo_path` file-write bypass (`grilld/state_machine.py:3305-3309`); and SSE `/api/v1/events` replays the entire `domain_events` table from `seq_id=0` on every fresh tab (`grilld/app.py:606`).

---

## A. System Definitions, Boundaries & Current Touchpoints

### 1. Roostr (`/home/ubuntu/workspace/roostr`)

**What it actually is:** A zero-dependency Node.js (CommonJS) worker orchestration control plane, TUI board, headless runner, and WebAuthn-authenticated Web dashboard (`/agents`) for managing coding agents (`opencode`, `claude`, `kilo`, `agy`, `t3`, optional `herdr` viewer) across hosts (`ovh`, `mac`).

| Layer | Implementation & Entrypoints | Runtime / Port / Storage |
|---|---|---|
| **CLI & TUI** | `bin/roostr:1-205` (~28 subcommands), `src/board.js` → `src/board/{index,collect,model,render,state,viewer,views}.js`, `src/advisor.js`, `src/ledger.js`, `src/runner.js`, `src/governor.js`, `src/t3.js`, `src/adapters/{claude,opencode,kilo,agy}.js` | Invoked interactively or via `roostr-publish.timer` (1-min oneshot writing `/home/ubuntu/service-directory/agents/roostr.json`). |
| **Control Daemon (`roostrd`)** | `src/roostrd.js:503-700` (`roostrd.service`, user unit) — 10s tick loop: `/proc/meminfo` & Swapy RSS sampling, dead-worker reconciliation, T3 thread polling & native-question mirroring, 7-day T3 archiving, idle-pane reaping, approval TTL expiry. | Broadcast-only Unix socket `~/.roostr/roostrd.sock` (`0600`, `src/roostrd.js:63-65`). **Zero clients connect to it.** |
| **Escalation / Lifecycle Library** | `src/daemon.js:1-902` + `src/webhooks.js:1-551` (Standard Webhooks v1 HMAC-SHA256, 7-step retry ladder, dead-letter JSONL). | `~/.roostr/daemon-state.json`, `escalations.json`, `operator-hold.json`, `webhooks-dead-letter.jsonl`. Not wired to `roostrd.sock`. |
| **Web Dashboard (`/agents`)** | `dashboard/server.js:34-36`, `dashboard/src/app.js:1-1335`, bridges (`approvals-bridge.js`, `registry-bridge.js`, `sessions-bridge.js`, `herdr.js`, `muse.js`). Only external dep: `@simplewebauthn/server` (`dashboard/package.json:15-17`). | `roostr-dashboard.service` (user unit) running from `/home/ubuntu/roostr-dashboard` (separate copy of `dashboard/`, currently 0-diff) on `127.0.0.1:8960`, proxied at `https://ovh.tail5f1fde.ts.net/agents`. |
| **Storage** | All flat JSON / JSONL under `~/.roostr/` (`src/state-dir.js`) + dashboard secrets/audit under `~/.config/roostr-dashboard/`. No database. | `registry.json`, `approvals.json`, `decisions.jsonl`, `tokens.json`, `orchestration.jsonl`, `usage.jsonl`, `sessions.json`, `logs/<id>.log`, `audit.jsonl`. |

**Boundaries:**
- Owns **worker execution lifecycle**: spawn, heartbeat, PID/RSS/swap governance, idle reaping, empirical model/effort routing (`src/advisor.js`), session resume, approvals with 60s long-poll → zero-RAM hibernation (`src/approvals.js`), and `/agents` passkey-gated control UI.
- Enforces **zero root dependencies** (`verify.sh:72-78`) and exports a curated public subset via `scripts/publish-roostr.sh` (excluding `dashboard/`).

---

### 2. Chicken-Grill (`/home/ubuntu/chicken-grill`, `grilld` v0.3.0)

**What it actually is:** A standalone Python 3.11+ FastAPI + SQLite (WAL) pre-build structured interview daemon and PWA ("Coop Board" / "Grill Room") that turns ambiguous requests into a 9-section decision record ("cooked spec") via multi-round frontier questioning, human staging, branch-safe rebranching (`active_epoch`), visual HTML prototypes, and a fast LLM Grillmaster (or requester-supplied rounds).

| Layer | Implementation & Entrypoints | Runtime / Port / Storage |
|---|---|---|
| **HTTP/SSE Daemon (`grilld`)** | `grilld/cli.py:17-115`, `grilld/app.py:89-660`, `grilld/state_machine.py`, `grilld/grillmaster.py`, `grilld/callbacks.py`, `grilld/wakeups.py`, `grilld/push.py`, `grilld/notify.py`. | `chicken-grill.service` (system unit, user `ubuntu`) on `127.0.0.1:7433`. Tailscale Serve exposes `https://ovh.tail5f1fde.ts.net:7433/` (`deploy/serve-status-after-2026-11-17.json:193-199`). |
| **UI Pages (Zero-build PWA)** | `/` (`index.html`), `/grill` (`grill.html` + 3,168-line `grill.js`), `/static/needs.html` ("Needs Me" cross-session batch queue), `/static/analytics.html`, `/static/rules.html`, `/sw.js`, `/manifest.webmanifest`. | Served directly by FastAPI `StaticFiles` (`grilld/app.py:641-658`). |
| **MCP Bridge** | `mcp_bridge/server.py:12-181` (`chicken-grill-mcp`) — stateless stdio JSON-RPC 2.0 shim exposing `grill_start`, `grill_status`, `grill_get_spec`, `grill_cancel`. | Authenticates to `127.0.0.1:7433` using Bearer token from `~/.chicken-grill/token`. |
| **Storage** | SQLite WAL DB `~/.chicken-grill/grilld.db` (`grilld/db.py:8-186`) + flat files `config.json`, `token`, `vapid.json`, `wakeups/*.json`, `exports/*.md`. | 11 tables: `sessions`, `decision_nodes`, `questions`, `answers`, `specs`, `domain_events`, `outbox_deliveries`, `push_subscriptions`, `facts`, `fact_requests`, `visual_jobs`. |

**Boundaries:**
- Owns **human-in-the-loop design interviews & spec synthesis** — intentionally decoupled from any specific orchestrator so Claude Code, OpenCode, Kilo, Antigravity, Grilla, and Roostr can all request grills.
- Explicitly non-goal: no worker process management, no RAM governance, no frontier closing audit (`docs/ARCHITECTURE.md:16`).
- *Note on legacy services on this host:* `/etc/systemd/system/grill.service` and `grill-hostproxy.service` (pointing at `/home/ubuntu/grill/`) are the older pre-`chicken-grill` Roman grill page; `grilla-relay-runner.service` and `piorelay-webhook-relay-grilla.service` are Grilla's PioRelay webhook runner (not part of `grilld` runtime code).

---

### 3. Where They Already Touch (Evidence & Status)

| Touchpoint | Files & Lines | Current State |
|---|---|---|
| **1. Approval → Grill Escalation (`POST /agents/api/approvals/:id/grill`)** | `roostr/dashboard/src/app.js:677-699`, `roostr/dashboard/src/approvals-bridge.js:15,31,188-247`, `roostr/dashboard/public/control/app.js:2094-2112` → `chicken-grill/grilld/app.py:441-449`, `grilld/models.py:49-74` | **BROKEN AT RUNTIME (4 simultaneous mismatches):** (1) Missing `Authorization: Bearer` header (`401`), (2) Wrong JSON body schema (`422`), (3) Wrong fallback URL `http://127.0.0.1:7433/coop/<id>` (loopback + nonexistent route), (4) `config.js` never passes `grilldUrl`. |
| **2. Cooked Spec Injection on Approval Resume** | `roostr/src/approvals.js:246-247,346,503-506,806`, `roostr/dashboard/src/approvals-bridge.js:179`, `roostr/dashboard/src/app.js:392-399` | **HALF-WIRED:** CLI `roostr approval decide --grill-spec <path>` works and injects the spec path into `buildResumeTask`, but Web `POST /agents/api/approvals/:id/decide` (`app.js:392-399`) omits `grillSpecPath: body.grillSpecPath`, silently dropping it. |
| **3. Wakeup File Drops (`roostr_task_id`)** | `chicken-grill/grilld/state_machine.py:2007-2014,2377-2385`, `grilld/wakeups.py:17-88`, `chicken-grill/skills/roostr/CHICKEN_GRILL_ORCHESTRATION.md:1-26` | **ONE-SIDED:** `grilld` writes `~/.chicken-grill/wakeups/<sid>.json` (and `<sid>.round-request.json` when `callback_meta.roostr_task_id` is set). **Nothing in `roostr` reads `~/.chicken-grill/wakeups/`** or listens for `grilld`'s `callback_url` webhooks. |
| **4. Tailscale Serve Co-hosting (`/agents` vs `:7433`)** | `chicken-grill/deploy/serve-status-after-2026-11-17.json:86-87,193-199` | Co-hosted on `ovh.tail5f1fde.ts.net`: `/agents` → `127.0.0.1:8960` (WebAuthn passkey), `:7433` → `127.0.0.1:7433` (`Tailscale-User-Login` only). No cross-links or shared session between them. |
| **5. Local `grill` Skill Runner in Roostr** | `roostr/src/grill.js:11-230`, `roostr/src/board/views.js:957-1082` | **UNRELATED LEGACY:** Static 7-question Herdr-based `grill-with-ui` helper; does not talk to `grilld` or `:7433`. |

---

## B. Should They Be Combined? Three-Way Comparison

| Dimension | **(i) Keep Separate (Hardened Contract)** | **(ii) Roostr Hosts `grilld` as Built-In Escalation Surface** | **(iii) Shared Engine with Two Front Ends** |
|---|---|---|---|
| **Architecture** | `roostr` (Node) and `grilld` (Python/SQLite) remain independent daemons with a versioned, contract-tested HTTP + HMAC webhook handoff. | `roostr-dashboard` (`/agents`) becomes the sole human HTTP front door, reverse-proxying `grilld` under `/agents/grill/*` behind passkey auth (keeping `grilld` as a local Python engine; *not* rewriting it in Node). | Single unified control-plane daemon (SQLite-backed) owning workers, approvals, grills, wakeups, and notifications; Roostr TUI/Web and Coop Board become thin clients. |
| **What Works Well** | Preserves `roostr`'s zero-dep Node core (`verify.sh:72-78`) and public publish pipeline (`scripts/publish-roostr.sh`); preserves `chicken-grill`'s non-Roostr callers (`chicken-grill-mcp`, Yarido, standalone pre-build grills); fastest path to working end-to-end escalation (days, not weeks). | Single passkey-authenticated origin (`/agents`); eliminates `grilld`'s exposed `:7433` port and auth split-brain; enables a unified "Approvals + Needs Me" badge/inbox in `/agents/control`. | Eliminates duplicated notification stacks (Pushover/Web Push/PioRelay), duplicated webhook/outbox engines, and flat-file RMW races in Roostr by moving both onto one transactional SQLite store. |
| **What Breaks** | **1. Auth split-brain:** jumping from `/agents` (passkey) to `:7433` (`Tailscale-User-Login` only) drops WebAuthn assurance.<br>**2. Two human inboxes & push pipelines:** operator must monitor both `/agents/control/#approvals` and `/static/needs.html`.<br>**3. Ongoing contract drift risk** unless a shared contract test runs in CI against real `grilld`. | **1. Hardcoded root paths in `grilld` UI:** `grill.js:30,74`, `needs.js`, `rules-nav.js`, and `app.py:641-658` assume `/api/v1/*`, `/static/*`, `/grill`, `/sw.js` at origin root; mounting at `/agents/grill/` breaks every fetch, nav link, and PWA service-worker scope unless `ROOT_PATH` / base-path rewriting is added.<br>**2. Coupling non-Roostr users to `/agents` passkey gate:** standalone grills (Yarido, Grilla) and `mcp_bridge` now depend on `roostr-dashboard` uptime or need a bypass path.<br>**3. If rewritten into Node instead of proxied:** violates `roostr`'s zero-dep invariant and requires rewriting 3,168 lines of `grill.js` + FastAPI + SQLite + LLM SDKs + VAPID crypto. | **1. Violates `roostr`'s public zero-dep distribution** (`verify.sh:72-78`, `publish-roostr.sh`).<br>**2. Language impedance mismatch:** either Python absorbs Node's TUI/adapters/WebAuthn or Node absorbs Python's FastAPI/Pydantic/LLM/SQLite stack — multi-month rewrite stalling both Roostr P3 (T3/model routing) and Chicken-Grill v0.3.<br>**3. Conflates two distinct domain models:** ephemeral OS process/PID/RSS governance vs. long-lived multi-round DAG design interviews. |

### Recommendation: **Option (i) — Keep Separate Engines, Fix & Harden the Contract (with Optional `/agents/grill` Proxy Later)**

1. **Domain separation is real:** Pre-build grilling (`chicken-grill`) happens *before* a repo or worker exists and serves non-Roostr callers (MCP, Grilla, Yarido). Worker governance (`roostr`) is OS/process/RAM orchestration.
2. **Neither daemon is clean enough to absorb the other today:** Merging while Roostr has 4 lockless `registry.json` writers and broken `roostrd` T3 patching, and while `grilld` has non-transactional finalization and SSE replay storms, compounds operational risk without fixing any root cause.
3. **95% of the user-facing value comes from fixing the contract:** Fixing `approvals-bridge.js` + adding a signed webhook receiver in `roostr-dashboard` + tightening `grilld` auth gives seamless 1-click approval-to-grill-to-resume in ~2–3 days, and leaves the door cleanly open for Option (ii)'s `/agents/grill/*` proxy if unified passkey-only human access is later desired.

---

## C. If Combined (Option ii Blueprint): Migration, Boundaries & Handoff Contract

If the team decides to host `grilld` as a built-in escalation surface behind Roostr's `/agents` dashboard (the only viable combination path that avoids a destructive rewrite):

### 1. Migration Order (5 Phased Steps)
1. **Phase 0 — Stabilize Foundations Independently (Pre-requisite):** Fix P0 concurrency/auth bugs in both repos (single-writer locking in `roostr`, `BEGIN IMMEDIATE` finalization & `127.0.0.1` auth hardening in `grilld`).
2. **Phase 1 — Ship the Hardened Approval-to-Grill Contract (Section C.4 below):** Fix `approvals-bridge.js`, add `POST /agents/api/approvals/:id/grill-callback` in `roostr-dashboard`, fix `grillSpecPath` passthrough on `/decide`, and add an integration test against real `grilld`.
3. **Phase 2 — Teach `grilld` a Configurable Base Path (`CHICKEN_GRILL_ROOT_PATH=/agents/grill`):** Parameterize static asset URLs, SSE endpoint, `/api/v1/*` fetches, and PWA `manifest.webmanifest` / `sw.js` scope in `grilld/app.py` and `grilld/static/*.js`. Keep `/` as default for standalone tests.
4. **Phase 3 — Mount Reverse Proxy in `roostr-dashboard` behind Passkey Gate:** Proxy `/agents/grill/*` → `http://127.0.0.1:7433/*` (including SSE streaming with no buffering), injecting an HMAC-signed `X-Roostr-Actor` header from the verified `roostr_session` cookie. Switch `grilld` human auth to accept `X-Roostr-Actor` (verified with a shared loopback secret) instead of raw loopback trust.
5. **Phase 4 — Retire Public `:7433` & Unify Inbox/Notifications:** Remove `ovh.tail5f1fde.ts.net:7433` from Tailscale Serve; surface `grilld`'s "Needs Me" count inside `/agents/control` header; route `grilld` push/Pushover alerts through one shared notification target.

### 2. What Moves vs. What Stays

| Moves to Shared / Roostr Boundary | Stays in `grilld` (Python) | Stays in `roostr` (Node) |
|---|---|---|
| Human authentication (WebAuthn passkey cookie on `/agents`), TLS/Tailscale exposure, unified "Approvals + Needs Me" inbox badge, approval-to-grill lifecycle linking (`approvalId ↔ grillSessionId`). | SQLite WAL DB (`grilld.db`), DAG state machine (`state_machine.py`), LLM Grillmaster (`grillmaster.py`), visual draw jobs, 9-section spec compiler, `chicken-grill-mcp` stdio bridge (direct localhost Bearer auth). | `roostrd` tick loop, headless runner (`src/runner.js`), T3/Herdr/CLI adapters, RAM/swap governor, empirical advisor & ledger, TUI board (`src/board/*`), zero-dep public repo (`publish-roostr.sh`). |

### 3. Data & Auth Boundaries
- **Data ownership (strict single-writer per store):**
  - `roostr` owns `~/.roostr/` (`approvals.json`, `decisions.jsonl`, `registry.json`). It stores only foreign keys (`grillSessionId`, `grillSpecPath`, `grillStatus`) on approval records.
  - `grilld` owns `~/.chicken-grill/grilld.db` and `~/.chicken-grill/exports/`. It stores only foreign keys in `callback_meta` (`roostr_approval_id`, `roostr_agent_id`, `roostr_task_id`, `roostr_host`).
  - **No cross-process direct file reads/writes** (deprecate `~/.chicken-grill/wakeups/` polling in favor of signed HTTP callbacks, keeping wakeup files only as a crash-recovery fallback with atomic temp+rename).
- **Auth boundaries:**
  - **Human → `/agents/*` & `/agents/grill/*`:** WebAuthn passkey session cookie (`roostr_session`) + CSRF (`x-roostr-csrf: 1` + `Origin`). `roostr-dashboard` forwards verified identity via HMAC-signed `X-Roostr-Actor` + timestamp to `127.0.0.1:7433`.
  - **Machine/Agent → `roostr-dashboard`:** Scoped `X-Roostr-Token` (preserving token label & role, never defaulting to `hermita`).
  - **Roostr Dashboard / MCP / Agents → `grilld` (`127.0.0.1:7433`):** Mandatory `Authorization: Bearer <token>` (`hmac.compare_digest`), even from `127.0.0.1`. No unauthenticated localhost `head-honcho` bypass.

### 4. Approval-to-Grill Handoff Contract (Works for Both Option i & Option ii)

```
Roostr Dashboard (Passkey)               grilld (127.0.0.1:7433)
  │                                         │
  │ 1. POST /api/v1/sessions                │
  │    Auth: Bearer <~/.chicken-grill/token>│
  │    Body: GrillRequest (valid schema)    │
  │      request_id: "roostr:<approvalId>"  │
  │      callback_url: "http://127.0.0.1:8960/agents/api/approvals/<id>/grill-callback"
  │      callback_secret: <HMAC secret>     │
  │      callback_meta: { roostr_approval_id, roostr_agent_id, roostr_host }
  │ ───────────────────────────────────────►│
  │ ◄───────────────────────────────────────│ 2. 200 { session_id, status, dashboard_url }
  │    Patch approval:                      │
  │      grillSessionId = session_id        │
  │      grillUrl = <publicBase>/grill?session=<id>
  │                                         │
  │   [Human completes interview in /grill] │
  │                                         │
  │ 3. POST /agents/api/approvals/<id>/grill-callback
  │    X-Grill-Signature: sha256=<hmac>     │
  │    Body: { event: "session.fully_cooked", session_id, spec: { markdown_body, export_path } }
  │ ◄───────────────────────────────────────│
  │    Verify HMAC; export/save spec path;  │
  │    Patch approval: grillSpecPath,       │
  │    grillStatus = "fully_cooked";        │
  │    Notify human to click Approve/Deny   │
  │    (human passkey STILL required for    │
  │     big-decision sign-off!)             │
  ▼                                         ▼
```

**Key contract invariants:**
1. **Idempotent escalation:** `request_id: "roostr:<approvalId>"` ensures clicking "Grill First" twice returns the same `grillSessionId` (requires fixing `grilld`'s `IntegrityError` race in `start_session`).
2. **Valid `GrillRequest` mapping:** Map `approval.action` → `title` (truncated ≤140 chars), `approval.context.summary || approval.action` → `goal_summary`, and synthesize at least 1 `DecisionSeedItem` (`decision_id: "approval-scope"`, `topic: approval.action`, `why_it_matters: command + cwd + riskClass`).
3. **Never auto-approve on grill completion:** Finishing a grill sets `grillSpecPath` and `grillStatus: "fully_cooked"` and alerts the operator, but **still requires explicit passkey `decideApproval`** for `big-decision` (or explicit auto-approve opt-in only for `routine` OVH approvals).
4. **TTL extension while grilling:** While `grillSessionId` is attached and not terminal, `expireStaleApprovals` should pause or extend TTL (e.g. +24h) so an active multi-day grill doesn't silently expire the underlying approval to `denied-timeout`.

---

## D. Ranked Workflow Fault Analysis (Both Systems)

### P0 — Critical (Broken in Production / Security Compromise / Silent Data Loss)

| # | System | Category | Fault & Evidence |
|---|---|---|---|
| **D1** | **Roostr ↔ Grill** | Failure Mode / Contract | **Approval-to-Grill bridge fails 100% against real `grilld`:** Missing Bearer auth (`401`), wrong JSON schema (`422`), invalid fallback URL `http://127.0.0.1:7433/coop/<id>`, no `callback_url` or wakeup consumer (`dashboard/src/approvals-bridge.js:210-241` vs `grilld/app.py:441-449`, `grilld/models.py:49-74`). |
| **D2** | **Roostr** | Security / Auth | **Token privilege escalation on approvals:** `authenticateToken` (`dashboard/src/registry-bridge.js:697-722`) returns a boolean, discarding the matched token label. `dashboard/src/app.js:387-390` then defaults `actor = body.actor || 'hermita'` and `actorRole = body.actorRole || 'resident-operator'`. **Any** worker token in `tokens.json` can self-approve its own `routine` OVH approvals and spoof `actor`. |
| **D3** | **Chicken-Grill** | Security / Auth | **Unauthenticated `127.0.0.1` admin + zero CSRF/Origin protection:** Any local process or cross-origin browser tab (including scripts inside the sandboxed visual iframe `grill.js:1278`) can hit `127.0.0.1:7433` as `head-honcho` with no CSRF token or `Origin` check (`grilld/app.py:89,145-146,175-176`) to read/modify API keys (`/api/v1/settings`), trigger paid `expert-call`, or export specs. |
| **D4** | **Chicken-Grill** | Security / Path Traversal | **Arbitrary `.md` file write outside `/home/ubuntu` via `export_spec`:** When `path` is omitted, `seed.callback_meta.get("repo_path")` is resolved **without** `is_relative_to(EXPORT_ROOT)` (`grilld/state_machine.py:3305-3309`); any directory containing `.git` gets `docs/grills/<sid>.md` written. Even explicit `path` allows writing anywhere under `/home/ubuntu` (`:3291-3303`). |
| **D5** | **Roostr** | Failure Mode / Data Loss | **Broken T3 question reconciliation & schema clobbering:** `registry.updateStatus` (`src/registry.js:25-28`) silently drops `threadLink`, `pendingApprovalId`, and `hibernated` passed by `roostrd` (`src/roostrd.js:215,294-343`), leaving mirrored T3 approvals stuck `pending` for 24h. Worse, `dashboard/src/registry-bridge.js:263-316` and `src/registry.js:176-215` rebuild worker records from fixed allowlists, wiping `archived`, `hibernated`, `pendingApprovalId`, `threadLink`, and `reapedAt` on heartbeat/re-register. |
| **D6** | **Roostr** | Race / Duplicated Writers | **4 lockless writers on `registry.json` & 2 on `approvals.json`:** `withFileLock`/`updateJson` (`src/state.js:111-171`) has **zero production callers**. `src/registry.js:118`, `src/approvals.js:420`, `src/runner.js:178`, and `dashboard/src/registry-bridge.js:260` all do lockless read-modify-write on `registry.json`; `src/approvals.js:136` and `src/board/views.js:1947` race on `approvals.json` (and concurrent `expireStaleApprovals` calls from 1s pollers can duplicate `decisions.jsonl` entries). |
| **D7** | **Chicken-Grill** | Race / State Corruption | **Non-transactional finalization + TOCTOU across LLM awaits:** `_advance_round` (`grilld/state_machine.py:1974-2015`) runs `_compile_spec` (4 separate writes) in autocommit mode without `BEGIN IMMEDIATE` and holds the SQLite connection open across a 10s `dispatch_wakeup` HTTP POST. Across the 30s LLM `generate_round` await (`:2052-2084`), it never re-checks `active_epoch` or `status`, allowing stale rounds to overwrite a `rebranch` or `cancel`. |

### P1 — High (Auth Bypass, SSRF, Broken Workflows, Resource Exhaustion)

| # | System | Category | Fault & Evidence |
|---|---|---|---|
| **D8** | **Chicken-Grill** | Security / SSRF | **Unrestricted outbound URLs:** `callback_url` (`callbacks.py:53`), `callback_meta.opencode_url` (`wakeups.py:70`), `push_subscriptions.endpoint` (`push.py:283`), and `settings.openai_base_url` (`grillmaster.py:536`) have no scheme/host/IP allowlist. Redirecting `openai_base_url` exfiltrates the stored LLM `api_key`. |
| **D9** | **Roostr** | Failure Mode / Bypass | **TUI approval actions bypass `src/approvals.js` & Web drops `grillSpecPath`:** `src/board/views.js:1934-1949` writes `approvals.json` directly (skipping `decisions.jsonl` audit, hibernated-worker auto-resume, T3 thread reply, and `host === 'ovh'` authority checks). `dashboard/src/app.js:392-399` omits `grillSpecPath` on Web `/decide`. |
| **D10** | **Roostr** | Security / Auth | **Multiple auth/CSRF edge gaps:** (1) Token routes execute before `!enrolled` check (`dashboard/src/app.js:289-463,527`); (2) Passkey-cookie calls to `/register` & `/status` skip CSRF (`:289-338`); (3) CLI `roostr approval decide` defaults `--auth passkey` with no verification (`src/approvals.js:802`); (4) Token-auth agents cannot call `GET /agents/api/approvals/:id/wait` or `/recommend` (`app.js:585,629,660`); (5) `POST /agents/api/spawn` does not constrain `cwd` (`registry-bridge.js:1050`). |
| **D11** | **Chicken-Grill** | Failure Mode / Perf | **SSE full-history replay storm:** Every fresh browser tab connects to `/api/v1/events` without `Last-Event-ID`, setting `start_seq = 0` (`grilld/app.py:606`). Every tab replays the entire unbounded `domain_events` table in 50-row chunks every 0.6s, opening/closing a SQLite connection per client per tick. |
| **D12** | **Chicken-Grill** | Race | **Concurrent `request_id` 500, draw-job double-complete, non-atomic wakeups:** `start_session` (`state_machine.py:144-187`) doesn't catch `IntegrityError` on concurrent retries; `complete_draw_job` (`:1686`) has no `claim_token`/`worker_id` check so a stale worker (>15m) can clobber a new claimant; `wakeups.py:40,59` uses non-atomic `write_text()`, risking truncated JSON for watchers; shared `_pending_notifications` list (`state_machine.py:121,3621`) fires notifications for rolled-back transactions. |
| **D13** | **Roostr** | Ops / Drift | **Deployment split & dead `roostrd.sock`:** `roostr-dashboard.service` runs from `/home/ubuntu/roostr-dashboard` (a separate unlinked copy of `workspace/roostr/dashboard`), risking silent deployment drift; `roostrd.sock` has zero clients; `roostrd.serve()` leaks its `setInterval` (`src/roostrd.js:657,666,691`) and polls `t3.threadStatus` twice per worker per tick (`:509-545`). |

### P2 — Medium (Retention, Observability, Test Gaps)

| # | System | Category | Fault & Evidence |
|---|---|---|---|
| **D14** | **Both** | Retention | **Unbounded growth in both stores:** In **Roostr**, `audit.jsonl` (`dashboard/src/audit.js:28,45` — full `readFileSync` per request), `decisions.jsonl` (`src/approvals.js:143,155` — full `readFileSync` per request), `approvals.json`, `closed-sessions.jsonl`, `webhooks-dead-letter.jsonl`, and `logs/<id>.log` never rotate/prune. In **Chicken-Grill**, `Settings.stale_hours` (`grilld/config.py:141`) is **dead code**; `sessions`, `domain_events`, `specs`, `visual_jobs`, `outbox_deliveries`, `wakeups/`, and `exports/` never prune. |
| **D15** | **Both** | Observability | **Silent error swallowing & missing health/metrics:** **Roostr** swallows unhandled HTTP errors (`dashboard/src/app.js:1330`), `roostrd` tick errors (`src/roostrd.js:685`), and socket errors (`:585`), with no `/healthz` or `/metrics`. **Chicken-Grill** uses bare `except Exception: pass` in `OutboxDispatcher.run_loop` (`callbacks.py:27-28`), `wakeups.py:85-86`, and `grillmaster.py:225,281`; `/api/v1/health` returns static metadata without checking DB or outbox backlog. |
| **D16** | **Both** | Test Gaps | **Critical untested paths:** **Roostr's** 4 dashboard test files (`dashboard/test/*.test.js`) are **not run by `verify.sh` or `.github/workflows/verify.yml`**; `roostrd` tests stub `updateStatus` (hiding D5); `app.test.js` mocks a fictional `grilld` contract (hiding D1). **Chicken-Grill** has zero tests for `mcp_bridge/server.py`, `OutboxDispatcher`, SSE streaming, multi-request concurrency, security/auth bypasses, or frontend JS (`grill.js`/`needs.js`). |
| **D17** | **Both** | Hygiene / Minor | **Minor hazards:** `grilld/app.py.bak-2026-11-17-pre-human-auth-fix` is committed in git; `grilld` uses `==` instead of `hmac.compare_digest` for Bearer tokens (`app.py:131,148,169`) and trusts `Tailscale-User-Login` from any IP if `CHICKEN_GRILL_HOST` changes; Roostr `pendingResumes` Map (`src/approvals.js:53,392`) leaks settled promises; `src/names.js:112` and `src/board/views.js:1297` use non-atomic `writeFileSync`. |

---

## E. Ten Prioritized Improvements

| # | Priority | Target | Improvement | Effort | Verification Check |
|---|---|---|---|---|---|
| **1** | **P0** | Roostr ↔ Grill | **Fix the Approval-to-Grill contract end-to-end:** Add `GRILLD_TOKEN` (from `~/.chicken-grill/token`) Bearer auth and valid `GrillRequest` mapping in `approvals-bridge.js`; pass `callback_url` + HMAC `callback_secret`; add `POST /agents/api/approvals/:id/grill-callback` in `dashboard/src/app.js`; pass `grillSpecPath` through `/decide` (`app.js:392-399`); return reachable Tailscale `/grill?session=<id>` URL. | **M** (1–2d) | Live smoke test + automated contract test running `approvals-bridge.grill()` against a real ephemeral `grilld` Uvicorn instance on a temp DB: verify `200`, valid `grillSessionId`, completion callback sets `grillSpecPath`, and `/decide` injects spec path into resume task. |
| **2** | **P0** | Roostr | **Scope `X-Roostr-Token` identity & close auth gaps:** Return `{ ok, label, role, hostScope }` from `authenticateToken`; reject `routine` approval decisions unless the token's stored role is `resident-operator` (never default to `hermita`); enforce `!enrolled` before token routes; add CSRF check on passkey `/register` & `/status`; allow token-auth access to `/approvals/:id/wait`. | **S** (0.5d) | Add unit tests in `dashboard/test/app.test.js` asserting: worker token gets `403` on `/approvals/:id/decide`, `hermita` token gets `200` on `ovh` `routine` and `403` on `mac`/`big-decision`, and worker token gets `200` on `/approvals/:id/wait`. |
| **3** | **P0** | Chicken-Grill | **Harden `grilld` auth, CSRF, SSRF & `export_spec` bounds:** Require `hmac.compare_digest` Bearer auth for all agent routes (including from `127.0.0.1`); add `Origin`/CSRF verification on human state-mutating endpoints; restrict `export_spec` (both explicit `path` and `repo_path`) to an explicit allowlist of workspace roots; block private/link-local/loopback IPs in `callback_url`, `opencode_url`, `push_subscriptions.endpoint`, and `openai_base_url` (with explicit allowlist for `127.0.0.1:8960` callback). | **M** (1–2d) | Add `tests/test_security.py` covering: cross-origin POST without Origin/CSRF → `403`; `export_spec` with `repo_path="/tmp/evil"` → `400`; `callback_url="http://169.254.169.254/..."` → `400`; unauthenticated `/api/v1/sessions` from `127.0.0.1` → `401`. |
| **4** | **P0** | Roostr | **Fix `registry.updateStatus` `PATCH_FIELDS` & unify all JSON writers under `withFileLock`:** Add `threadLink`, `pendingApprovalId`, `hibernated`, `reapedAt` to `PATCH_FIELDS` (`src/registry.js:25-28`); make `registry-bridge.js` and `src/registry.js` merge unknown fields instead of rebuilding from truncated allowlists; route `registry.json` & `approvals.json` mutations through `state.withFileLock`; route TUI `approvalAction` (`src/board/views.js:1934`) through `src/approvals.decideApproval`. | **M** (1–2d) | Integration test using real `registry.updateStatus` + `roostrd.sweepT3Questions` verifying unblock transitions mirrored approval to `answered`; multi-process concurrency test spawning 10 parallel `registry`/`approvals` writers asserting zero lost updates and zero duplicate `decisions.jsonl` lines. |
| **5** | **P0** | Chicken-Grill | **Make `_advance_round`, `start_session`, draw jobs & wakeups concurrency-safe:** Wrap `_compile_spec` in `BEGIN IMMEDIATE` and move `dispatch_wakeup` *outside* the DB context manager; re-check `active_epoch` & `status` after LLM `generate_round` await; catch `IntegrityError` on `request_id` in `start_session`; add `claim_token` to `visual_jobs` and check it on `complete_draw_job`; write wakeup files atomically (`.tmp` + `os.replace`); scope `_pending_notifications` per call instead of `self`. | **M** (1–2d) | Add `tests/test_concurrency.py`: concurrent `start_session` with identical `request_id` returns same ID (no 500); concurrent `rebranch` during mocked slow LLM round does not corrupt `active_epoch`; stale draw worker receives `409` on late `complete_draw_job`. |
| **6** | **P1** | Chicken-Grill | **Fix SSE `/api/v1/events` full-history replay storm:** Default fresh connections (no `Last-Event-ID`) to current `MAX(seq_id)` (or last 20 events) instead of `0`; replace per-client 0.6s DB polling with an in-process `asyncio.Queue` / fan-out broadcaster fed by `_emit_event`. | **S** (0.5d) | Add `tests/test_sse.py`: seed 500 `domain_events`, connect without `Last-Event-ID`, verify <=20 initial events delivered and new events arrive in <100ms without polling DB; verify `Last-Event-ID` resumes cleanly. |
| **7** | **P1** | Roostr | **Run `dashboard/test/*.test.js` in `verify.sh` & CI, and eliminate `/home/ubuntu/roostr-dashboard` copy drift:** Add `node --test dashboard/test/*.test.js` to `verify.sh` and `.github/workflows/verify.yml`; point `roostr-dashboard.service` directly at `/home/ubuntu/workspace/roostr/dashboard` (or symlink) so deployed code cannot drift from git. | **S** (0.5d) | Run `./verify.sh` and confirm both 57 core tests and 4 dashboard test suites execute and pass; confirm `systemctl --user cat roostr-dashboard.service` references the canonical repo path. |
| **8** | **P1** | Roostr | **Fix `roostrd` timer leak, double T3 polling, and `pendingResumes` leak:** Fix `const timer` shadowing in `src/roostrd.js:691`; refresh or pass updated workers cleanly across `runCycle` and share a single `t3.threadStatus` result between `sweepT3Workers` and `sweepT3Questions`; delete `pendingResumes.delete(item.id)` in `.finally()` (`src/approvals.js:392`). | **S** (0.5d) | Unit test calling `startServer()` then `handle.stop()` asserting zero active timers remain (`process._getActiveHandles()`); test spying on `t3.threadStatus` asserting 1 call per T3 worker per tick. |
| **9** | **P2** | Both | **Implement retention & log rotation:** In **Roostr**, wire `src/rotate.js` into `audit.jsonl`, `decisions.jsonl`, `closed-sessions.jsonl`, and `webhooks-dead-letter.jsonl`, cap tail reads instead of full `readFileSync`, and prune terminal `approvals.json` rows (>30d) and old `logs/*.log`. In **Chicken-Grill**, actually enforce `Settings.stale_hours` (archive stale sessions, prune old `domain_events`, `outbox_deliveries`, and `wakeups/*.json`). | **M** (1d) | Unit tests seeding 10MB JSONL / 100 expired rows in each system and asserting rotation/pruning keeps file sizes and query times bounded. |
| **10** | **P2** | Both | **Add structured error logging, real health endpoints & missing test suites:** Replace silent `catch {}` / `except Exception: pass` with structured JSON error logs in `roostrd`, `dashboard/src/app.js:1330`, `grilld/callbacks.py:27`, `grilld/wakeups.py:85`, and `grilld/grillmaster.py:225`; add `GET /agents/healthz` on dashboard and real DB + outbox-backlog checks to `grilld`'s `GET /api/v1/health`; add tests for `mcp_bridge/server.py` and `OutboxDispatcher`; remove committed `grilld/app.py.bak-*`. | **M** (1–2d) | `curl` both health endpoints verifying DB/state/outbox telemetry; run `pytest` confirming `test_mcp_bridge.py` and `test_callbacks.py` pass; `git status` confirms `.bak` file removed. |
