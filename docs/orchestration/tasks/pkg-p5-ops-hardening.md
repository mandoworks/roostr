# Package Brief: `pkg-p5-ops-hardening`

## Objective
Make the public site survive a reboot and stop keeping secrets in a hand-written env file: persist the firewall rule, provide a rendered-env script backed by `secra`, and document both.

## Owned Files (`owns`)
- `scripts/render-web-env.sh`
- `deploy/README.md`
- `deploy/iptables-roostr.rules`
- `web/README.md`
- `test/ops-hardening.test.js`
- `docs/orchestration/reports/pkg-p5-ops-hardening.md`

## Behaviour
1. `deploy/iptables-roostr.rules` is the exact ACCEPT rule (`172.18.0.0/16 -> 172.18.0.1:8970`) in `iptables-save` format; `deploy/README.md` says to merge it into `/etc/iptables/rules.v4` and to verify with `iptables -C`.
2. `scripts/render-web-env.sh` reads `ROOSTR_WEB_DB_URL`, `ROOSTR_WEB_SESSION_SECRET`, `BREVO_API_KEY` and the public host from `secra` (project `platform-shared`, env `prod`) and writes an env file at `$1` (default the rendered env file) with mode `0600`, refusing to overwrite a newer file without `--force`. No secret is printed.
3. `web/README.md` documents `secra` as the source, the render step, the unit path, the Caddy reload path (`admin off` -> `docker restart caddy`) and the firewall check.
4. The test stubs `secra`/files and asserts mode, keys, refusal and `--force`.

## Verification
- `node --test test/ops-hardening.test.js`
- `env -u HERDR_ENV ./verify.sh`
