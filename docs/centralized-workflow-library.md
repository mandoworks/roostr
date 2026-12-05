# Centralized Skill & Workflow Library

Design settled via Chicken-Grill session `grl_957169285cec` (rounds 1–2, 5 decisions).

## Summary

Roostr already has a managed, hashed, passkey-verified Skill Library. This design extends
it into a unified **Skills & Workflows** catalog in the control HTML dashboard, so that
workflows — both written SOPs and executable task DAGs — are imported, hashed, diffed,
and passkey-verified exactly like skills, can be launched from the dashboard on any
tailnet device, and stay in sync across all five machines without per-host `git pull`.

The shape is deliberately conservative: a second managed root beside the existing one,
sharing the same revision/trust machinery, synced by per-machine `git pull` timers, with
a launch gate that reuses the same "hash change resets trust" rule that already governs
verified state.

## Terms

- **managed workflow** — a workflow definition copied into Roostr's hashed/verified
  library rather than read from an unpinned path. Not a "macro" or "script".
- **control dashboard** — the private Tailscale/passkey HTML UI served by
  `dashboard/server.js`. Not the public site or the leaderboard.
- **revision** — one immutable, content-addressed copy of an artifact at
  `<name>/<hash>/`. Each carries its own trust `state`.
- **trust state** — one of `unverified | verified | disabled`. A hash change always
  resets it to `unverified`.
- **launch grant** — the remembered proof-of-identity that lets a specific workflow
  *revision* be started without re-prompting. Keyed by `name + hash`.
- **SOP** — a Markdown playbook workflow (`kind: sop`).
- **task DAG** — an executable roostr tasks JSON / run-workflow template
  (`kind: dag`).

## Settled

| # | Decision | Ruling |
|---|---|---|
| q1 | Workflow artifact types | **Both** SOPs and Task DAGs, in one catalog |
| q2 | Multi-machine sync | Git repo + **per-machine auto-pull timer** |
| q3 | Dashboard authority | Browse, verify, **and launch** |
| q4 | Launch gate | Passkey **once per workflow**, re-armed on hash change |
| q5 | Storage layout | **Separate** `~/.roostr/workflows` root, merged in the UI |

Locked constraints carried from the session: **HC1** zero external runtime dependencies
(Node builtins only), **HC2** verify/trust mutations require WebAuthn step-up.

## What already exists (do not rebuild)

- `src/skill-library.js` — `createLibrary()` with `importSkill`, `verify`, `verifyBulk`,
  `diff`, `trust`, `untrust`, `attach`, `queue`, `activeRevision`, `latestRevision`.
  On-disk shape: `skills-library.json` (schema 1, mode `0600`) plus revisions at
  `~/.roostr/skills/<name>/<hash>/`. Revision `state` is one of
  `unverified | verified | disabled`; any hash change resets trust to `unverified`.
- `src/skills-index.js`, `src/skills-recommend.js` — index and recommendation.
- CLI: `roostr skills import|queue|verify|disable|enable|diff|trust|list|recommend`.
- `dashboard/src/skills-bridge.js` — `/agents/api/skills/*` for the control dashboard.
- `dashboard/public/control/app.js` — `PAGE_VIEWS = ['monitor','approvals','sessions',
  'models','skills']`, WebAuthn step-up for verify/trust/attach.
- `web/server.js` — public `/skills` and `/s/<name>` telemetry.

## Design

### 1. Workflow store (q5)

A second managed root, mirroring the skills layout rather than sharing it:

```
~/.roostr/workflows/
  workflows-library.json        # schema 1, mode 0600, same revision model
  <name>/<hash>/                # immutable revisions
```

Rationale: the existing `~/.roostr/skills` tree is working state that live skills depend
on; folding workflows in would require backfilling a `type` field across it and would put
two unrelated shapes in one git tree. A separate root gets its own validation without
conditionals, and leaves the skills store untouched.

**Reuse, don't fork.** Factor the revision/hash/lock/state machinery out of
`createLibrary()` into a shared core (`src/managed-library.js`) parameterised by root,
library file, and a per-type validator. Both `createLibrary()` (skills) and
`createWorkflowLibrary()` (workflows) become thin wrappers over it, preserving every
existing export and on-disk format. The skills wrapper must remain byte-compatible so
existing `skills-library.json` files load unchanged.

### 2. Artifact types (q1)

Two workflow kinds in one catalog, discriminated by a `kind` field in the library doc:

| kind | artifact | validation |
|---|---|---|
| `sop` | Markdown with SKILL.md-style front matter | front-matter parse + required keys |
| `dag` | roostr tasks JSON / run-workflow template | JSON schema + DAG acyclicity + known task types |

Both flow through the same hash → diff → verify → trust pipeline. Only the validator
differs. A `dag` that fails schema or cycle checks is rejected at import, never stored as
`unverified` — a malformed DAG is a parse error, not a trust question.

### 3. Catalog API (q1 + q3)

Extend `dashboard/src/skills-bridge.js` with a merged read model:

- `GET /agents/api/catalog` — both roots, each item tagged `kind` and `source`
  (`skill | workflow:sop | workflow:dag`). One list for the UI.
- `POST /agents/api/workflows/import` — passkey step-up (HC2).
- `POST /agents/api/workflows/verify` — passkey step-up (HC2), records actor + note.
- `POST /agents/api/workflows/launch` — passkey step-up per q4; see §4.
- `GET /agents/api/workflows/:name/diff` — read-only, no gate.

The catalog endpoint must stay a projection over the two libraries; it holds no state of
its own, so a stale UI can never become a second source of truth.

### 4. Launch authority and gate (q3 + q4)

New `workflows` tab in `dashboard/public/control/` alongside the existing five.

Launch requires a step-up the **first** time a given workflow revision is launched, then
remembers the grant until the hash changes:

- Grant record: `{workflow, hash, actor, granted_at}` persisted next to the library doc
  (mode `0600`), keyed by `name + hash`.
- A launch whose `hash` has no grant forces WebAuthn step-up, then writes the grant.
- Any hash change invalidates every grant for that name — this is the same
  "hash change resets trust" rule already governing `verified` state, applied to launch.
- Trust mutations and `disable` revoke all launch grants for that name immediately.

Launch request shape (the parts that make it auditable):

```json
{
  "workflow": "name",
  "hash": "<expected revision hash>",
  "target_host": "ovh|amz|mandola|pio-macbook-air-m3|puntopio",
  "cwd": "/absolute/path",
  "args": {},
  "thread_id": "optional"
}
```

`hash` is required and must match the active verified revision — the client cannot launch
"whatever is current," which closes the window where a pull lands between render and
click. Every launch appends to an execution log (`workflows-executions.jsonl`,
`0600`) recording actor, workflow, hash, target, cwd, argv, exit status, and timing.
`cwd` must resolve inside an allowed root per host; reject otherwise.

Per q4 this is deliberately *not* a step-up on every run. Verification already gates what
is executable; the launch gate protects the transition into execution and the specific
revision that runs.

### 5. Multi-machine sync (q2)

Back both roots with git and add a per-machine pull timer. No inbound SSH between peers.

- Repo layout: `skills/` and `workflows/` as tracked directories; library JSON files and
  the execution log stay **local and untracked** (they carry per-machine trust state).
- Each machine: `systemd` timer on Linux hosts, `launchd` agent on
  `pio-macbook-air-m3`. Every interval: `git pull --ff-only`, then re-import anything
  whose hash changed, which lands it as `unverified`.
- A pull that brings a changed workflow **revokes its launch grants automatically** —
  the same re-arm path as a manual hash change, no special case.
- Timer must tolerate sleep/wake: use `Persistent=true` (systemd) and run-on-wake so a
  laptop that was closed still syncs. On failure, the timer records a warning the
  dashboard surfaces on the skills/workflows tab rather than failing silently.

Because sync is per-machine and pull-based, no host becomes a runtime dependency for the
others (this is the axis where the OVH-hub option lost).

## Implementation order

1. Extract `src/managed-library.js` from `createLibrary()`; keep skills behaviour and
   on-disk format identical. No behaviour change, full existing test suite green.
2. Add `src/workflow-library.js` with `kind`-aware validators for `sop` and `dag`.
3. CLI parity: `roostr workflows import|verify|diff|trust|disable|list|launch`.
4. `GET /agents/api/catalog` merged read model in `skills-bridge.js`.
5. `workflows` tab in the control dashboard; browse/diff/verify first, launch last.
6. Launch endpoint + grant store + execution log.
7. Git repo, `.gitignore` for local state, systemd/launchd timers.

Landing order matters: steps 1–3 are pure library work with no UI and no execution
surface, so they can ship and be trusted before anything gains the ability to run code.

## Risks

- **Refactor risk in step 1.** Extracting `managed-library.js` touches the code path every
  working skill depends on. Mitigation: it ships alone, with the on-disk format
  byte-identical and the existing suite green, before any workflow code exists.
- **Launch is remote execution.** A passkey-armed grant means a live dashboard session can
  start a workflow on another machine. Mitigations: grants are per-hash and revoked on
  change or disable; `cwd` must resolve inside a per-host allowlist; every launch is
  logged with actor and argv.
- **Grant staleness.** A remembered grant that outlives the workflow it approved would
  silently widen trust. Mitigation: the hash is part of the grant key and the launch
  request must state the expected hash, so a mismatch always re-prompts.
- **Timer lag.** Up to one pull interval of drift between machines. Accepted in q2 as the
  cost of not requiring an always-on hub; manual pull stays available.
- **Laptop sleep.** A closed lid skips sync. Mitigated with `Persistent=true` /
  run-on-wake, but a machine that is off for days can be arbitrarily stale — the UI should
  show last-sync time rather than imply freshness.
- **Two roots drift.** A shared core must not let the skills and workflows paths diverge
  in locking or state semantics. Mitigation: single extraction, both wrappers thin.

## Deferred

- OVH acting as a central bundle server (rejected in q2).
- Unifying the skills and workflows roots (rejected in q5).
- Executing workflows without a passkey-armed grant (rejected in q4).
- Any workflow execution surface in steps 1–3 of the implementation order; those land
  with no ability to run code.
- Dashboard-side workflow editing. The library stays import-only, consistent with L1.

## Open Threads

- Exact `dag` JSON schema: does it reuse an existing roostr tasks format verbatim, or a
  new template shape with placeholders?
- Which hosts allow which `cwd` roots for launch, and where that allowlist lives.
- Whether launch targets a T3 thread, a herdr session, or a bare process per host — the
  dashboard already knows these as distinct concepts, so this should not be assumed.
- Whether SOPs and DAGs need different review UI, given they share one catalog but
  validate differently.
