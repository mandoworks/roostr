# T3 backend: provider auth, thread sessions, failure handling, and standalone guarantees

Summary: T3 enters Roostr as one more backend adapter, never as a runtime dependency. A t3 worker is one T3 thread started detached with an explicit provider and model, resumed by `thread send`, reconciled from thread status rather than a local pid, and cleaned up on the ledger's schedule. Roostr keeps the registry, approvals, ledger and board even with T3 stopped. The remaining work is provider enablement, the first live proof, and the picker surface.

## Terms

- **provider instance**: the configured T3 provider identity passed to `--provider`; the driver name when only one instance exists. Avoid: provider, driver.
- **thread id**: T3's stable handle for a task conversation; Roostr stores it as the worker session handle. Avoid: session id, conversation.
- **detach**: kill the local t3 CLI while the server-side thread keeps running; a later send resumes control. Avoid: hibernate, kill.
- **direct kind**: a Roostr runner that launches the harness binary itself (opencode, claude, agy, kilo) rather than through T3. Avoid: native tool, local mode.
- **detached thread**: a T3 thread whose local CLI was killed while the server-side turn keeps its context. Avoid: orphan, zombie.

## Why

The operator uses opencode, agy and kilo, and sometimes claude. T3 already owns provider sessions, worktrees and thread status, and can carry model and effort options. Roostr should be able to use that without inheriting T3 as a hard dependency, and without losing the zero-RAM detach, approval and audit behaviour that make it standalone. The adapter already exists; this grilling fixes its semantics.

## Locked decisions

### L1. The first usable provider is Claude, re-authenticated on OVH

Decision: run `claude auth login` on the box, then enable the Claude provider in T3 Settings > Providers and prove the adapter there. Antigravity (agy) and OpenCode are the next providers to enable; Kilo stays a direct Roostr kind because T3 has no Kilo driver.

Rejected: Antigravity needs a Google flow through a UI nobody is sitting at, and a Mac-only proof would leave the host that actually runs the workers untested. Claude credentials already exist and only need re-auth, so it is the shortest honest proof.

### L2. One thread per task, resumed by send, never a second thread

Decision: start detached with `--wait --json --title <worker-id>`, capture the thread id from `thread list` by that title, store it as the worker session, and answer an approval with `thread send <id> <decision> --wait --json`.

Rejected: one long-lived thread per project mixes context and makes per-worker status and cost attribution muddy. A fresh thread after hibernation loses everything the worker had read.

### L3. A t3 task hard-fails on T3 problems, with no silent harness substitution

Decision: if the binary is missing, the server is stopped or the provider is disabled, the task fails with the exact reason and stays pending for a fix.

Rejected: falling back to opencode changes auth, context and model semantics under a task that explicitly chose t3. A conditional fallback keyed on a `fallbacks` list adds a second policy before there is evidence anyone wants it.

### L4. Detach is the approval path; a dead CLI is not a failure

Decision: exit 0 is done, exit 2 or a blocked thread is waiting-approval with the thread id kept, exit 1 is failed. A reap kills only the CLI and marks the row detached, never cancelled, so a decision sends into the same thread.

Rejected: cancelling the thread on reap throws away the context and needs a cancel API the CLI does not expose. Keeping the CLI attached through approval blocks hibernation and keeps a process resident.

### L5. T3 and the direct kinds stay separate tools

Decision: t3 is its own picker entry with only its supported providers; direct agy, opencode, claude and kilo are unchanged.

Rejected: routing agy and opencode through t3 by default changes the two most-used harnesses and needs a migration for saved role and tier models. Hiding t3 until a provider exists makes it invisible exactly when the operator wants to try it.

### L6. Pin a minimum supported T3 version

Decision: check `t3 --version` in the preflight against a tested range and fail with an upgrade note outside it.

Rejected: following latest lets a routine update break dispatch with no signal. Freezing the version loses security fixes.

## Routine choices

- **Provider steps given to the operator**: enable Antigravity by signing in with Google in Settings > Providers, enable OpenCode against the installed 2.2.7 binary, and only enable Claude after `claude auth login`.
- **Usage, cost and API auth in v1**: parse usage and cost when T3 reports them, otherwise store null with `provenance: reported`; no HTTP API bearer token in v1. Capabilities come from the manifest and enablement errors come from the spawn.
- **Thread retention**: keep terminal threads until their ledger row ages out, then hide them with a Roostr archived flag now and the T3 archive field when a CLI exposes it. Never archive a live worker or a pending approval.
- **Eyes on a worker**: store the thread link on the row, print it from `roostr attach`, and add `roostr attach --t3` to open the T3 web thread. No auto-open on spawn.
- **q4 comparison was explored before answering**: the two-paths risk is real and accepted because a single row per execution path keeps auth and session ownership legible while the adapter proves itself.

## Verified facts

- T3 0.1.12 runs on OVH at 0.0.0.0:3773 behind auth; `t3 thread` on the host needs no sign-in.
- `t3 thread show --json` exposes `status`, `blockedOnThreadWait`, `pendingRequestCount`, `providerInstanceId`, `model` and a web `link`; `thread list --json` exposes the same rows.
- `--wait` exits 1 on failure and 2 when the agent waits for an answer; `--json` always includes the thread id.
- `thread send` never interrupts; a busy thread takes the message as its next turn.
- This install's manifest has only codex, claudeAgent and antigravity. Codex cannot open a session, Claude cannot authenticate yet, and OpenCode is absent until enabled.
- The adapter is merged (`7633b0d`), and session capture, send-resume, thread-status reconciliation, optional options and webhook hooks are merged (`fc71b47`). 660 tests and `verify.sh --public` pass.
- T3 exposes no thread cancel or archive command in 0.1.12.

## Risks

- A killed CLI leaves server compute running until the thread settles; a detached row must not be mistaken for zero load.
- T3 native "waiting for an answer" is not yet a Roostr approval object, so a worker can wait with nothing in the approval queue.
- Provider enablement is per project and invisible in the manifest, so capabilities can list a provider that cannot run.
- The `--title` match assumes the worker id is unique; a duplicate title would attach the wrong thread.
- Thread storage grows in T3's sqlite with every worker and has no CLI pruning.
- A T3 update can change flags, status strings or the manifest shape under a running deployment.

## Deferred

- **Mirror T3 native questions into Roostr approvals**: recommended direction is a `t3-question` approval that sends the answer back through `thread send`, so one inbox and one audit trail serve both. Reopen when a real thread blocks on a T3 permission prompt.
- **Provider enablement in the picker**: capabilities cannot tell enabled from installed. Reopen when the picker work starts, probably with a cheap per-project probe.
- **API token**: needed only when the UI must know enablement before a run; reopen then, with a scoped 30-day token in a 0600 file.
- **Cancel semantics**: no CLI cancel exists; revisit if abandoned threads become a real cost.
- **Visual artifact**: never requested, so none was drawn.

## Open threads

None. Questions 4 to 9 were still open at the end of the session and are recorded above at their recommendation, accepted by default when the operator ended the grilling.
