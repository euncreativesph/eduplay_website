/*
 * The EduPlay API and page server, as an Express app. It runs two ways:
 *   - locally: server/index.js listens on a port (npm start), data in data/eduplay.db
 *   - on Vercel: api/index.js hands requests to it, data in a Turso database
 *
 * Every server instance keeps a copy of the shared data in memory and catches up from the
 * database at the start of each request (one small query when nothing changed). Writes run
 * inside one database transaction that first catches up, then checks the change against the
 * rules, then saves it, so several instances never overwrite each other.
 */
import crypto from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import vm from 'node:vm';
import {fileURLToPath} from 'node:url';
import express from 'express';
import {createLock, databaseConfig, isBusy, openDatabase} from './db.js';
import {SESSION_COOKIE, SESSION_DAYS, hashPassword, hashToken, newSessionToken, parseCookies, verifyAgainstDummy, verifyPassword} from './auth.js';
import {STORE_KEYS, STORE_KINDS, clone, deepEqual, isPlainObject, merge3, viewEntry, viewStore} from './stores.js';
import {verifyGoogleIdToken} from './google.js';
import {RULES, RuleError, STUDENT_NUMBER, checkInvariants, normalizeUsername, roleOf, studentNumberKey} from './rules.js';

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const ACCOUNTS = 'eduplay-accounts', AUDIT = 'eduplay-audit-log';
const PRESENCE_TTL_MS = 60 * 1000, BATTLE_ROOM_TTL_MS = 24 * 60 * 60 * 1000;
const CLEANUP_EVERY_MS = 60 * 1000, TOMBSTONE_TTL_MS = 24 * 60 * 60 * 1000;

/* ---------------- configuration ---------------- */
/* eduplay-config.js is shared with the page. */
function siteConfig() {
  try {
    const sandbox = {window: {}};
    vm.runInNewContext(fs.readFileSync(path.join(ROOT, 'eduplay-config.js'), 'utf8'), sandbox, {timeout: 100});
    return sandbox.window.EDUPLAY_CONFIG || {};
  } catch (error) {
    console.warn('Could not read eduplay-config.js:', error.message);
    return {};
  }
}

/* Bootstrap admin emails come from eduplay-config.js plus EDUPLAY_ADMIN_EMAILS. */
function bootstrapAdminEmails() {
  const emails = [...(siteConfig().bootstrapAdminEmails || [])];
  emails.push(...String(process.env.EDUPLAY_ADMIN_EMAILS || '').split(','));
  return emails.map(email => String(email).trim().toLowerCase()).filter(Boolean);
}

/* The Google OAuth client ID: googleClientId in eduplay-config.js, or GOOGLE_CLIENT_ID. Empty turns Google sign-in off. */
const googleClientId = () => String(process.env.GOOGLE_CLIENT_ID || siteConfig().googleClientId || '').trim();

/* ---------------- database ---------------- */
export const dbConfig = databaseConfig(ROOT);
let db = null;
export const ready = dbConfig ? openDatabase(dbConfig).then(client => { db = client; }) : Promise.resolve();
ready.catch(error => console.error('Could not open the database:', error));

const st = (sql, ...args) => ({sql, args});
const one = async (exec, sql, ...args) => (await exec.execute(st(sql, ...args))).rows[0];

/* ---------------- in-memory copy of the shared data ---------------- */
const data = new Map(STORE_KEYS.map(key => [key, new Map()]));
const versions = new Map(STORE_KEYS.map(key => [key, new Map()])); // store -> id -> seq of last change
const deletions = new Map(STORE_KEYS.map(key => [key, new Map()])); // store -> id -> seq of deletion
let seq = -1, prunedBefore = 0;

/* Only one catch-up or write at a time in this instance. */
const lock = createLock();

async function readMeta(exec) {
  const meta = {};
  for (const row of (await exec.execute('SELECT key, value FROM meta')).rows) meta[row.key] = Number(row.value);
  return meta;
}

/* Brings the in-memory copy up to date. Call inside lock(). */
async function catchUp(exec = db) {
  const meta = await readMeta(exec);
  if (meta.seq === seq) return meta;
  let since = seq;
  if (seq < 0 || meta.pruned_before > seq || meta.seq < seq) {
    // First load, too far behind to replay deletions, or the database was replaced: reload everything.
    since = -1;
    STORE_KEYS.forEach(key => { data.get(key).clear(); versions.get(key).clear(); deletions.get(key).clear(); });
  }
  const gone = await exec.execute(st('SELECT store, id, version FROM tombstones WHERE version > ?', since));
  for (const row of gone.rows) {
    if (!data.has(row.store)) continue;
    data.get(row.store).delete(row.id);
    versions.get(row.store).delete(row.id);
    deletions.get(row.store).set(row.id, Number(row.version));
  }
  const changed = await exec.execute(st('SELECT store, id, value, version FROM entries WHERE version > ? ORDER BY rowid', since));
  for (const row of changed.rows) {
    if (!data.has(row.store)) continue;
    data.get(row.store).set(row.id, JSON.parse(row.value));
    versions.get(row.store).set(row.id, Number(row.version));
    deletions.get(row.store).delete(row.id);
  }
  seq = meta.seq;
  prunedBefore = meta.pruned_before;
  return meta;
}
const refresh = () => lock(() => catchUp());

/* Housekeeping, run at most once a minute as part of some write: stale presence, day-old battle rooms, expired rows. */
async function cleanup(tx, meta) {
  const now = Date.now();
  if (now - meta.cleanup_at < CLEANUP_EVERY_MS) return {changes: [], statements: []};
  const changes = [];
  for (const [id, entry] of data.get('eduplay-battle-presence')) if (now - Number(entry.lastSeen || 0) > PRESENCE_TTL_MS) changes.push({key: 'eduplay-battle-presence', id, before: entry, after: undefined});
  for (const [id, room] of data.get('eduplay-battle-rooms')) if (now - Date.parse(room.createdAt || 0) > BATTLE_ROOM_TTL_MS) changes.push({key: 'eduplay-battle-rooms', id, before: room, after: undefined});
  const statements = [
    st("UPDATE meta SET value = ? WHERE key = 'cleanup_at'", now),
    st('DELETE FROM sessions WHERE expires_at < ?', now),
    st('DELETE FROM rate_limits WHERE reset_at < ?', now)
  ];
  const old = await one(tx, 'SELECT MAX(version) AS version FROM tombstones WHERE deleted_at < ?', now - TOMBSTONE_TTL_MS);
  if (old?.version != null) {
    statements.push(st('DELETE FROM tombstones WHERE version <= ?', old.version));
    statements.push(st("UPDATE meta SET value = MAX(value, ?) WHERE key = 'pruned_before'", old.version));
  }
  return {changes, statements};
}

/*
 * Runs `plan` inside a write transaction, after catching up. plan(tx) returns
 *   {changes: [{key, id, before, after}], statements: [{sql, args}], ...anything else}
 * and may throw a RuleError to cancel. Saves everything or nothing, then returns plan's result.
 */
function write(plan) {
  return lock(async () => {
    for (let attempt = 0; ; attempt++) {
      let tx = null;
      try {
        tx = await db.transaction('write');
        const meta = await catchUp(tx);
        const result = await plan(tx);
        const extra = await cleanup(tx, meta);
        const changes = [...(result.changes || []), ...extra.changes];
        const statements = [...(result.statements || []), ...extra.statements];
        if (!changes.length && !statements.length) { await tx.rollback(); return result; }
        const next = changes.length ? meta.seq + 1 : meta.seq, now = Date.now(), iso = new Date(now).toISOString();
        if (changes.length) statements.push(st("UPDATE meta SET value = ? WHERE key = 'seq'", next));
        for (const change of changes) {
          if (change.after === undefined) {
            statements.push(st('DELETE FROM entries WHERE store = ? AND id = ?', change.key, change.id));
            statements.push(st('INSERT OR REPLACE INTO tombstones (store, id, version, deleted_at) VALUES (?, ?, ?, ?)', change.key, change.id, next, now));
          } else {
            statements.push(st(`INSERT INTO entries (store, id, value, updated_at, version) VALUES (?, ?, ?, ?, ?)
                                ON CONFLICT (store, id) DO UPDATE SET value = excluded.value, updated_at = excluded.updated_at, version = excluded.version`,
              change.key, change.id, JSON.stringify(change.after), iso, next));
            statements.push(st('DELETE FROM tombstones WHERE store = ? AND id = ?', change.key, change.id));
          }
        }
        await tx.batch(statements);
        await tx.commit();
        for (const change of changes) {
          if (change.after === undefined) {
            data.get(change.key).delete(change.id);
            versions.get(change.key).delete(change.id);
            deletions.get(change.key).set(change.id, next);
          } else {
            data.get(change.key).set(change.id, change.after);
            versions.get(change.key).set(change.id, next);
            deletions.get(change.key).delete(change.id);
          }
        }
        seq = next;
        return result;
      } catch (error) {
        if (tx) await tx.rollback().catch(() => {});
        // Another server instance is writing: wait a moment and try again.
        if (isBusy(error) && attempt < 6) { await new Promise(resolve => setTimeout(resolve, 40 * 2 ** attempt + Math.random() * 40)); continue; }
        throw error;
      } finally {
        tx?.close();
      }
    }
  });
}

/* ---------------- views and helpers ---------------- */
const accounts = () => data.get(ACCOUNTS);
function viewerFor(email) {
  const account = email ? accounts().get(email) : null;
  return account ? {email, role: roleOf(account)} : {email: null, role: null};
}
function snapshot(viewer) {
  return Object.fromEntries(STORE_KEYS.map(key => [key, viewStore(key, data.get(key), viewer)]));
}
function stateFor(email) {
  const viewer = viewerFor(email);
  return {email: viewer.email, seq, stores: snapshot(viewer)};
}
/* What changed since `since`, as this viewer sees it ({store: {id: entry or null}}). */
function patchSince(since, viewer) {
  const patch = {};
  for (const key of STORE_KEYS) {
    for (const [id, version] of versions.get(key)) if (version > since) (patch[key] ||= {})[id] = viewEntry(key, id, data.get(key).get(id), viewer) ?? null;
    for (const [id, version] of deletions.get(key)) if (version > since) (patch[key] ||= {})[id] = null;
  }
  return patch;
}
function auditEntry(actor, action, target, before = null, after = null) {
  return {id: `audit-${Date.now()}-${crypto.randomBytes(4).toString('hex')}`, at: new Date().toISOString(), actor, action, target, before, after};
}
function actorFor(email) {
  const account = accounts().get(email);
  return {email, name: account?.displayName || email, role: roleOf(account)};
}

/*
 * Turns a browser's change set into checked changes. The payload is
 *   {"eduplay-accounts": {"a@x.edu": {b: <entry before>, v: <entry after>}}, ...}
 * where b/v are what that browser saw before and after its edit (null = absent).
 */
function planClientChanges(viewer, payload) {
  if (!isPlainObject(payload)) throw new RuleError('Invalid request.', 400);
  if (!viewer.email) return []; // guests can browse but not change shared data
  const now = new Date().toISOString(), accountsBefore = accounts(), nextAccounts = new Map(accountsBefore);
  const planned = [];
  for (const [key, entries] of Object.entries(payload)) {
    if (!STORE_KINDS[key] || !isPlainObject(entries)) throw new RuleError('Invalid request.', 400);
    const current = data.get(key);
    for (const [id, change] of Object.entries(entries)) {
      if (id.length > 200 || !isPlainObject(change)) throw new RuleError('Invalid request.', 400);
      const base = change.b ?? undefined, value = change.v ?? undefined;
      if (deepEqual(base, value)) continue;
      if (value !== undefined && !isPlainObject(value)) throw new RuleError('Invalid request.', 400);
      const before = current.get(id);
      let after;
      if (value === undefined) after = undefined;
      else if (base === undefined) after = before === undefined ? clone(value) : merge3(before, {}, value);
      else if (before === undefined) continue; // deleted on the server meanwhile
      else after = merge3(before, base, value);
      if (deepEqual(before, after)) continue;
      planned.push({key, id, before, after});
      if (key === ACCOUNTS) nextAccounts.set(id, after);
    }
  }
  const ctx = {me: viewer.email, role: roleOf(accountsBefore.get(viewer.email)), now, accounts: nextAccounts, storeBefore: null};
  const checked = [], finalAccounts = new Map(accountsBefore);
  for (const change of planned) {
    ctx.storeBefore = data.get(change.key);
    const after = clone(change.after);
    const result = RULES[change.key](change.id, change.before, after, ctx);
    if (result?.ignore) continue;
    const finalAfter = result?.replace ?? after;
    if (deepEqual(change.before, finalAfter)) continue;
    checked.push({...change, after: finalAfter});
    if (change.key === ACCOUNTS) finalAfter === undefined ? finalAccounts.delete(change.id) : finalAccounts.set(change.id, finalAfter);
  }
  checkInvariants(accountsBefore, finalAccounts);
  return checked;
}

/* Promotes a configured bootstrap admin while no admin exists yet. */
function bootstrapAdminChanges(email, account) {
  if (!account || account.role === 'admin' || !bootstrapAdminEmails().includes(email)) return [];
  if ([...accounts().values()].some(item => item.role === 'admin')) return [];
  const after = {...account, role: 'admin', roleUpdatedAt: new Date().toISOString(), roleUpdatedBy: 'bootstrap'};
  const entry = auditEntry({email: 'system', name: 'Bootstrap admin (eduplay-config.js)', role: 'system'}, 'user.role_change', {type: 'user', id: email, label: account.displayName || email}, {role: roleOf(account)}, {role: 'admin'});
  return [{key: ACCOUNTS, id: email, before: account, after}, {key: AUDIT, id: entry.id, before: undefined, after: entry}];
}

/* ---------------- rate limits (shared by all instances) ---------------- */
function rateLimiter(name, {limit, windowMs}) {
  const id = key => `${name}|${key}`;
  return {
    async tooMany(key) {
      const row = await one(db, 'SELECT count, reset_at FROM rate_limits WHERE key = ?', id(key));
      return !!row && Number(row.reset_at) > Date.now() && Number(row.count) >= limit;
    },
    record(key) {
      const now = Date.now();
      return db.execute(st(`INSERT INTO rate_limits (key, count, reset_at) VALUES (?, 1, ?)
                            ON CONFLICT (key) DO UPDATE SET
                              count = CASE WHEN reset_at <= ? THEN 1 ELSE count + 1 END,
                              reset_at = CASE WHEN reset_at <= ? THEN excluded.reset_at ELSE reset_at END`, id(key), now + windowMs, now, now));
    },
    clear(key) { return db.execute(st('DELETE FROM rate_limits WHERE key = ?', id(key))); }
  };
}
const loginLimiter = rateLimiter('login', {limit: 10, windowMs: 15 * 60 * 1000});
const signupLimiter = rateLimiter('signup', {limit: 20, windowMs: 60 * 60 * 1000});

/* ---------------- HTTP ---------------- */
export const app = express();
app.disable('x-powered-by');
if (process.env.VERCEL) app.set('trust proxy', true);
else if (process.env.TRUST_PROXY) app.set('trust proxy', process.env.TRUST_PROXY === 'true' ? true : Number(process.env.TRUST_PROXY) || process.env.TRUST_PROXY);
app.use((req, res, next) => {
  res.set({'X-Content-Type-Options': 'nosniff', 'Referrer-Policy': 'same-origin', 'X-Frame-Options': 'SAMEORIGIN'});
  next();
});

const INDEX = path.join(ROOT, 'index.html');
const BOOT_MARKER = '<script src="backend.js"></script>';
let indexHtml = null;
const pageHtml = () => (indexHtml ??= fs.readFileSync(INDEX, 'utf8'));
const isPage = req => req.method === 'GET' && (req.path === '/' || req.path === '/index.html');

/* Without a database (Vercel before Turso is connected) the page still works, browser-only. */
app.use(async (req, res, next) => {
  try { await ready; } catch { /* reported below */ }
  if (db) return next();
  if (isPage(req)) return res.set('Cache-Control', 'no-store').type('html').send(pageHtml());
  if (req.path.startsWith('/api/')) return res.status(503).json({error: 'The EduPlay database is not connected yet.'});
  next();
});

app.use(express.json({limit: '4mb'}));

/* Who is signed in (catching up on shared data first, so the account check is current). */
app.use(async (req, res, next) => {
  if (!req.path.startsWith('/api/') && !isPage(req)) return next();
  try {
    await refresh();
    const token = parseCookies(req.headers.cookie)[SESSION_COOKIE];
    if (token) {
      const tokenHash = hashToken(token), row = await one(db, 'SELECT email, expires_at FROM sessions WHERE token_hash = ?', tokenHash);
      if (row && Number(row.expires_at) > Date.now() && accounts().has(row.email)) {
        req.user = {email: row.email};
        req.tokenHash = tokenHash;
      }
    }
    next();
  } catch (error) {
    next(error);
  }
});

/* Cross-site request protection: API writes must be same-origin JSON. */
app.use('/api', (req, res, next) => {
  if (req.method === 'GET') return next();
  const origin = req.get('origin');
  if (!req.is('application/json') || (origin && new URL(origin).host !== req.get('host'))) {
    return res.status(403).json({error: 'Request blocked.'});
  }
  next();
});

function setSessionCookie(req, res, token) {
  res.cookie(SESSION_COOKIE, token, {httpOnly: true, sameSite: 'lax', secure: req.secure, path: '/', maxAge: SESSION_DAYS * 86400 * 1000});
}
/* A new session: the row is saved with the rest of the write; call send() after it commits. */
function newSession(email) {
  const {token, tokenHash} = newSessionToken(), now = Date.now();
  return {token, statement: st('INSERT INTO sessions (token_hash, email, created_at, expires_at) VALUES (?, ?, ?, ?)', tokenHash, email, now, now + SESSION_DAYS * 86400 * 1000)};
}
function requireUser(req, res, next) {
  if (!req.user) return res.status(401).json({error: 'Please log in again.'});
  next();
}
const route = handler => async (req, res) => {
  try {
    await handler(req, res);
  } catch (error) {
    if (error instanceof RuleError) return res.status(error.status).json({error: error.message});
    console.error(error);
    res.status(500).json({error: 'Something went wrong on the server. Please try again.'});
  }
};

const EMAIL = /^[^\s@]{1,64}@[^\s@]{1,190}\.[^\s@]{2,}$/;

function studentNumberTaken(studentNumber, exceptEmail) {
  const key = studentNumberKey(studentNumber);
  for (const [email, account] of accounts()) if (email !== exceptEmail && account.studentNumber && studentNumberKey(account.studentNumber) === key) return true;
  return false;
}

function createUsername(email) {
  const local = email.split('@')[0].toLowerCase().replace(/[^a-z0-9_]/g, '').slice(0, 20);
  const base = local.length >= 3 ? local : `student${local}`.slice(0, 20);
  const taken = new Set([...accounts().values()].map(account => normalizeUsername(account.username)));
  let candidate = base, index = 2;
  while (taken.has(candidate)) { const suffix = String(index++); candidate = base.slice(0, 20 - suffix.length) + suffix; }
  return candidate;
}

function checkStudentNumber(studentNumber) {
  if (!STUDENT_NUMBER.test(studentNumber)) throw new RuleError('Enter your student number (digits and dashes only).', 400);
}

/* Creates a student account and signs it in. passwordHash is omitted for Google accounts. */
async function createAccount(req, res, {name, email, studentNumber, year, method, passwordHash}) {
  const guest = isPlainObject(req.body.guestData) && JSON.stringify(req.body.guestData).length < 1024 * 1024 ? req.body.guestData : {};
  const session = newSession(email);
  await write(async tx => {
    if (accounts().has(email) || (passwordHash && await one(tx, 'SELECT 1 AS found FROM credentials WHERE email = ?', email))) {
      throw new RuleError('An account with that email already exists. Log in instead.', 409);
    }
    if (studentNumberTaken(studentNumber)) throw new RuleError('That student number is already registered. Log in instead.', 409);
    const account = {displayName: name, username: createUsername(email), email, studentNumber, year, createdAt: new Date().toISOString(), role: 'student', data: {...guest, year}};
    if (method === 'google') account.signInMethod = 'google';
    const created = auditEntry({email, name, role: 'student'}, 'user.create', {type: 'user', id: email, label: name}, null, {role: 'student', year, ...(method === 'google' ? {method} : {})});
    const changes = [{key: ACCOUNTS, id: email, before: undefined, after: account}, {key: AUDIT, id: created.id, before: undefined, after: created}];
    const promote = bootstrapAdminChanges(email, account);
    if (promote.length) { changes[0].after = promote[0].after; changes.push(promote[1]); }
    const statements = [session.statement];
    if (passwordHash) statements.push(st(`INSERT INTO credentials (email, password_hash, updated_at) VALUES (?, ?, ?)
                                          ON CONFLICT (email) DO UPDATE SET password_hash = excluded.password_hash, updated_at = excluded.updated_at`, email, passwordHash, new Date().toISOString()));
    return {changes, statements};
  });
  await signupLimiter.record(req.ip);
  setSessionCookie(req, res, session.token);
  res.status(201).json({...stateFor(email), created: true});
}

/* Login check for the student number. Accounts made before it was required claim one now. */
function studentNumberMatches(account, email, studentNumber) {
  if (!account) return false;
  return account.studentNumber ? studentNumberKey(account.studentNumber) === studentNumberKey(studentNumber) : !studentNumberTaken(studentNumber, email);
}
async function finishLogin(req, res, email, studentNumber) {
  const session = newSession(email);
  await write(() => {
    const existing = accounts().get(email);
    if (!existing) throw new RuleError('That account no longer exists.', 401);
    const changes = [];
    let account = existing;
    if (!existing.studentNumber) {
      if (studentNumberTaken(studentNumber, email)) throw new RuleError('That student number is already registered to another account.', 409);
      account = {...existing, studentNumber};
      changes.push({key: ACCOUNTS, id: email, before: existing, after: account});
    }
    const promote = bootstrapAdminChanges(email, account);
    if (promote.length) {
      if (changes.length) changes[0].after = promote[0].after; else changes.push(promote[0]);
      changes.push(promote[1]);
    }
    return {changes, statements: [session.statement]};
  });
  setSessionCookie(req, res, session.token);
  res.json(stateFor(email));
}

app.get('/api/state', (req, res) => res.set('Cache-Control', 'no-store').json(stateFor(req.user?.email)));

/*
 * Live updates by polling: the page asks what changed since its seq.
 *   unchanged     -> {email, seq}
 *   changed       -> {email, seq, patch: {store: {id: entry or null}}}
 *   start over    -> {email, seq, stores, full: true} (too far behind, or the viewer's role changed)
 * A different email than the page expects means it was signed out (or in) elsewhere.
 */
app.get('/api/changes', (req, res) => {
  res.set('Cache-Control', 'no-store');
  const email = req.user?.email || null, viewer = viewerFor(email), since = Number(req.query.since);
  if (!Number.isInteger(since) || since < prunedBefore || since > seq || String(req.query.role || '') !== String(viewer.role || '')) {
    return res.json({...stateFor(email), full: true});
  }
  if (since === seq) return res.json({email, seq});
  res.json({email, seq, patch: patchSince(since, viewer)});
});

app.post('/api/auth/signup', route(async (req, res) => {
  if (await signupLimiter.tooMany(req.ip)) throw new RuleError('Too many new accounts from this network. Try again later.', 429);
  const name = String(req.body.name || '').trim(), email = String(req.body.email || '').trim().toLowerCase();
  const password = String(req.body.password || ''), year = Number(req.body.year), studentNumber = String(req.body.studentNumber || '').trim();
  if (name.length < 2 || name.length > 70) throw new RuleError('Enter your name to create an account.', 400);
  if (!EMAIL.test(email)) throw new RuleError('Enter a valid email address.', 400);
  checkStudentNumber(studentNumber);
  if (studentNumberTaken(studentNumber)) throw new RuleError('That student number is already registered. Log in instead.', 409);
  if (![1, 2].includes(year)) throw new RuleError('Choose year 1 or year 2.', 400);
  if (password.length < 8 || password.length > 200) throw new RuleError('Choose a password with at least 8 characters.', 400);
  if (accounts().has(email)) throw new RuleError('An account with that email already exists. Log in instead.', 409);
  const passwordHash = await hashPassword(password);
  await createAccount(req, res, {name, email, studentNumber, year, method: 'password', passwordHash});
}));

app.post('/api/auth/login', route(async (req, res) => {
  const email = String(req.body.email || '').trim().toLowerCase(), password = String(req.body.password || '');
  const studentNumber = String(req.body.studentNumber || '').trim();
  checkStudentNumber(studentNumber);
  const limitKey = `${req.ip}|${email}`;
  if (await loginLimiter.tooMany(limitKey)) throw new RuleError('Too many sign-in attempts. Wait 15 minutes and try again.', 429);
  const credential = await one(db, 'SELECT password_hash FROM credentials WHERE email = ?', email);
  const existing = accounts().get(email);
  const passwordOk = credential && existing ? await verifyPassword(password, credential.password_hash) : (await verifyAgainstDummy(password), false);
  if (!passwordOk || !studentNumberMatches(existing, email, studentNumber)) {
    await loginLimiter.record(limitKey);
    throw new RuleError('That email, student number, and password don’t match. Try again.', 401);
  }
  await loginLimiter.clear(limitKey);
  await finishLogin(req, res, email, studentNumber);
}));

/*
 * Sign in with Google. The page sends Google's ID token; the verified Google email is the account.
 * mode "signup" creates an account when none exists for that email; the student number is required either way.
 */
app.post('/api/auth/google', route(async (req, res) => {
  const clientId = googleClientId();
  if (!clientId) throw new RuleError('Google sign-in is not set up on this server.', 404);
  const studentNumber = String(req.body.studentNumber || '').trim();
  checkStudentNumber(studentNumber);
  let claims;
  try {
    claims = await verifyGoogleIdToken(req.body.credential, clientId);
  } catch (error) {
    throw new RuleError('Google sign-in didn’t go through. Try again.', 401);
  }
  if (!claims.email || claims.email_verified !== true) throw new RuleError('Your Google account email isn’t verified yet.', 401);
  const email = String(claims.email).trim().toLowerCase();
  const limitKey = `${req.ip}|${email}`;
  if (await loginLimiter.tooMany(limitKey)) throw new RuleError('Too many sign-in attempts. Wait 15 minutes and try again.', 429);
  const existing = accounts().get(email);

  if (existing) {
    if (!studentNumberMatches(existing, email, studentNumber)) {
      await loginLimiter.record(limitKey);
      throw new RuleError('That student number doesn’t match this account. Try again.', 401);
    }
    await loginLimiter.clear(limitKey);
    return finishLogin(req, res, email, studentNumber);
  }

  if (req.body.mode !== 'signup') throw new RuleError('No EduPlay account uses this Google email yet. Choose Create account to sign up with Google.', 404);
  if (await signupLimiter.tooMany(req.ip)) throw new RuleError('Too many new accounts from this network. Try again later.', 429);
  const year = Number(req.body.year);
  if (![1, 2].includes(year)) throw new RuleError('Choose year 1 or year 2.', 400);
  const name = String(claims.name || email.split('@')[0]).trim().slice(0, 70);
  await createAccount(req, res, {name: name.length >= 2 ? name : email.split('@')[0], email, studentNumber, year, method: 'google'});
}));

app.post('/api/auth/logout', route(async (req, res) => {
  if (req.tokenHash) await db.execute(st('DELETE FROM sessions WHERE token_hash = ?', req.tokenHash));
  res.clearCookie(SESSION_COOKIE, {path: '/'});
  res.json(stateFor(null));
}));

app.post('/api/account/password', requireUser, route(async (req, res) => {
  const email = req.user.email, current = String(req.body.currentPassword || ''), next = String(req.body.newPassword || '');
  if (next.length < 8 || next.length > 200) throw new RuleError('Choose a password with at least 8 characters.', 400);
  const credential = await one(db, 'SELECT password_hash FROM credentials WHERE email = ?', email);
  // Accounts created with Google have no password yet; they may set one while signed in.
  if (credential && !(await verifyPassword(current, credential.password_hash))) throw new RuleError('Your current password is not correct.', 400);
  const passwordHash = await hashPassword(next);
  await write(async tx => {
    const now = await one(tx, 'SELECT password_hash FROM credentials WHERE email = ?', email);
    if ((now?.password_hash ?? null) !== (credential?.password_hash ?? null)) throw new RuleError('Your password was just changed somewhere else. Try again.', 409);
    const account = accounts().get(email);
    const entry = auditEntry(actorFor(email), 'user.password_change', {type: 'user', id: email, label: account?.displayName || email});
    const changes = [{key: AUDIT, id: entry.id, before: undefined, after: entry}];
    if (account?.signInMethod === 'google') { const after = {...account}; delete after.signInMethod; changes.push({key: ACCOUNTS, id: email, before: account, after}); }
    return {changes, statements: [
      st(`INSERT INTO credentials (email, password_hash, updated_at) VALUES (?, ?, ?)
          ON CONFLICT (email) DO UPDATE SET password_hash = excluded.password_hash, updated_at = excluded.updated_at`, email, passwordHash, new Date().toISOString()),
      st('DELETE FROM sessions WHERE email = ? AND token_hash != ?', email, req.tokenHash)
    ]};
  });
  res.json({ok: true});
}));

/* Deletes the signed-in account and everything tied to it, in one transaction. */
app.post('/api/account/delete', requireUser, route(async (req, res) => {
  const email = req.user.email;
  await write(() => {
    const account = accounts().get(email), actor = actorFor(email), changes = [];
    if (!account) throw new RuleError('Please log in again.', 401);
    if (account.role === 'admin' && [...accounts().values()].filter(item => item.role === 'admin').length === 1) {
      throw new RuleError('You are the only admin. Assign another admin before deleting this account.', 409);
    }
    const without = (items, value) => (items || []).filter(item => item !== value);
    const update = (key, id, before, after) => { if (!deepEqual(before, after)) changes.push({key, id, before, after}); };

    for (const [id, other] of accounts()) {
      if (id === email) continue;
      update(ACCOUNTS, id, other, {...other, friends: without(other.friends, email), blocked: without(other.blocked, email), favorites: without(other.favorites, email)});
    }
    for (const [id, message] of data.get('eduplay-direct-messages')) if (message.from === email || message.to === email) update('eduplay-direct-messages', id, message, undefined);
    for (const [id, room] of data.get('eduplay-classrooms')) {
      if (room.hostEmail === email) update('eduplay-classrooms', id, room, undefined);
      else if (room.players?.[email]) { const players = {...room.players}; delete players[email]; update('eduplay-classrooms', id, room, {...room, players}); }
    }
    for (const [id, room] of data.get('eduplay-battle-rooms')) {
      if (room.hostEmail === email || room.targetEmail === email) { update('eduplay-battle-rooms', id, room, undefined); continue; }
      const results = {...(room.results || {})}; delete results[email];
      update('eduplay-battle-rooms', id, room, {...room, teams: {red: without(room.teams?.red, email), blue: without(room.teams?.blue, email)}, invitedEmails: without(room.invitedEmails, email), results});
    }
    for (const [id, entry] of data.get('eduplay-battle-presence')) if (entry.email === email) update('eduplay-battle-presence', id, entry, undefined);
    for (const [id, topic] of data.get('eduplay-teacher-topics')) {
      if (topic.ownerEmail !== email) continue;
      update('eduplay-teacher-topics', id, topic, undefined);
      const entry = auditEntry(actor, 'teacher_topic.delete', {type: 'teacher_topic', id, label: topic.title}, {title: topic.title, status: topic.status, questionCount: topic.questions?.length || 0}, {reason: 'Owner deleted their account'});
      changes.push({key: AUDIT, id: entry.id, before: undefined, after: entry});
    }
    const deleted = auditEntry(actor, 'user.delete', {type: 'user', id: email, label: account.displayName || email}, {role: roleOf(account), year: account.year});
    changes.push({key: AUDIT, id: deleted.id, before: undefined, after: deleted}, {key: ACCOUNTS, id: email, before: account, after: undefined});
    return {changes, statements: [st('DELETE FROM credentials WHERE email = ?', email), st('DELETE FROM sessions WHERE email = ?', email)]};
  });
  res.clearCookie(SESSION_COOKIE, {path: '/'});
  res.json(stateFor(null));
}));

/* Shared-data writes from the page (see backend.js). All or nothing. */
app.post('/api/sync', route(async (req, res) => {
  const email = req.user?.email || null;
  try {
    await write(() => ({changes: planClientChanges(viewerFor(email), req.body?.changes)}));
    res.json({ok: true, seq});
  } catch (error) {
    if (!(error instanceof RuleError)) throw error;
    // Send back the server's copy of the stores involved so the page can undo its local change.
    const viewer = viewerFor(email);
    const keys = isPlainObject(req.body?.changes) ? Object.keys(req.body.changes).filter(key => STORE_KINDS[key]) : [];
    res.status(error.status).json({error: error.message, stores: Object.fromEntries(keys.map(key => [key, viewStore(key, data.get(key), viewer)]))});
  }
}));

app.use('/api', (req, res) => res.status(404).json({error: 'Not found.'}));

/* ---------------- the site ---------------- */
function sendIndex(req, res) {
  const html = pageHtml();
  const boot = JSON.stringify(stateFor(req.user?.email)).replace(/</g, '\\u003c').replace(/\u2028/g, '\\u2028').replace(/\u2029/g, '\\u2029');
  if (!html.includes(BOOT_MARKER)) return res.status(500).send('index.html is missing the backend.js script tag.');
  res.set('Cache-Control', 'no-store').type('html').send(html.replace(BOOT_MARKER, `<script>window.EDUPLAY_BOOT=${boot};window.EDUPLAY_GOOGLE_CLIENT_ID=${JSON.stringify(googleClientId()).replace(/</g, '\\u003c')};</script>${BOOT_MARKER}`));
}
app.get(['/', '/index.html'], sendIndex);
app.get(['/backend.js', '/eduplay-config.js'], (req, res) => res.set('Cache-Control', 'no-cache').sendFile(path.join(ROOT, req.path)));
app.use('/assets', express.static(path.join(ROOT, 'assets'), {maxAge: '1h'}));
// Nothing else in the project folder (server code, database, .git) is served.
app.use((req, res) => res.status(404).type('text').send('Not found'));
app.use((error, req, res, next) => {
  if (res.headersSent) return next(error);
  // Body parsing problems (bad JSON, too large) carry a 4xx status.
  if (error.status >= 400 && error.status < 500) return res.status(error.status).json({error: error.status === 413 ? 'That is too much data to send at once.' : 'Invalid request.'});
  console.error(error);
  if (req.path.startsWith('/api/')) return res.status(500).json({error: 'Something went wrong on the server. Please try again.'});
  res.status(500).type('text').send('EduPlay could not load. Please try again in a moment.');
});
