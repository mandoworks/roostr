# Memory (MuseSight)

As of 2026-12-05 (`93a8ab8`, merged in `17dce14`; first wired in `d863a00`). Read before
changing `src/memory.js`, `src/memory-status.js` or the recall and retain wiring in
`src/tasks.js`.

MuseSight is an optional project-memory backend wired into dispatch as a fail-soft step.
It is off until a base URL is configured, so an unconfigured or unreachable server
changes nothing about a dispatch. Design record:
an internal record. The check against a live
server that produced the rules below is
findings 20 to 27.

## The bank

`memory.bankPrefix` (default `coding-agent::`) plus the git repo name; a linked worktree
maps to its parent repo (`repoName`, `repoBank` in `src/memory.js`). An explicit
`memory.bank` wins unchanged.

roostr never creates a bank. The server creates any bank on its first write, so
`bankExists` reads the bank's stats first: on a `404` there is no recall, no write and no
spool entry, and one ledger note per process names the bank to create. An unknown answer
(server down) is not treated as missing.

## Creating a missing bank

As of 2026-12-05, a missing bank is created once by the operator, not by roostr. When
`roostr memory status` says `MISSING` or a ledger note says `bank <id> does not exist`
(`missingBankError` in `src/memory.js`, `noteMissingBank` in `src/tasks.js`), run:

```sh
curl -X PUT "$MUSESIGHT_URL/v1/default/banks/coding-agent%3A%3Aroostr" -H 'Content-Type: application/json' -d '{}'
```
The id is URL-encoded (`:` becomes `%3A`); the empty body is enough and the server fills
defaults, so later retains land in the same bank.

## Recall

Dispatch recalls once per ready task before the worker starts. The query is the task title
plus the first non-empty line of its brief (`recallQueryFor` in `src/tasks.js`). The
response is deduped, passed through the MuseSight helper's relevance filter and capped at
5 memories and 1,200 characters, then rendered under `Relevant memory:` in the worker
prompt. The timeout is 4 s: warm lean recalls measured 1.3 to 2.2 s, so the earlier 2 s
budget lost about half of them. Every error or timeout is a `memory_recall` ledger note and
never fails the dispatch.

## Retain

Retain is for what changes a future decision, because every low-value fact taxes every
later recall on that bank.

- A `done` task retains only when its report has a `## Memory` section: at most 3 bullets,
  600 characters. Without one, nothing is written. A `## Memory` heading inside a code
  fence does not count.
- A blocked task always retains: id, gate reason and the head of the report.
- When memory is enabled, a worker with a report is told about the section in one line
  (`MEMORY_HINT`). With memory off the prompt is unchanged.

Writes are sent `async`, so the server answers once the item is queued. Tags are
`project:`, `agent:roostr`, `source:roostr-dispatch`, `task:`, `kind:`, `outcome:` and
`model:` when known; `host:` only with `memory.hostTag`, which is off by default.

## Spool

A write that fails while the server's answer is unknown is appended to
`~/.roostr/memory-spool.jsonl` (`ROOSTR_MEMORY_SPOOL` overrides) and replayed before the
next retain. One replay sends at most 20 entries and stops while the server is down;
entries older than 14 days, beyond 500 lines, or aimed at a bank known to be missing are
dropped and counted.

## Checking it

`roostr memory status [--json]` shows whether memory is on and why, the server host, the
resolved bank and whether it exists, one timed recall, the spool and the last 7 days of
memory ledger notes. It exits 1 when memory is on and the bank is missing or the server
cannot be reached.

## The repo wiki pointer

Independently of MuseSight, `buildTaskPrompt` adds `Repo wiki:
<worktree>/docs/wiki/index.md` to every worker prompt when that file exists. Paths go
through `options.mapPath`, so a remote Mac prompt never carries a local checkout path.

## Configuration and tests

Defaults are in `src/config.js` and `src/memory.js`; all of it stays off until a URL
exists. The environment overlay accepts `ROOSTR_MUSESIGHT_URL`, `ROOSTR_MUSESIGHT_TOKEN`,
`ROOSTR_MEMORY` and `ROOSTR_MEMORY_SPOOL`. The field list is in
[../reference.md](../reference.md) under "Memory (MuseSight)". `test/memory.test.js` runs
against a local fake server; it did not catch findings 20 to 27, so a change to the wire
format needs a check against a real server too.

## Updating this page

If the endpoints, caps or the fail-soft rule change, update this page and
[../reference.md](../reference.md) together, with the date and the commit.
