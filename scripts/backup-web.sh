#!/usr/bin/env bash
# Custom-format dump of the hosted database, permissioned, optionally
# encrypted, verified, pruned and optionally copied offsite.
#
# The timer runs it with the default reason "scheduled". Spawn events run it
# with their own reason, for example "--reason orchestrator", and are debounced
# so a spawn storm does not hammer pg_dump.
#
# Everything is driven by the environment file the systemd unit loads, so the
# same settings reach the restore command:
#
#   ROOSTR_WEB_BACKUP_DIR        backup directory (default ~/.roostr/web-backups)
#   ROOSTR_WEB_BACKUP_KEEP_DAYS  retention in days (default 14)
#   ROOSTR_WEB_BACKUP_AGE        age recipient public key; unset means plain
#   ROOSTR_WEB_BACKUP_REMOTE     user@host:dir, copied with scp; unset means local
#   ROOSTR_WEB_DB_CONTAINER      container running Postgres
#   ROOSTR_WEB_DB                database name (default roostr_web)
#   ROOSTR_WEB_DB_USER           role used for dump and restore
#
# A dump is written to a hidden temporary name and only moved into place after
# it lists. A failed dump or a failed list check leaves the previous dumps
# untouched. Retention runs last, and only after a good dump.
#
# Usage: backup-web.sh [--reason <tag>] [--force]
#   --reason <tag>  event tag in the filename (default scheduled)
#   --force         ignore the ten minute event debounce
set -euo pipefail

ENV_FILE="${ROOSTR_WEB_BACKUP_ENV:-/etc/roostr/web-backup.env}"
if [ -r "$ENV_FILE" ]; then
  set -a
  # shellcheck disable=SC1090
  . "$ENV_FILE"
  set +a
fi

REASON="scheduled"
FORCE=0
while [ "$#" -gt 0 ]; do
  case "$1" in
    --reason)
      [ "$#" -ge 2 ] || { echo "error: --reason needs a tag" >&2; exit 2; }
      REASON="$2"
      shift 2
      ;;
    --reason=*) REASON="${1#*=}"; shift ;;
    --force|-f) FORCE=1; shift ;;
    -h|--help) echo "usage: backup-web.sh [--reason <tag>] [--force]"; exit 0 ;;
    *) echo "error: unknown argument $1" >&2; exit 2 ;;
  esac
done

# A reason is a filename fragment, so keep it to a portable slug.
REASON="$(printf '%s' "$REASON" | tr '[:upper:]' '[:lower:]' | sed 's/[^a-z0-9_-]/-/g; s/^-*//; s/-*$//')"
[ -n "$REASON" ] || REASON="scheduled"

CONTAINER="${ROOSTR_WEB_DB_CONTAINER:-infisical-postgres-1}"
DB="${ROOSTR_WEB_DB:-roostr_web}"
DB_USER="${ROOSTR_WEB_DB_USER:-infisical}"
BACKUP_DIR="${ROOSTR_WEB_BACKUP_DIR:-$HOME/.roostr/web-backups}"
KEEP_DAYS="${ROOSTR_WEB_BACKUP_KEEP_DAYS:-14}"
AGE_KEY="${ROOSTR_WEB_BACKUP_AGE:-}"
REMOTE="${ROOSTR_WEB_BACKUP_REMOTE:-}"
MARKER="$BACKUP_DIR/.last-event"
SUCCESS_MARKER="$BACKUP_DIR/.last-success"
ALERT_HOOK="${ROOSTR_WEB_BACKUP_ON_FAILURE:-}"
DEBOUNCE_MIN=10

log() { printf '%s backup-web: %s\n' "$(date -u +%Y-%m-%dT%H:%M:%SZ)" "$*" >&2; }
# An operator can point this at an executable that pages on failure.
alert() {
  [ -n "$ALERT_HOOK" ] && [ -x "$ALERT_HOOK" ] || return 0
  "$ALERT_HOOK" "$1" || true
}
die() { log "error: $*"; alert backup-failed; exit 1; }

log "reason=$REASON"

# A checkout on a Mac or without the hosted database has no container to dump.
# That is not an error, it is simply nothing to do.
command -v docker > /dev/null 2>&1 || { log "docker is not on PATH, skipping"; exit 0; }
docker container inspect "$CONTAINER" > /dev/null 2>&1 \
  || { log "container $CONTAINER is absent, skipping"; exit 0; }

if [ -n "$AGE_KEY" ]; then
  command -v age > /dev/null 2>&1 || die "ROOSTR_WEB_BACKUP_AGE is set but age is not on PATH"
fi

mkdir -p "$BACKUP_DIR"
chmod 700 "$BACKUP_DIR"

# Events are debounced: one dump per ten minutes however many orchestrators are
# created. The scheduled run always dumps. A marker older than the window, or
# --force, runs it too.
if [ "$REASON" != "scheduled" ] && [ "$FORCE" -ne 1 ] && [ -f "$MARKER" ] \
  && [ -n "$(find "$MARKER" -mmin -"$DEBOUNCE_MIN" 2>/dev/null)" ]; then
  log "skipped, an event backup ran less than ${DEBOUNCE_MIN}m ago"
  exit 0
fi

STAMP="$(date -u +%Y%m%dT%H%M%SZ)"
TMP=""
cleanup() {
  [ -n "$TMP" ] && rm -f "$TMP"
  return 0
}
trap cleanup EXIT

TMP="$(mktemp "$BACKUP_DIR/.$DB-$STAMP-$REASON-XXXXXX.dump")"
chmod 600 "$TMP"

log "dumping $DB from $CONTAINER to a temporary file"
if ! docker exec "$CONTAINER" pg_dump \
  --format=custom --no-owner --username="$DB_USER" --dbname="$DB" > "$TMP"; then
  die "pg_dump failed, previous dumps are untouched"
fi
[ -s "$TMP" ] || die "pg_dump produced an empty file, previous dumps are untouched"

log "verifying the archive listing"
LISTING="$(docker exec -i "$CONTAINER" pg_restore --list < "$TMP" 2>&1)" || die "pg_restore --list failed on the new dump, previous dumps are untouched"
[ -n "$LISTING" ] || die "pg_restore --list returned nothing, previous dumps are untouched"

if [ -n "$AGE_KEY" ]; then
  FINAL="$BACKUP_DIR/$DB-$STAMP-$REASON.dump.age"
  log "encrypting to $FINAL with age"
  age --encrypt --recipient "$AGE_KEY" --output "$FINAL" "$TMP" \
    || die "age encryption failed, previous dumps are untouched"
  chmod 600 "$FINAL"
  rm -f "$TMP"
  TMP=""
else
  FINAL="$BACKUP_DIR/$DB-$STAMP-$REASON.dump"
  log "ROOSTR_WEB_BACKUP_AGE is unset, writing an unencrypted dump"
  mv "$TMP" "$FINAL"
  TMP=""
  chmod 600 "$FINAL"
fi

# The marker records the last good dump, of any reason, and drives the debounce.
printf '%s\n' "$(date -u +%Y-%m-%dT%H:%M:%SZ)" > "$MARKER"
chmod 600 "$MARKER"
printf '%s\n' "$(date -u +%Y-%m-%dT%H:%M:%SZ)" > "$SUCCESS_MARKER"
chmod 600 "$SUCCESS_MARKER"

log "pruning dumps older than $KEEP_DAYS days"
# The newest event dump is the one a restore after an incident is most likely to
# want, so retention keeps it even when it is past the window.
NEWEST_EVENT=""
for candidate in "$BACKUP_DIR/$DB-"*.dump "$BACKUP_DIR/$DB-"*.dump.age; do
  [ -e "$candidate" ] || continue
  base="$(basename "$candidate")"
  core="${base#"$DB"-}"
  core="${core%.age}"
  core="${core%.dump}"
  # Legacy untagged dumps are not an event; scheduled ones are not either.
  case "$core" in
    *-*) [ "${core#*-}" = "scheduled" ] && continue ;;
    *) continue ;;
  esac
  if [ -z "$NEWEST_EVENT" ] || [ "$base" \> "$(basename "$NEWEST_EVENT")" ]; then
    NEWEST_EVENT="$candidate"
  fi
done
find "$BACKUP_DIR" -maxdepth 1 -type f \
  \( -name "$DB-*.dump" -o -name "$DB-*.dump.age" \) \
  -mtime +"$KEEP_DAYS" ! -path "$NEWEST_EVENT" -print -delete 2>/dev/null \
  | sed 's/^/pruned /' >&2 || true
# A killed run can leave a hidden temporary dump behind. Anything that old is
# not being written anymore.
find "$BACKUP_DIR" -maxdepth 1 -type f -name ".$DB-*.dump" -mtime +1 -delete 2>/dev/null || true

if [ -n "$REMOTE" ]; then
  log "copying $FINAL to $REMOTE"
  command -v scp > /dev/null 2>&1 || die "ROOSTR_WEB_BACKUP_REMOTE is set but scp is not on PATH"
  scp -q "$FINAL" "$REMOTE"/ || die "offsite copy to $REMOTE failed"
  log "offsite copy done"
fi

log "ok $FINAL"
printf '%s\n' "$FINAL"
