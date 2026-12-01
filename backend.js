/*
 * EduPlay backend connector. Loaded by index.html before the app script.
 *
 * The app reads and writes its shared data (accounts, messages, rooms, topics, semester,
 * audit trail) through EduStore, which has the same getItem/setItem/removeItem calls as
 * localStorage:
 *
 *   - Served by the EduPlay server (npm start): the data comes from the server. Reads are
 *     answered instantly from a local copy; each write sends only the items that changed
 *     to /api/sync, where the server checks permissions and saves to the database. Changes made
 *     by other people are picked up by polling /api/changes (every few seconds while the page is
 *     in use, less often when idle, not at all while the tab is hidden) and are announced with
 *     the same `storage` events the app already listens to. A rejected write is undone and
 *     explained in a toast.
 *   - Opened as a plain file or with Live Server (no server): EduStore falls back to
 *     localStorage and the app works as the original browser-only prototype.
 *
 * EduBackend handles sign-up, login, logout, password changes, and account deletion.
 */
(function () {
  'use strict';
  const KINDS = {
    'eduplay-accounts': 'map',
    'eduplay-direct-messages': 'list',
    'eduplay-classrooms': 'map',
    'eduplay-battle-rooms': 'map',
    'eduplay-battle-presence': 'map',
    'eduplay-teacher-topics': 'map',
    'eduplay-premade-content': 'map',
    'eduplay-academic-term': 'doc',
    'eduplay-audit-log': 'list'
  };
  const DOC_ID = '_';
  const boot = window.EDUPLAY_BOOT;
  const online = !!(boot && boot.stores && /^https?:$/.test(location.protocol));
  delete window.EDUPLAY_BOOT;

  if (!online) {
    window.EduStore = {
      getItem: key => localStorage.getItem(key),
      setItem: (key, value) => localStorage.setItem(key, value),
      removeItem: key => localStorage.removeItem(key)
    };
    window.EduBackend = {online: false, email: null};
    return;
  }

  /* ---------- helpers (same shapes as server/stores.js) ---------- */
  const isObject = value => value !== null && typeof value === 'object' && !Array.isArray(value);
  function deepEqual(a, b) {
    if (a === b) return true;
    if (typeof a !== typeof b || a === null || b === null || typeof a !== 'object') return false;
    if (Array.isArray(a) !== Array.isArray(b)) return false;
    if (Array.isArray(a)) return a.length === b.length && a.every((item, i) => deepEqual(item, b[i]));
    const keysA = Object.keys(a).filter(k => a[k] !== undefined), keysB = Object.keys(b).filter(k => b[k] !== undefined);
    return keysA.length === keysB.length && keysA.every(k => deepEqual(a[k], b[k]));
  }
  function toEntries(key, value) {
    const kind = KINDS[key], entries = new Map();
    if (kind === 'doc') { if (isObject(value)) entries.set(DOC_ID, value); }
    else if (kind === 'list') { if (Array.isArray(value)) value.forEach(item => { if (isObject(item) && typeof item.id === 'string') entries.set(item.id, item); }); }
    else if (isObject(value)) Object.keys(value).forEach(id => { if (value[id] != null) entries.set(id, value[id]); });
    return entries;
  }
  function fromEntries(key, entries) {
    const kind = KINDS[key];
    if (kind === 'doc') return entries.get(DOC_ID) ?? null;
    if (kind === 'list') return [...entries.values()];
    return Object.fromEntries(entries);
  }
  function notify(message) {
    if (typeof window.toast === 'function') window.toast(message); else console.warn('EduPlay:', message);
  }

  /* ---------- local copy ---------- */
  // base  = what this page believes the server has (as this user is allowed to see it)
  // cache = base plus this page's changes not yet confirmed
  let email = boot.email ?? null, seq = boot.seq;
  const base = {}, cache = {}, strings = {};
  const pendingKeys = new Set();
  function load(stores) {
    Object.keys(KINDS).forEach(key => {
      base[key] = toEntries(key, stores[key]);
      cache[key] = toEntries(key, stores[key]);
      strings[key] = undefined;
    });
    pendingKeys.clear();
  }
  load(boot.stores);

  /* Tells the app a store changed (it already listens for `storage` events). Batched per frame. */
  const changedKeys = new Set();
  let announceTimer = null;
  function announce(key) {
    changedKeys.add(key);
    if (announceTimer) return;
    announceTimer = setTimeout(() => {
      announceTimer = null;
      const keys = [...changedKeys];
      changedKeys.clear();
      keys.forEach(k => window.dispatchEvent(new StorageEvent('storage', {key: k, newValue: EduStore.getItem(k)})));
    }, 50);
  }

  /* Applies server data. Items this page changed but hasn't sent yet are left alone. */
  function applyServer(key, entries, full, force, quiet) {
    if (!KINDS[key]) return;
    const b = base[key], c = cache[key];
    const ids = full ? new Set([...b.keys(), ...c.keys(), ...entries.keys()]) : entries.keys();
    let changed = false;
    for (const id of ids) {
      const next = entries.get(id) ?? undefined;
      const dirty = !force && !deepEqual(b.get(id), c.get(id));
      if (next === undefined) b.delete(id); else b.set(id, next);
      if (!dirty && !deepEqual(c.get(id), next)) {
        if (next === undefined) c.delete(id); else c.set(id, next);
        changed = true;
      }
    }
    if (changed) { strings[key] = undefined; if (!quiet) announce(key); }
  }

  /* ---------- sending changes ---------- */
  let flushQueued = false, inflight = Promise.resolve(), offlineNoticeShown = false;
  function scheduleFlush() {
    if (flushQueued) return;
    flushQueued = true;
    queueMicrotask(() => { flushQueued = false; inflight = inflight.then(sendChanges, sendChanges); });
  }
  async function sendChanges() {
    const changes = {};
    let count = 0;
    for (const key of pendingKeys) {
      const b = base[key], c = cache[key];
      for (const id of new Set([...b.keys(), ...c.keys()])) {
        const before = b.get(id), after = c.get(id);
        if (deepEqual(before, after)) continue;
        (changes[key] ||= {})[id] = {b: before ?? null, v: after ?? null};
        count++;
      }
    }
    pendingKeys.clear();
    if (!count) return;
    // Assume success; corrected below if the server says no.
    Object.keys(changes).forEach(key => Object.keys(changes[key]).forEach(id => {
      const after = changes[key][id].v;
      if (after === null) base[key].delete(id); else base[key].set(id, after);
    }));
    const body = JSON.stringify({changes});
    let response;
    try {
      response = await fetch('/api/sync', {method: 'POST', headers: {'Content-Type': 'application/json'}, credentials: 'same-origin', body, keepalive: body.length < 60000});
    } catch (error) {
      // Network problem: keep the changes and try again shortly.
      Object.keys(changes).forEach(key => {
        Object.keys(changes[key]).forEach(id => {
          const {b, v} = changes[key][id];
          if (deepEqual(base[key].get(id) ?? null, v)) { if (b === null) base[key].delete(id); else base[key].set(id, b); }
        });
        pendingKeys.add(key);
      });
      if (!offlineNoticeShown) { offlineNoticeShown = true; notify('Can’t reach the EduPlay server. Your changes will be saved when the connection is back.'); }
      setTimeout(scheduleFlush, 4000);
      return;
    }
    if (offlineNoticeShown) { offlineNoticeShown = false; notify('Back online. Your changes were saved.'); }
    if (response.ok) return;
    const result = await response.json().catch(() => ({}));
    // If the page keeps repeating the same refused change, stop re-announcing it so it can't loop.
    const message = result.error ? `Not saved: ${result.error}` : 'That change could not be saved.';
    const repeated = lastRefusal.message === message && Date.now() - lastRefusal.at < 3000;
    lastRefusal = {message, at: Date.now()};
    Object.entries(result.stores || {}).forEach(([key, value]) => applyServer(key, toEntries(key, value), true, true, repeated));
    if (response.status === 401) { notify('Your session ended. Please log in again.'); setTimeout(() => location.reload(), 1500); return; }
    if (!repeated) notify(message);
  }
  let lastRefusal = {message: '', at: 0};
  /* Resolves once every change made so far has been sent. */
  async function settled() {
    if (pendingKeys.size) scheduleFlush();
    await new Promise(resolve => queueMicrotask(resolve));
    await inflight;
  }

  window.EduStore = {
    getItem(key) {
      if (!KINDS[key]) return localStorage.getItem(key);
      if (strings[key] === undefined) {
        const value = fromEntries(key, cache[key]);
        strings[key] = value === null ? null : JSON.stringify(value);
      }
      return strings[key];
    },
    setItem(key, value) {
      if (!KINDS[key]) return localStorage.setItem(key, value);
      let parsed;
      try { parsed = JSON.parse(String(value)); } catch { return; }
      cache[key] = toEntries(key, parsed);
      strings[key] = undefined;
      pendingKeys.add(key);
      scheduleFlush();
    },
    removeItem(key) {
      if (!KINDS[key]) return localStorage.removeItem(key);
      cache[key] = new Map();
      strings[key] = undefined;
      pendingKeys.add(key);
      scheduleFlush();
    }
  };

  /* ---------- live updates (polling) ---------- */
  const ACTIVE_MS = 4000, IDLE_MS = 15000, IDLE_AFTER_MS = 60000;
  let pollTimer = null, polling = false, stopped = false, lastActivity = Date.now();
  function ownRole() {
    if (!email) return '';
    const role = base['eduplay-accounts'].get(email)?.role;
    return ['student', 'teacher', 'admin'].includes(role) ? role : 'student';
  }
  function pollSoon(delay) {
    clearTimeout(pollTimer);
    pollTimer = null;
    if (stopped || document.hidden) return; // resumes when the tab is shown again
    pollTimer = setTimeout(poll, delay ?? (Date.now() - lastActivity < IDLE_AFTER_MS ? ACTIVE_MS : IDLE_MS));
  }
  async function poll() {
    if (polling || stopped) return;
    polling = true;
    try {
      const response = await fetch(`/api/changes?since=${encodeURIComponent(seq)}&role=${encodeURIComponent(ownRole())}`, {credentials: 'same-origin', cache: 'no-store'});
      if (response.ok) {
        const result = await response.json();
        if ((result.email ?? null) !== email) { stopped = true; location.reload(); return; } // signed out (or in) elsewhere
        if (result.full) applySnapshot(result);
        else {
          if (result.patch) Object.keys(result.patch).forEach(key => applyServer(key, new Map(Object.entries(result.patch[key])), false, false));
          seq = result.seq;
        }
      }
    } catch (error) {
      /* offline for a moment; try again on the next round */
    } finally {
      polling = false;
      pollSoon();
    }
  }
  ['pointerdown', 'keydown', 'touchstart', 'wheel'].forEach(type => window.addEventListener(type, () => {
    const wasIdle = Date.now() - lastActivity >= IDLE_AFTER_MS;
    lastActivity = Date.now();
    if (wasIdle) pollSoon(0);
  }, {passive: true, capture: true}));
  document.addEventListener('visibilitychange', () => { if (!document.hidden) { lastActivity = Date.now(); pollSoon(0); } });
  function connect() { stopped = false; pollSoon(); }
  function disconnect() { stopped = true; clearTimeout(pollTimer); }
  function applySnapshot(state) {
    if ((state.email ?? null) !== email) { location.reload(); return; }
    seq = state.seq;
    Object.keys(KINDS).forEach(key => applyServer(key, toEntries(key, state.stores[key]), true, false));
  }
  function signedIn(state) {
    email = state.email ?? null;
    seq = state.seq;
    load(state.stores);
    connect();
  }
  connect();

  /* ---------- account API ---------- */
  async function post(path, body) {
    await settled();
    let response;
    try {
      response = await fetch(path, {method: 'POST', headers: {'Content-Type': 'application/json'}, credentials: 'same-origin', body: JSON.stringify(body || {})});
    } catch (error) {
      throw new Error('Can’t reach the EduPlay server. Check your connection and try again.');
    }
    const result = await response.json().catch(() => ({}));
    if (!response.ok) throw new Error(result.error || 'Something went wrong. Please try again.');
    return result;
  }

  window.EduBackend = {
    online: true,
    get email() { return email; },
    async signup(details) { const state = await post('/api/auth/signup', details); signedIn(state); return state; },
    async login(details) { const state = await post('/api/auth/login', details); signedIn(state); return state; },
    async google(details) { const state = await post('/api/auth/google', details); signedIn(state); return state; },
    async logout() {
      disconnect();
      try { signedIn(await post('/api/auth/logout')); } catch (error) { location.reload(); }
    },
    changePassword(currentPassword, newPassword) { return post('/api/account/password', {currentPassword, newPassword}); },
    async deleteAccount() {
      disconnect();
      try { signedIn(await post('/api/account/delete')); } catch (error) { connect(); throw error; }
    },
    flush: settled
  };
})();
