#!/usr/bin/env bash
# Back up and restore the roostr state directory.
#
# The ledger, approvals, registry and task history (closed sessions) are flat
# JSON and JSONL files directly under the state directory. This script copies
# every top level state file, including the rotated JSONL archives the ledger
# keeps, into a dated snapshot. It never copies credential material:
# tokens.json, share.json and config.json (which can carry a memory token) are
# skipped by name.
#
# Usage:
#   backup-state.sh [--state-dir <dir>] [--dir <dir>] [--keep <n>]
#   backup-state.sh --restore <snapshot> [--state-dir <dir>] [--force]
#
# Environment:
#   ROOSTR_STATE_DIR          state directory (default $HOME/.roostr)
#   ROOSTR_STATE_BACKUP_DIR   backup root (default <state>/state-backups)
#   ROOSTR_STATE_BACKUP_KEEP  snapshots to keep (default 14)
#
# A backup writes into a hidden temporary directory and only moves it into
# place once the copy is done, so a killed run never leaves a half snapshot.
# Retention runs after a good snapshot and prunes only its own "state-" dirs.
set -euo pipefail

STATE_DIR="${ROOSTR_STATE_DIR:-$HOME/.roostr}"
BACKUP_DIR="${ROOSTR_STATE_BACKUP_DIR:-}"
KEEP="${ROOSTR_STATE_BACKUP_KEEP:-14}"
RESTORE_DIR=""
FORCE=0
TMP_SNAP=""

log() { printf '%s backup-state: %s\n' "$(date -u +%Y-%m-%dT%H:%M:%SZ)" "$*" >&2; }
die() { log "error: $*"; exit 1; }

cleanup() {
  if [ -n "$TMP_SNAP" ] && [ -d "$TMP_SNAP" ]; then
    rm -rf -- "$TMP_SNAP"
  fi
  return 0
}
trap cleanup EXIT

usage() {
  cat >&2 <<'EOF'
usage: backup-state.sh [--state-dir <dir>] [--dir <dir>] [--keep <n>]
       backup-state.sh --restore <snapshot> [--state-dir <dir>] [--force]
EOF
}

while [ "$#" -gt 0 ]; do
  case "$1" in
    --state-dir)
      [ "$#" -ge 2 ] || die "--state-dir needs a path"
      STATE_DIR="$2"; shift 2 ;;
    --state-dir=*) STATE_DIR="${1#*=}"; shift ;;
    --dir)
      [ "$#" -ge 2 ] || die "--dir needs a path"
      BACKUP_DIR="$2"; shift 2 ;;
    --dir=*) BACKUP_DIR="${1#*=}"; shift ;;
    --keep)
      [ "$#" -ge 2 ] || die "--keep needs a count"
      KEEP="$2"; shift 2 ;;
    --keep=*) KEEP="${1#*=}"; shift ;;
    --restore)
      [ "$#" -ge 2 ] || die "--restore needs a snapshot directory"
      RESTORE_DIR="$2"; shift 2 ;;
    --restore=*) RESTORE_DIR="${1#*=}"; shift ;;
    --force|-f) FORCE=1; shift ;;
    -h|--help) usage; exit 0 ;;
    *) usage; die "unknown argument $1" ;;
  esac
done

case "$KEEP" in
  ''|*[!0-9]*) die "--keep must be a positive integer" ;;
esac
[ "$KEEP" -ge 1 ] || die "--keep must be a positive integer"

if [ -z "$BACKUP_DIR" ]; then
  BACKUP_DIR="$STATE_DIR/state-backups"
fi

# A state file is a flat JSON or JSONL store, or a rotated JSONL archive named
# <store>.jsonl.<generation>. Temp and suffix files that follow a generation
# number are not state.
is_state_file() {
  case "$1" in
    *.json|*.jsonl) return 0 ;;
  esac
  case "$1" in
    *.jsonl.[0-9]*)
      case "${1##*.}" in
        *[!0-9]*|'') return 1 ;;
        *) return 0 ;;
      esac
      ;;
  esac
  return 1
}

# Credential material never leaves the machine, so it is skipped by name even
# when its extension looks like state.
is_secret_file() {
  case "$1" in
    tokens.json|tokens.json.*|share.json|share.json.*|config.json|config.json.*) return 0 ;;
  esac
  return 1
}

do_backup() {
  if [ ! -d "$STATE_DIR" ]; then
    log "no state directory at $STATE_DIR, nothing to back up"
    exit 0
  fi

  mkdir -p "$BACKUP_DIR"
  chmod 700 "$BACKUP_DIR" 2>/dev/null || true

  local stamp dest n tmp copied skipped
  stamp="$(date -u +%Y%m%dT%H%M%SZ)"
  dest="$BACKUP_DIR/state-$stamp"
  n=1
  while [ -e "$dest" ]; do
    n=$((n + 1))
    dest="$BACKUP_DIR/state-$stamp-$n"
  done

  tmp="$BACKUP_DIR/.state-$stamp.tmp.$$"
  mkdir -p "$tmp"
  chmod 700 "$tmp" 2>/dev/null || true
  TMP_SNAP="$tmp"

  copied=0
  skipped=0
  while IFS= read -r -d '' f; do
    base="$(basename "$f")"
    is_state_file "$base" || continue
    if is_secret_file "$base"; then
      skipped=$((skipped + 1))
      continue
    fi
    cp -p "$f" "$tmp/$base"
    chmod 600 "$tmp/$base" 2>/dev/null || true
    copied=$((copied + 1))
  done < <(find "$STATE_DIR" -mindepth 1 -maxdepth 1 -type f -print0)

  if [ "$copied" -eq 0 ]; then
    rm -rf -- "$tmp"
    TMP_SNAP=""
    log "no state files in $STATE_DIR, nothing to back up"
    exit 0
  fi

  mv -- "$tmp" "$dest"
  TMP_SNAP=""
  log "wrote $copied state file(s) to $dest"
  if [ "$skipped" -gt 0 ]; then
    log "skipped $skipped credential file(s)"
  fi

  # Keep only the newest snapshots. The find is limited to this script's own
  # "state-" directories so an unrelated directory is never pruned.
  local snaps=() count remove i target
  while IFS= read -r d; do
    [ -n "$d" ] && snaps+=("$(basename "$d")")
  done < <(find "$BACKUP_DIR" -mindepth 1 -maxdepth 1 -type d -name 'state-*' 2>/dev/null | sort)
  count=${#snaps[@]}
  if [ "$count" -gt "$KEEP" ]; then
    remove=$((count - KEEP))
    for ((i = 0; i < remove; i++)); do
      target="$BACKUP_DIR/${snaps[$i]}"
      case "$target" in
        "$BACKUP_DIR"/*)
          rm -rf -- "$target"
          log "pruned ${snaps[$i]}"
          ;;
      esac
    done
  fi

  printf '%s\n' "$dest"
}

do_restore() {
  local src="$RESTORE_DIR"
  [ -n "$src" ] || die "--restore needs a snapshot directory"
  [ -d "$src" ] || die "snapshot directory not found: $src"

  mkdir -p "$STATE_DIR"
  chmod 700 "$STATE_DIR" 2>/dev/null || true

  local base f conflicts=() copied
  while IFS= read -r -d '' f; do
    base="$(basename "$f")"
    is_state_file "$base" || continue
    if is_secret_file "$base"; then
      continue
    fi
    if [ -e "$STATE_DIR/$base" ]; then
      conflicts+=("$base")
    fi
  done < <(find "$src" -mindepth 1 -maxdepth 1 -type f -print0)

  if [ "${#conflicts[@]}" -gt 0 ] && [ "$FORCE" -ne 1 ]; then
    printf 'backup-state: refusing to overwrite existing state files: %s\n' "${conflicts[*]}" >&2
    printf 'Run again with --force to replace them.\n' >&2
    exit 1
  fi

  copied=0
  while IFS= read -r -d '' f; do
    base="$(basename "$f")"
    is_state_file "$base" || continue
    if is_secret_file "$base"; then
      continue
    fi
    cp -p "$f" "$STATE_DIR/$base"
    chmod 600 "$STATE_DIR/$base" 2>/dev/null || true
    copied=$((copied + 1))
  done < <(find "$src" -mindepth 1 -maxdepth 1 -type f -print0)

  [ "$copied" -gt 0 ] || die "snapshot $src has no state files"
  log "restored $copied state file(s) into $STATE_DIR"
  printf '%s\n' "$STATE_DIR"
}

if [ -n "$RESTORE_DIR" ]; then
  do_restore
else
  do_backup
fi
