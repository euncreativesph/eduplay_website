import crypto from 'node:crypto';

const SCRYPT = {N: 16384, r: 8, p: 1, keylen: 64};
export const SESSION_COOKIE = 'eduplay_session';
export const SESSION_DAYS = 30;

function scrypt(password, salt) {
  return new Promise((resolve, reject) => {
    crypto.scrypt(password, salt, SCRYPT.keylen, {N: SCRYPT.N, r: SCRYPT.r, p: SCRYPT.p}, (error, key) => error ? reject(error) : resolve(key));
  });
}

/* Stored as "scrypt$<salt hex>$<hash hex>". */
export async function hashPassword(password) {
  const salt = crypto.randomBytes(16);
  const key = await scrypt(password, salt);
  return `scrypt$${salt.toString('hex')}$${key.toString('hex')}`;
}

export async function verifyPassword(password, stored) {
  const [scheme, saltHex, hashHex] = String(stored || '').split('$');
  if (scheme !== 'scrypt' || !saltHex || !hashHex) return false;
  const expected = Buffer.from(hashHex, 'hex');
  const actual = await scrypt(password, Buffer.from(saltHex, 'hex'));
  return actual.length === expected.length && crypto.timingSafeEqual(actual, expected);
}

/* A hash that takes as long as a real check, so unknown emails can't be detected by timing. */
const DUMMY_HASH = await hashPassword(crypto.randomBytes(12).toString('hex'));
export function verifyAgainstDummy(password) {
  return verifyPassword(password, DUMMY_HASH);
}

export function newSessionToken() {
  const token = crypto.randomBytes(32).toString('base64url');
  return {token, tokenHash: hashToken(token)};
}

export function hashToken(token) {
  return crypto.createHash('sha256').update(String(token)).digest('hex');
}

export function parseCookies(header) {
  const cookies = {};
  String(header || '').split(';').forEach(part => {
    const index = part.indexOf('=');
    if (index < 0) return;
    const name = part.slice(0, index).trim();
    try { cookies[name] = decodeURIComponent(part.slice(index + 1).trim()); } catch { /* ignore malformed cookie */ }
  });
  return cookies;
}
