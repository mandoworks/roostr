# wu-memory-wiring

## Goal
Make memory use structural: every worker gets relevant memories and every finished task leaves a short trace, without making MuseSight a hard dependency.

Design: `docs/workflow-upgrade-design.md`. Audit: `docs/wiki/audit-2026-12-05.md`. Wiki rules: `docs/wiki/conventions.md`.

## Owns
- `src/memory.js`
- `src/tasks.js`
- `src/config.js`
- `test/memory.test.js`
- `docs/reference.md`

## Requirements
1. New `src/memory.js` with `recall(query, {bank})` and `retain(text, {bank, tags})` against the MuseSight HTTP API. Read the API shape from the MuseSight repo's `skills/musesight/` helper scripts; base URL and token come from config/env (`ROOSTR_MUSESIGHT_URL`, `ROOSTR_MUSESIGHT_TOKEN`), never hard-coded.
2. Recall: 2 s timeout, at most 5 memories, at most 1,200 chars total, appended to the worker prompt built near `src/tasks.js:320` under a `Relevant memory:` heading. Any error or timeout yields no block and a ledger note, never a failed dispatch.
3. Also add one line to every worker prompt: `Repo wiki: <abs path>/docs/wiki/index.md` when that file exists.
4. Retain: on task status `done` or `blocked`, one summary of at most 600 chars (task id, kind, model, effort, outcome, first lines of the report). Bank = repo directory name. Fire-and-forget; on failure append to `~/.roostr/memory-spool.jsonl` and retry on the next retain.
5. Config `memory.enabled` defaults to false until a URL is configured.
6. Tests use a local `http.createServer` fake: success, timeout, 5xx, spool and replay.

## Acceptance
With MuseSight unreachable, dispatch behaves exactly as before; with the fake server, prompts contain the memory block and retains are recorded. `./verify.sh` passes.
