# Consolidated panel findings, 2026-11-25

One severity-sorted table over all five scored reports. Status is against
`main` after the P6 merge wave, not the commit each judge read. A `fixed` row
names the proof that now exists in the tree. An `open` row names the owning
package; nothing here is closed without that proof.

Source reports: `judge-data-scored.md`, `judge-security-scored.md`,
`judge-ops-scored.md`, `judge-ux-scored.md`, `judge-workflow-scored.md`.

## P0

| ID | Finding | Status | Owner / proof |
|---|---|---|---|
| DATA-1 | Cost per pass divided a partial-cost numerator by every pass and drove rank | fixed | `cost_passes` in both aggregates; `web/test/leaderboard.test.js` order fixture |
| DATA-2 | A fold could delete a row it did not count | fixed | one `delete ... returning` statement; `web/test/fold-race.test.js` |
| SEC-6 | Dashboard origin fell back to `https://ovh`, so every browser write was 403 | fixed | `ROOSTR_PUBLIC_ORIGIN` on the unit, rpId from it; live login options 200 |
| OPS-01 | No backup or restore path for the only copy of public data | fixed | `scripts/backup-web.sh`, `restore-web.sh`, timer, restore drill today |
| UX-J1 | Every printed `/leaderboards` and arena summary URL 404'd | fixed | 301 to `/leaderboard`, `/arena/global-summary.json`, route test |
| UX-J2 | Kind table had 10 cells under 11 headers | fixed | per-table header list; header/cell count test |
| WF-01 | CLI approval defaulted to `passkey`, so a worker self-approved | fixed | `--auth` required, `actorAuth` recorded, refusal tests |
| WF-02 | TUI approvals read a different file than the engine | fixed | engine `approvalsFile` and `decideApproval`, menu on stock install |
| WF-03 | Plan approval gated nothing; the only gated executor has no caller | fixed | `roostr tasks approve` binds a hash, dispatch blocks an unapproved or edited plan, `test/plan-gate.test.js` |

## P1

| ID | Finding | Status | Owner / proof |
|---|---|---|---|
| SEC-1 | The signing secret is the key id, so seeing an id lets anyone write and claim | fixed | random per-key secret, hash stored, signed claim; `ingest.test.js` wrong-secret and `user.test.js` claim tests |
| SEC-2 | Web auth origin followed the request Host | fixed | `ROOSTR_WEB_PUBLIC_HOST` pin used for origin and RP; host-spoof test |
| SEC-3 | No public rate limit; a write loop grows `keys` | fixed | token buckets and cache; `web/test/limits.test.js`; key prune still open as OPS-17 |
| SEC-4 | A magic link is permanent access, not a login step | fixed | a link on an account with a passkey now logs in; auth test |
| SEC-8 | Every remote T3 SSH call carried a `--` terminator OpenSSH rejects | fixed | `--` dropped, `StrictHostKeyChecking=accept-new`, argv tests |
| NEW-1 | `/skills/trust` verified without a passkey step-up | fixed | step-up required on `/trust`, unverified attach needs it; bridge tests |
| NEW-2 | Account deletion left sessions and passkeys live | fixed | sessions deleted on request, deleted accounts excluded and revived by a fresh link; auth test |
| OPS-02 | Health returned green with the schema missing | fixed | health probes `model_folds` and `public_contributions`, `schema: missing` is 503 |
| OPS-03 | Schema applied by hand, unversioned and unchecked at boot | fixed | `web/migrate.js`, `schema_version`, baseline probe, boot refusal; live run recorded v7 |
| OPS-04 | CI and release never ran the web suite | fixed | both workflows `npm ci --prefix web` |
| OPS-05 | The firewall rule died on reboot | fixed | persisted in `/etc/iptables/rules.v4`, documented and asserted |
| OPS-06 | Export silently truncated at the retention window | fixed | export carries `retention` and `folded` aggregates; user export test |
| OPS-07 | READ COMMITTED fold insert/delete could lose a backdated row | fixed | single-statement fold; fold-race test |
| OPS-08 | Both production secrets sat in one unmanaged file | fixed | `secra` project `platform-shared`, rendered 0600 env |
| DATA-3 | Fold rows reach the leaderboard but no model or user page | fixed | model page unions `model_folds`; export folds; model and user tests |
| DATA-4 | Leaderboard ranked by raw rate while model pages used Wilson | fixed | one Wilson comparator; opposite-order fixture |
| DATA-5 | Export is a silent subset after a fold | fixed | same change as OPS-06 |
| DATA-6 | Token provenance is stored then dropped; no cost source | open | `pkg-p7-provenance`: render source tags and a `cost_source` column |
| UX-J3 | Signed-in leaderboard still said Sign in, no personal link | fixed | session read on the page, Board/Settings links; render test |
| UX-J4 | Kind links lost the `kind` filter | open | `pkg-p7-web-filters`: accept kind in filters or link to a kind-aware page |
| UX-J5 | Mobile detail card never scrolls or takes focus | open | `pkg-p7-dashboard-mobile`: scroll and focus the card, detail first on narrow |
| UX-J6 | No `/user/run/:id` detail route | fixed | ownership-scoped route and row links |
| UX-J7 | Heading and footer hardcoded 20 while the split honoured `minRuns` | fixed | `filters.minRuns` threaded through both |
| UX-J8 | Design docs describe a repo, seed and recommender that never shipped | open | `pkg-p7-docs`: mark superseded, add the real route table |
| UX-N1 | Signed-in settings hid the sign-out button | fixed | template flag inverted correctly, auth test |
| UX-N2 | Every panel emitted `id="status"` | fixed | one id, later panels are plain live regions, auth test |
| WF-04 | Token authority keyed off a display label with no role | fixed | explicit role or token label, resident-role refusal |
| WF-05 | Hibernation never stopped the old process, so a resume forked a client | fixed | signal, bounded wait, one warning, resume tests |
| WF-06 | Resume dropped model, effort and placement; failure was swallowed | fixed | options preserved, retry then `failed` with `resumeError` |
| WF-07 | SSH split the task into separate remote words | fixed | one argv string per remote command, argv tests |
| WF-08 | Mac prompt kept unmapped local paths | open | `pkg-p7-mac-paths`: map worktree and skill paths before send |
| WF-09 | Supporting files were outside the skill hash | open | `pkg-p7-skill-tree-hash`: hash the tree, not just SKILL.md |
| WF-10 | A TTL denial never reached the worker | fixed | expiry resumes with the denial or fails a T3 mirror loudly |
| WF-11 | Auto-approve denylist missed routine spellings | open | `pkg-p7-policy-argv`: match the argv that runs, not the client string |
| WF-12 | Web trust verified without step-up | fixed | same as NEW-1 |
| WF-13 | Nothing marks a task done or failed, so a dependency chain stops | fixed | `syncTaskOutcomes` mirrors terminal workers; plan-gate test |
| WF-14 | Dispatch has no concurrency or breaker gate | fixed | `--max` cap and stop-on-failure; cap test |
| WF-15 | Policy approves the client command string, not the argv | open | `pkg-p7-policy-argv` with WF-11 |
| WF-16 | roostrd reconciles Mac rows with local status calls | fixed | remote options passed to both sweeps; roostrd test |
| WF-17 | A blocked T3 thread re-filed an approval | fixed | thread-id join and re-check under the approval lock |
| OPS-09 | Pool had no error listener | fixed | pool error logged, service survives a client reset |
| OPS-10 | Expired sessions, tokens and email rows were never swept | fixed | daily sweep with counts |
| OPS-11 | The retention window and override were undocumented | fixed | README names the variable and irreversibility |
| OPS-12 | The backup timer can fail forever in silence | open | `pkg-p7-ops-alerts`: `OnFailure=`, linger, last-success field |
| OPS-13 | No unit file in the repo | fixed | `deploy/` carries web, dashboard, daemon and backup units |
| OPS-14 | Ledger rotation kept one generation and readers ignored archives | fixed | numbered archives, prune by count, readers read them oldest first |
| OPS-15 | Shutdown had no deadline | fixed | 10 s drain deadline before SIGKILL |
| OPS-16 | Health lied about the queue; errors were opaque | partly | schema now real; `queued` still literal 0, error copy open in `pkg-p7-docs` |
| WF-20 | Bulk verify ignored the selected revision | fixed | selected hashes travel with the request |

## P2

Grouped by owner, because a P2 does not block the internal beta.

| Owner | Findings |
|---|---|
| `pkg-p7-signed-keys` | SEC-15 (share file mode), NEW-3 (self-asserted GitHub login) |
| `pkg-p7-auth-enrolment` | SEC-5 (user verification off), SEC-10 (blind X-Forwarded-For), SEC-11 (mail failure invisible), SEC-13 (credential write lock) |
| `pkg-p7-retention-reads` | SEC-12 (privacy after a fold), fold-only filter values |
| `pkg-p7-web-filters` | provisional label hardcode, cost definition, stale GitHub logins, future `last run`, rework in PASS |
| `pkg-p7-web-ux` | J9-J22, N3-N7: mobile layout, canonical `/`, styled errors, badge focus, legend, duplicates |
| `pkg-p7-dashboard-mobile` | J18/J19 view hash and phone topbar |
| `pkg-p7-template-safety` | SEC-9 (`$&` in templates), SEC-14 (C0 in filter text), NEW-4 (import tree size cap) |
| `pkg-p7-task-lifecycle` | WF-18/19/21-25/28/29/34-36: plan executor, task lock, partial failure, status ordering |
| `pkg-p7-tui-edges` | WF-26/27/30-33/37-40: TUI expiry, hibernation badge, preflight, template id |
| `pkg-p7-ops-alerts` | OPS-12, OPS-17 (prune abandoned keys); units are now in `deploy/` |
| `pkg-p7-sql-tests` | the fold/view SQL still has no Postgres-executed test |

## Re-score rule

The panel re-scores only after the `open` P0 has a proof and the P1 owners above
land. Scores stay at the last panel value until then; a fixed row is not a score
by itself.
