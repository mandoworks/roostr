# Package Brief: `pkg-p4-skill-library`

## Objective
Build the managed skill library and review queue from `docs/orchestration/skill-library-design.md`: import with hash, revisions, mechanical checks, passkey verify with copyable pointer, bulk approve, disable, and TUI/Web management. Index reads the library.

## Owned Files (`owns`)
- `src/skill-library.js`
- `src/skills-index.js`
- `dashboard/src/skills-bridge.js`
- `dashboard/src/app.js`
- `dashboard/public/control/app.js`
- `dashboard/public/control/index.html`
- `bin/roostr`
- `test/skill-library.test.js`
- `docs/orchestration/reports/pkg-p4-skill-library.md`

## Storage
`~/.roostr/skills-library.json` `0600` holds skills and revisions:
`{ schema: 1, skills: [{ name, source, trustedSource, state, revisions: [{ hash, path, bytes, createdAt, checks, reviewNote, reviewedBy }] }] }`
Files live under `~/.roostr/skills/<name>/<hash>/SKILL.md`. Copy on import, never a live path. Repo `skills/` seeds the library on first run with each file imported and `state: "verified"` with `reviewNote: "seeded from repo"`.

## Import
`roostr skills import <path|https-url>`:
- Local: directory or SKILL.md; copy the directory.
- URL: https only, `git clone --filter=blob:none --no-checkout`, resolve HEAD to a sha, checkout, copy the given subdirectory (or repo root if omitted), reject symlinks escaping the dir and submodules.
- Front matter name/tags/description, bytes ≤ 8192, unique name, hash the bytes.
- A trusted source marks the new revision verified and records the actor.
- Prints the revision and the state.

## Review
- `roostr skills queue [--json]`: pending revisions.
- `roostr skills verify <name> <hash> [--note]`: passkey-gated in the Web UI, CLI accepts `--actor`; records reviewer and note, state verified.
- `roostr skills verify --all <name...>` bulk; one passkey for the batch.
- `roostr skills disable|enable <name>`.
- `roostr skills diff <name> <hash>`: unified diff against the previous revision.
- `roostr skills trust|untrust <source>`.
- `roostr skills dry-run <task-id>`: show exact pointer lines.

## GUI
Web `Skills` view: list with state and hash prefix, import form, detail with diff and checks, copy pointer, attach to a task (select from pending tasks), verify (passkey), bulk tick + Verify, disable, trusted-source toggle. TUI `[K skills]` drawer with the same actions minus import.

## Index integration
`src/skills-index.js` roots become `~/.roostr/skills` plus repo `skills/` (seed only). It must read the active verified revision from the library, skip disabled, and a new revision is unverified until verified.

## Tests
Local import, URL parsing and sha pin with a stub git, size and duplicate rejection, symlink escape, trusted source, verify note and actor, bulk, disable removes from index, diff shape, dry-run text, and path traversal on name.

## Verification
- `node --test test/skill-library.test.js`
- `(cd dashboard && npm test)`
- `env -u HERDR_ENV ./verify.sh`

## Constraints
- Zero new dependencies; `execFile` only.
- 0600 for the library file, 0700 for the skills dir.
- A path outside the copied directory never enters a pointer.
