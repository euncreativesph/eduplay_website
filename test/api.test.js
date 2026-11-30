/* End-to-end API tests: starts the real server on a temporary database. Run with `npm test`. */
import {test, before, after} from 'node:test';
import assert from 'node:assert/strict';
import {spawn} from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'eduplay-test-'));
const PORT = 18000 + Math.floor(Math.random() * 1000);
const BASE = `http://localhost:${PORT}`;
let server;

before(async () => {
  server = spawn(process.execPath, ['server/index.js'], {
    env: {...process.env, PORT: String(PORT), EDUPLAY_DB: path.join(dir, 'test.db'), EDUPLAY_ADMIN_EMAILS: 'admin@test.edu'},
    stdio: ['ignore', 'pipe', 'inherit']
  });
  await new Promise((resolve, reject) => {
    server.stdout.on('data', chunk => { if (String(chunk).includes('running')) resolve(); });
    server.on('exit', code => reject(new Error(`server exited ${code}`)));
  });
});
after(() => { server.kill(); fs.rmSync(dir, {recursive: true, force: true}); });

/* A tiny browser: keeps its own session cookie. */
function client() {
  let cookie = '';
  async function call(method, url, body) {
    const response = await fetch(BASE + url, {
      method,
      headers: {...(body ? {'Content-Type': 'application/json'} : {}), ...(cookie ? {cookie} : {})},
      body: body ? JSON.stringify(body) : undefined
    });
    const set = response.headers.get('set-cookie');
    if (set) cookie = set.split(';')[0].endsWith('=') ? '' : set.split(';')[0];
    const text = await response.text();
    let json; try { json = JSON.parse(text); } catch { json = text; }
    return {status: response.status, body: json};
  }
  return {
    get: url => call('GET', url),
    post: (url, body = {}) => call('POST', url, body),
    sync: changes => call('POST', '/api/sync', {changes}),
    state: async () => (await call('GET', '/api/state')).body
  };
}
const signup = (c, email, name = 'Test User') => c.post('/api/auth/signup', {name, email, year: 1, password: 'password123', guestData: {xp: 5}});

const admin = client(), alice = client(), bob = client(), guest = client();

test('sign-up creates accounts, hides password data, and promotes the bootstrap admin', async () => {
  assert.equal((await signup(admin, 'admin@test.edu', 'Admin')).status, 201);
  const res = await signup(alice, 'alice@test.edu', 'Alice');
  assert.equal(res.status, 201);
  assert.equal(res.body.email, 'alice@test.edu');
  assert.equal(res.body.stores['eduplay-accounts']['alice@test.edu'].data.xp, 5);
  assert.equal(res.body.stores['eduplay-accounts']['alice@test.edu'].role, 'student');
  assert.equal(res.body.stores['eduplay-accounts']['admin@test.edu'].role, 'admin');
  assert.equal((await signup(bob, 'bob@test.edu', 'Bob')).status, 201);
  assert.equal((await signup(client(), 'alice@test.edu')).status, 409);
  assert.ok(!JSON.stringify(res.body).includes('scrypt'));
});

test('login checks the password', async () => {
  const c = client();
  assert.equal((await c.post('/api/auth/login', {email: 'alice@test.edu', password: 'wrong-password'})).status, 401);
  const ok = await c.post('/api/auth/login', {email: 'alice@test.edu', password: 'password123'});
  assert.equal(ok.status, 200);
  assert.equal((await c.state()).email, 'alice@test.edu');
});

test('a student can edit their own profile but not their role or someone else', async () => {
  const accounts = (await alice.state()).stores['eduplay-accounts'];
  const mine = accounts['alice@test.edu'];
  assert.equal((await alice.sync({'eduplay-accounts': {'alice@test.edu': {b: mine, v: {...mine, displayName: 'Alice A', data: {...mine.data, xp: 50}}}}})).status, 200);
  const updated = (await alice.state()).stores['eduplay-accounts']['alice@test.edu'];
  assert.equal(updated.displayName, 'Alice A');
  assert.equal(updated.data.xp, 50);

  const selfPromote = await alice.sync({'eduplay-accounts': {'alice@test.edu': {b: updated, v: {...updated, role: 'admin'}}}});
  assert.equal(selfPromote.status, 403);
  assert.equal(selfPromote.body.stores['eduplay-accounts']['alice@test.edu'].role, 'student');

  const bobAccount = accounts['bob@test.edu'];
  assert.equal((await alice.sync({'eduplay-accounts': {'bob@test.edu': {b: bobAccount, v: {...bobAccount, displayName: 'Hacked'}}}})).status, 403);
});

test('friendship is mutual and limited to yourself', async () => {
  const accounts = (await alice.state()).stores['eduplay-accounts'];
  const a = accounts['alice@test.edu'], b = accounts['bob@test.edu'];
  const res = await alice.sync({'eduplay-accounts': {
    'alice@test.edu': {b: a, v: {...a, friends: ['bob@test.edu']}},
    'bob@test.edu': {b, v: {...b, friends: ['alice@test.edu']}}
  }});
  assert.equal(res.status, 200);
  assert.deepEqual((await bob.state()).stores['eduplay-accounts']['bob@test.edu'].friends, ['alice@test.edu']);
});

test('concurrent edits to different fields are merged, not overwritten', async () => {
  const stale = (await bob.state()).stores['eduplay-accounts']['bob@test.edu'];
  // Alice unfriends Bob while Bob (with an older copy) earns XP.
  const now = (await alice.state()).stores['eduplay-accounts'];
  await alice.sync({'eduplay-accounts': {
    'alice@test.edu': {b: now['alice@test.edu'], v: {...now['alice@test.edu'], friends: []}},
    'bob@test.edu': {b: now['bob@test.edu'], v: {...now['bob@test.edu'], friends: []}}
  }});
  assert.equal((await bob.sync({'eduplay-accounts': {'bob@test.edu': {b: stale, v: {...stale, data: {...stale.data, xp: 99}}}}})).status, 200);
  const result = (await bob.state()).stores['eduplay-accounts']['bob@test.edu'];
  assert.equal(result.data.xp, 99);
  assert.deepEqual(result.friends, []);
});

test('messages are private to the two people and stamped by the server', async () => {
  const message = {id: 'message-1', from: 'alice@test.edu', to: 'bob@test.edu', text: 'Hi Bob', sentAt: '2000-01-01', status: 'accepted', readBy: ['alice@test.edu', 'bob@test.edu']};
  assert.equal((await alice.sync({'eduplay-direct-messages': {'message-1': {b: null, v: message}}})).status, 200);
  const bobView = (await bob.state()).stores['eduplay-direct-messages'];
  assert.equal(bobView.length, 1);
  assert.equal(bobView[0].status, 'pending'); // not friends any more, so it is a request
  assert.deepEqual(bobView[0].readBy, ['alice@test.edu']);
  assert.notEqual(bobView[0].sentAt, '2000-01-01');
  assert.equal((await admin.state()).stores['eduplay-direct-messages'].length, 0);
  assert.equal((await guest.state()).stores['eduplay-direct-messages'].length, 0);

  const forged = {...message, id: 'message-2', from: 'bob@test.edu', to: 'alice@test.edu'};
  assert.equal((await alice.sync({'eduplay-direct-messages': {'message-2': {b: null, v: forged}}})).status, 403);

  const pending = bobView[0];
  assert.equal((await bob.sync({'eduplay-direct-messages': {'message-1': {b: pending, v: {...pending, status: 'accepted', readBy: [...pending.readBy, 'bob@test.edu'], seenAt: 'whenever'}}}})).status, 200);
  const seen = (await bob.state()).stores['eduplay-direct-messages'][0];
  assert.notEqual(seen.seenAt, 'whenever'); // the server sets the time
  assert.equal((await alice.sync({'eduplay-direct-messages': {'message-1': {b: seen, v: {...seen, text: 'Edited'}}}})).status, 403);
});

test('only admins change roles, and the last admin stays', async () => {
  const accounts = (await admin.state()).stores['eduplay-accounts'];
  const a = accounts['alice@test.edu'];
  assert.equal((await admin.sync({'eduplay-accounts': {'alice@test.edu': {b: a, v: {...a, role: 'teacher'}}}})).status, 200);
  const updated = (await alice.state()).stores['eduplay-accounts']['alice@test.edu'];
  assert.equal(updated.role, 'teacher');
  assert.equal(updated.roleUpdatedBy, 'admin@test.edu');

  const me = accounts['admin@test.edu'];
  const demote = await admin.sync({'eduplay-accounts': {'admin@test.edu': {b: me, v: {...me, role: 'student'}}}});
  assert.equal(demote.status, 403);
  assert.match(demote.body.error, /admin is required/);
});

test('teacher topics: owners only; drafts hidden from students', async () => {
  const topic = {id: 'teacher-1', title: 'Loops review', kind: 'quiz', subjectId: 'prog', term: 'first', status: 'draft', ownerEmail: 'alice@test.edu', questions: [{q: 'What repeats code?', o: ['A loop', 'A variable'], a: 0, level: 'easy'}]};
  assert.equal((await bob.sync({'eduplay-teacher-topics': {'teacher-1': {b: null, v: {...topic, ownerEmail: 'bob@test.edu'}}}})).status, 403);
  assert.equal((await alice.sync({'eduplay-teacher-topics': {'teacher-1': {b: null, v: topic}}})).status, 200);
  assert.equal(Object.keys((await bob.state()).stores['eduplay-teacher-topics']).length, 0);
  assert.equal((await alice.sync({'eduplay-teacher-topics': {'teacher-1': {b: topic, v: {...topic, status: 'published'}}}})).status, 200);
  assert.equal((await bob.state()).stores['eduplay-teacher-topics']['teacher-1'].status, 'published');
  assert.equal((await admin.sync({'eduplay-teacher-topics': {'teacher-1': {b: {...topic, status: 'published'}, v: null}}})).status, 403);
});

test('semester setup and premade content are admin-only', async () => {
  const term = {activeTerm: 'second', schoolYear: '2026-2027', firstSemesterSubjectIds: []};
  assert.equal((await alice.sync({'eduplay-academic-term': {_: {b: null, v: term}}})).status, 403);
  assert.equal((await admin.sync({'eduplay-academic-term': {_: {b: null, v: term}}})).status, 200);
  assert.equal((await guest.state()).stores['eduplay-academic-term'].activeTerm, 'second');
});

test('the audit trail is append-only, admin-only, and records the real actor', async () => {
  const entry = {id: 'audit-1-abc', action: 'question_bank.import', target: {type: 'question_bank', id: 'x.pdf'}, actor: {email: 'someone@else.edu', role: 'admin'}};
  assert.equal((await alice.sync({'eduplay-audit-log': {'audit-1-abc': {b: null, v: entry}}})).status, 200);
  assert.equal((await alice.state()).stores['eduplay-audit-log'].length, 0);
  const log = (await admin.state()).stores['eduplay-audit-log'];
  const saved = log.find(item => item.id === 'audit-1-abc');
  assert.equal(saved.actor.email, 'alice@test.edu');
  assert.ok(log.some(item => item.action === 'user.create'));
  assert.ok(log.some(item => item.action === 'user.role_change' && item.actor.email === 'system'));
  assert.equal((await admin.sync({'eduplay-audit-log': {'audit-1-abc': {b: saved, v: null}}})).status, 403);
});

test('guests cannot change shared data', async () => {
  const before = (await guest.state()).stores['eduplay-academic-term'];
  assert.equal((await guest.sync({'eduplay-academic-term': {_: {b: before, v: {...before, activeTerm: 'midyear'}}}})).status, 200);
  assert.equal((await guest.state()).stores['eduplay-academic-term'].activeTerm, 'second');
});

test('password change signs other sessions out', async () => {
  const other = client();
  await other.post('/api/auth/login', {email: 'bob@test.edu', password: 'password123'});
  assert.equal((await bob.post('/api/account/password', {currentPassword: 'nope-nope', newPassword: 'newpassword1'})).status, 400);
  assert.equal((await bob.post('/api/account/password', {currentPassword: 'password123', newPassword: 'newpassword1'})).status, 200);
  assert.equal((await other.state()).email, null);
  assert.equal((await bob.state()).email, 'bob@test.edu');
  assert.equal((await client().post('/api/auth/login', {email: 'bob@test.edu', password: 'newpassword1'})).status, 200);
});

test('deleting an account removes its data everywhere', async () => {
  assert.equal((await bob.post('/api/account/delete')).status, 200);
  const state = await alice.state();
  assert.ok(!state.stores['eduplay-accounts']['bob@test.edu']);
  assert.equal(state.stores['eduplay-direct-messages'].length, 0);
  assert.equal((await client().post('/api/auth/login', {email: 'bob@test.edu', password: 'newpassword1'})).status, 401);
});

test('cross-site and non-JSON writes are refused', async () => {
  const res = await fetch(BASE + '/api/auth/logout', {method: 'POST', headers: {'Content-Type': 'text/plain'}, body: '{}'});
  assert.equal(res.status, 403);
  const cross = await fetch(BASE + '/api/auth/logout', {method: 'POST', headers: {'Content-Type': 'application/json', Origin: 'https://evil.example'}, body: '{}'});
  assert.equal(cross.status, 403);
});

test('the site is served with boot data, and private files are not', async () => {
  const html = await (await fetch(BASE + '/')).text();
  assert.ok(html.includes('window.EDUPLAY_BOOT='));
  assert.equal((await fetch(BASE + '/backend.js')).status, 200);
  assert.equal((await fetch(BASE + '/assets/ccs-logo.png')).status, 200);
  for (const file of ['/server/index.js', '/data/eduplay.db', '/package.json', '/.git/config', '/README.md']) {
    assert.equal((await fetch(BASE + file)).status, 404, file);
  }
});
