# Deploy notes: firewall

`roostr.mando.works` is served by the `caddy` container, which reaches the host
on the `caddy_default` bridge (`172.18.0.0/16`) at `172.18.0.1:8970`. The INPUT
chain drops by default, so exactly one rule lets that hop through:

```
-A INPUT -s 172.18.0.0/16 -d 172.18.0.1/32 -p tcp -m tcp --dport 8970 -j ACCEPT
```

`iptables-roostr.rules` is that line in `iptables-save` form. It is what makes
the port survive a reboot: a live `iptables -A` alone is gone after restart.

## Why netfilter-persistent and not ufw

The box ran ufw, but `iptables-persistent` declares `Breaks: ufw`, so installing
it removes the `ufw` binary and init script. The save taken at install already
carries every ufw chain and jump, so nothing is lost and the rules are now a
plain `/etc/iptables/rules.v4` that `netfilter-persistent` restores before the
network comes up. Use `iptables` directly from here on; `ufw status` no longer
exists.

## Persist it

1. Confirm the live rule, and add it only if `-C` fails:

   ```bash
   sudo iptables -C INPUT -s 172.18.0.0/16 -d 172.18.0.1 -p tcp --dport 8970 -j ACCEPT \
     || sudo iptables -A INPUT -s 172.18.0.0/16 -d 172.18.0.1 -p tcp --dport 8970 -j ACCEPT
   ```

2. Save the live tables, which writes `/etc/iptables/rules.v4` and `rules.v6`:

   ```bash
   sudo netfilter-persistent save
   ```

   If you edit the file by hand instead, put the line in the `*filter` block
   after the `:INPUT DROP` policy and before `COMMIT`. `iptables-roostr.rules`
   is that line; `grep -qxF -f` it against `rules.v4` tells you whether the
   saved file already carries it.

3. Verify the live rule, the saved file and that both files still parse:

   ```bash
   sudo iptables -C INPUT -s 172.18.0.0/16 -d 172.18.0.1 -p tcp --dport 8970 -j ACCEPT
   sudo grep -qF -- '-A INPUT -s 172.18.0.0/16 -d 172.18.0.1/32 -p tcp -m tcp --dport 8970 -j ACCEPT' /etc/iptables/rules.v4
   sudo bash -c 'iptables-restore --test < /etc/iptables/rules.v4'
   sudo bash -c 'ip6tables-restore --test < /etc/iptables/rules.v6'
   ```

4. Simulate the boot restore before trusting it, then check the site:

   ```bash
   sudo netfilter-persistent reload
   sudo iptables -C INPUT -s 172.18.0.0/16 -d 172.18.0.1 -p tcp --dport 8970 -j ACCEPT
   curl -sS https://roostr.mando.works/api/healthz
   ```

`netfilter-persistent.service` is enabled (aliased `iptables.service` and
`ip6tables.service`) and runs before `network-pre.target`. If it is disabled,
the rule is live until the next reboot and then gone.

The rule is narrow on purpose: one source bridge, one destination address, one
port. Do not widen it to `0.0.0.0/0`; public traffic already arrives on 80/443
at Caddy.

Caddy has `admin off`, so its config reload path is validate then
`docker restart caddy`. See `web/README.md`.

## Units in this directory

`roostr-web.service`, `roostr-dashboard.service` and `roostrd.service` are the
user units. They assume a checkout at `%h/workspace/roostr` and secrets at
`%h/.roostr/`; the dashboard reads `%h/.roostr/dashboard.env` when present and
must contain `ROOSTR_PUBLIC_ORIGIN=https://<public-host>` for browser writes.
Install with `cp deploy/*.service ~/.config/systemd/user/` and
`systemctl --user daemon-reload`.

The backup unit calls `%h/.roostr/bin/backup-failed` when present and
executable, with `backup-failed` as its argument. That is the page hook; the
run still exits non-zero. `loginctl enable-linger $USER` keeps the user timer
alive without a login session.

## State backup

`roostr-state-backup.service` and `roostr-state-backup.timer` snapshot the
ledger, approvals, registry and task history under `%h/.roostr/` once a night.
`scripts/backup-state.sh` writes a dated directory under
`%h/.roostr/state-backups`, keeps the last 14, and skips credential files
(`tokens.json`, `share.json` and `config.json`). The service and timer are not
installed or enabled here. To turn them on:

```bash
cp deploy/roostr-state-backup.service deploy/roostr-state-backup.timer ~/.config/systemd/user/
systemctl --user daemon-reload
systemctl --user enable --now roostr-state-backup.timer
```

To restore one snapshot into an empty state directory:

```bash
scripts/backup-state.sh --restore ~/.roostr/state-backups/state-20261207T034000Z
```

The service reads `%h/.roostr/state-backup.env` when present, so
`ROOSTR_STATE_BACKUP_DIR` and `ROOSTR_STATE_BACKUP_KEEP` can override the root
and the keep count without editing the unit.
