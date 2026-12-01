import crypto from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import vm from 'node:vm';
import {fileURLToPath} from 'node:url';
import express from 'express';
import {openDatabase, transaction} from './db.js';
import {SESSION_COOKIE, SESSION_DAYS, createRateLimiter, hashPassword, hashToken, newSessionToken, parseCookies, verifyAgainstDummy, verifyPassword} from './auth.js';
import {STORE_KEYS, STORE_KINDS, clone, deepEqual, isPlainObject, merge3, viewEntry, viewStore} from './stores.js';
import {verifyGoogleIdToken} from './google.js';
import {RULES, RuleError, STUDENT_NUMBER, checkInvariants, normalizeUsername, roleOf, studentNumberKey} from './rules.js';

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const PORT = Number(process.env.PORT || 8000);
const DB_FILE = process.env.EDUPLAY_DB || path.join(ROOT, 'data', 'eduplay.db');
const ACCOUNTS = 'eduplay-accounts', AUDIT = 'eduplay-audit-log';
const PRESENCE_TTL_MS = 60 * 1000, BATTLE_ROOM_TTL_MS = 24 * 60 * 60 * 1000;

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

/* ---------------- data ---------------- */
const db = openDatabase(DB_FILE);
const data = new Map(STORE_KEYS.map(key => [key, new Map()]));
for (const row of db.prepare('SELECT store, id, value FROM entries ORDER BY rowid').all()) {
  if (data.has(row.store)) data.get(row.store).set(row.id, JSON.parse(row.value));
}
const sql = {
  upsert: db.prepare(`INSERT INTO entries (store, id, value, updated_at) VALUES (?, ?, ?, ?)
                      ON CONFLICT (store, id) DO UPDATE SET value = excluded.value, updated_at = excluded.updated_at`),
  remove: db.prepare('DELETE FROM entries WHERE store = ? AND id = ?'),
  getCredential: db.prepare('SELECT password_hash FROM credentials WHERE email = ?'),
  setCredential: db.prepare(`INSERT INTO credentials (email, password_hash, updated_at) VALUES (?, ?, ?)
                             ON CONFLICT (email) DO UPDATE SET password_hash = excluded.password_hash, updated_at = excluded.updated_at`),
  deleteCredential: db.prepare('DELETE FROM credentials WHERE email = ?'),
  getSession: db.prepare('SELECT email, expires_at FROM sessions WHERE token_hash = ?'),
  addSession: db.prepare('INSERT INTO sessions (token_hash, email, created_at, expires_at) VALUES (?, ?, ?, ?)'),
  deleteSession: db.prepare('DELETE FROM sessions WHERE token_hash = ?'),
  deleteUserSessions: db.prepare('DELETE FROM sessions WHERE email = ?'),
  deleteOtherSessions: db.prepare('DELETE FROM sessions WHERE email = ? AND token_hash != ?'),
  deleteExpiredSessions: db.prepare('DELETE FROM sessions WHERE expires_at < ?')
};

/* Changes on every commit; browsers compare it to skip a full reload when nothing changed. */
let seq = Date.now();

const accounts = () => data.get(ACCOUNTS);
function viewerFor(email) {
  const account = email ? accounts().get(email) : null;
  return account ? {email, role: roleOf(account)} : {email: null, role: null};
}
function snapshot(viewer) {
  return Object.fromEntries(STORE_KEYS.map(key => [key, viewStore(key, data.get(key), viewer)]));
}
function auditEntry(actor, action, target, before = null, after = null) {
  return {id: `audit-${Date.now()}-${crypto.randomBytes(4).toString('hex')}`, at: new Date().toISOString(), actor, action, target, before, after};
}
function actorFor(email) {
  const account = accounts().get(email);
  return {email, name: account?.displayName || email, role: roleOf(account)};
}

/* Saves changes ([{key, id, before, after}]) plus any extra SQL in one transaction, then notifies browsers. */
function commit(changes, extraSql) {
  if (!changes.length && !extraSql) return;
  const now = new Date().toISOString();
  transaction(db, () => {
    for (const change of changes) {
      if (change.after === undefined) sql.remove.run(change.key, change.id);
      else sql.upsert.run(change.key, change.id, JSON.stringify(change.after), now);
    }
    extraSql?.();
  });
  for (const change of changes) {
    if (change.after === undefined) data.get(change.key).delete(change.id);
    else data.get(change.key).set(change.id, change.after);
  }
  if (changes.length) {
    seq++;
    broadcast(changes);
  }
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

/* ---------------- live updates (Server-Sent Events) ---------------- */
const clients = new Set();
function send(client, event, payload) {
  client.res.write(`id: ${seq}\nevent: ${event}\ndata: ${JSON.stringify(payload)}\n\n`);
}
function broadcast(changes) {
  const roleChanged = new Set(changes.filter(c => c.key === ACCOUNTS && c.before && c.after && roleOf(c.before) !== roleOf(c.after)).map(c => c.id));
  for (const client of clients) {
    if (client.email && roleChanged.has(client.email)) { send(client, 'resync', {}); continue; }
    const viewer = viewerFor(client.email), patch = {};
    for (const change of changes) {
      const was = viewEntry(change.key, change.id, change.before, viewer), now = viewEntry(change.key, change.id, change.after, viewer);
      if (deepEqual(was, now)) continue;
      (patch[change.key] ||= {})[change.id] = now ?? null;
    }
    if (Object.keys(patch).length) send(client, 'patch', patch);
  }
}
function signOutClients(predicate) {
  for (const client of [...clients]) {
    if (!predicate(client)) continue;
    send(client, 'signed-out', {});
    client.res.end();
    clients.delete(client);
  }
}
setInterval(() => { for (const client of clients) client.res.write(': ping\n\n'); }, 25000).unref();

/* Housekeeping: drop stale presence, day-old battle rooms, and expired sessions. */
setInterval(() => {
  const now = Date.now(), changes = [];
  for (const [id, entry] of data.get('eduplay-battle-presence')) if (now - Number(entry.lastSeen || 0) > PRESENCE_TTL_MS) changes.push({key: 'eduplay-battle-presence', id, before: entry, after: undefined});
  for (const [id, room] of data.get('eduplay-battle-rooms')) if (now - Date.parse(room.createdAt || 0) > BATTLE_ROOM_TTL_MS) changes.push({key: 'eduplay-battle-rooms', id, before: room, after: undefined});
  try { commit(changes, () => sql.deleteExpiredSessions.run(now)); } catch (error) { console.error('Cleanup failed:', error); }
}, 20000).unref();

/* ---------------- HTTP ---------------- */
const app = express();
app.disable('x-powered-by');
if (process.env.TRUST_PROXY) app.set('trust proxy', process.env.TRUST_PROXY === 'true' ? true : Number(process.env.TRUST_PROXY) || process.env.TRUST_PROXY);
app.use((req, res, next) => {
  res.set({'X-Content-Type-Options': 'nosniff', 'Referrer-Policy': 'same-origin', 'X-Frame-Options': 'SAMEORIGIN'});
  next();
});
app.use(express.json({limit: '8mb'}));

/* Who is signed in. */
app.use((req, res, next) => {
  const token = parseCookies(req.headers.cookie)[SESSION_COOKIE];
  if (token) {
    const tokenHash = hashToken(token), row = sql.getSession.get(tokenHash);
    if (row && row.expires_at > Date.now() && accounts().has(row.email)) {
      req.user = {email: row.email};
      req.tokenHash = tokenHash;
    }
  }
  next();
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
function startSession(req, res, email) {
  const {token, tokenHash} = newSessionToken(), now = Date.now();
  sql.addSession.run(tokenHash, email, now, now + SESSION_DAYS * 86400 * 1000);
  setSessionCookie(req, res, token);
}
function stateFor(email) {
  const viewer = viewerFor(email);
  return {email: viewer.email, seq, stores: snapshot(viewer)};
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

const loginLimiter = createRateLimiter({limit: 10, windowMs: 15 * 60 * 1000});
const signupLimiter = createRateLimiter({limit: 20, windowMs: 60 * 60 * 1000});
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

/* Creates a student account and signs it in. extraSql runs in the same transaction (e.g. saving the password hash). */
function createAccount(req, res, {name, email, studentNumber, year, method}, extraSql) {
  if (accounts().has(email)) throw new RuleError('An account with that email already exists. Log in instead.', 409);
  if (studentNumberTaken(studentNumber)) throw new RuleError('That student number is already registered. Log in instead.', 409);
  signupLimiter.record(req.ip);
  const guest = isPlainObject(req.body.guestData) && JSON.stringify(req.body.guestData).length < 1024 * 1024 ? req.body.guestData : {};
  const account = {displayName: name, username: createUsername(email), email, studentNumber, year, createdAt: new Date().toISOString(), role: 'student', data: {...guest, year}};
  if (method === 'google') account.signInMethod = 'google';
  const created = auditEntry({email, name, role: 'student'}, 'user.create', {type: 'user', id: email, label: name}, null, {role: 'student', year, ...(method === 'google' ? {method} : {})});
  const changes = [{key: ACCOUNTS, id: email, before: undefined, after: account}, {key: AUDIT, id: created.id, before: undefined, after: created}];
  const promote = bootstrapAdminChanges(email, account);
  if (promote.length) { changes[0].after = promote[0].after; changes.push(promote[1]); }
  commit(changes, extraSql);
  startSession(req, res, email);
  res.status(201).json({...stateFor(email), created: true});
}

/* Login check for the student number. Accounts made before it was required claim one now. */
function studentNumberMatches(account, email, studentNumber) {
  if (!account) return false;
  return account.studentNumber ? studentNumberKey(account.studentNumber) === studentNumberKey(studentNumber) : !studentNumberTaken(studentNumber, email);
}
function finishLogin(req, res, email, studentNumber) {
  const existing = accounts().get(email);
  if (!existing.studentNumber) commit([{key: ACCOUNTS, id: email, before: existing, after: {...existing, studentNumber}}]);
  commit(bootstrapAdminChanges(email, accounts().get(email)));
  startSession(req, res, email);
  res.json(stateFor(email));
}

app.get('/api/state', (req, res) => res.set('Cache-Control', 'no-store').json(stateFor(req.user?.email)));

app.post('/api/auth/signup', route(async (req, res) => {
  const ip = req.ip;
  if (signupLimiter.tooMany(ip)) throw new RuleError('Too many new accounts from this network. Try again later.', 429);
  const name = String(req.body.name || '').trim(), email = String(req.body.email || '').trim().toLowerCase();
  const password = String(req.body.password || ''), year = Number(req.body.year), studentNumber = String(req.body.studentNumber || '').trim();
  if (name.length < 2 || name.length > 70) throw new RuleError('Enter your name to create an account.', 400);
  if (!EMAIL.test(email)) throw new RuleError('Enter a valid email address.', 400);
  checkStudentNumber(studentNumber);
  if (studentNumberTaken(studentNumber)) throw new RuleError('That student number is already registered. Log in instead.', 409);
  if (![1, 2].includes(year)) throw new RuleError('Choose year 1 or year 2.', 400);
  if (password.length < 8 || password.length > 200) throw new RuleError('Choose a password with at least 8 characters.', 400);
  if (accounts().has(email) || sql.getCredential.get(email)) throw new RuleError('An account with that email already exists. Log in instead.', 409);
  const passwordHash = await hashPassword(password);
  createAccount(req, res, {name, email, studentNumber, year, method: 'password'}, () => sql.setCredential.run(email, passwordHash, new Date().toISOString()));
}));

app.post('/api/auth/login', route(async (req, res) => {
  const email = String(req.body.email || '').trim().toLowerCase(), password = String(req.body.password || '');
  const studentNumber = String(req.body.studentNumber || '').trim();
  checkStudentNumber(studentNumber);
  const limitKey = `${req.ip}|${email}`;
  if (loginLimiter.tooMany(limitKey)) throw new RuleError('Too many sign-in attempts. Wait 15 minutes and try again.', 429);
  const credential = sql.getCredential.get(email);
  const existing = accounts().get(email);
  const passwordOk = credential && existing ? await verifyPassword(password, credential.password_hash) : (await verifyAgainstDummy(password), false);
  if (!passwordOk || !studentNumberMatches(existing, email, studentNumber)) {
    loginLimiter.record(limitKey);
    throw new RuleError('That email, student number, and password don’t match. Try again.', 401);
  }
  loginLimiter.clear(limitKey);
  finishLogin(req, res, email, studentNumber);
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
  if (loginLimiter.tooMany(limitKey)) throw new RuleError('Too many sign-in attempts. Wait 15 minutes and try again.', 429);
  const existing = accounts().get(email);

  if (existing) {
    if (!studentNumberMatches(existing, email, studentNumber)) {
      loginLimiter.record(limitKey);
      throw new RuleError('That student number doesn’t match this account. Try again.', 401);
    }
    loginLimiter.clear(limitKey);
    return finishLogin(req, res, email, studentNumber);
  }

  if (req.body.mode !== 'signup') throw new RuleError('No EduPlay account uses this Google email yet. Choose Create account to sign up with Google.', 404);
  if (signupLimiter.tooMany(req.ip)) throw new RuleError('Too many new accounts from this network. Try again later.', 429);
  const year = Number(req.body.year);
  if (![1, 2].includes(year)) throw new RuleError('Choose year 1 or year 2.', 400);
  const name = String(claims.name || email.split('@')[0]).trim().slice(0, 70);
  createAccount(req, res, {name: name.length >= 2 ? name : email.split('@')[0], email, studentNumber, year, method: 'google'});
}));

app.post('/api/auth/logout', route(async (req, res) => {
  if (req.tokenHash) {
    sql.deleteSession.run(req.tokenHash);
    signOutClients(client => client.tokenHash === req.tokenHash);
  }
  res.clearCookie(SESSION_COOKIE, {path: '/'});
  res.json(stateFor(null));
}));

app.post('/api/account/password', requireUser, route(async (req, res) => {
  const email = req.user.email, current = String(req.body.currentPassword || ''), next = String(req.body.newPassword || '');
  if (next.length < 8 || next.length > 200) throw new RuleError('Choose a password with at least 8 characters.', 400);
  const credential = sql.getCredential.get(email);
  // Accounts created with Google have no password yet; they may set one while signed in.
  if (credential && !(await verifyPassword(current, credential.password_hash))) throw new RuleError('Your current password is not correct.', 400);
  const passwordHash = await hashPassword(next);
  const entry = auditEntry(actorFor(email), 'user.password_change', {type: 'user', id: email, label: accounts().get(email)?.displayName || email});
  const changes = [{key: AUDIT, id: entry.id, before: undefined, after: entry}];
  const account = accounts().get(email);
  if (account?.signInMethod === 'google') { const after = {...account}; delete after.signInMethod; changes.push({key: ACCOUNTS, id: email, before: account, after}); }
  commit(changes, () => {
    sql.setCredential.run(email, passwordHash, new Date().toISOString());
    sql.deleteOtherSessions.run(email, req.tokenHash);
  });
  signOutClients(client => client.email === email && client.tokenHash !== req.tokenHash);
  res.json({ok: true});
}));

/* Deletes the signed-in account and everything tied to it, in one transaction. */
app.post('/api/account/delete', requireUser, route(async (req, res) => {
  const email = req.user.email, account = accounts().get(email), actor = actorFor(email), changes = [];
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

  commit(changes, () => {
    sql.deleteCredential.run(email);
    sql.deleteUserSessions.run(email);
  });
  signOutClients(client => client.email === email);
  res.clearCookie(SESSION_COOKIE, {path: '/'});
  res.json(stateFor(null));
}));

/* Shared-data writes from the page (see backend.js). All or nothing. */
app.post('/api/sync', route(async (req, res) => {
  const viewer = viewerFor(req.user?.email);
  try {
    commit(planClientChanges(viewer, req.body?.changes));
    res.json({ok: true});
  } catch (error) {
    if (!(error instanceof RuleError)) throw error;
    // Send back the server's copy of the stores involved so the page can undo its local change.
    const keys = isPlainObject(req.body?.changes) ? Object.keys(req.body.changes).filter(key => STORE_KINDS[key]) : [];
    res.status(error.status).json({error: error.message, stores: Object.fromEntries(keys.map(key => [key, viewStore(key, data.get(key), viewer)]))});
  }
}));

app.get('/api/events', (req, res) => {
  res.writeHead(200, {'Content-Type': 'text/event-stream', 'Cache-Control': 'no-cache, no-transform', 'Connection': 'keep-alive', 'X-Accel-Buffering': 'no'});
  const client = {res, email: req.user?.email || null, tokenHash: req.tokenHash || null};
  clients.add(client);
  res.write('retry: 3000\n\n');
  const since = req.get('last-event-id') || req.query.since;
  if (String(since) !== String(seq)) send(client, 'snapshot', stateFor(client.email));
  req.on('close', () => clients.delete(client));
});

app.use('/api', (req, res) => res.status(404).json({error: 'Not found.'}));

/* ---------------- the site ---------------- */
const INDEX = path.join(ROOT, 'index.html');
const BOOT_MARKER = '<script src="backend.js"></script>';
function sendIndex(req, res) {
  const html = fs.readFileSync(INDEX, 'utf8');
  const boot = JSON.stringify(stateFor(req.user?.email)).replace(/</g, '\\u003c').replace(/\u2028/g, '\\u2028').replace(/\u2029/g, '\\u2029');
  if (!html.includes(BOOT_MARKER)) return res.status(500).send('index.html is missing the backend.js script tag.');
  res.set('Cache-Control', 'no-store').type('html').send(html.replace(BOOT_MARKER, `<script>window.EDUPLAY_BOOT=${boot};window.EDUPLAY_GOOGLE_CLIENT_ID=${JSON.stringify(googleClientId()).replace(/</g, '\\u003c')};</script>${BOOT_MARKER}`));
}
app.get(['/', '/index.html'], sendIndex);
app.get(['/backend.js', '/eduplay-config.js'], (req, res) => res.set('Cache-Control', 'no-cache').sendFile(path.join(ROOT, req.path)));
app.use('/assets', express.static(path.join(ROOT, 'assets'), {maxAge: '1h'}));
// Nothing else in the project folder (server code, database, .git) is served.
app.use((req, res) => res.status(404).type('text').send('Not found'));

const server = app.listen(PORT, () => console.log(`EduPlay is running at http://localhost:${PORT}  (data: ${path.relative(ROOT, DB_FILE) || DB_FILE})`));
const shutdown = () => {
  for (const client of clients) client.res.end();
  server.close(() => { db.close(); process.exit(0); });
  setTimeout(() => process.exit(0), 2000).unref();
};
process.on('SIGINT', shutdown);
process.on('SIGTERM', shutdown);
