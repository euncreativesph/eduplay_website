/* End-to-end API tests: starts the real server on a temporary database. Run with `npm test`. */
import {test, before, after} from 'node:test';
import assert from 'node:assert/strict';
import {spawn} from 'node:child_process';
import crypto from 'node:crypto';
import http from 'node:http';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'eduplay-test-'));
const PORT = 18000 + Math.floor(Math.random() * 1000);
const BASE = `http://localhost:${PORT}`;
let server, certsServer;
const serverEnv = () => ({...process.env, EDUPLAY_DB: path.join(dir, 'test.db'), EDUPLAY_ADMIN_EMAILS: 'admin@test.edu',
  GOOGLE_CLIENT_ID: GOOGLE_CLIENT, GOOGLE_CERTS_URL: `http://localhost:${certsServer.address().port}/certs`});
async function startServer(port) {
  const child = spawn(process.execPath, ['server/index.js'], {env: {...serverEnv(), PORT: String(port)}, stdio: ['ignore', 'pipe', 'inherit']});
  await new Promise((resolve, reject) => {
    child.stdout.on('data', chunk => { if (String(chunk).includes('running')) resolve(); });
    child.on('exit', code => reject(new Error(`server exited ${code}`)));
  });
  return child;
}

/* A stand-in for Google's signing keys, so the tests can mint ID tokens. */
const GOOGLE_CLIENT = 'test-client.apps.googleusercontent.com';
const {privateKey, publicKey} = crypto.generateKeyPairSync('rsa', {modulusLength: 2048});
const otherKey = crypto.generateKeyPairSync('rsa', {modulusLength: 2048}).privateKey;
function googleToken(claims, key = privateKey) {
  const now = Math.floor(Date.now() / 1000);
  const part = value => Buffer.from(JSON.stringify(value)).toString('base64url');
  const body = `${part({alg: 'RS256', kid: 'test-key', typ: 'JWT'})}.${part({iss: 'https://accounts.google.com', aud: GOOGLE_CLIENT, iat: now, exp: now + 3600, email_verified: true, ...claims})}`;
  return `${body}.${crypto.sign('RSA-SHA256', Buffer.from(body), key).toString('base64url')}`;
}

before(async () => {
  certsServer = http.createServer((req, res) => res.writeHead(200, {'Content-Type': 'application/json'}).end(JSON.stringify({keys: [{...publicKey.export({format: 'jwk'}), kid: 'test-key', alg: 'RS256', use: 'sig'}]})));
  await new Promise(resolve => certsServer.listen(0, resolve));
  server = await startServer(PORT);
});
after(() => { server.kill(); certsServer.close(); fs.rmSync(dir, {recursive: true, force: true}); });

/* A tiny browser: keeps its own session cookie. */
function client(base = BASE) {
  let cookie = '';
  async function call(method, url, body) {
    const response = await fetch(base + url, {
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
const NUMBERS = {'admin@test.edu': '03-2425-000001', 'alice@test.edu': '03-2425-000002', 'bob@test.edu': '03-2425-000003'};
const signup = (c, email, name = 'Test User', studentNumber = NUMBERS[email] || '03-2425-999999') => c.post('/api/auth/signup', {name, email, studentNumber, year: 1, password: 'password123', guestData: {xp: 5}});
const login = (c, email, password, studentNumber = NUMBERS[email]) => c.post('/api/auth/login', {email, studentNumber, password});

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
  assert.equal((await signup(client(), 'carol@test.edu', 'Carol', '')).status, 400);
  assert.equal((await signup(client(), 'carol@test.edu', 'Carol', 'abc-123')).status, 400);
  assert.equal((await signup(client(), 'carol@test.edu', 'Carol', '0324-25000002')).status, 409);
  assert.equal(res.body.stores['eduplay-accounts']['alice@test.edu'].studentNumber, '03-2425-000002');
  assert.equal(res.body.stores['eduplay-accounts']['admin@test.edu'].studentNumber, undefined);
  assert.ok(!JSON.stringify(res.body).includes('scrypt'));
});

test('login checks the password and student number', async () => {
  const c = client();
  assert.equal((await login(c, 'alice@test.edu', 'wrong-password')).status, 401);
  assert.equal((await login(c, 'alice@test.edu', 'password123', '03-2425-000003')).status, 401);
  assert.equal((await c.post('/api/auth/login', {email: 'alice@test.edu', password: 'password123'})).status, 400);
  const ok = await login(c, 'alice@test.edu', 'password123');
  assert.equal(ok.status, 200);
  assert.equal((await c.state()).email, 'alice@test.edu');
});

test('Google sign-in verifies the token and still requires the student number', async () => {
  const google = (c, body) => c.post('/api/auth/google', body);
  const dana = client(), token = googleToken({email: 'Dana@Test.edu', name: 'Dana Cruz', sub: '1'});
  // No account yet: log in is refused, sign-up creates one with Google's name and no password.
  assert.equal((await google(dana, {credential: token, studentNumber: '03-2425-000010', mode: 'login'})).status, 404);
  assert.equal((await google(dana, {credential: token, studentNumber: '', mode: 'signup', year: 2})).status, 400);
  assert.equal((await google(dana, {credential: token, studentNumber: '03-2425-000002', mode: 'signup', year: 2})).status, 409);
  const created = await google(dana, {credential: token, studentNumber: '03-2425-000010', mode: 'signup', year: 2});
  assert.equal(created.status, 201);
  assert.equal(created.body.created, true);
  const account = created.body.stores['eduplay-accounts']['dana@test.edu'];
  assert.equal(account.displayName, 'Dana Cruz');
  assert.equal(account.studentNumber, '03-2425-000010');
  assert.equal(account.year, 2);
  assert.equal((await login(client(), 'dana@test.edu', 'anything-at-all', '03-2425-000010')).status, 401);

  // Logging in again with Google needs the matching student number.
  assert.equal((await google(client(), {credential: token, studentNumber: '03-2425-000011'})).status, 401);
  const again = client();
  assert.equal((await google(again, {credential: token, studentNumber: '032425000010'})).status, 200);
  assert.equal((await again.state()).email, 'dana@test.edu');

  // A Google-only account can set its first password, then log in with it.
  assert.equal((await again.post('/api/account/password', {currentPassword: '', newPassword: 'danapass123'})).status, 200);
  assert.equal((await again.state()).stores['eduplay-accounts']['dana@test.edu'].signInMethod, undefined);
  assert.equal((await again.post('/api/account/password', {currentPassword: '', newPassword: 'another-pass'})).status, 400);
  assert.equal((await login(client(), 'dana@test.edu', 'danapass123', '03-2425-000010')).status, 200);

  // Existing password accounts can use Google with the same email.
  assert.equal((await google(client(), {credential: googleToken({email: 'bob@test.edu'}), studentNumber: '03-2425-000003'})).status, 200);

  // Bad tokens are refused.
  const refused = async (claims, key) => (await google(client(), {credential: googleToken(claims, key), studentNumber: '03-2425-000010'})).status;
  assert.equal(await refused({email: 'dana@test.edu'}, otherKey), 401);
  assert.equal(await refused({email: 'dana@test.edu', aud: 'someone-else'}), 401);
  assert.equal(await refused({email: 'dana@test.edu', iss: 'https://evil.example'}), 401);
  assert.equal(await refused({email: 'dana@test.edu', exp: Math.floor(Date.now() / 1000) - 3600}), 401);
  assert.equal(await refused({email: 'dana@test.edu', email_verified: false}), 401);
  assert.equal((await google(client(), {credential: 'not-a-token', studentNumber: '03-2425-000010'})).status, 401);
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
  assert.equal((await alice.sync({'eduplay-accounts': {'alice@test.edu': {b: updated, v: {...updated, studentNumber: '99999'}}}})).status, 403);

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
  await login(other, 'bob@test.edu', 'password123');
  assert.equal((await bob.post('/api/account/password', {currentPassword: 'nope-nope', newPassword: 'newpassword1'})).status, 400);
  assert.equal((await bob.post('/api/account/password', {currentPassword: 'password123', newPassword: 'newpassword1'})).status, 200);
  assert.equal((await other.state()).email, null);
  assert.equal((await bob.state()).email, 'bob@test.edu');
  assert.equal((await login(client(), 'bob@test.edu', 'newpassword1')).status, 200);
});

test('deleting an account removes its data everywhere', async () => {
  assert.equal((await bob.post('/api/account/delete')).status, 200);
  const state = await alice.state();
  assert.ok(!state.stores['eduplay-accounts']['bob@test.edu']);
  assert.equal(state.stores['eduplay-direct-messages'].length, 0);
  assert.equal((await login(client(), 'bob@test.edu', 'newpassword1')).status, 401);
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

test('/api/changes reports what changed since a seq, as each viewer may see it', async () => {
  const carol = client(), dave = client();
  assert.equal((await signup(carol, 'carol@test.edu', 'Carol', '03-2425-000020')).status, 201);
  assert.equal((await signup(dave, 'dave@test.edu', 'Dave', '03-2425-000021')).status, 201);
  const start = await carol.state();
  const changes = (c, since = start.seq, role = 'student') => c.get(`/api/changes?since=${since}&role=${role}`);

  const quiet = await changes(carol);
  assert.deepEqual(quiet.body, {email: 'carol@test.edu', seq: start.seq});

  const message = {id: 'message-poll', from: 'dave@test.edu', to: 'carol@test.edu', text: 'Hi Carol', sentAt: '', status: 'pending', readBy: ['dave@test.edu']};
  assert.equal((await dave.sync({'eduplay-direct-messages': {'message-poll': {b: null, v: message}}})).status, 200);
  const moved = await changes(carol);
  assert.ok(moved.body.seq > start.seq);
  assert.equal(moved.body.patch['eduplay-direct-messages']['message-poll'].text, 'Hi Carol');
  assert.equal((await changes(guest, start.seq, '')).body.patch['eduplay-direct-messages']['message-poll'], null);

  // Deletions show up as null.
  const presence = {id: 'tab-1', email: 'dave@test.edu', lastSeen: Date.now()};
  assert.equal((await dave.sync({'eduplay-battle-presence': {'tab-1': {b: null, v: presence}}})).status, 200);
  const mid = (await changes(carol)).body.seq;
  const saved = (await dave.state()).stores['eduplay-battle-presence']['tab-1'];
  assert.equal((await dave.sync({'eduplay-battle-presence': {'tab-1': {b: saved, v: null}}})).status, 200);
  assert.deepEqual((await changes(carol, mid)).body.patch['eduplay-battle-presence'], {'tab-1': null});

  // A role mismatch or an unusable seq gets the full state.
  for (const res of [await changes(carol, start.seq, 'admin'), await changes(carol, 'abc'), await changes(carol, 10 ** 12)]) {
    assert.equal(res.body.full, true);
    assert.ok(res.body.stores['eduplay-accounts']['carol@test.edu']);
  }
  // Signed out elsewhere: the email comes back empty.
  await carol.post('/api/auth/logout');
  assert.equal((await changes(carol, start.seq, '')).body.email, null);
});

test('two server instances share one database without losing writes', async () => {
  const PORT2 = PORT + 1000, second = await startServer(PORT2);
  try {
    const one = client(), two = client(`http://localhost:${PORT2}`);
    assert.equal((await login(one, 'alice@test.edu', 'password123')).status, 200);
    assert.equal((await login(two, 'alice@test.edu', 'password123')).status, 200);
    const mine = (await one.state()).stores['eduplay-accounts']['alice@test.edu'];
    // Twelve edits at once, split across both instances, each adding its own field.
    const results = await Promise.all(Array.from({length: 12}, (_, i) => (i % 2 ? two : one).sync(
      {'eduplay-accounts': {'alice@test.edu': {b: mine, v: {...mine, data: {...mine.data, [`k${i}`]: i}}}}})));
    assert.deepEqual(results.map(r => r.status), Array(12).fill(200));
    for (const c of [one, two]) {
      const data = (await c.state()).stores['eduplay-accounts']['alice@test.edu'].data;
      for (let i = 0; i < 12; i++) assert.equal(data[`k${i}`], i, `k${i}`);
    }
    // An account made on one instance can sign in on the other right away.
    assert.equal((await signup(client(`http://localhost:${PORT2}`), 'erin@test.edu', 'Erin', '03-2425-000030')).status, 201);
    assert.equal((await login(client(), 'erin@test.edu', 'password123', '03-2425-000030')).status, 200);
    assert.equal((await signup(client(), 'erin2@test.edu', 'Erin', '03-2425-000030')).status, 409);
  } finally {
    second.kill();
  }
});
