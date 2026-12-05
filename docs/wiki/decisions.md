# Decisions

Newest first. Each entry: date, what was settled, where the full record lives. Check here
before proposing a change of direction; if you reopen something, add a new entry rather
than editing an old one.

- **2026-12-05: dsh worker kind** (`c0e4110`, task `rs-dsh-kind`). DeepSeek models run
  through DeepSeek Harness instead of opencode, because dsh takes model and effort from
  `--patch` overlays and so honours a reasoning level per model, where opencode dropped the
  flag without saying so. The older tools stay; this adds an arm and makes effort
  validation loud. Not yet a claim that dsh is better: no job has been run through both.
- **2026-12-05: Workflow upgrade** (grill `grl_063e517edb55`). Every repo gets a
  `docs/wiki/` kept by `roostr wiki lint` and a post-merge keeper; `mandoworks/skills` is the
  skills source of truth with roostr as the trust layer; 4–5 mattpocock skills adapted as
  roostr-native; MuseSight recall/retain wired into dispatch. →
  [../workflow-upgrade-design.md](../workflow-upgrade-design.md)
- **2026-12-05: Control center wiring** (grill `grl_04b526058cdb`, design lives in the
  muse-chat repo). Live roostr workers grouped under their orchestrator in muse-chat with an
  "Other workers" bucket; orchestrators approve workers, the human approves orchestrators,
  big approvals push to the phone; tasks reach orchestrators via PioRelay only.
- **2026-12-05: Centralized skill & workflow library** (grill `grl_957169285cec`). SOPs and
  task DAGs in one hashed, passkey-verified catalog; per-machine git auto-pull; dashboard can
  launch with per-hash launch grants. → [../centralized-workflow-library.md](../centralized-workflow-library.md)
- **2026-11-26: Skill library** → `docs/orchestration/skill-library-design.md`
- **2026-11-25: T3 integration and topology** → `docs/orchestration/t3-integration-design.md`,
  `docs/orchestration/t3-topology-design.md`
- **2026-11-25: Public routing contract, P2 rollout, model policy** →
  `docs/orchestration/public-routing-contract.md`, `p2-rollout-design.md`, `model-policy.md`
- **2026-11-25: Leaderboards** → `docs/leaderboards-design.md`, implementation plan `PLAN.md`
- **2026-11-18: Standalone (Herdr optional), spawn policy, board names** →
  `docs/roostr-standalone.md`, `docs/spawn-policy.md`, `docs/agents-board-names-design.md`
