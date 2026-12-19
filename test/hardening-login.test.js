import test from 'node:test';
import assert from 'node:assert/strict';
import { handleAdminAPI } from '../src/handlers/admin.js';
import { handleOAuthRequest } from '../src/handlers/oauth.js';
import { handlePasskeyAction } from '../src/handlers/passkey.js';

const panel = 'https://panel.example.com';
const env = { API_SECRET: crypto.randomUUID() };
const sys = { jwt_secret: crypto.randomUUID(), username: 'example-admin' };
const post = (path, body, headers = {}) => new Request(panel + path, { method: 'POST', body, headers });

test('oversized admin, OAuth JSON and form bodies are stopped without declared length', async () => {
  const body = 'x'.repeat(128 * 1024 + 1);
  assert.equal((await handleAdminAPI(post('/admin/api', body), env, sys)).status, 413);
  for (const path of ['/oauth/register', '/oauth/authorize', '/oauth/token', '/oauth/revoke']) {
    assert.equal((await handleOAuthRequest(post(path, body), env, sys)).status, 413);
  }
});

test('failed admin logins cool down per source, and success clears previous failures', async t => {
  const login = (password, ip = '::1') => handleAdminAPI(post('/admin/api',
    JSON.stringify({ action: 'login', username: sys.username, password }), { 'CF-Connecting-IP': ip }), env, sys);
  for (let i = 0; i < 7; i++) assert.equal((await login('wrong')).status, 401);
  assert.equal((await login(env.API_SECRET)).status, 200);
  for (let i = 0; i < 8; i++) assert.equal((await login('wrong')).status, 401);
  assert.equal((await login(env.API_SECRET)).status, 429);
  assert.equal((await login(env.API_SECRET, '::2')).status, 200);
  const later = Date.now() + 901_000;
  t.mock.method(Date, 'now', () => later);
  assert.equal((await login(env.API_SECRET)).status, 200);
});

test('empty passkey sites perform one presence read per TTL and no schema or challenge writes', async t => {
  let reads = 0;
  const DB = { prepare: () => ({ first: async () => { reads++; return null; } }) };
  const invoke = action => handlePasskeyAction({
    request: post('/admin/api', '{}', { Origin: panel }), env: { ...env, DB }, sys, data: { action }
  });
  for (let i = 0; i < 8; i++) {
    for (const action of ['passkey_login_options', 'passkey_login_verify']) assert.equal((await invoke(action)).status, 400);
  }
  assert.equal(reads, 1);
  const later = Date.now() + 121_000;
  t.mock.method(Date, 'now', () => later);
  await invoke('passkey_login_verify');
  assert.equal(reads, 2);
});

test('OAuth consent omits the admin name and checks login Turnstile before credentials', async t => {
  const settings = { ...sys, turnstile_login_enabled: 'true', turnstile_site_key: 'example', turnstile_secret_key: crypto.randomUUID() };
  const oauth = request => handleOAuthRequest(request, env, settings);
  const redirect = 'https://example.com/callback';
  const registration = await oauth(post('/oauth/register', JSON.stringify({ redirect_uris: [redirect] })));
  const { client_id } = await registration.json();
  const params = new URLSearchParams({ client_id, redirect_uri: redirect, response_type: 'code', code_challenge: 'x'.repeat(43), code_challenge_method: 'S256' });
  const consent = await oauth(new Request(panel + '/oauth/authorize?' + params));
  const html = await consent.text();
  assert.equal(html.includes(settings.username), false);
  assert.match(html, /cf-turnstile/);
  params.set('csrf_token', html.match(/name="csrf_token" value="([^"]+)"/)[1]);
  params.set('username', settings.username);
  params.set('password', 'incorrect');
  const submit = () => oauth(post('/oauth/authorize', params, { Cookie: consent.headers.get('Set-Cookie').split(';')[0] }));
  assert.equal((await submit()).status, 403);
  params.set('cf-turnstile-response', 'example-turnstile-challenge');
  t.mock.method(globalThis, 'fetch', async () => Response.json({ success: true }));
  assert.equal((await submit()).status, 401);
});
