# Roostr skill library: source roots, review trust, and GUI authority

Summary: Skills become a managed library with hashed revisions and a review queue, not loose files. Imports are local paths or pinned https git URLs, always copied and hashed; an imported revision is unverified until a human passkey review approves it. Bulk approve exists for known-safe batches and a trusted source may start revisions verified, but any hash change resets trust. Roostr stores pointers and hashes, never a runtime.

## Terms

- **managed skill**: a skill copied into the Roostr library, hashed and review-tracked instead of read from an arbitrary repo path. Avoid: plugin, prompt.
- **review state**: unverified, verified or disabled on a skill revision; a hash change resets it to unverified. Avoid: status, flag.
- **attach**: naming a skill on a task so dispatch injects its pointer line. Avoid: load, install.

## Why

A skill changes every prompt that reads it, so an unmanaged file is an unaudited instruction source. The owner needs a central library that any harness can use without trusting a moving path, a review path that does not become ceremony, and a GUI that shows what changed. This also creates the evidence for a future data-driven skill recommender.

## Locked decisions

### L1. Managed library, import only

Decision: `~/.roostr/skills` is the library. Skill import copies and hashes; the repo `skills/` seeds it. Extra roots enter only by explicit import. A spawn never reads an external path.

Rejected: live external roots drift silently between runs. Repo-only blocks outside skills.

### L2. Hash plus review state

Decision: every revision is unverified, verified or disabled. A changed hash reverts to unverified and shows a diff. Attaching an unverified revision needs an explicit override.

Rejected: hash-only blocks harmless edits behind a ritual; no gate lets a swapped file into prompts unnoticed.

### L3. Explicit attach

Decision: skills are attached from the task, TUI or Web UI, at most three. Verified attaches freely, unverified only with a per-attach override. Recommendation by data comes later.

Rejected: auto-by-kind guesses before evidence and muddies the measurement.

### L4. Local path and pinned git URL imports

Decision: imports accept a local path or an https git URL. A URL resolves to a commit sha at import, copies only the skill directory, and rejects submodules and symlinks that escape it.

Rejected: branch-latest makes every refresh a surprise. ssh adds server key handling for little gain.

### L5. Review queue with bulk approve and trusted sources

Decision: import creates a pending revision with a diff and the mechanical checks. A reviewer may tick many revisions and approve them in one passkey-gated batch; an owner can mark a source trusted, so its future imports start verified. A hash change still resets either way.

Rejected: agent-only review loses the passkey moment; a per-skill prompt makes a known-safe batch tedious enough to skip.

### L6. Passkey step-up per verify, session for disable and attach

Decision: each verify or bulk verify needs a fresh passkey and records the actor and hashes. Disable and attach need only the session.

Rejected: a stolen session alone should not bless a swapped file. CLI-only removes the GUI review.

### L7. Mechanical gate only

Decision (revised 2026-12-06, see the cleanup design record): front matter, unique name, a 64 KB hard cap and no smaller default, hash recorded; the reviewer reads the diff. No pretending to judge content. `roostr skills import ... --max-bytes <n>` can still set a lower budget per skill. The budget is recorded on the revision. No skill is dropped from a recommendation for its size; a total byte cap applies only when `skills.maxBytes` is set. A Mac worker receives skill text inlined in the brief, and a large total only warns. `--replace` lets an explicit import add a revision from a new source; the old verified revision stays active until the new one is verified.

Rejected: link and snippet scanning blocks legitimate references. No gate lets a malformed file through.

### L8. Keep every revision and decision

Decision: history is forever. It is small text and the only record of why a hash was trusted.

Rejected: keeping the last ten truncates the audit for no real saving; current-only destroys it.

## GUI

Library list with review state, revision diff, checks, source, size, hash and used-by. Buttons: import, copy, attach, disable, verify, bulk verify. A dry-run shows the exact pointer lines a worker will receive. The leaderboard link comes later.

## Verification and compliance

- Mechanical checks run on import and are shown again at verify.
- Dispatch records attached name, hash and size on the ledger spawn.
- Compliance is a log check for the skill path within two minutes; unread attaches count in compliance, not in effect.
- A skill leaderboard page compares rows with the skill to the same kind without it, provisional until sample, with intervals and a compliance figure.

## Verified facts

- The index package reads front matter, tags and size, recommends deterministically, injects pointers and records compliance.
- Skill attachment is a task field validated against the index, maximum three.
- The current library default root is the repo `skills/`; no copy exists yet.

## Risks

- A verified skill can still be subtly wrong; review is judgment, not proof.
- Trusted sources reduce friction and raise the chance of a bad import starting verified.
- A large skill costs context on every attached run; size is a cost, not a gate: it is reported, never used to refuse or drop a skill.
- The leaderboard is observational; a skill may correlate with easier tasks.

## Deferred

- Data-driven skill recommendation; reopen when attachments have samples.
- Skill leaderboard page; reopen after the local library ships.
- Remote fetch at spawn; reopen if copy-on-import proves too slow.

## Open threads

None.
