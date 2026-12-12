#!/bin/sh
# CipherChat database backup script.
#
#   deploy/backup.sh                 # create a backup, rotate old ones
#   deploy/backup.sh --s3            # also upload to S3 (requires AWS creds)
#   deploy/backup.sh restore <file>  # restore a backup over the live database
#
# The backup is a consistent snapshot, not a file copy. SQLite writes
# through a write-ahead log, and copying the database file while the
# server is writing can capture a torn state. The snapshot is made by
# SQLite itself (VACUUM INTO), inside a container that can see the
# database, so the server can keep serving while it happens.
#
# Where the database is, in order:
#   1. the compose stack. In a compose deployment the database lives in
#      the db-data volume, which only the containers can see, so the
#      backup runs through the web image. (A plain copy of
#      deploy/db/custom.db used to be the whole of this script, and
#      there is no such file in a compose deployment.)
#   2. a file on this machine (DATABASE_URL), for a deployment outside
#      compose.
#
# Backups are written to deploy/backups/ with a timestamp:
#   cipherchat-20260101-120000.db
#   cipherchat-20260101-120000.db.sha256   (checksum file)
#
# Rotation: keeps the last KEEP_COUNT backups (default 14), deletes older.
#
# Environment:
#   COMPOSE             the compose command (default: docker compose). Set
#                       it to add --env-file / -p if the stack was started
#                       with them.
#   DATABASE_URL        SQLite database file on this machine (default:
#                       deploy/db/custom.db)
#   CONTAINER_DB        the database path inside the web container
#                       (default: /app/db/custom.db)
#   BACKUP_DIR          Backup directory (default: deploy/backups)
#   KEEP_COUNT          Number of backups to keep (default: 14)
#   AWS_ACCESS_KEY_ID   S3 upload (optional)
#   AWS_SECRET_ACCESS_KEY   S3 upload (optional)
#   AWS_DEFAULT_REGION  S3 region (optional)
#   S3_BUCKET           S3 bucket name (optional)
#   S3_PREFIX           S3 key prefix (optional, default: cipherchat-backups/)

set -eu

DEPLOY_DIR=$(CDPATH= cd -- "$(dirname -- "$0")" && pwd)
cd "$DEPLOY_DIR"

COMPOSE="${COMPOSE:-docker compose}"
DATABASE_URL="${DATABASE_URL:-file:./db/custom.db}"
DB_FILE="${DATABASE_URL#file:}"
CONTAINER_DB="${CONTAINER_DB:-/app/db/custom.db}"
BACKUP_DIR="${BACKUP_DIR:-./backups}"
KEEP_COUNT="${KEEP_COUNT:-14}"
MODE="${1:-backup}"
MODE_S3=0

die() { echo "backup.sh: $1" >&2; exit 1; }

timestamp() { date +%Y%m%d-%H%M%S; }

ensure_dir() {
  mkdir -p "$BACKUP_DIR"
}

sha256_file() {
  if command -v sha256sum >/dev/null 2>&1; then
    sha256sum "$1" | awk '{print $1}'
  elif command -v shasum >/dev/null 2>&1; then
    shasum -a 256 "$1" | awk '{print $1}'
  else
    die "no sha256 tool found"
  fi
}

upload_s3() {
  local file="$1"
  local key="$2"
  [ -n "${S3_BUCKET:-}" ] || die "S3_BUCKET not set"
  [ -n "${AWS_ACCESS_KEY_ID:-}" ] || die "AWS_ACCESS_KEY_ID not set"
  [ -n "${AWS_SECRET_ACCESS_KEY:-}" ] || die "AWS_SECRET_ACCESS_KEY not set"
  if command -v aws >/dev/null 2>&1; then
    aws s3 cp "$file" "s3://${S3_BUCKET}/${S3_PREFIX:-cipherchat-backups/}${key}"
  else
    die "aws cli not found; cannot upload to S3"
  fi
}

rotate() {
  # List backups sorted by name (timestamp = sortable), delete oldest.
  local count
  count=$(ls -1 "$BACKUP_DIR"/cipherchat-*.db 2>/dev/null | wc -l)
  while [ "$count" -gt "$KEEP_COUNT" ]; do
    local oldest
    oldest=$(ls -1t "$BACKUP_DIR"/cipherchat-*.db | tail -1)
    rm -f "$oldest" "${oldest}.sha256"
    count=$((count - 1))
  done
}

# ---- the stack -----------------------------------------------------------------

# The running web container's id, or nothing.
web_container() {
  $COMPOSE ps --status running -q web 2>/dev/null | head -1
}

# The script the web image runs to produce a snapshot on stdout. It is
# the image's own Node that reads the database (node:sqlite is part of
# Node 22.13 and later), so nothing has to be installed on this machine.
snapshot_script() {
  cat <<'JS'
const { readFileSync, rmSync } = require("node:fs");
const { DatabaseSync } = require("node:sqlite");
const source = process.argv[2];
const staging = "/tmp/cipherchat-backup.db";
rmSync(staging, { force: true });
const db = new DatabaseSync(source, { readOnly: true });
try {
  // VACUUM INTO is SQLite's own copy: a complete database as of this
  // moment, taken while other connections keep writing to the original.
  db.exec(`VACUUM INTO '${staging}'`);
} finally {
  db.close();
}
process.stdout.write(readFileSync(staging));
rmSync(staging, { force: true });
JS
}

# A one-off container from the web image: it sees the db-data volume
# whether or not the server is running. -T, because a pseudo-terminal
# would rewrite the bytes on their way out. The one warning is
# switched off because node:sqlite announces itself as experimental on
# every run, and a backup that says "experimental" every night teaches
# people to read past what it says.
snapshot_from_stack() {
  snapshot_script | $COMPOSE run --rm -T --no-deps --entrypoint node web \
    --disable-warning=ExperimentalWarning - "$CONTAINER_DB"
}

is_sqlite() {
  # Every SQLite database file opens with these fifteen bytes.
  head -c 15 "$1" 2>/dev/null | grep -q "^SQLite format 3"
}

# ---- commands ------------------------------------------------------------------

cmd_backup() {
  ensure_dir
  local ts; ts="$(timestamp)"
  local backup="$BACKUP_DIR/cipherchat-${ts}.db"
  local tmp="$backup.part"

  if [ -f "$DB_FILE" ]; then
    # A deployment outside compose: the file is on this machine.
    echo "backup.sh: backing up $DB_FILE"
    if command -v sqlite3 >/dev/null 2>&1; then
      sqlite3 "$DB_FILE" ".backup '$tmp'" || die "sqlite3 could not back up $DB_FILE"
    else
      if [ -s "$DB_FILE-wal" ]; then
        echo "backup.sh: WARNING: $DB_FILE has a write-ahead log and sqlite3 is not installed;" >&2
        echo "backup.sh:          the copy may be missing recent writes. Install sqlite3." >&2
      fi
      cp "$DB_FILE" "$tmp"
    fi
  else
    echo "backup.sh: snapshotting the database through the web image"
    snapshot_from_stack > "$tmp" || { rm -f "$tmp"; die "could not reach the database. Is the stack deployed from this directory? (see docker compose ps)"; }
  fi

  is_sqlite "$tmp" || { rm -f "$tmp"; die "what was copied is not a SQLite database"; }
  mv "$tmp" "$backup"

  local hash; hash="$(sha256_file "$backup")"
  echo "$hash  cipherchat-${ts}.db" > "$BACKUP_DIR/cipherchat-${ts}.db.sha256"
  echo "backup.sh: backup written to $backup (sha256: $hash)"
  rotate
  if [ "$MODE_S3" = 1 ]; then
    upload_s3 "$backup" "cipherchat-${ts}.db"
    upload_s3 "$BACKUP_DIR/cipherchat-${ts}.db.sha256" "cipherchat-${ts}.db.sha256"
    echo "backup.sh: uploaded to S3"
  fi
}

cmd_restore() {
  # ${2:-}, not $2: under `set -u` a bare missing argument is an
  # "unbound variable" error where the usage line belongs.
  local backup_file="${2:-}"
  [ -n "$backup_file" ] || die "usage: backup.sh restore <file>"
  [ -f "$backup_file" ] || die "backup file not found: $backup_file"
  # A restore over an open database is a corrupt database: the server
  # holds the old pages in memory and writes them back over the restore.
  [ -z "$(web_container)" ] || die "the web server is running. Stop it first (docker compose stop web), then restore"
  # Verify checksum if a .sha256 file exists
  if [ -f "${backup_file}.sha256" ]; then
    local expected actual
    expected=$(awk '{print $1}' "${backup_file}.sha256")
    actual=$(sha256_file "$backup_file")
    [ "$expected" = "$actual" ] || die "checksum mismatch; backup may be corrupt"
  fi
  if [ -f "$DB_FILE" ]; then
    echo "backup.sh: restoring $backup_file over $DB_FILE"
    cp "$backup_file" "$DB_FILE"
    rm -f "$DB_FILE-wal" "$DB_FILE-shm"
  else
    echo "backup.sh: restoring $backup_file into the stack's database volume"
    # Into the volume, as the user the web server runs as. The old
    # write-ahead log goes with the old database: pages from one must
    # never be laid over the other.
    $COMPOSE run --rm -T --no-deps --entrypoint sh web -c \
      'cat > "$1" && rm -f "$1-wal" "$1-shm"' sh "$CONTAINER_DB" < "$backup_file" \
      || die "could not write the database. Is the stack deployed from this directory?"
  fi
  echo "backup.sh: restore complete. Start the stack again (docker compose up -d)"
}

case "$MODE" in
  backup)
    cmd_backup
    ;;
  --s3)
    MODE_S3=1
    cmd_backup
    ;;
  restore)
    cmd_restore "$@"
    ;;
  *)
    die "usage: backup.sh [backup|--s3|restore <file>]"
    ;;
esac
