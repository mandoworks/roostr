#!/usr/bin/env bash
set -euo pipefail

# Per-machine pull sync for roostr (and optional skills/workflows repo).
# Runs git pull --ff-only, restarts roostrd if HEAD moved, and records
# sync status to ~/.roostr/sync-status.json for the dashboard.

ROOSTR_DIR="${ROOSTR_DIR:-$(cd "$(dirname "${BASH_SOURCE[0]}")/.." && pwd)}"
STATE_DIR="${ROOSTR_STATE_DIR:-$HOME/.roostr}"
STATUS_FILE="$STATE_DIR/sync-status.json"
mkdir -p "$STATE_DIR"

now_iso() {
  date -u +"%Y-%m-%dT%H:%M:%SZ"
}

write_status() {
  local ok="$1" msg="$2" sha="$3"
  node -e '
    const fs = require("fs");
    const file = process.argv[1];
    const data = {
      at: process.argv[2],
      ok: process.argv[3] === "true",
      head: process.argv[4] || null,
      message: process.argv[5] || ""
    };
    fs.writeFileSync(file, JSON.stringify(data, null, 2) + "\n", { mode: 0o600 });
  ' "$STATUS_FILE" "$(now_iso)" "$ok" "$sha" "$msg"
}

before_sha="$(git -C "$ROOSTR_DIR" rev-parse HEAD 2>/dev/null || echo "")"
if ! out="$(git -C "$ROOSTR_DIR" pull --ff-only 2>&1)"; then
  write_status "false" "git pull failed: $out" "$before_sha"
  echo "roostr auto-pull: $out" >&2
  exit 1
fi

after_sha="$(git -C "$ROOSTR_DIR" rev-parse HEAD 2>/dev/null || echo "")"
if [ -n "$after_sha" ] && [ "$before_sha" != "$after_sha" ]; then
  # Restart roostrd if running so it picks up new code.
  if [ -x "$ROOSTR_DIR/bin/roostr" ] && "$ROOSTR_DIR/bin/roostr" daemon status >/dev/null 2>&1; then
    "$ROOSTR_DIR/bin/roostr" daemon stop >/dev/null 2>&1 || true
    "$ROOSTR_DIR/bin/roostr" daemon ensure >/dev/null 2>&1 || true
  fi
  write_status "true" "updated ${before_sha:0:7} -> ${after_sha:0:7}" "$after_sha"
else
  write_status "true" "up to date" "$after_sha"
fi
