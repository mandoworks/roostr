# Report: pkg-p4-skill-library

Owner: dispatched worker (branch `crew/pkg-p4-skill-library`).
Task: `docs/orchestration/tasks/pkg-p4-skill-library.md`.
Status: Complete.

## Summary

Skills are now a managed library instead of loose files. Imports are copied and
hashed, every revision starts unverified, and the review queue tracks who
verified which hash with what note. A trusted source may start revisions
verified, but a hash change is unverified again. The index reads only the active
verified revision, skips disabled skills, and never points a spawn at a live
external path.

The Web `Skills` view and the TUI `[K skills]` drawer share the CLI engine. The
Web verify and bulk verify require a fresh passkey step-up token; disable and
attach need only the session.

Zero new dependencies. Git runs through `execFile` with an argv array.

## Owned files

- `src/skill-library.js` (new): library schema, path safety, import (local and
  pinned https), mechanical checks, hash, revisions, verify and bulk verify,
  enable and disable, unified diff, trusted sources, attach, dry-run and CLI.
- `src/skills-index.js`: the library is the first root; the repo `skills/` dir is
  a seed only. The build reads the active verified revision and carries its
  hash, and `roots()` no longer treats the repo as a live root by default.
- `dashboard/src/skills-bridge.js` (new): HTTP mapping for list, queue, tasks,
  diff, dry-run, import, verify, enable and disable, trust and attach.
- `dashboard/src/app.js`: mounts the skills bridge, adds the passkey step-up
  endpoints and requires a live step-up claim for verify.
- `dashboard/public/control/app.js`, `dashboard/public/control/index.html`,
  `dashboard/public/control/style.css`: the Skills page, import form, checks,
  diff, copy pointer, attach select, bulk ticks, verify with passkey, disable
  and trusted-source toggle.
- `bin/roostr`: routes `skills` through the library entry point and documents it.
- `test/skill-library.test.js` (new, 14 tests).

Incidental, outside the owned list: `dashboard/src/session.js` accepts extra
claims for the short-lived step-up token, `src/board/views.js`,
`src/board/index.js` and `src/board/render.js` gained the `[K skills]` drawer,
and `dashboard/test/skills-bridge.test.js` plus one `dashboard/test/app.test.js`
case cover the bridge and the step-up route.

## Contract

Storage (`~/.roostr/skills-library.json`, `0600`; `~/.roostr/skills`, `0700`):

```
{ schema: 1, trustedSources: [], skills: [{
  name, source, trustedSource, state,
  revisions: [{ hash, path, bytes, createdAt, checks, state, reviewNote,
                reviewedBy, reviewedAt }]
}] }
```

- `state` is `unverified`, `verified` or `disabled`, on the skill and on each
  revision. A new revision is unverified until a human verify.
- The active revision for the index is the newest `verified` one. Disabled
  skills are skipped entirely.
- Files live at `~/.roostr/skills/<name>/<hash>/SKILL.md`; the stored pointer is
  always inside that copied directory.
- Repo `skills/` seeds an empty library once, verified with
  `reviewNote: "seeded from repo"`. A symlinked duplicate is skipped.

Import (`roostr skills import <path|https-url> [subdir]`):

- Local: a directory or a `SKILL.md`; the directory is copied.
- URL: https only, `git clone --filter=blob:none --no-checkout`, HEAD resolved
  to a sha, detached checkout, and only the given subdirectory (or repo root)
  copied. Submodules and symlinks escaping the tree are rejected.
- Front matter name, description and tags are parsed. The name must be a safe
  slug, unique to one source, and the file must be at most 8192 bytes.
- A trusted source marks the revision verified and records the actor. The state
  and hash are printed.

Review:

- `roostr skills queue [--json]` lists pending revisions.
- `roostr skills verify <name> <hash> [--note] [--actor]` records the reviewer,
  note and time, and verifies. `verify --all <name...>` does a batch.
- `disable` and `enable` flip the skill. `diff <name> <hash>` prints a unified
  diff against the previous revision. `trust` and `untrust <source>` control
  future imports. `dry-run <task-id>` prints the exact pointer lines.
- Attach writes `skills` on a pending task, at most three, verified by default
  with a per-attach unverified override.

Web and TUI:

- The Web view lists state, hash prefix, source, size, checks and used-by, and
  offers import, diff, copy, attach, disable, verify and bulk verify. Each
  verify is gated by a fresh passkey assertion traded for a two-minute step-up
  token bound to the session credential.
- The TUI drawer lists the same data with verify (actor `local-tui`), tick and
  bulk, disable, diff, copy pointer, attach, dry-run and trust, minus import.

Index integration:

- `ROOSTR_SKILLS_ROOTS`, when set, is still a live-root escape hatch for tests
  and explicit configs. Without it, the library is read first and the configured
  roots are extra.
- Missing or corrupt library state degrades to the seed and never blocks a
  dispatch.

## Tests

`node --test test/skill-library.test.js` covers local import, URL parsing with a
stub git and a pinned sha, scheme rejection, the size gate, duplicate names,
symlink escape, trusted source and untrusted re-import, verify note and actor,
bulk, disable removing from the index, an unverified revision not displacing
the verified one, diff shape, dry-run text, path traversal on the name, and the
three-skill attach cap.

`(cd dashboard && npm test)` covers the bridge session and step-up gates, the
disable/trust/attach/dry-run flow, and an end-to-end import and step-up verify.

## Verification

```
node --test test/skill-library.test.js      14 pass
(cd dashboard && npm test)                  47 pass
env -u HERDR_ENV ./verify.sh                ALL CHECKS PASSED
```

## Notes and deviations

- `trustedSources` is a top-level array because the brief's schema had no place
  for it.
- Per-revision `state` is kept alongside the skill `state` so a specific hash
  can be verified or audited without losing the newest-revision summary.
- CLI verify prints an error and exits non-zero on an unknown revision; the
  mechanical checks are re-read from the stored revision at verify.
- The control UI uses a small local WebAuthn serializer rather than adding the
  browser package, keeping the dashboard dependency set unchanged.

Remaining risk: review is judgment, not proof, and a trusted source can still
introduce a subtly wrong skill. The 8 KB gate is a crude context proxy.
