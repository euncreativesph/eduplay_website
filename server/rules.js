import {deepEqual, isPlainObject} from './stores.js';

/*
 * Server-side permission checks. Every change a browser sends is checked here against the
 * role stored on the server, so editing browser storage or calling the API directly cannot
 * get around them.
 *
 * A rule receives one changed entry (before -> after) and either:
 *   - returns nothing        accept the change
 *   - returns {replace: x}   accept, but save x (for example with server-set timestamps)
 *   - returns {ignore: true} silently keep the server's copy (harmless housekeeping, like
 *                            pruning someone else's stale presence entry)
 *   - throws RuleError       reject the whole request with this message
 */
export class RuleError extends Error {
  constructor(message, status = 403) { super(message); this.status = status; }
}

export const ROLES = ['student', 'teacher', 'admin'];
const TERMS = ['first', 'second', 'midyear'];
const ROLE_FIELDS = ['role', 'roleUpdatedAt', 'roleUpdatedBy'];
const MB = 1024 * 1024;

export const roleOf = account => ROLES.includes(account?.role) ? account.role : 'student';
const fail = message => { throw new RuleError(message); };
const size = value => Buffer.byteLength(JSON.stringify(value ?? null));
const changedKeys = (before, after) => [...new Set([...Object.keys(before || {}), ...Object.keys(after || {})])].filter(key => !deepEqual(before?.[key], after?.[key]));
const list = value => Array.isArray(value) ? value : [];
const setDiff = (before, after) => ({added: list(after).filter(x => !list(before).includes(x)), removed: list(before).filter(x => !list(after).includes(x))});
const onlySelf = (items, me) => items.every(item => item === me);
const text = (value, min, max) => typeof value === 'string' && value.trim().length >= min && value.trim().length <= max;

export function isBlocked(accounts, a, b) {
  return list(accounts.get(a)?.blocked).includes(b) || list(accounts.get(b)?.blocked).includes(a);
}

/* Student numbers: 5 to 20 characters of digits and dashes. Compared on digits only. */
export const STUDENT_NUMBER = /^\d[\d-]{3,18}\d$/;
export const studentNumberKey = value => String(value || '').replace(/\D/g, '');

export function normalizeUsername(value) {
  return String(value || '').trim().replace(/^@/, '').toLowerCase();
}

/* ---------------- accounts ---------------- */
function accountRule(id, before, after, ctx) {
  if (!before) fail('New accounts are created by signing up.');
  if (!after) fail('Delete an account from Settings → Delete account.');
  const {me} = ctx, changed = changedKeys(before, after);

  if (changed.some(key => ROLE_FIELDS.includes(key))) {
    if (ctx.role !== 'admin') fail('Only admins can change roles.');
    if (!ROLES.includes(after.role)) fail('Choose Student, Teacher, or Admin.');
    after.roleUpdatedBy = me;
    after.roleUpdatedAt = ctx.now;
  }

  if (id === me) {
    if (changed.includes('email') || changed.includes('createdAt')) fail('Your account email and creation date can’t be changed.');
    if (changed.includes('studentNumber')) fail('Your student number can’t be changed. Ask an admin if it is wrong.');
    if (changed.includes('displayName') && !text(after.displayName, 1, 70)) fail('Use a name with up to 70 characters.');
    if (changed.includes('username')) {
      const handle = normalizeUsername(after.username);
      if (!/^[a-z0-9_]{3,20}$/.test(handle)) fail('Use a username of 3 to 20 letters, numbers, or underscores.');
      for (const [email, account] of ctx.accounts) if (email !== me && normalizeUsername(account.username) === handle) fail('That username is already taken.');
    }
    if (changed.includes('year') && ![1, 2].includes(Number(after.year))) fail('Year level must be 1 or 2.');
    if (changed.includes('friends')) {
      for (const friend of setDiff(before.friends, after.friends).added) {
        if (friend === me || !ctx.accounts.has(friend)) fail('Choose a classmate account first.');
        if (isBlocked(ctx.accounts, me, friend)) fail('You can’t add a blocked player.');
      }
    }
    if (changed.includes('profilePicture') && after.profilePicture && !(typeof after.profilePicture === 'string' && after.profilePicture.startsWith('data:image/') && after.profilePicture.length < 2 * MB)) fail('That profile photo is too large or not an image.');
    if (changed.includes('data') && !isPlainObject(after.data)) fail('Your progress data is not valid.');
    if (changed.includes('settings') && !isPlainObject(after.settings)) fail('Your settings are not valid.');
    if (size(after) > 6 * MB) fail('Your profile is too large to save. Remove some custom questions or use a smaller photo.');
    return {replace: after};
  }

  // Someone else's account: only friendship links to yourself, plus roles for admins.
  for (const key of changed) {
    if (ROLE_FIELDS.includes(key)) continue;
    if (key === 'friends') {
      const {added, removed} = setDiff(before.friends, after.friends);
      if (!onlySelf(added, me) || !onlySelf(removed, me)) fail('You can only change your own friendships.');
      if (added.length && (isBlocked(ctx.accounts, me, id) || !list(ctx.accounts.get(me)?.friends).includes(id))) fail('You can’t add this player.');
      continue;
    }
    if (key === 'favorites' || key === 'blocked') {
      const {added, removed} = setDiff(before[key], after[key]);
      if (added.length || !onlySelf(removed, me)) fail('You can only change your own profile.');
      continue;
    }
    fail('You can only change your own profile.');
  }
  return {replace: after};
}

/* ---------------- direct messages ---------------- */
function messageRule(id, before, after, ctx) {
  const {me} = ctx;
  if (!after) fail('Messages can’t be deleted.');
  if (!before) {
    const to = after.to;
    if (after.from !== me) fail('You can only send messages as yourself.');
    if (to === me || !ctx.accounts.has(to)) fail('That player no longer exists.');
    if (!text(after.text, 1, 1000)) fail('Messages must be 1 to 1000 characters.');
    if (isBlocked(ctx.accounts, me, to)) fail('You can’t message a blocked player.');
    const friends = list(ctx.accounts.get(me)?.friends).includes(to);
    const pairAccepted = [...ctx.storeBefore.values()].some(m => ((m.from === me && m.to === to) || (m.from === to && m.to === me)) && (!m.status || m.status === 'accepted'));
    return {replace: {id, from: me, to, text: String(after.text).trim(), sentAt: ctx.now, status: friends || pairAccepted ? 'accepted' : 'pending', readBy: [me]}};
  }
  if (before.from !== me && before.to !== me) fail('You can only update your own conversations.');
  for (const key of changedKeys(before, after)) {
    if (key === 'readBy') {
      const {added, removed} = setDiff(before.readBy, after.readBy);
      if (removed.length || !onlySelf(added, me)) fail('You can only mark messages as read for yourself.');
    } else if (key === 'status') {
      if (before.status !== 'pending' || !['accepted', 'declined'].includes(after.status)) fail('That message request is no longer available.');
      if (after.status === 'declined' && before.to !== me) fail('Only the recipient can decline a request.');
    } else if (key === 'seenAt') {
      if (before.to !== me) fail('Only the recipient can mark a message as seen.');
      after.seenAt = before.seenAt || ctx.now;
    } else fail('Sent messages can’t be edited.');
  }
}

/* ---------------- classroom rooms (teacher-hosted) ---------------- */
function classroomRule(id, before, after, ctx) {
  const {me} = ctx;
  if (!before) {
    if (ctx.role !== 'teacher') fail('Only teachers can host review games.');
    if (after.hostEmail !== me || after.code !== id || !/^[A-Z0-9]{6}$/.test(id)) fail('This room is not valid.');
    if (!Array.isArray(after.questions) || after.questions.length > 100) fail('Rooms can have up to 100 questions.');
    if (size(after) > 2 * MB) fail('This room is too large.');
    return;
  }
  if (!after) {
    if (before.hostEmail !== me) fail('Only the teacher who created this room can delete it.');
    return;
  }
  if (before.hostEmail === me) {
    if (after.hostEmail !== me || after.code !== before.code) fail('A room’s host and code can’t be changed.');
    if (!['waiting', 'live', 'closed'].includes(after.status)) fail('Unknown room status.');
    return;
  }
  const changed = changedKeys(before, after);
  if (changed.some(key => key !== 'players')) fail('Only the teacher who created this room can change it.');
  const players = changedKeys(before.players, after.players);
  if (!onlySelf(players, me)) fail('You can only update your own place in a room.');
  if (!before.players?.[me] && before.status === 'closed') fail('This room has ended.');
  if (!after.players?.[me]) return;
  if (size(after.players[me]) > 2.5 * MB) fail('Your room entry is too large.');
}

/* ---------------- battle rooms (student 1v1 / group) ---------------- */
function battleRoomRule(id, before, after, ctx) {
  const {me} = ctx;
  if (!before) {
    if (after.hostEmail !== me || after.code !== id || !['duel', 'group'].includes(after.type)) fail('This battle room is not valid.');
    if (after.targetEmail && isBlocked(ctx.accounts, me, after.targetEmail)) fail('You can’t invite a blocked player to a battle.');
    return;
  }
  if (!after) {
    if (before.hostEmail === me || before.targetEmail === me) return;
    return {ignore: true}; // stale-room cleanup by other browsers; the server sweeper handles it
  }
  if (before.hostEmail === me) {
    if (after.hostEmail !== me || after.code !== before.code || after.type !== before.type) fail('A battle room’s host, code, and type can’t be changed.');
    return;
  }
  const changed = changedKeys(before, after);
  if (changed.some(key => !['teams', 'invitedEmails', 'status', 'acceptedAt', 'closedAt', 'results'].includes(key))) fail('Only the host can change this battle room.');
  const involved = before.targetEmail === me || list(before.invitedEmails).includes(me) || [...list(before.teams?.red), ...list(before.teams?.blue)].includes(me) || before.status === 'open';
  if (!involved) fail('That battle is no longer available.');
  if (isBlocked(ctx.accounts, me, before.hostEmail)) fail('You can’t join a battle with a blocked player.');
  if (changed.includes('teams')) {
    for (const team of ['red', 'blue']) {
      const {added, removed} = setDiff(before.teams?.[team], after.teams?.[team]);
      if (!added.every(email => email === me || email === before.hostEmail) || !onlySelf(removed, me)) fail('You can only move yourself between teams.');
    }
  }
  if (changed.includes('invitedEmails')) {
    const {added, removed} = setDiff(before.invitedEmails, after.invitedEmails);
    if (added.length || !onlySelf(removed, me)) fail('Only the host can invite players.');
  }
  if (changed.includes('results') && !onlySelf(changedKeys(before.results, after.results), me)) fail('You can only save your own battle result.');
  if (changed.includes('status') && !['ready', 'declined', 'closed'].includes(after.status)) fail('Unknown battle status.');
}

/* ---------------- who is online in the battle lounge ---------------- */
function presenceRule(id, before, after, ctx) {
  const {me} = ctx;
  if (!after) return before.email === me ? undefined : {ignore: true};
  if (after.email !== me || (before && before.email !== me)) return {ignore: true};
  const account = ctx.accounts.get(me) || {};
  return {replace: {id, email: me, displayName: String(account.displayName || 'EduPlay Player').slice(0, 70), year: Number(account.year || 1), lastSeen: Date.parse(ctx.now)}};
}

/* ---------------- teacher topics and premade content ---------------- */
function validateManagedItem(id, item) {
  if (item.id !== id) fail('This item is not valid.');
  if (!text(item.title, 3, 80)) fail('Use a title with 3 to 80 characters.');
  if (item.description && String(item.description).length > 300) fail('Keep the description under 300 characters.');
  if (!['quiz', 'game'].includes(item.kind)) fail('Choose Quiz or Game.');
  if (![...TERMS, 'all'].includes(item.term)) fail('Choose a term.');
  if (!['draft', 'published'].includes(item.status)) fail('Unknown status.');
  if (!Array.isArray(item.questions) || item.questions.length < 1 || item.questions.length > 50) fail('Use 1 to 50 questions.');
  item.questions.forEach((question, index) => {
    const ok = isPlainObject(question) && text(question.q, 5, 2000) && Array.isArray(question.o) && question.o.length >= 2 && question.o.length <= 4 && question.o.every(choice => text(choice, 1, 500)) && Number.isInteger(question.a) && question.a >= 0 && question.a < question.o.length;
    if (!ok) fail(`Question ${index + 1} is not valid.`);
  });
  if (size(item) > MB) fail('This item is too large.');
}

function teacherTopicRule(id, before, after, ctx) {
  if (ctx.role !== 'teacher') fail('Only teachers can manage teacher topics.');
  if (before && before.ownerEmail !== ctx.me) fail('Teachers can only manage topics they created.');
  if (after) {
    if (after.ownerEmail !== ctx.me) fail('Teachers can only manage topics they created.');
    validateManagedItem(id, after);
  }
}

function premadeRule(id, before, after, ctx) {
  if (ctx.role !== 'admin') fail('Only admins can manage premade games and quizzes.');
  if (after) validateManagedItem(id, after);
}

/* ---------------- semester setup ---------------- */
function termRule(id, before, after, ctx) {
  if (ctx.role !== 'admin') fail('Only admins can change semester settings.');
  if (!after) fail('Semester settings can’t be deleted.');
  if (!TERMS.includes(after.activeTerm)) fail('Choose a valid active term.');
  if (after.schoolYear && !/^\d{4}-\d{4}$/.test(after.schoolYear)) fail('Enter the school year like 2026-2027, or leave it blank.');
  if (!Array.isArray(after.firstSemesterSubjectIds) || after.firstSemesterSubjectIds.length > 100 || !after.firstSemesterSubjectIds.every(item => typeof item === 'string')) fail('Choose valid subjects.');
  return {replace: {...after, updatedAt: ctx.now, updatedBy: ctx.me}};
}

/* ---------------- audit trail: append-only, stamped by the server ---------------- */
function auditRule(id, before, after, ctx) {
  if (before) fail('Audit entries can’t be edited or deleted.');
  if (!/^audit-[\w-]{1,80}$/.test(id)) fail('This audit entry is not valid.');
  if (typeof after.action !== 'string' || after.action.length > 64) fail('This audit entry is not valid.');
  if (size(after) > 64 * 1024) fail('This audit entry is too large.');
  const account = ctx.accounts.get(ctx.me);
  return {replace: {
    id,
    at: ctx.now,
    actor: {email: ctx.me, name: account?.displayName || ctx.me, role: ctx.role},
    action: after.action,
    target: isPlainObject(after.target) ? after.target : null,
    before: after.before ?? null,
    after: after.after ?? null
  }};
}

export const RULES = {
  'eduplay-accounts': accountRule,
  'eduplay-direct-messages': messageRule,
  'eduplay-classrooms': classroomRule,
  'eduplay-battle-rooms': battleRoomRule,
  'eduplay-battle-presence': presenceRule,
  'eduplay-teacher-topics': teacherTopicRule,
  'eduplay-premade-content': premadeRule,
  'eduplay-academic-term': termRule,
  'eduplay-audit-log': auditRule
};

/* Checks that hold across the whole change set. */
export function checkInvariants(accountsBefore, accountsAfter) {
  const admins = map => [...map.values()].filter(account => account.role === 'admin').length;
  if (admins(accountsBefore) > 0 && admins(accountsAfter) === 0) fail('At least one admin is required. Promote another admin first.');
}
