import fs from 'node:fs';
import path from 'node:path';
import {DatabaseSync} from 'node:sqlite';

/*
 * Tables
 *   credentials  one row per account: scrypt password hash. Never sent to the browser.
 *   sessions     login sessions; only a SHA-256 of the cookie token is stored.
 *   entries      the app's shared data, one row per item (an account, a message, a room...).
 *                `store` is the storage key the front end uses (for example "eduplay-accounts").
 */
export function openDatabase(file) {
  fs.mkdirSync(path.dirname(file), {recursive: true});
  const db = new DatabaseSync(file);
  db.exec(`
    PRAGMA journal_mode = WAL;
    PRAGMA busy_timeout = 5000;
    CREATE TABLE IF NOT EXISTS credentials (
      email TEXT PRIMARY KEY,
      password_hash TEXT NOT NULL,
      updated_at TEXT NOT NULL
    );
    CREATE TABLE IF NOT EXISTS sessions (
      token_hash TEXT PRIMARY KEY,
      email TEXT NOT NULL,
      created_at INTEGER NOT NULL,
      expires_at INTEGER NOT NULL
    );
    CREATE INDEX IF NOT EXISTS sessions_by_email ON sessions(email);
    CREATE TABLE IF NOT EXISTS entries (
      store TEXT NOT NULL,
      id TEXT NOT NULL,
      value TEXT NOT NULL,
      updated_at TEXT NOT NULL,
      PRIMARY KEY (store, id)
    );
  `);
  return db;
}

/* Runs fn inside one SQLite transaction: everything is saved, or nothing is. */
export function transaction(db, fn) {
  db.exec('BEGIN IMMEDIATE');
  try {
    const result = fn();
    db.exec('COMMIT');
    return result;
  } catch (error) {
    db.exec('ROLLBACK');
    throw error;
  }
}
