import fs from 'node:fs';
import path from 'node:path';

/*
 * The database is libSQL (SQLite). Locally it is a file (data/eduplay.db); on Vercel it is a
 * hosted Turso database, because Vercel functions have no lasting disk.
 *
 * Tables
 *   credentials  one row per account: scrypt password hash. Never sent to the browser.
 *   sessions     login sessions; only a SHA-256 of the cookie token is stored.
 *   entries      the app's shared data, one row per item (an account, a message, a room...).
 *                `store` is the storage key the front end uses (for example "eduplay-accounts").
 *                `version` is the value of meta.seq when the item last changed.
 *   tombstones   items deleted recently, with the seq of the deletion, so other server
 *                instances and browsers can catch up on deletions too. Pruned after a day.
 *   meta         seq (bumped on every change), pruned_before (oldest seq still fully
 *                described by tombstones), cleanup_at (last housekeeping run).
 *   rate_limits  sign-in and sign-up attempt counters, shared by all server instances.
 */

/* Where the data lives: TURSO_DATABASE_URL (with TURSO_AUTH_TOKEN), else a local file. */
export function databaseConfig(root) {
  const remote = process.env.TURSO_DATABASE_URL || process.env.EDUPLAY_DB_URL;
  if (remote) return {url: remote, authToken: process.env.TURSO_AUTH_TOKEN || undefined, label: remote.replace(/\?.*$/, '')};
  if (process.env.VERCEL) return null; // no disk to use on Vercel
  const file = path.resolve(process.env.EDUPLAY_DB || path.join(root, 'data', 'eduplay.db'));
  fs.mkdirSync(path.dirname(file), {recursive: true});
  return {url: `file:${file}`, label: path.relative(root, file) || file};
}

export async function openDatabase({url, authToken}) {
  // The web client talks to Turso over HTTP and needs no native module; files need the full client.
  const {createClient} = url.startsWith('file:') ? await import('@libsql/client') : await import('@libsql/client/web');
  // timeout: how long a local connection waits for another process's write lock (milliseconds).
  const db = createClient({url, authToken, ...(url.startsWith('file:') ? {timeout: 5000} : {})});
  if (url.startsWith('file:')) await db.execute('PRAGMA journal_mode = WAL');
  await db.batch([
    `CREATE TABLE IF NOT EXISTS credentials (
       email TEXT PRIMARY KEY,
       password_hash TEXT NOT NULL,
       updated_at TEXT NOT NULL)`,
    `CREATE TABLE IF NOT EXISTS sessions (
       token_hash TEXT PRIMARY KEY,
       email TEXT NOT NULL,
       created_at INTEGER NOT NULL,
       expires_at INTEGER NOT NULL)`,
    'CREATE INDEX IF NOT EXISTS sessions_by_email ON sessions(email)',
    `CREATE TABLE IF NOT EXISTS entries (
       store TEXT NOT NULL,
       id TEXT NOT NULL,
       value TEXT NOT NULL,
       updated_at TEXT NOT NULL,
       version INTEGER NOT NULL DEFAULT 0,
       PRIMARY KEY (store, id))`,
    `CREATE TABLE IF NOT EXISTS tombstones (
       store TEXT NOT NULL,
       id TEXT NOT NULL,
       version INTEGER NOT NULL,
       deleted_at INTEGER NOT NULL,
       PRIMARY KEY (store, id))`,
    'CREATE TABLE IF NOT EXISTS meta (key TEXT PRIMARY KEY, value INTEGER NOT NULL)',
    "INSERT OR IGNORE INTO meta (key, value) VALUES ('seq', 1), ('pruned_before', 0), ('cleanup_at', 0)",
    `CREATE TABLE IF NOT EXISTS rate_limits (
       key TEXT PRIMARY KEY,
       count INTEGER NOT NULL,
       reset_at INTEGER NOT NULL)`
  ], 'write');
  // Databases made by the first version of the backend have no version column yet.
  const columns = (await db.execute('PRAGMA table_info(entries)')).rows.map(row => row.name);
  if (!columns.includes('version')) await db.execute('ALTER TABLE entries ADD COLUMN version INTEGER NOT NULL DEFAULT 0');
  await db.execute('CREATE INDEX IF NOT EXISTS entries_by_version ON entries(version)');
  await db.execute('CREATE INDEX IF NOT EXISTS tombstones_by_version ON tombstones(version)');
  return db;
}

/* Runs one task at a time (per server instance). */
export function createLock() {
  let tail = Promise.resolve();
  return task => {
    const run = tail.then(task, task);
    tail = run.catch(() => {});
    return run;
  };
}

export const isBusy = error => /SQLITE_BUSY|database is locked/i.test(`${error?.code} ${error?.message}`);
