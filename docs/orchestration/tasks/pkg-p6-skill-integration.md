# Package Brief: `pkg-p6-skill-integration`

## Objective
Prove the skill library on real skills and complete the evidence loop: a real URL import, bulk passkey verify, compliance, skills on the wire, and a public skill page with pass delta and compliance.

## Owned Files (`owns`)
- `src/skill-library.js`
- `src/skills-index.js`
- `src/runner.js`
- `src/share.js`
- `dashboard/src/skills-bridge.js`
- `dashboard/src/app.js`
- `web/schema-v7.sql`
- `web/lib/ingest.js`
- `web/lib/skill-page.js`
- `web/lib/render-skill.js`
- `web/server.js`
- `web/public/skill.css`
- `test/skill-integration.test.js`
- `docs/orchestration/reports/pkg-p6-skill-integration.md`

## Work
1. Import two real skills from `skills-repo` and one pinned https URL; verify all three with a passkey; show the diff and checks. A changed file drops to unverified and needs an override to attach.
2. Compliance: log check path and hash; `skillsRead` false if not read within 2 minutes; show in the library and the row.
3. Wire: `skills: [{ name, hash }]` on the spawn ledger and envelope; schema v7 adds `contribution_skills (contribution_id, name, hash)`. Unknown names are ignored by ingest, never rejected.
4. Skill page `/s/<name>`: uses, compliance %, pass delta vs the same kind without the skill, interval, cost delta, kinds where it helps, provisional until 20 attached samples, `no evidence` state. Link from the user board and leaderboard legend.
5. `/api/skill/:name` JSON twin.
6. GUI: library list shows compliance and last used; dry-run pointer lines.

## Verification
- `node --test test/skill-integration.test.js`
- `(cd web && npm test)`
- `(cd dashboard && npm test)`
- `env -u HERDR_ENV ./verify.sh`
