#!/usr/bin/env bash
# Restore a dump written by backup-web.sh into the hosted database.
#
#   restore-web.sh <file> [--yes]
#
# The archive is listed first and its object counts are printed, so an empty or
# truncated file stops before anything is dropped. Without --yes a terminal gets
# one confirmation prompt; a non-interactive shell must pass --yes.
#
# The same environment file as the timer is read, in case the dump is encrypted
# or a non-default database name was used.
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
HEALTH_URL="${ROOSTR_WEB_HEALTH_URL:-http://127.0.0.1:8970/api/healthz}"

usage() {
  echo "usage: restore-web.sh <file> [--yes]"
  echo
  echo "  --yes  skip the interactive confirmation"
}

FILE=""
ASSUME_YES=0
for arg in "$@"; do
  case "$arg" in
    --yes|-y) ASSUME_YES=1 ;;
    -h|--help) usage; exit 0 ;;
    -*) usage >&2; exit 2 ;;
    *)
      [ -z "$FILE" ] || { echo "error: only one file argument" >&2; usage >&2; exit 2; }
      FILE="$arg"
      ;;
  esac
done

[ -n "$FILE" ] || { usage >&2; exit 2; }
[ -f "$FILE" ] || { echo "error: no such file: $FILE" >&2; exit 1; }
[ -r "$FILE" ] || { echo "error: unreadable file: $FILE" >&2; exit 1; }

command -v docker > /dev/null 2>&1 || { echo "error: docker is not on PATH" >&2; exit 1; }


ARCHIVE="$FILE"
DECRYPTED=""
TMP_LIST=""
cleanup() {
  [ -n "$DECRYPTED" ] && rm -f "$DECRYPTED"
  [ -n "$TMP_LIST" ] && rm -f "$TMP_LIST"
  return 0
}
trap cleanup EXIT

case "$FILE" in
  *.age)
    command -v age > /dev/null 2>&1 || { echo "error: encrypted file but age is not on PATH" >&2; exit 1; }
    DECRYPTED="$(mktemp "${TMPDIR:-/tmp}/roostr-restore-XXXXXX.dump")"
    chmod 600 "$DECRYPTED"
    echo "decrypting $FILE"
    age --decrypt --output "$DECRYPTED" "$FILE" \
      || { echo "error: age decryption failed (wrong or missing identity?)" >&2; exit 1; }
    ARCHIVE="$DECRYPTED"
    ;;
esac

TMP_LIST="$(mktemp "${TMPDIR:-/tmp}/roostr-restore-list-XXXXXX")"
chmod 600 "$TMP_LIST"
[ -s "$ARCHIVE" ] || { echo "error: the archive is damaged" >&2; exit 1; }
echo "listing $FILE"
docker exec -i "$CONTAINER" pg_restore --list < "$ARCHIVE" > "$TMP_LIST" \
  || { echo "error: pg_restore --list failed, the archive is damaged" >&2; exit 1; }
[ -s "$TMP_LIST" ] || { echo "error: the archive lists nothing, refusing to restore" >&2; exit 1; }

TABLES="$(grep -c 'TABLE DATA ' "$TMP_LIST" || true)"
INDEXES="$(grep -cE ' [0-9]+ (INDEX|CONSTRAINT) ' "$TMP_LIST" || true)"
echo "objects: $TABLES table data, $INDEXES index/constraint"

if [ "$ASSUME_YES" -ne 1 ]; then
  if [ -t 0 ]; then
    printf 'Restore %s into %s on %s? [y/N] ' "$FILE" "$DB" "$CONTAINER"
    read -r ANSWER
    case "$ANSWER" in
      y|Y|yes|YES) ;;
      *) echo "aborted"; exit 1 ;;
    esac
  else
    echo "error: not a terminal, re-run with --yes to restore" >&2
    exit 1
  fi
fi

STATUS=0
echo "restoring into $DB (clean, if-exists, no-owner)"
docker exec -i "$CONTAINER" pg_restore \
  --clean --if-exists --no-owner --username="$DB_USER" --dbname="$DB" < "$ARCHIVE" \
  || { echo "warning: pg_restore reported errors, review its output above" >&2; STATUS=1; }

SCHEMA_SQL="select case
  when exists (select 1 from information_schema.tables where table_schema = 'public' and table_name = 'contribution_skills') then 7
  when exists (select 1 from information_schema.columns where table_schema = 'public' and table_name = 'model_folds' and column_name = 'cost_passes') then 6
  when exists (select 1 from information_schema.columns where table_schema = 'public' and table_name = 'public_contributions' and column_name = 'kind') then 5
  when exists (select 1 from information_schema.columns where table_schema = 'public' and table_name = 'contributions' and column_name = 'task_label') then 4
  when exists (select 1 from information_schema.tables where table_schema = 'public' and table_name = 'model_folds') then 3
  when exists (select 1 from information_schema.tables where table_schema = 'public' and table_name = 'sessions') then 2
  when exists (select 1 from information_schema.tables where table_schema = 'public' and table_name = 'contributions') then 1
  else 0 end"

# The dump is restored with --no-owner, so every object comes back owned by the
# dumping role. Re-grant the app role or the service 500s on its first query.
regrant() {
  docker exec -i "$CONTAINER" psql -U "$DB_USER" -d "$DB" -v ON_ERROR_STOP=1 > /dev/null <<'SQL'
grant usage on schema public to roostr_web_app;
grant select, insert, update, delete on all tables in schema public to roostr_web_app;
grant usage, select on all sequences in schema public to roostr_web_app;
grant execute on all functions in schema public to roostr_web_app;
alter default privileges for role infisical in schema public grant select, insert, update, delete on tables to roostr_web_app;
alter default privileges for role infisical in schema public grant usage, select on sequences to roostr_web_app;
SQL
}
regrant || { echo "warning: regranting roostr_web_app failed" >&2; STATUS=1; }

VERSION="$(docker exec "$CONTAINER" psql -tA --username="$DB_USER" --dbname="$DB" -c "$SCHEMA_SQL" 2>/dev/null | tr -d '[:space:]')"
echo "schema version: ${VERSION:-unknown}"

if command -v curl > /dev/null 2>&1; then
  HEALTH="$(curl -sS --max-time 5 -o /dev/null -w '%{http_code}' "$HEALTH_URL" 2>/dev/null || true)"
  echo "healthz: ${HEALTH:-unreachable} $HEALTH_URL"
else
  echo "healthz: skipped, curl is not on PATH"
fi

echo "restore done"
exit "$STATUS"
