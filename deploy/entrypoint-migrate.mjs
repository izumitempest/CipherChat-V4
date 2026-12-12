// The migration step.
//
// The web container no longer carries the Prisma CLI (it is a big
// package and the app does not need it at runtime). Migrations run in
// their own container, once, before the web container starts.
//
// What this script does, in order:
//
//   1. Back the database up. One backup, beside the file, overwritten
//      on the next run. A migration that breaks the database should
//      not be the end of the story.
//   2. Baseline a database that already has tables but no migration
//      history. That is the shape of every database the old
//      `prisma db push` flow left behind: the tables are right, the
//      history is missing, and Prisma refuses to start a migration
//      against it (P3005). Marking the baseline as applied is the
//      documented way to say "this database is already at 0_init".
//   3. Mark as applied every later migration whose work the database
//      already has. A `db push` run from a schema newer than the
//      baseline left the columns in without the history, and a plain
//      `ADD COLUMN` fails on "duplicate column". The check is read
//      from the migration files themselves, so it cannot go stale when
//      a migration is added.
//   4. Apply whatever migrations are pending.
//   5. Hand the database directory to the user the web container runs
//      as. This container is root (it has to be, to reach a volume an
//      older root-run deployment wrote); the web server is not.
//
// Run: bun deploy/entrypoint-migrate.mjs

import { Database } from "bun:sqlite";
import { execFileSync } from "node:child_process";
import { existsSync, readdirSync, readFileSync, rmSync } from "node:fs";
import { dirname, join } from "node:path";

const url = process.env.DATABASE_URL ?? "";
const file = url.replace(/^file:/, "");
if (!file) {
  console.error("[migrate] DATABASE_URL is not set");
  process.exit(1);
}
const dbDir = dirname(file);
// The user the web container's server runs as (node:22-slim's `node`).
const WEB_UID = 1000;
const WEB_GID = 1000;

// The migrations sit where the Prisma CLI looks for the schema: in the
// working directory (the image's /app, or the repository root when
// this is run by hand), not beside this script.
const migrationsDir = join(process.cwd(), "prisma", "migrations");

/** One read-only connection's answer. The database may not exist yet. */
function withSchema(fn) {
  if (!existsSync(file)) return fn(null);
  const db = new Database(file, { readonly: true });
  try {
    return fn(db);
  } finally {
    db.close();
  }
}

function tableExists(name) {
  return withSchema((db) => {
    if (!db) return false;
    return !!db
      .query("SELECT name FROM sqlite_master WHERE type='table' AND name=?")
      .get(name);
  });
}

function columnExists(table, column) {
  return withSchema((db) => {
    if (!db) return false;
    return db
      .query(`SELECT name FROM pragma_table_info(?)`)
      .all(table)
      .some((row) => row.name === column);
  });
}

function migrationRecorded(name) {
  return withSchema((db) => {
    if (!db || !tableExists("_prisma_migrations")) return false;
    return !!db
      .query("SELECT 1 FROM _prisma_migrations WHERE migration_name=?")
      .get(name);
  });
}

function resolveApplied(name) {
  execFileSync("bunx", ["prisma", "migrate", "resolve", "--applied", name], {
    stdio: "inherit",
  });
}

// --- 1. the backup ---------------------------------------------------------
if (existsSync(file)) {
  const backup = `${file}.bak`;
  // A consistent snapshot, taken through SQLite itself. The previous
  // deployment's web container may still have the file open here (a
  // `compose up` starts this one before it stops that one), and a
  // plain copy of a live database is whichever pages happened to be
  // written at the time. VACUUM INTO reads a transaction and writes a
  // complete database; it refuses to overwrite, so the old copy goes
  // first.
  rmSync(backup, { force: true });
  const source = new Database(file, { readonly: true });
  try {
    source.exec(`VACUUM INTO '${backup.replace(/'/g, "''")}'`);
  } finally {
    source.close();
  }
  console.log(`[migrate] database backed up to ${backup}`);
}

// --- 2. the baseline -------------------------------------------------------
const hasTables = tableExists("Room");
const hasHistory = tableExists("_prisma_migrations");

if (hasTables && !hasHistory) {
  console.log(
    "[migrate] the database has tables but no migration history (an old db push). Baselining it.",
  );
  resolveApplied("0_init");
}

// --- 3. work the database already has --------------------------------------
/** The columns a migration adds, or null when it does anything else
 *  (so only a pure add-column migration is ever presumed done). */
function addedColumns(sql) {
  const noComments = sql
    .split("\n")
    .filter((line) => !line.trimStart().startsWith("--"))
    .join("\n");
  const out = [];
  for (const statement of noComments.split(";")) {
    const m = statement.match(/ALTER TABLE "([^"]+)" ADD COLUMN "([^"]+)"/);
    if (!m) {
      if (statement.trim()) return null;
      continue;
    }
    out.push([m[1], m[2]]);
  }
  return out;
}

if (hasTables && existsSync(migrationsDir)) {
  for (const name of readdirSync(migrationsDir).sort()) {
    const sqlPath = join(migrationsDir, name, "migration.sql");
    if (!existsSync(sqlPath) || migrationRecorded(name)) continue;
    const columns = addedColumns(readFileSync(sqlPath, "utf8"));
    if (!columns || columns.length === 0) continue;
    if (!columns.every(([table, column]) => columnExists(table, column))) continue;
    console.log(
      `[migrate] ${name}: its column${columns.length > 1 ? "s" : ""} already exist${columns.length > 1 ? "" : "s"} (an old db push). Marking it applied.`,
    );
    resolveApplied(name);
  }
}

// --- 4. the migrations -----------------------------------------------------
execFileSync("bunx", ["prisma", "migrate", "deploy"], { stdio: "inherit" });
console.log("[migrate] database is up to date");

// --- 5. the handover ---------------------------------------------------------
// Only root can do this, and only root has to: a non-root run (a
// bind-mounted directory the operator owns) is already the right user.
if (process.getuid?.() === 0 && existsSync(dbDir)) {
  execFileSync("chown", ["-R", `${WEB_UID}:${WEB_GID}`, dbDir]);
  console.log(`[migrate] ${dbDir} handed to uid ${WEB_UID}`);
}
