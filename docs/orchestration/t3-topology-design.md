# Roostr + T3 topology: environment placement, pairing, approvals, and migration

Summary: T3 becomes the execution environment and the human window, not a dependency of Roostr. The environment lives on OVH and the Mac desktop app pairs to it; a supervised link in the other direction lets explicitly mac-marked work delegate to the Mac, queued until the Mac is awake. Roostr keeps the worker workflow: routing, effort, approvals, hibernation and ledger. The SSH shim ships first, MCP replaces its transport after one real Mac thread.

## Terms

- **environment**: the T3 server that actually runs threads and owns worktrees and provider sessions. Avoid: host, machine.
- **pairing**: attaching a T3 client such as the Mac desktop app to an environment it does not run on. Avoid: connect, login.
- **topology**: which machine runs the environment and which machines run Roostr and the client. Avoid: setup, layout.
- **linked environment**: an environment that may launch and steer threads on another machine, capped by an access level. Avoid: bridge, tunnel.

## Why

The operator has moved to the T3 desktop app and wants Roostr to drive that surface instead of terminal panes. T3 already owns harnesses, subagents and the thread UI, so Roostr should stop impersonating a terminal and concentrate on routing, approvals and evidence. The risk to settle is where threads execute and how the two machines reach each other without losing the audit trail or the ability to run overnight.

## Locked decisions

### L1. Environment on OVH, Mac app paired to it

Decision: OVH runs the environment; the Mac desktop app pairs to it over the Tailscale. Roostr keeps dispatching locally and every thread appears in the app.

Rejected: a Mac environment ties overnight work to a sleeping laptop and needs a remote transport before anything works. Both environments side by side doubles the topology before either has proven pairing.

### L2. Roostr remains the queue of record for approvals

Decision: every T3 native prompt is mirrored into one Roostr approval, answered through the thread, and the mirror closes if the operator answers in T3. Routine and big-decision authority stays as built.

Rejected: T3-native-only loses the audit trail and the away-from-app phone path. Splitting by risk means checking two places for the same decision.

### L3. Simple autonomous kinds move first

Decision: docs, lint, renames and small tests run headless on the chosen environment before feature work or whole-project cutovers.

Rejected: interactive features prove the UI but not efficiency; a full project switch lands every unknown at once.

### L4. SSH shim now, MCP next, same adapter contract

Decision: a small SSH shim on the Mac runs `t3 thread ...` and returns JSON. Once one real Mac thread succeeds, the transport moves to T3's orchestrator MCP (`t3_thread_launch`, `wait`, `read`, `send`, `stop`, `environmentId`). The adapter contract does not change.

Rejected: MCP first delays all remote value behind an OAuth client and token refresh. MCP only when events happen to be needed leaves no trigger.

### L5. Supervised link by default

Decision: the OVH-to-Mac link runs supervised; raise to full only for named kinds after watching it behave. Access is capped by both the link and the agent's own mode.

Rejected: full access at the start gives the widest first blast radius. Read-only proves almost nothing.

### L6. A sleeping Mac queues, it does not reroute

Decision: a mac-marked task held while the Mac is offline stays queued, and dispatches when the Mac returns. It never silently runs on OVH.

Rejected: OVH fallback changes both subscription and files. Hard-fail is valid but wastes the wait.

### L7. Identity is a handle, GitHub is opt-in

Decision: generated handle by default, optional display name, GitHub only if the user explicitly links it. A linked GitHub is a badge, never a replacement, and unlinking keeps the rows.

Rejected: GitHub always excludes people and makes an account mandatory. No names makes per-contributor rows meaningless.

### L8. Token and cost sources are explicit and never summed

Decision: T3 usage for t3 rows; tokscale per session for direct kinds; cost computed locally from tokens with the offline pricing catalog; null when neither has tokens. Where both T3 usage and a local tokscale session exist for the same run, compare them and flag a divergence instead of adding. Tokscale stays optional.

Rejected: requiring tokscale blanks every Mac row. Pass-rate-only loses the cost tiebreak. Summing double-counts.

### L9. Rows live 24 months, then fold

Decision: raw rows live 24 months, then fold into the aggregate and drop the raw record. Export and delete are the only earlier removals.

Rejected: forever grows without bound; 90 days makes a new model impossible to judge.

### L10. Flagged rows stay visible

Decision: anomaly-flagged rows stay in the aggregate with an amber flag and an anomaly count the reader can judge.

Rejected: excluding until review stalls a whole row on a transient flag; a separate block hides work that may be fine.

### L11. The badge is per key

Decision: verified share is per key and survives as a share figure. A reinstall starts a new key and old rows keep their old handle and badge. A user may link keys to one account.

Rejected: per-row re-verification loses history for no gain. Dropping the badge removes v1's only trust signal.

### L12. The Mac mints the pairing code

Decision: the Mac mints a code; OVH runs `t3 environment link <mac> --access supervised` and stores no code. Only the link permits Mac work.

Rejected: OVH minting reverses the authority direction. Linking both ways doubles the edges before either is used.

## Routine choices

- **Placement for mac work**: per-kind mac-only or mac-preferred marks; default stays OVH.
- **Sync cadence**: a daily timer plus manual `roostr share sync`; per-run upload stays off the hot path.
- **Link visibility**: the board shows the link state, the From marking and the access level.
- **Labs**: linked environments enabled on both machines, beta accepted.

## Verified facts

- T3 publishes an orchestrator MCP with launch/wait/read/send/stop and `environmentId`, and an outside-agent OAuth flow.
- Linked environments is beta: Labs on both, `t3 environment link <address> --pairing-code <code> --access <mode>`, threads marked From, access capped by link and agent mode.
- The t3 CLI has no environment flag on `thread`, so remote execution cannot use it unchanged.
- T3 keeps per-turn `turnTokenUsage` in its state, but opencode reports partial zeros today.
- Tokscale aggregates local session spend and cannot see a remote thread.
- The adapter already dispatches locally, stores the thread id, resumes by `thread send`, and maps thread status over the CLI pid.
- Kilo is not a T3 driver and stays direct. Opencode works through the explabs key on OVH; antigravity needs a Google sign-in and claude a re-auth.

## Risks

- A linked Mac is a second authority edge; a wrong access level exposes the laptop's tools and files.
- A sleeping Mac stalls mac-marked work by design; the queue must show why.
- The v1 key id doubles as the secret, so a badge proves continuity, not a person.
- Cross-source token audit only works where both sources see the same local session; it is skipped on a remote Mac.
- Mirrored T3 prompts depend on the callback path staying healthy.
- OAuth for MCP is a real client to build and later to rotate.

## Deferred

- **MCP transport** after one successful shim thread; reopen then with the OAuth scope.
- **Anomaly review tooling**; reopen when flags need human decisions.
- **Account-bound signing keys**; reopen when verified identity matters more.

## Open threads

None. Every thread ended in a decision.
