/*
 * The front end keeps its shared data under these storage keys. On the server each key is a
 * "store" made of entries (one per account, message, room...) so that changes can be merged,
 * checked, saved, and broadcast one item at a time.
 *
 *   map   an object keyed by id             { "a@x.edu": {...}, "b@x.edu": {...} }
 *   list  an array of objects with an id    [ {id: "message-1", ...}, ... ]
 *   doc   one object, stored as entry "_"   { activeTerm: "first", ... }
 */
export const STORE_KINDS = {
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
export const STORE_KEYS = Object.keys(STORE_KINDS);
export const DOC_ID = '_';
const AUDIT_VIEW_LIMIT = 5000;

export function isPlainObject(value) {
  return value !== null && typeof value === 'object' && !Array.isArray(value);
}

export function deepEqual(a, b) {
  if (a === b) return true;
  if (typeof a !== typeof b || a === null || b === null || typeof a !== 'object') return false;
  if (Array.isArray(a) !== Array.isArray(b)) return false;
  if (Array.isArray(a)) return a.length === b.length && a.every((item, i) => deepEqual(item, b[i]));
  const keysA = Object.keys(a).filter(key => a[key] !== undefined), keysB = Object.keys(b).filter(key => b[key] !== undefined);
  return keysA.length === keysB.length && keysA.every(key => deepEqual(a[key], b[key]));
}

export const clone = value => value === undefined ? undefined : structuredClone(value);

/* Store value as the front end sees it -> Map(id -> entry). */
export function toEntries(key, value) {
  const kind = STORE_KINDS[key], entries = new Map();
  if (kind === 'doc') {
    if (isPlainObject(value)) entries.set(DOC_ID, value);
  } else if (kind === 'list') {
    if (Array.isArray(value)) value.forEach(item => { if (isPlainObject(item) && typeof item.id === 'string') entries.set(item.id, item); });
  } else if (isPlainObject(value)) {
    Object.entries(value).forEach(([id, item]) => { if (item != null) entries.set(id, item); });
  }
  return entries;
}

/* Map(id -> entry) -> store value as the front end expects it. */
export function fromEntries(key, entries) {
  const kind = STORE_KINDS[key];
  if (kind === 'doc') return entries.get(DOC_ID) ?? null;
  if (kind === 'list') return [...entries.values()];
  return Object.fromEntries(entries);
}

function isPrimitiveArray(value) {
  return Array.isArray(value) && value.every(item => item === null || typeof item !== 'object');
}
function isIdArray(value) {
  return Array.isArray(value) && value.every(item => isPlainObject(item) && typeof item.id === 'string');
}

/*
 * Three-way merge of one entry: apply the client's change (base -> value) onto the
 * server's current copy, touching only what the client actually changed. This keeps
 * two people's edits from overwriting each other (for example, someone unfriending you
 * while you earn XP), and leaves alone any fields the client was never shown.
 */
export function merge3(current, base, value) {
  if (deepEqual(base, value)) return current;
  if (current === undefined || deepEqual(current, base)) return clone(value);
  if (isPlainObject(current) && isPlainObject(base) && isPlainObject(value)) {
    const out = {...current};
    new Set([...Object.keys(base), ...Object.keys(value)]).forEach(key => {
      if (deepEqual(base[key], value[key])) return;
      if (value[key] === undefined) delete out[key];
      else if (base[key] === undefined || out[key] === undefined) out[key] = clone(value[key]);
      else out[key] = merge3(out[key], base[key], value[key]);
    });
    return out;
  }
  if (isPrimitiveArray(current) && isPrimitiveArray(base) && isPrimitiveArray(value)) {
    const removed = base.filter(item => !value.includes(item)), added = value.filter(item => !base.includes(item));
    const out = current.filter(item => !removed.includes(item));
    added.forEach(item => { if (!out.includes(item)) out.push(item); });
    return out;
  }
  if (isIdArray(current) && isIdArray(base) && isIdArray(value)) {
    const toMap = list => new Map(list.map(item => [item.id, item]));
    const cur = toMap(current), b = toMap(base), v = toMap(value), out = new Map(cur);
    new Set([...b.keys(), ...v.keys()]).forEach(id => {
      if (deepEqual(b.get(id), v.get(id))) return;
      if (!v.has(id)) out.delete(id);
      else if (!b.has(id) || !out.has(id)) out.set(id, clone(v.get(id)));
      else out.set(id, merge3(out.get(id), b.get(id), v.get(id)));
    });
    return [...out.values()];
  }
  return clone(value);
}

/*
 * What a viewer may see of one entry. Returns undefined when the entry is hidden.
 * viewer = {email, role} (email is null for guests).
 */
export function viewEntry(key, id, entry, viewer) {
  if (entry === undefined) return undefined;
  const me = viewer.email, admin = viewer.role === 'admin';
  switch (key) {
    case 'eduplay-accounts': {
      if (id === me || admin) return entry;
      const out = {...entry}, publicStats = entry.settings?.publicStats !== false;
      out.settings = {publicStats};
      delete out.favorites;
      delete out.studentNumber;
      if ((entry.blocked || []).includes(me)) out.blocked = [me]; else delete out.blocked;
      if (!publicStats) delete out.data;
      else if (isPlainObject(entry.data)) { out.data = {...entry.data}; delete out.data.customQuestions; }
      return out;
    }
    case 'eduplay-direct-messages':
      return me && (entry.from === me || entry.to === me) ? entry : undefined;
    case 'eduplay-teacher-topics':
      return entry.status === 'published' || admin || (me && entry.ownerEmail === me) ? entry : undefined;
    case 'eduplay-premade-content':
      return entry.status === 'published' || admin ? entry : undefined;
    case 'eduplay-audit-log':
      return admin ? entry : undefined;
    default:
      return entry;
  }
}

/* The whole store as one viewer sees it. */
export function viewStore(key, entries, viewer) {
  const visible = new Map();
  for (const [id, entry] of entries) {
    const view = viewEntry(key, id, entry, viewer);
    if (view !== undefined) visible.set(id, view);
  }
  if (key === 'eduplay-audit-log' && visible.size > AUDIT_VIEW_LIMIT) {
    return fromEntries(key, new Map([...visible].slice(-AUDIT_VIEW_LIMIT)));
  }
  return fromEntries(key, visible);
}
