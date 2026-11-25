# Internal beta handoff, 2026-11-25

Status: internal beta only. Do not announce the link outside the crew yet.

## Link

`https://roostr.mando.works`

Public read-only pages: leaderboard, model pages, model patterns, skill pages.
The beta banner is on every public page. Accounts and writes exist but are not
part of the beta promise.

## What is proven

- Throughput and correctness evidence from real workers, not fixtures: 1000+
  core tests, 227 web tests, 47 dashboard tests, `verify.sh --public` green.
- Public numbers carry counts, Wilson intervals and provisional rows, and mark
  cost `n/a` instead of zero.
- Backup at 03:20, plus an event dump on orchestrator creation; restore drilled
  today, including the app-role regrant after a `--no-owner` restore.
- Health reports `schema: missing` as 503, so a half-applied deploy is visible.
- T3 Mac link is live at `auto` access until 2026-12-25, MCP transport proven
  with a real thread, resume and an offline queue drain.

## Known gaps

The open rows in `docs/orchestration/reviews/consolidated-2026-11-25.md` are the
honest gap list. The ones a beta reader can notice:

- signed share still trusts a key id (SEC-1), so "verified" means claimed
- a fresh magic link can still enrol a second passkey (SEC-4)
- model and user pages do not include folded rows yet (DATA-3/DATA-5)
- the export does not mark folded history (OPS-06)
- plan approval does not gate dispatch (WF-03)

## Mac pairing

Full runbook: `docs/orchestration/t3-mac-link-runbook.md`. Short form:

1. On the Mac, T3 0.1.12, service up, Labs linked environments on.
2. `t3 environment link http://<mac-host>:3773 --pairing-code <code> --access approval-required`
   with the MagicDNS name, never a plain IP.
3. Mint the token: `node bin/roostr t3 mcp-token --url http://<mac-host>:3773 --access approval-required --ttl 30d`.
4. `roostr run --kind t3 --placement mac ...` and watch one task end to end.
5. Revoke in three parts, in order: `t3 auth session revoke <id>`, delete
   `~/.roostr/t3-mcp-token`, `t3 environment unlink <id>`.

A Mac task while the Mac is offline queues with `mac offline`; it never falls
back to OVH.

## Rollback

`systemctl --user restart roostr-web` after `git reset --hard <previous>`, and
restore from the newest dump with `scripts/restore-web.sh <dump> --yes`. The
restore regrants `roostr_web_app` itself.
