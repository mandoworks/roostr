# Package Brief: `pkg-p6-t3-integration`

## Objective
Finish the T3 integration end to end: verify the Mac link and MCP transport with a real thread, harden provider and approval behaviour, and close the duplicate-question and offline gaps.

## Owned Files (`owns`)
- `src/t3.js`
- `src/t3remote.js`
- `src/t3mcp.js`
- `src/runner.js`
- `src/tasks.js`
- `src/roostrd.js`
- `test/t3-integration.test.js`
- `docs/orchestration/t3-mac-link-runbook.md`
- `docs/orchestration/reports/pkg-p6-t3-integration.md`

## Work
1. **Live proof**: if the Mac answers, link supervised and run one mac-marked docs task through `t3remote`; record thread id, resume once, drain the queue. If the Mac is offline, say so with the probe output and mark the live check unproven.
2. **MCP**: exercise `initialize`, `tools/list` and one launch against the linked environment; map `wait`, `send`, `stop`. Keep SSH fallback and log which transport ran.
3. **Duplicate questions**: a mirrored T3 approval is deduped by thread id even when the worker row lacks `pendingApprovalId`; a second sweep must not create another. Expire the mirror when the thread unblocks.
4. **Provider matrix**: `opencode` through the explabs key is the supported path; `antigravity` and `claudeAgent` fail with the provider text, never a generic error. A disabled provider names Settings > Providers.
5. **Offline queue**: a mac task queues with `mac offline` and is dispatched by the next `tasks dispatch` when the probe answers; never OVH fallback.
6. **runbook**: pairing, revoke, access level, offline both directions.

## Verification
- `node --test test/t3-integration.test.js test/t3remote.test.js test/t3mcp.test.js test/t3.test.js`
- `env -u HERDR_ENV ./verify.sh`
