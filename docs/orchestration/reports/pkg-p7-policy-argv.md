# Report: pkg-p7-policy-argv

- Branch: `crew/pkg-p7-policy-argv`
- Status: Complete

## What changed

The routine policy now decides the command that actually runs instead of the
client string, and the denylist matches tokens so wrappers, absolute paths and
shell operators cannot hide a risky verb. Scope is the owned files plus this
report:

- `src/approve-policy.js`: token-aware denylist, argv-aware `evaluate`.
- `src/approvals.js`: `argv` on the approval record, `--argv` on `request`, and
  the argv/text basis in the auto-approval note.
- `test/approval-policy.test.js`: the new spellings, the argv path, and the
  argv/text note.
- `docs/orchestration/reports/pkg-p7-policy-argv.md` (this file).

This closes review findings WF-11 / ORC-06 (denylist missed routine spellings)
and WF-15 / ORC-07 (policy approved a declared string, not the argv).

## Denylist (`src/approve-policy.js`)

The old denylist tested joined substrings (`cmd.includes('git push')`), so
`git -C . push`, `git --no-pager push` and `rm -fr build` returned `[]` and a
prefix rule for `git` or `rm` could auto-approve a publish or a recursive
delete. `denylisted()` now tokenizes first:

- `tokenizeCommand` accepts an argv array or a raw string, breaks shell
  metacharacters (`|`, `||`, `&&`, `;`, `<`, `>`, backtick, `$(`, parens) into
  their own tokens, and strips one layer of quotes. A raw string is ambiguous,
  so the tokenizer is deliberately conservative.
- `baseName` reduces `/usr/bin/rm` and `./rm` to `rm`.
- `gitSubcommands` skips git global options and their values (`-C <dir>`,
  `--no-pager`, `-c <name>=<v>`, `--git-dir=...`) so the real subcommand is
  found past the wrapper.
- `rmFlags` recognizes `-rf`, `-fr` and `-r -f` as recursive force; any other
  `rm` is still a delete and is held.

DENYLIST entries: `git push`, `git reset --hard`, `rm` (label `rm -rf` when
recursive force, else `rm`), `systemctl restart` (any token sequence), `shell`
(interpreter with `-c`, a script argument, or downstream of a pipe) and
`shell operator`. `bash` alone is not denied; `bash -c ...`, `sh script.sh` and
`curl | sh` are.

## argv vs text (`evaluate`)

`createApproval`/`buildApproval` now store `argv` (the resolved tokens) next to
`command`. The CLI gained `--argv`, which accepts a JSON array or a
whitespace-separated string (`parseArgvFlag`). When only `argv` is given it also
fills `command` so the record and the UI still read.

`evaluate` returns a `basis`:

- `argv` when the request carried the tokens that actually run. Rules and the
  denylist are matched against the argv, and that is treated as proof.
- `text` otherwise. The command string is still matched, but never recorded as
  proof of the argv.

A rule match on a risky verb is refused either way, so a string whose argv
cannot be established stays pending. Because the argv (not the declared
`command`) is what rule matching uses, a request that declares `npm test` but
carries `argv: ["npm", "run", "evil"]` cannot clear.

`cmdRequest` writes the basis into the decision note:

- argv: `auto-approved by policy <id> on argv`
- text: `auto-approved by policy <id> on command text (argv not established)`

## Tests (`test/approval-policy.test.js`)

- `denylisted()` sees through wrappers, absolute paths and shell operators:
  `git -C . push`, `git --no-pager push`, `rm -fr`, `rm -r -f`, `sudo rm`,
  `/usr/bin/rm`, `env FOO=1 rm file`, `bash -c "rm -rf /"`, `sh -c ...`,
  `curl | sh`, `npm test && rm -rf /`; and `ls`, `cat file`, `git status` stay
  clean.
- End to end: the five held spellings (`bash -c "rm -rf /"`, `/usr/bin/rm`,
  `sudo rm`, `git push --force`, `curl | sh`) stay pending while the same
  `bash -c` as argv also stays pending; `ls`, `cat file` and `git status`
  approve.
- The auto-approval note records `on argv` for a request with argv, `on command
  text (argv not established)` without it, and the approval record keeps the
  `argv`.
- An argv that does not match the declared command cannot clear.
- The existing policy, denylist and CLI tests still pass unchanged.

## Verification

- `node --test test/approval-policy.test.js test/approval-integrity.test.js`:
  35 tests, 0 failed, exit 0.
- Root suite `node --test test/*.test.js` (HERDR_ENV unset): 1025 tests, 0
  failed, exit 0. Dashboard 47 tests, 0 failed. Web 243 tests, 0 failed.
- `env -u HERDR_ENV ./verify.sh`: `ALL CHECKS PASSED`, exit 0 (syntax, full
  suite, manifest, zero-dependency audit, hygiene, shell guard, smoke).
- Manual smoke through `src/approvals.main` with an isolated state dir: argv
  request approved with `... on argv`, the same command as text approved with
  `... on command text (argv not established)`, and `curl | sh` stays pending.

The worktree had no `dashboard/node_modules` or `web/node_modules`, so untracked
symlinks to the main checkout's ignored installs were added to run the full
verify. They are gitignored and not part of the change.

## Notes and follow-ups

- The denylist is intentionally conservative on raw strings: a quoted `rm -rf`
  inside another command is still held, because without argv the string cannot
  be established. Callers that know the tokens should send `--argv`.
- Shell interpreters are denied only when they can run a hidden command (`-c`,
  a script argument, or a pipe). A bare `bash` is not denied, so a rule can
  still exist for it without opting into the denylist.
- `cwd` is still self-declared. `evaluate` checks it on the approval; wiring the
  policy to re-check the executing process's real `cwd`/argv is the wrapper work
  the WF-15 fix leaves open.
- No commit or push was performed.
