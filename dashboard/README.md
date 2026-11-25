# Roostr Control Dashboard

Authenticated Passkey (WebAuthn) gate and Herdr pane control UI served under `/agents`.

## Deployment layout (OVH)

The dashboard runs from a deploy directory outside the repo:

- `rsync -a --delete --exclude node_modules --exclude .git dashboard/ <deploy dir>/`
- `systemctl --user restart roostr-dashboard.service`
- The approval and registry bridges require the repo core, so the deploy parent needs a `src` symlink to the repo `src` (otherwise `src/approvals-bridge.js` fails with `Cannot find module '../../src/approvals'`).
- `roostrd.service` must be active; the dashboard proxies approvals to it.

## Requirements

- Node.js 20 or newer (CommonJS, no build step)
- Single runtime dependency: `@simplewebauthn/server`
- Runs as the `ubuntu` user on OVH so `herdr` can reach the active Herdr server socket

## Configuration

Environment variables (all optional; defaults match OVH deployment):

- `PORT`: listen port (default `8960`, bound to `127.0.0.1`)
- `RP_ID`: WebAuthn Relying Party ID (default `ROOSTR_PRIMARY_HOST`, which defaults to `ovh`)
- `ORIGIN`: expected WebAuthn and CORS/CSRF origin (default `https://` plus `ROOSTR_PRIMARY_HOST`)
- `ROOSTR_PRIMARY_HOST`: short primary host label used for the WebAuthn defaults (default `ovh`)
- `STATIC_DIR`: existing static `/agents` directory to serve after auth (default `$ROOSTR_MUSE_DIR/agents`)
- `ROOSTR_MUSE_DIR`: directory holding the published `/agents` static files (default `$HOME/.roostr`)
- `ROOSTR_STATE_DIR`: Roostr state directory (default `$HOME/.roostr`)
- `ALLOW_ADD_CREDENTIAL`: set to `1` to allow enrolling an additional passkey with a valid enroll token
- `ROOSTR_DASHBOARD_CONFIG_DIR`: override config/state directory (default `$HOME/.config/roostr-dashboard`)
- `HERDR_BIN_PATH`: override `herdr` binary path (default `herdr`)

State files under `$HOME/.config/roostr-dashboard/` (created with mode `0600` on first start):

- `session-secret`: 32 random bytes used for HMAC-SHA256 session cookies
- `enroll-token`: 32 random bytes required for `/agents/auth/setup?token=...` (rotated after each registration)
- `credentials.json`: enrolled WebAuthn public keys and sign counters
- `audit.jsonl`: append-only JSONL log of control and auth events

## Installation and startup

```bash
cd dashboard
npm install --omit=dev
npm start
```

On first start (when `credentials.json` has no entries), read the enrollment token from `$HOME/.config/roostr-dashboard/enroll-token` and open:

```text
https://ovh.tail5f1fde.ts.net/agents/auth/setup?token=<TOKEN>
```

## Tailscale Serve setup and rollback

Inspect the current Tailscale Serve configuration first:

```bash
tailscale serve status
```

Map `/agents` to the local dashboard service (keeping the `/agents` path prefix):

```bash
tailscale serve --bg --set-path=/agents http://127.0.0.1:8960/agents
```

Rollback command to restore serving the static `/agents` directory directly:

```bash
tailscale serve --bg --set-path=/agents "$STATIC_DIR"
```

## Routes & Worker Discovery

All `/agents/api/*` control and names routes require an authenticated passkey session.

- `/agents/names.html`: Names manager UI for inspecting and overriding worker/orchestrator display names.
- `GET /agents/api/names`: Return current name mappings, overrides, and orchestrator name.
- `POST /agents/api/names/override`: Set a custom display name override for a worker slug.
- `POST /agents/api/names/orchestrator`: Set the orchestrator display name.
- `POST /agents/api/names/revert`: Revert a name override back to its default.
- `POST /agents/api/pane/:id/rename`: Rename a Herdr pane title.
- `POST /agents/api/pane/:id/start`: Start an agent inside a Herdr pane.
- **Dynamic host discovery**: Reads `workers/workers.*.json` files under `STATIC_DIR`, mapping hostnames to short labels (`vps-43beb0ce` -> `ovh`, `muse` -> `muse`).

## Tests

```bash
cd dashboard
npm test
```
