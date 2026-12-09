# Decisions

Newest first. Each entry: date, what was settled, where the full record lives. Check here
before proposing a change of direction; if you reopen something, add a new entry rather
than editing an old one.

- **2026-12-05: Memory plan** (grill `grl_e9722caf9b57`, closed with the operator's rulings in
  chat). Both memory plans are carried out; the MuseSight agent skill lives in the skills
  repo; the server refuses writes to unknown banks only behind a flag; interactive sessions
  get a recall-only hook at start, and retain stays deliberate. roostr's part (`93a8ab8`):
  write only to banks that exist, async retain, retain what a report marks under
  `## Memory`. → [memory.md](memory.md), plan record
  an internal record
- **2026-12-05: Docs fold.** `PLAN.md`, `FABLE.md` and `OPUS-SAYS.md` were point-in-time
  records, not current instructions. They moved to `docs/history/` with dated headers:
  [PLAN](../history/PLAN.md) (leaderboard plan, superseded by `web/server.js`),
  [FABLE](../history/FABLE.md) (2026-11 review brief from the Herdr-plugin era),
  [OPUS-SAYS](../history/OPUS-SAYS.md) (2026-11-26 routing audit). The current picture is
  [../roadmap.md](../roadmap.md).
- **2026-12-05: dsh worker kind** (`c0e4110`, task `rs-dsh-kind`). DeepSeek models run
  through DeepSeek Harness instead of opencode, because dsh takes model and effort from
  `--patch` overlays and so honours a reasoning level per model, where opencode dropped the
  flag without saying so. The older tools stay; this adds an arm and makes effort
  validation loud. Not yet a claim that dsh is better: no job has been run through both.
- **2026-12-05: Workflow upgrade** (grill `grl_063e517edb55`). Every repo gets a
  `docs/wiki/` kept by `roostr wiki lint` and a post-merge keeper; `mandoworks/skills` is the
  skills source of truth with roostr as the trust layer; 4–5 mattpocock skills adapted as
  roostr-native; MuseSight recall/retain wired into dispatch. →
  an internal record
- **2026-12-05: Control center wiring** (grill `grl_04b526058cdb`, design lives in the
  muse-chat repo). Live roostr workers grouped under their orchestrator in muse-chat with an
  "Other workers" bucket; orchestrators approve workers, the human approves orchestrators,
  big approvals push to the phone; tasks reach orchestrators via PioRelay only.
- **2026-12-05: Centralized skill & workflow library** (grill `grl_957169285cec`). SOPs and
  task DAGs in one hashed, passkey-verified catalog; per-machine git auto-pull; dashboard can
  launch with per-hash launch grants. → [../centralized-workflow-library.md](../centralized-workflow-library.md)
- **2026-11-26: Skill library** → `docs/orchestration/skill-library-design.md`
- **2026-11-26: Web GUI plan** → `docs/orchestration/ui-plan-2026-11-26.md`
- **2026-11-25: T3 integration and topology** → `docs/orchestration/t3-integration-design.md`,
  `docs/orchestration/t3-topology-design.md`
- **2026-11-25: Public routing contract, P2 rollout, model policy** →
  `docs/orchestration/public-routing-contract.md`, `p2-rollout-design.md`, `model-policy.md`
- **2026-11-25: Leaderboards** → `docs/leaderboards-design.md`, implementation plan
  [../history/PLAN.md](../history/PLAN.md)
- **2026-11-18: Standalone (Herdr optional), spawn policy, board names** →
  `docs/roostr-standalone.md`, `docs/spawn-policy.md`, `docs/agents-board-names-design.md`
- **2026-11-18: Crew runbook** → `docs/orchestration.md`. It still describes the Herdr pane
  and `src/daemon.js` era, so treat it as historical. The canonical runbook is
  `skills/roostr/SKILL.md`.
