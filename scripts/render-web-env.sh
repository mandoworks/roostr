#!/usr/bin/env bash
# Render the roostr-web runtime env file from Infisical via `secra`.
#
# Nothing here holds a secret: every value is fetched at render time, written to
# a 0600 file, and never echoed. The service reads the file through
# EnvironmentFile.
#
# usage: render-web-env.sh [--force] [target]
#   target   defaults to ~/.roostr/web.env
#   --force  overwrite a target that is newer than its last render
set -euo pipefail

PROJECT="${ROOSTR_SECRA_PROJECT:-roostr}"
ENVF="${ROOSTR_SECRA_ENV:-prod}"
DEFAULT_TARGET="$HOME/.roostr/web.env"

FORCE=0
TARGET=""
for arg in "$@"; do
  case "$arg" in
    --force) FORCE=1 ;;
    -h|--help)
      echo "usage: render-web-env.sh [--force] [target]"
      echo "  default target: ~/.roostr/web.env"
      exit 0
      ;;
    -*)
      echo "Error: unknown option $arg" >&2
      exit 2
      ;;
    *)
      if [ -n "$TARGET" ]; then
        echo "Error: only one target path is accepted" >&2
        exit 2
      fi
      TARGET="$arg"
      ;;
  esac
done

TARGET="${TARGET:-$DEFAULT_TARGET}"
TARGET="${TARGET/#\~/$HOME}"
MARKER="$TARGET.from-secra"

if ! command -v secra > /dev/null 2>&1; then
  echo "Error: secra is not on PATH (see the secrets-management skill)." >&2
  exit 1
fi

# Required keys. Optional keys are rendered when secra has them.
REQUIRED=(ROOSTR_WEB_DB_URL ROOSTR_WEB_SESSION_SECRET ROOSTR_WEB_PUBLIC_HOST BREVO_API_KEY)
OPTIONAL=(ROOSTR_WEB_HOST ROOSTR_WEB_PORT ROOSTR_WEB_RP_ID ROOSTR_OPERATOR_MAILBOX)
ORDER=(
  ROOSTR_WEB_HOST
  ROOSTR_WEB_PORT
  ROOSTR_WEB_DB_URL
  ROOSTR_WEB_SESSION_SECRET
  ROOSTR_WEB_RP_ID
  ROOSTR_WEB_PUBLIC_HOST
  BREVO_API_KEY
  ROOSTR_OPERATOR_MAILBOX
)

# Refuse to clobber a file that changed after the last successful render. A
# target with no marker is only protected while it is at least as new as this
# run; an older hand-written file is exactly what this script is meant to
# replace.
START=$(date +%s)
# Portable mtime in epoch seconds: GNU stat first, BSD stat (macOS) as fallback.
mtime() {
  stat -c %Y "$1" 2>/dev/null || stat -f %m "$1"
}
NEWER=0
if [ -e "$TARGET" ]; then
  if [ -e "$MARKER" ]; then
    if [ "$(mtime "$TARGET")" -gt "$(mtime "$MARKER")" ]; then NEWER=1; fi
  elif [ "$(mtime "$TARGET")" -ge "$START" ]; then
    NEWER=1
  fi
fi
if [ "$NEWER" -eq 1 ] && [ "$FORCE" -ne 1 ]; then
  echo "Error: $TARGET is newer than its last render from secra; pass --force to overwrite." >&2
  exit 1
fi

mkdir -p "$(dirname "$TARGET")"

# Fetch first, so a secra failure leaves the existing file untouched.
# Fetched values as "KEY=value" pairs in an indexed array: associative
# arrays need bash 4, and this script also runs under the bash 3.2 macOS
# ships. Keys come from the fixed ORDER list and never contain '='.
VALUES=()
value_for() {
  local pair
  if [ "${#VALUES[@]}" -eq 0 ]; then return 0; fi
  for pair in "${VALUES[@]}"; do
    case "$pair" in
      "$1="*) printf '%s' "${pair#*=}"; return 0 ;;
    esac
  done
}
MISSING=()
for key in "${ORDER[@]}"; do
  if value="$(secra get "$key" --project "$PROJECT" --env "$ENVF" 2>/dev/null)" && [ -n "$value" ]; then
    VALUES+=("$key=$value")
  fi
done
for key in "${REQUIRED[@]}"; do
  [ -n "$(value_for "$key")" ] || MISSING+=("$key")
done
if [ "${#MISSING[@]}" -gt 0 ]; then
  echo "Error: secra has no value in $PROJECT/$ENVF for: ${MISSING[*]}" >&2
  exit 1
fi

TMP="$TARGET.tmp.$$"
trap 'rm -f "$TMP"' EXIT INT TERM
umask 077
(
  printf '# rendered from secra project %s env %s on %s\n' \
    "$PROJECT" "$ENVF" "$(date -u +%Y-%m-%dT%H:%M:%SZ)"
  printf '# regenerate with scripts/render-web-env.sh --force\n'
  for key in "${ORDER[@]}"; do
    if [ -n "$(value_for "$key")" ]; then printf '%s=%s\n' "$key" "$(value_for "$key")"; fi
  done
) > "$TMP"
chmod 600 "$TMP"
mv -f "$TMP" "$TARGET"
trap - EXIT INT TERM
touch "$MARKER"

echo "Wrote $TARGET (mode 600) from secra $PROJECT/$ENVF"
for key in "${ORDER[@]}"; do
  if [ -n "$(value_for "$key")" ]; then echo "  $key"; fi
done
