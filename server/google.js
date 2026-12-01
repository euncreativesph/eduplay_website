/*
 * Verifies the ID token that "Sign in with Google" hands the page.
 * The token is a JWT signed by Google (RS256); its public keys are published as a JWKS.
 * GOOGLE_CERTS_URL only exists so the tests can sign tokens with their own key.
 */
import crypto from 'node:crypto';

const CERTS_URL = process.env.GOOGLE_CERTS_URL || 'https://www.googleapis.com/oauth2/v3/certs';
const ISSUERS = ['accounts.google.com', 'https://accounts.google.com'];
const CLOCK_SKEW_S = 300;

let keyCache = {keys: new Map(), expires: 0};

async function publicKeys(forceRefresh) {
  if (!forceRefresh && Date.now() < keyCache.expires) return keyCache.keys;
  const response = await fetch(CERTS_URL);
  if (!response.ok) throw new Error(`Google keys request failed (${response.status})`);
  const {keys = []} = await response.json();
  const maxAge = Number(/max-age=(\d+)/.exec(response.headers.get('cache-control') || '')?.[1] || 3600);
  keyCache = {keys: new Map(keys.map(jwk => [jwk.kid, crypto.createPublicKey({key: jwk, format: 'jwk'})])), expires: Date.now() + maxAge * 1000};
  return keyCache.keys;
}

const decode = part => JSON.parse(Buffer.from(part, 'base64url').toString('utf8'));

/* Returns the token's claims, or throws if the token is not a valid Google ID token for clientId. */
export async function verifyGoogleIdToken(token, clientId) {
  const parts = String(token || '').split('.');
  if (parts.length !== 3) throw new Error('Malformed token');
  const header = decode(parts[0]), claims = decode(parts[1]);
  if (header.alg !== 'RS256' || !header.kid) throw new Error('Unexpected token algorithm');
  let key = (await publicKeys(false)).get(header.kid);
  if (!key) key = (await publicKeys(true)).get(header.kid);
  if (!key) throw new Error('Unknown signing key');
  const signed = Buffer.from(`${parts[0]}.${parts[1]}`), signature = Buffer.from(parts[2], 'base64url');
  if (!crypto.verify('RSA-SHA256', signed, key, signature)) throw new Error('Bad signature');
  const now = Math.floor(Date.now() / 1000);
  if (!ISSUERS.includes(claims.iss)) throw new Error('Wrong issuer');
  if (claims.aud !== clientId) throw new Error('Wrong audience');
  if (!(claims.exp > now - CLOCK_SKEW_S) || (claims.iat && claims.iat > now + CLOCK_SKEW_S)) throw new Error('Expired token');
  return claims;
}
