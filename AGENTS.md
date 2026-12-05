# roostr: agent instructions

- **Read before exploring:** `docs/wiki/index.md`. It maps every subsystem, decision and
  runbook. Update the page you made stale, following `docs/wiki/conventions.md`.
- **Worker workflow** (dispatch, wait, approvals, routing): `skills/roostr/SKILL.md`.
- **Done means `./verify.sh` passes.** Zero npm runtime dependencies, Node ≥ 22 builtins only.
- **No private names, hosts or machine paths in tracked files:** `./verify.sh --public` checks it.
- Herdr is an optional viewer. T3 threads and headless `roostr run` are the default surface.
