# Database migrations: the deploy step and the rollback

CipherChat uses Prisma migrations for schema changes. The migration step
runs once per deploy, in its own container, before the web container
starts (`deploy/entrypoint-migrate.mjs`). It always backs the database
up first, so a bad migration is never the end of the story.

## What the migrate step does

1. **Backup** — a consistent snapshot of the database, written beside
   it as `custom.db.bak` (SQLite's own `VACUUM INTO`). One backup,
   overwritten on the next run.
2. **Baseline** — if the database was created with the old
   `prisma db push` flow (tables exist, no `_prisma_migrations` table),
   it marks `0_init` as already applied, so Prisma does not refuse to
   start (P3005).
3. **Catch up the history** — every later migration whose work the
   database already has is marked as applied. A `db push` run from a
   newer schema left the columns in without the history, and applying
   such a migration again fails on "duplicate column" (P3018). The check
   reads the migration files themselves, so it does not go stale when a
   migration is added.
4. **Apply** — `prisma migrate deploy`, for whatever is still pending.
   Nothing runs against a database that is already current.
5. **Hand over** — the database directory is given to the user the web
   server runs as (`node`, uid 1000). The web server does not run as
   root; the migrate container does, once, for exactly this step, when
   the volume was written by an older root-run deployment.

Steps 2 to 4 are idempotent: running the migrate step again on an
up-to-date database changes nothing.

## Upgrading from a `db push` deployment

Nothing to do by hand. Bring the new stack up; the migrate step
baselines the existing database, records the migrations whose columns
it finds, and applies the rest.

## If a migration breaks the database

The `.bak` file is your rollback point. Stop the stack, put the backup
back, start the stack again on the previous images:

```bash
docker compose down

# The backup lives in the db-data volume, at /app/db beside the database.
docker run --rm -v cipherchat_db-data:/data alpine sh -c \
  "cp /data/custom.db.bak /data/custom.db && rm -f /data/custom.db-wal /data/custom.db-shm"

docker compose up -d
```

The backup is a plain SQLite file; the volume is named `db-data` and the
database file inside it is `custom.db` (see `deploy/docker-compose.yml`).
If your project has another name, the volume is `<project>_db-data`
(`docker volume ls`).

## If a migration applies but is logically wrong

Prisma migrations are not designed to be downgraded (there is no
`down` SQL). The supported recovery is:

1. Restore the `.bak` backup as above.
2. Fix the migration SQL in `prisma/migrations/`.
3. Re-deploy: the migrate step baselines again and applies from the
   restored point.

## Never do

- Do not edit a migration file that has already been applied to a
  production database. Prisma stores a checksum of each migration and
  will refuse to run against a modified one.
- Do not delete `_prisma_migrations`. That table is the migration
  history; without it, Prisma thinks every migration is pending and
  will try to re-create tables that already exist.
- Do not run `prisma db push` against a deployed database. It leaves
  the schema without a history, which is the situation step 2 exists
  to repair.

## Creating a new migration

```bash
bunx prisma migrate dev --name describe_the_change
```

This creates a new migration folder under `prisma/migrations/` and
updates the local database. Commit the new migration folder with your
change. The deploy pipeline applies it automatically on the next
`docker compose up -d`.

## Scheduled backups

The migrate step keeps a single `.bak`, overwritten each deploy. For
timestamped, rotated backups, use `deploy/backup.sh` (it ships in the
deploy bundle too):

```bash
# A consistent snapshot while the server keeps running, rotated (keep last 14)
./backup.sh

# Also upload to S3
AWS_ACCESS_KEY_ID=... AWS_SECRET_ACCESS_KEY=... \
  S3_BUCKET=my-backups ./backup.sh --s3

# Put a backup back (the web server has to be stopped first)
docker compose stop web
./backup.sh restore ./backups/cipherchat-20260101-120000.db
docker compose up -d
```

Backups are written to `deploy/backups/` with a timestamp and a SHA-256
checksum file. The snapshot is taken by SQLite itself (`VACUUM INTO`)
inside a container from the web image, because in a compose deployment
the database lives in the `db-data` volume and there is no database
file on the host to copy.

Environment for `backup.sh`:
- `COMPOSE` — the compose command when the stack was started with
  `--env-file` or `-p` (for example
  `COMPOSE="docker compose --env-file /etc/cipherchat.env"`)
- `DATABASE_URL` — a database file on this machine, for a deployment
  outside compose (default: `./db/custom.db`)
- `BACKUP_DIR` — backup directory (default: `./backups`)
- `KEEP_COUNT` — number of backups to keep (default 14)
- `AWS_ACCESS_KEY_ID`, `AWS_SECRET_ACCESS_KEY`, `AWS_DEFAULT_REGION` — S3 upload
- `S3_BUCKET`, `S3_PREFIX` — S3 bucket and key prefix

## Current migrations

| Migration | Purpose |
|-----------|---------|
| `0_init` | Baseline: Room and Member tables |
| `1_join_proof` | Adds `joinProof` column to Room (password-proof join) |
| `2_rotation_version` | Adds `rotationVersion` column to Room (server-issued key versions) |
