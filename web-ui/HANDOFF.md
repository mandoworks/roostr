# Web UI Handoff (`dat`)

Repo: `/home/ubuntu/workspace/roostr` on `main` (`68e5092`).

## Current State
- **Private Control Dashboard (`dashboard/`)**: Behind WebAuthn passkey at `https://ovh.tail5f1fde.ts.net/agents/control/`. Recently added Skills directory scan + multi-select batch import (`POST /agents/api/skills/scan`, `/import-batch`).
- **Public Leaderboard (`web/`)**: Healthy on schema v8 at `https://roostr.mando.works`. All P0/P1 findings are closed; remaining P2 polish items are listed in `/home/ubuntu/workspace/roostr/docs/orchestration/reviews/consolidated-2026-11-25.md` (`pkg-p7-web-ux`, `pkg-p7-dashboard-mobile`, `pkg-p7-web-filters`).

## Immediate Priorities
1. Audit and polish `/agents/control/` (clean orchestrator vs worker hierarchy, Skills import/verify UX, Approvals, Models, Sessions, mobile layout).
2. Ensure design skills (`frontend-design`, `hallmark`) are imported/indexed in the Roostr skills library so `roostr skills recommend` attaches them to your UI workers.
3. Use `roostr wait --owner dat --any --json` when supervising workers.
