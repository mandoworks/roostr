# pkg-p5-ops-hardening report

## Changes

- `deploy/iptables-roostr.rules`: the single ACCEPT line in `iptables-save`
  form, `172.18.0.0/16 -> 172.18.0.1:8970`, with comments naming the bridge
  direction.
- `deploy/README.md`: persist path (live `iptables -A`, `netfilter-persistent
  save`, hand-merge into the `*filter` block of `/etc/iptables/rules.v4`),
  `iptables -C` check, parse checks, a `netfilter-persistent reload` boot
  simulation, and the narrowness rule.
- `scripts/render-web-env.sh`: reads the required keys from `secra` project
  `roostr`, environment `prod`, writes the target at `0600` through a temp file,
  refuses a target newer than its last render unless `--force`, and prints only
  the path and key names. Default target `~/.secrets/roostr_web.env`; a
  `$TARGET.from-secra` marker records the last render. Required keys are
  `ROOSTR_WEB_DB_URL`, `ROOSTR_WEB_SESSION_SECRET`, `ROOSTR_WEB_PUBLIC_HOST`
  and `BREVO_API_KEY`; bind/port, RP id and operator mailbox render when
  present. All values are fetched before anything is written, so a secra failure
  leaves the old file intact.
- `web/README.md`: `secra` recorded as the source, the render and `--force`
  steps, the user unit path, the `admin off` -> validate -> `docker restart
  caddy` path, and the `iptables -C` check.
- `test/ops-hardening.test.js`: 10 tests with a stubbed `secra` on `PATH`:
  default path and `0600` mode, key set, no secret in stdout, project/env
  arguments, explicit target, refusal without `--force`, `--force` override,
  ordinary re-render, missing-key failure leaving the old file, help, plus the
  exact firewall line and the required doc paths.

## Live ops

- Created Infisical project `roostr` and forced its slug from the generated
  `roostr-b-d3-f` back to `roostr` (secra resolves projects by exact slug).
  Seeded all eight keys from the existing hand-written env plus
  `ROOSTR_WEB_PUBLIC_HOST=roostr.mando.works`. `secra list roostr --env prod`
  shows the eight names.
- A stale `~/.cache/secra/projects` cache still said "unknown project" right
  after creation; removing that one file fixed resolution. Worth remembering for
  the next new project.
- Backed the hand-written file up to
  `~/.secrets/roostr_web.env.pre-secra-20261125-173515` (0600) and rendered over
  the live path. Verified by hash that every old value carried over unchanged;
  the file is now `0600` with the render header. Restarted
  `roostr-web.service`; it is active with no "session secret unset" warning and
  `/api/healthz` answers 200.
- The live refusal path was exercised for real: `touch` on the target made the
  script exit 1 with the `--force` hint, then `--force` re-rendered it, restarted
  the unit and health stayed 200.

### Firewall: ufw was swapped for netfilter-persistent

Installing `iptables-persistent` silently removed `ufw` on this box: `ufw`
declares `Breaks: iptables-persistent, netfilter-persistent`. The binary and
`ufw status` are now gone; the `/etc/ufw` tree is left behind but inert.

That first install also captured the tables after ufw's postrm had stopped ufw,
which had flushed every ufw chain and flipped the policies to ACCEPT. So the
first `rules.v4` was correct but wide open. Fixed by restoring the snapshot
taken before the install (`/tmp/iptables-before-persist.rules`), which brought
back `-P INPUT DROP`, the 80/443/443udp/41641 rules and the tailnet allowance,
then saving again.

Final state, all checked live:

- `-P INPUT DROP`, `-P FORWARD DROP`.
- `iptables -C INPUT -s 172.18.0.0/16 -d 172.18.0.1 -p tcp --dport 8970 -j ACCEPT`
  passes.
- `/etc/iptables/rules.v4` holds the rule once (640, root) and still has the
  ufw chains, public 80/443 and tailscale rules.
- `iptables-restore --test` and `ip6tables-restore --test` pass on both saved
  files.
- `sudo netfilter-persistent reload` (the boot path) kept the rule, kept the DROP
  policies and health stayed 200.
- `netfilter-persistent.service` is enabled (`iptables.service` and
  `ip6tables.service` aliases) and runs before `network-pre.target`.

IPv6 was already default-ACCEPT and ufw was not managing it; no change there.

## Verification

- `node --test test/ops-hardening.test.js`: 10 passed, 0 failed.
- `bash -n scripts/render-web-env.sh`: exit 0.
- `env -u HERDR_ENV ./verify.sh`: `ALL CHECKS PASSED`. The first run failed on
  `Cannot find module '@simplewebauthn/server'` because this worktree had no
  `dashboard/node_modules`; `npm ci --prefix dashboard` and `npm ci --prefix web`
  fixed the environment (the tests import dashboard modules, and verify skips
  only the suites, not those imports).
- Hygiene leaves two expected internal warnings: this brief and `web/README.md`
  both mention `~/.secrets/` and the public host. Neither is in the shipped file
  set.
- `curl -sS -o /dev/null -w '%{http_code}' https://roostr.mando.works/api/healthz`:
  200 after every restart and after the firewall reload.

## Notes

- The pre-secra env backup still holds the old copy of the secrets. It is outside
  the repo; delete it once the render path has run a few times.
- `secra` reads the machine identity, so the render runs as `ubuntu` on the box.
  In a container it would need its own identity.
- The report's own brief lists `deploy/README.md` and `web/README.md` in `owns`;
  no other file was touched. `dashboard/node_modules` and `web/node_modules` are
  gitignored environment, not part of the change.
