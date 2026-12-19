import { clientBinding } from '../utils/turnstileTicket.js';
import {
  generateRegistrationOptions,
  verifyRegistrationResponse,
  generateAuthenticationOptions,
  verifyAuthenticationResponse
} from '@simplewebauthn/server';
import {
  buildAuthCookie,
  buildUaCookie,
  generateToken,
  getAuthenticatedToken,
  validateCredentials,
  hasAppPasswordAccess
} from '../middleware/auth.js';
import { verifyTurnstileToken } from '../utils/common.js';
import { createSuccessResponse, createBadRequestResponse, createErrorResponse, AppError } from '../utils/errors.js';

// WebAuthn ceremonies are restricted to the Worker origin. In particular, never
// derive an allowed origin from the untrusted Origin header or forwarded headers.
export function passkeyOrigin(request) {
  const url = new URL(request.url);
  if (url.protocol !== 'https:' && !(url.protocol === 'http:' && url.hostname === 'localhost')) return null;
  if (request.headers.get('Origin') !== url.origin) return null;
  return { origin: url.origin, rpID: url.hostname };
}

const CHALLENGE_TTL_MS = 5 * 60 * 1000;
const CEREMONY_TIMEOUT_MS = 60000;
// Per-source limits are shared across Worker instances through D1.
export const LOGIN_CHALLENGE_IP_RATE_LIMIT = 5;
export const LOGIN_CHALLENGE_WINDOW_MS = 60_000;
export const LOGIN_CHALLENGE_CAPACITY = 100;
const EXPIRED_CHALLENGE_CLEANUP_LIMIT = 100;
const toB64 = bytes => btoa(String.fromCharCode(...bytes)).replace(/\+/g, '-').replace(/\//g, '_').replace(/=+$/, '');
const fromB64 = value => Uint8Array.from(atob(value.replace(/-/g, '+').replace(/_/g, '/')), c => c.charCodeAt(0));

function isSameOriginClientData(credential) {
  try {
    const client = JSON.parse(new TextDecoder().decode(fromB64(credential.response.clientDataJSON)));
    return client.crossOrigin !== true && client.topOrigin === undefined;
  } catch (_) { return false; }
}

// Never share an in-flight D1 promise across Worker requests: Cloudflare I/O
// belongs to the request that created it. A concurrent request can safely run
// the idempotent CREATE statements itself until initialization is complete.
const initializedDatabases = new WeakSet();
async function ensureTables(db) {
  if (initializedDatabases.has(db)) return;
  await db.batch([db.prepare(`
    CREATE TABLE IF NOT EXISTS passkey_credentials (
      id TEXT PRIMARY KEY,
      rp_id TEXT NOT NULL,
      public_key TEXT NOT NULL,
      counter INTEGER NOT NULL,
      transports TEXT NOT NULL,
      name TEXT NOT NULL,
      created_at INTEGER NOT NULL,
      last_used_at INTEGER
    )
  `), db.prepare(`
    CREATE TABLE IF NOT EXISTS passkey_challenges (
      id TEXT PRIMARY KEY,
      challenge TEXT NOT NULL,
      kind TEXT NOT NULL,
      origin TEXT NOT NULL,
      session_hash TEXT NOT NULL,
      expires_at INTEGER NOT NULL
    )
  `), db.prepare(`
    CREATE INDEX IF NOT EXISTS idx_passkey_challenges_expires_at
    ON passkey_challenges(expires_at)
  `), db.prepare(`
    CREATE INDEX IF NOT EXISTS idx_passkey_login_challenges_expires_at
    ON passkey_challenges(expires_at) WHERE kind = 'login'
  `), db.prepare(`
    CREATE TABLE IF NOT EXISTS passkey_login_rate (
      scope TEXT PRIMARY KEY,
      window_start INTEGER NOT NULL,
      issued INTEGER NOT NULL
    )
  `), db.prepare(`
    CREATE INDEX IF NOT EXISTS idx_passkey_login_rate_window
    ON passkey_login_rate(window_start)
  `)]);
  initializedDatabases.add(db);
}

const registrations = new WeakMap();
const loginWindows = new WeakMap();

// No schema creation, challenge writes or cleanup on public empty-site probes.
export async function hasRegisteredPasskeys(db) {
  const cached = registrations.get(db);
  if (cached && Date.now() < cached.expires) return cached.value;
  let value;
  try {
    value = Boolean(await db.prepare('SELECT 1 AS present FROM passkey_credentials LIMIT 1').first());
  } catch (error) {
    if (!/no such table: (?:main\.)?passkey_credentials/i.test(error.message)) throw error;
    value = false;
  }
  registrations.set(db, { value, expires: Date.now() + 120_000 });
  return value;
}

function allowLoginAttempt(db, key, start) {
  let current = loginWindows.get(db);
  if (!current || current.start !== start) {
    current = { start, counts: new Map() };
    loginWindows.set(db, current);
  }
  const counts = current.counts;
  const count = counts.get(key) || 0;
  if (count >= LOGIN_CHALLENGE_IP_RATE_LIMIT) return false;
  if (counts.size >= 4096 && !count) counts.delete(counts.keys().next().value);
  counts.set(key, count + 1);
  return true;
}

function limited() {
  return Response.json({ error: 'passkeyRateLimited', code: 429 }, {
    status: 429, headers: { 'Retry-After': '60' }
  });
}

async function loginRateScope(request, env, windowStart) {
  // CF-Connecting-IP is set by the Cloudflare edge; it can be shared or
  // altered by Worker subrequests, so it is not a guarantee against
  // distributed or same-zone Worker traffic.
  const candidate = (request.headers.get('CF-Connecting-IP') || '').trim();
  let ip = 'unknown';
  if (candidate.length <= 45 && /^[0-9a-fA-F:.]+$/.test(candidate)) {
    if (candidate.includes(':')) {
      try { ip = new URL(`http://[${candidate}]/`).hostname.slice(1, -1); } catch (_) { /* malformed IPv6 */ }
    } else {
      const parts = candidate.split('.');
      if (parts.length === 4 && parts.every(part => /^\d{1,3}$/.test(part) && Number(part) <= 255)) {
        ip = parts.map(Number).join('.');
      }
    }
  }
  const key = await crypto.subtle.importKey('raw', new TextEncoder().encode(env.API_SECRET), { name: 'HMAC', hash: 'SHA-256' }, false, ['sign']);
  const digest = await crypto.subtle.sign('HMAC', key, new TextEncoder().encode(`${windowStart}:${ip}`));
  return `ip:${toB64(new Uint8Array(digest))}`;
}

function adminUsername(env, sys) {
  return sys?.username || env.API_USER_NAME || 'admin';
}

async function registrationSessionHash(request, env, sys) {
  const token = await getAuthenticatedToken(request, env, sys);
  if (!token) return '';
  // Changing the account credentials invalidates pending password-authorized
  // registrations, even when the existing administrator JWT remains valid.
  const binding = JSON.stringify([token, adminUsername(env, sys), sys?.password || env.API_SECRET]);
  return toB64(new Uint8Array(await crypto.subtle.digest('SHA-256', new TextEncoder().encode(binding))));
}

function prepareChallenge(db, challenge, kind, origin, session = '') {
  const now = Date.now();
  const id = toB64(crypto.getRandomValues(new Uint8Array(32)));
  return {
    id,
    statements: [
      cleanupExpiredChallenges(db, now),
      db.prepare(`
        INSERT INTO passkey_challenges (id, challenge, kind, origin, session_hash, expires_at)
        VALUES (?, ?, ?, ?, ?, ?)
      `).bind(id, challenge, kind, origin, session, now + CHALLENGE_TTL_MS)
    ]
  };
}

function cleanupExpiredChallenges(db, now) {
  // Bound work per request even on installations with a large old backlog.
  return db.prepare(`
    DELETE FROM passkey_challenges WHERE id IN (
      SELECT id FROM passkey_challenges WHERE expires_at < ? LIMIT ?
    )
  `).bind(now, EXPIRED_CHALLENGE_CLEANUP_LIMIT);
}

async function saveChallenge(db, options, kind, origin, session = '') {
  const { id, statements } = prepareChallenge(db, options.challenge, kind, origin, session);
  await db.batch(statements);
  return id;
}

async function consumeChallenge(db, id, kind, origin, session = '') {
  if (typeof id !== 'string' || id.length !== 43) return null;
  // DELETE ... RETURNING is a single D1/SQLite write: concurrent requests cannot
  // both consume the same challenge, including when verification later fails.
  return db.prepare(`
    DELETE FROM passkey_challenges
    WHERE id = ? AND kind = ? AND origin = ? AND session_hash = ? AND expires_at >= ?
    RETURNING challenge
  `).bind(id, kind, origin, session, Date.now()).first();
}

async function verifyCurrentPassword(data, env, sys) {
  if (typeof data.password !== 'string' || !data.password) return false;
  const username = adminUsername(env, sys);
  return (await validateCredentials(username, data.password, env, sys)).valid;
}

function credentialDescriptorsQuery(db, rpID) {
  return db.prepare('SELECT id, transports FROM passkey_credentials WHERE rp_id = ? ORDER BY created_at').bind(rpID);
}

function credentialDescriptorsFromResult(result) {
  const rows = result.results || [];
  return rows.map(row => ({ id: row.id, transports: JSON.parse(row.transports) }));
}

async function credentialDescriptors(db, rpID) {
  return credentialDescriptorsFromResult(await credentialDescriptorsQuery(db, rpID).all());
}

function loginResponse(request, sys, token) {
  const headers = new Headers({ 'Content-Type': 'application/json' });
  headers.append('Set-Cookie', buildAuthCookie(request, token));
  const ua = buildUaCookie(request, sys?.ua);
  if (ua) headers.append('Set-Cookie', ua);
  return new Response(JSON.stringify({ success: true, token, message: 'loginSuccessful' }), { headers });
}

async function dispatchPasskeyAction({ request, env, sys, data }) {
  const trusted = passkeyOrigin(request);
  if (!trusted) return createBadRequestResponse('passkeyOriginInvalid');
  const { origin, rpID } = trusted;
  const db = env.DB;
  const isOptions = data.action === 'passkey_login_options';
  const isVerify = data.action === 'passkey_login_verify';
  const now = Date.now();
  const windowStart = Math.floor(now / LOGIN_CHALLENGE_WINDOW_MS) * LOGIN_CHALLENGE_WINDOW_MS;
  let ipScope;
  let session = '';
  if (isOptions || isVerify) {
    if (!await hasRegisteredPasskeys(db)) return createBadRequestResponse('passkeyNotRegistered');
    ipScope = await loginRateScope(request, env, windowStart);
    if (!allowLoginAttempt(db, data.action + ipScope, windowStart)) return limited();
    const protectedLogin = [sys?.turnstile_enabled, sys?.turnstile_login_enabled]
      .some(value => value === 'true' || value === true);
    if (protectedLogin && !hasAppPasswordAccess(request, sys)) {
      if (isOptions && !await verifyTurnstileToken(request.headers.get('X-Turnstile-Token'), sys.turnstile_secret_key)) {
        return createErrorResponse(new AppError('verificationFailed', 403), false);
      }
      // Siteverify tokens are single-use. Only a verified options request can
      // create this binding, consumed atomically by the matching assertion.
      session = 'turnstile:' + await clientBinding(request);
    }
  }
  await ensureTables(db);

  if (isOptions) {
    // Prepare a fresh challenge locally, then persist it and fetch the allowed
    // credentials in one D1 round trip before opening the device prompt.
    const challenge = crypto.getRandomValues(new Uint8Array(32));
    const id = toB64(crypto.getRandomValues(new Uint8Array(32)));
    // D1 batches execute transactionally. The conditional insert and the
    // counter update must stay together so concurrent requests cannot exceed
    // the limits. The counter remains after a challenge is consumed.
    const results = await db.batch([
      cleanupExpiredChallenges(db, now),
      db.prepare('DELETE FROM passkey_login_rate WHERE window_start < ?').bind(windowStart - LOGIN_CHALLENGE_WINDOW_MS),
      db.prepare(`
        INSERT INTO passkey_challenges (id, challenge, kind, origin, session_hash, expires_at)
        SELECT ?, ?, 'login', ?, ?, ?
        WHERE (SELECT COUNT(*) FROM passkey_challenges WHERE kind = 'login' AND expires_at >= ?) < ?
          AND COALESCE((SELECT issued FROM passkey_login_rate WHERE scope = ? AND window_start = ?), 0) < ?
      `).bind(id, toB64(challenge), origin, session, now + CHALLENGE_TTL_MS, now, LOGIN_CHALLENGE_CAPACITY, ipScope, windowStart, LOGIN_CHALLENGE_IP_RATE_LIMIT),
      db.prepare(`
        INSERT INTO passkey_login_rate (scope, window_start, issued)
        SELECT ?, ?, 1 WHERE EXISTS (SELECT 1 FROM passkey_challenges WHERE id = ?)
        ON CONFLICT(scope) DO UPDATE SET issued = issued + 1
      `).bind(ipScope, windowStart, id),
      credentialDescriptorsQuery(db, rpID)
    ]);
    if (!results[2].meta?.changes) return limited();
    const options = await generateAuthenticationOptions({
      rpID,
      challenge,
      userVerification: 'required',
      timeout: CEREMONY_TIMEOUT_MS,
      allowCredentials: credentialDescriptorsFromResult(results[4])
    });
    return createSuccessResponse({ options, challengeId: id });
  }

  if (isVerify) {
    const challenge = await consumeChallenge(db, data.challengeId, 'login', origin, session);
    if (!challenge && session) return createErrorResponse(new AppError('verificationFailed', 403), false);
    if (!challenge) return createBadRequestResponse('passkeyChallengeInvalid');
    if (!isSameOriginClientData(data.credential)) return createBadRequestResponse('passkeyVerificationFailed');
    const row = await db.prepare('SELECT id, public_key, counter, transports FROM passkey_credentials WHERE id = ? AND rp_id = ?').bind(String(data.credential?.id || ''), rpID).first();
    if (!row) return createBadRequestResponse('passkeyVerificationFailed');
    let result;
    try {
      result = await verifyAuthenticationResponse({
        response: data.credential,
        expectedChallenge: challenge.challenge,
        expectedOrigin: origin,
        expectedRPID: rpID,
        requireUserVerification: true,
        credential: {
          id: row.id,
          publicKey: fromB64(row.public_key),
          counter: row.counter,
          transports: JSON.parse(row.transports)
        }
      });
    } catch (_) { return createBadRequestResponse('passkeyVerificationFailed'); }
    if (!result.verified) return createBadRequestResponse('passkeyVerificationFailed');
    const counter = result.authenticationInfo.newCounter;
    const updated = await db.prepare(`
      UPDATE passkey_credentials SET counter = ?, last_used_at = ?
      WHERE id = ? AND rp_id = ? AND counter = ?
    `).bind(counter, Date.now(), row.id, rpID, row.counter).run();
    if (!updated.meta?.changes) return createBadRequestResponse('passkeyVerificationFailed');
    return loginResponse(request, sys, await generateToken(env, sys));
  }

  if (data.action === 'passkey_list') {
    const rows = (await db.prepare('SELECT id, name, created_at, last_used_at FROM passkey_credentials WHERE rp_id = ? ORDER BY created_at').bind(rpID).all()).results || [];
    return createSuccessResponse({ credentials: rows });
  }

  if (data.action === 'passkey_register_options') {
    if (!await verifyCurrentPassword(data, env, sys)) return createBadRequestResponse('invalidCredentials');
    const userName = adminUsername(env, sys);
    const options = await generateRegistrationOptions({
      rpName: 'CF Server Monitor', rpID, userID: new TextEncoder().encode('cfsm-admin'),
      userName, userDisplayName: userName,
      timeout: CEREMONY_TIMEOUT_MS, attestationType: 'none',
      authenticatorSelection: { residentKey: 'preferred', userVerification: 'required' },
      excludeCredentials: await credentialDescriptors(db, rpID)
    });
    const session = await registrationSessionHash(request, env, sys);
    return createSuccessResponse({ options, challengeId: await saveChallenge(db, options, 'register', origin, session) });
  }

  if (data.action === 'passkey_register_verify') {
    const session = await registrationSessionHash(request, env, sys);
    const challenge = await consumeChallenge(db, data.challengeId, 'register', origin, session);
    if (!challenge) return createBadRequestResponse('passkeyChallengeInvalid');
    if (!isSameOriginClientData(data.credential)) return createBadRequestResponse('passkeyVerificationFailed');
    let result;
    try {
      result = await verifyRegistrationResponse({
        response: data.credential,
        expectedChallenge: challenge.challenge,
        expectedOrigin: origin,
        expectedRPID: rpID,
        requireUserVerification: true
      });
    } catch (_) { return createBadRequestResponse('passkeyVerificationFailed'); }
    if (!result.verified) return createBadRequestResponse('passkeyVerificationFailed');
    const cred = result.registrationInfo.credential;
    const name = String(data.name || 'Passkey').trim().slice(0, 80) || 'Passkey';
    const inserted = await db.prepare(`
      INSERT INTO passkey_credentials (id, rp_id, public_key, counter, transports, name, created_at)
      VALUES (?, ?, ?, ?, ?, ?, ?) ON CONFLICT(id) DO NOTHING
    `).bind(cred.id, rpID, toB64(cred.publicKey), cred.counter, JSON.stringify(cred.transports || []), name, Date.now()).run();
    if (!inserted.meta?.changes) return createBadRequestResponse('passkeyVerificationFailed');
    registrations.delete(db);
    return createSuccessResponse({ success: true });
  }

  if (data.action === 'passkey_delete') {
    if (!await verifyCurrentPassword(data, env, sys)) return createBadRequestResponse('invalidCredentials');
    await db.prepare('DELETE FROM passkey_credentials WHERE id = ? AND rp_id = ?').bind(String(data.id || ''), rpID).run();
    registrations.delete(db);
    return createSuccessResponse({ success: true });
  }
  return createBadRequestResponse('unknownAction');
}

export async function handlePasskeyAction(context) {
  let response;
  try {
    response = await dispatchPasskeyAction(context);
  } catch (error) {
    response = createErrorResponse(error);
  }
  // Challenges, account credential metadata and administrator sessions must
  // never be reused from a browser or intermediary cache.
  response.headers.set('Cache-Control', 'no-store');
  return response;
}
