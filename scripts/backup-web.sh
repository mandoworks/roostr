#!/usr/bin/env bash
# Nightly custom-format dump of the hosted database, permissioned, optionally
# encrypted, verified, pruned and optionally copied offsite.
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
set -euo pipefail

ENV_FILE="${ROOSTR_WEB_BACKUP_ENV:-/etc/roostr/web-backup.env}"
if [ -r "$ENV_FILE" ]; then
  set -a
  # shellcheck disable=SC1090
  . "$ENV_FILE"
  set +a
fi

CONTAINER="${ROOSTR_WEB_DB_CONTAINER:-infisical-postgres-1}"
DB="${ROOSTR_WEB_DB:-roostr_web}"
DB_USER="${ROOSTR_WEB_DB_USER:-infisical}"
BACKUP_DIR="${ROOSTR_WEB_BACKUP_DIR:-$HOME/.roostr/web-backups}"
KEEP_DAYS="${ROOSTR_WEB_BACKUP_KEEP_DAYS:-14}"
AGE_KEY="${ROOSTR_WEB_BACKUP_AGE:-}"
REMOTE="${ROOSTR_WEB_BACKUP_REMOTE:-}"

log() { printf '%s backup-web: %s\n' "$(date -u +%Y-%m-%dT%H:%M:%SZ)" "$*" >&2; }
die() { log "error: $*"; exit 1; }

command -v docker > /dev/null 2>&1 || die "docker is not on PATH"
command -v docker > /dev/null 2>&1 || die "docker is not on PATH"
if [ -n "$AGE_KEY" ]; then
  command -v age > /dev/null 2>&1 || die "ROOSTR_WEB_BACKUP_AGE is set but age is not on PATH"
fi

mkdir -p "$BACKUP_DIR"
chmod 700 "$BACKUP_DIR"

STAMP="$(date -u +%Y%m%dT%H%M%SZ)"
TMP=""
cleanup() {
  [ -n "$TMP" ] && rm -f "$TMP"
  return 0
}
trap cleanup EXIT

TMP="$(mktemp "$BACKUP_DIR/.$DB-$STAMP-XXXXXX.dump")"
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
  FINAL="$BACKUP_DIR/$DB-$STAMP.dump.age"
  log "encrypting to $FINAL with age"
  age --encrypt --recipient "$AGE_KEY" --output "$FINAL" "$TMP" \
    || die "age encryption failed, previous dumps are untouched"
  chmod 600 "$FINAL"
  rm -f "$TMP"
  TMP=""
else
  FINAL="$BACKUP_DIR/$DB-$STAMP.dump"
  log "ROOSTR_WEB_BACKUP_AGE is unset, writing an unencrypted dump"
  mv "$TMP" "$FINAL"
  TMP=""
  chmod 600 "$FINAL"
fi

log "pruning dumps older than $KEEP_DAYS days"
find "$BACKUP_DIR" -maxdepth 1 -type f \
  \( -name "$DB-*.dump" -o -name "$DB-*.dump.age" \) \
  -mtime +"$KEEP_DAYS" -print -delete 2>/dev/null | sed 's/^/pruned /' >&2 || true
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
