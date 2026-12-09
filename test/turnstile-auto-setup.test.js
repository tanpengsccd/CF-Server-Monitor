import assert from 'node:assert/strict';
import test, { after } from 'node:test';
import { Miniflare } from 'miniflare';

import worker from '../src/index.js';
import { initDatabase } from '../src/database/schema.js';
import { clearAllCaches } from '../src/utils/cache.js';
import { saveSiteOptions } from '../src/utils/settings.js';
import {
  autoSetupCloudflareTurnstile,
  findMatchingTurnstileWidget,
  normalizeTurnstileDomains,
  normalizeTurnstileMode
} from '../src/services/turnstileService.js';

const miniflare = new Miniflare({
  modules: true,
  script: 'export default { fetch() { return new Response("OK"); } }',
  d1Databases: {
    TURNSTILE_DB: 'cf-turnstile-test-db'
  }
});

const db = await miniflare.getD1Database('TURNSTILE_DB');

after(async () => {
  await miniflare.dispose();
});

const ORIGIN = 'https://monitor.example.com';
const DEMO_ACCOUNT_ID = '0123456789abcdef0123456789abcdef';
const env = {
  API_SECRET: 'turnstile_test_secret_2026',
  API_USER_NAME: 'admin',
  DB: db
};

function createTurnstileCloudflareMock({ initialWidgets = [] } = {}) {
  const widgets = new Map();
  for (const w of initialWidgets) {
    widgets.set(w.sitekey, { ...w });
  }
  const calls = [];
  let seq = 1;

  const mockFetch = async (url, init = {}) => {
    const u = new URL(String(url));
    if (u.hostname !== 'api.cloudflare.com') {
      throw new Error(`Unexpected external fetch: ${url}`);
    }
    const method = (init.method || 'GET').toUpperCase();
    const auth = init.headers?.Authorization || init.headers?.authorization || '';
    const body = init.body ? JSON.parse(init.body) : null;
    calls.push({ method, path: `${u.pathname}${u.search}`, auth, body });

    if (auth === 'Bearer demo_no_perm_tok') {
      return new Response(JSON.stringify({
        success: false,
        errors: [{ code: 10000, message: 'Authentication error' }]
      }), { status: 403, headers: { 'Content-Type': 'application/json' } });
    }
    if (auth !== 'Bearer demo_valid_tok') {
      return new Response(JSON.stringify({
        success: false,
        errors: [{ code: 9109, message: 'Invalid access token' }]
      }), { status: 401, headers: { 'Content-Type': 'application/json' } });
    }

    const listMatch = u.pathname.match(/^\/client\/v4\/accounts\/([^/]+)\/challenges\/widgets$/);
    if (method === 'GET' && listMatch) {
      // Mirrors real Cloudflare API: list endpoint intentionally omits `secret`
      const result = [...widgets.values()].map(({ secret: _omitted, ...summary }) => summary);
      return new Response(JSON.stringify({ success: true, result }), {
        status: 200,
        headers: { 'Content-Type': 'application/json' }
      });
    }

    if (method === 'POST' && listMatch) {
      const sitekey = `0x4AAAAAAA_demo_site_${seq}`;
      const secret = `0x4AAAAAAA_demo_secret_${seq}`;
      seq += 1;
      const created = {
        sitekey,
        secret,
        name: body.name,
        domains: body.domains,
        mode: body.mode || 'managed',
        region: body.region || 'world'
      };
      widgets.set(sitekey, created);
      return new Response(JSON.stringify({ success: true, result: created }), {
        status: 200,
        headers: { 'Content-Type': 'application/json' }
      });
    }

    const detailMatch = u.pathname.match(/^\/client\/v4\/accounts\/([^/]+)\/challenges\/widgets\/([^/]+)$/);
    if (method === 'GET' && detailMatch) {
      const found = widgets.get(decodeURIComponent(detailMatch[2]));
      if (!found) {
        return new Response(JSON.stringify({ success: false, errors: [{ message: 'Widget not found' }] }), {
          status: 404,
          headers: { 'Content-Type': 'application/json' }
        });
      }
      return new Response(JSON.stringify({ success: true, result: found }), {
        status: 200,
        headers: { 'Content-Type': 'application/json' }
      });
    }

    return new Response(JSON.stringify({ success: false, errors: [{ message: `Unhandled ${method} ${u.pathname}` }] }), {
      status: 404,
      headers: { 'Content-Type': 'application/json' }
    });
  };

  return { mockFetch, widgets, calls };
}

test('normalizeTurnstileDomains and normalizeTurnstileMode sanitize inputs strictly', () => {
  assert.deepEqual(
    normalizeTurnstileDomains('https://Monitor.Example.com/admin, ops.example.net; monitor.example.com'),
    { valid: true, domains: ['monitor.example.com', 'ops.example.net'], error: '' }
  );
  assert.deepEqual(
    normalizeTurnstileDomains('', 'panel.example.org'),
    { valid: true, domains: ['panel.example.org'], error: '' }
  );
  assert.equal(normalizeTurnstileDomains('not a valid domain!!').valid, false);
  assert.equal(normalizeTurnstileDomains('', '').error, 'turnstileDomainRequired');
  assert.equal(
    normalizeTurnstileDomains(Array.from({ length: 11 }, (_, i) => `d${i}.example.com`)).error,
    'tooManyTurnstileDomains'
  );
  assert.equal(normalizeTurnstileMode('non-interactive'), 'non-interactive');
  assert.equal(normalizeTurnstileMode('invisible'), 'invisible');
  assert.equal(normalizeTurnstileMode('unknown-mode'), 'managed');
});

test('findMatchingTurnstileWidget prefers exact domain match over parent domain fallback', () => {
  const widgets = [
    { sitekey: '0x_parent', domains: ['example.com'] },
    { sitekey: '0x_exact', domains: ['monitor.example.com'] }
  ];
  assert.equal(findMatchingTurnstileWidget(widgets, ['monitor.example.com'])?.sitekey, '0x_exact');
  assert.equal(findMatchingTurnstileWidget(widgets, ['status.example.com'])?.sitekey, '0x_parent');
  assert.equal(findMatchingTurnstileWidget(widgets, ['other.example.net']), null);
});

test('autoSetupCloudflareTurnstile validates credentials before remote calls and reuses existing widgets', async () => {
  const badAcct = await autoSetupCloudflareTurnstile({ accountId: 'short', token: 'tok', fallbackHost: 'monitor.example.com' });
  assert.equal(badAcct.ok, false);
  assert.equal(badAcct.error, 'invalidCloudflareAccountId');

  const { mockFetch, calls } = createTurnstileCloudflareMock({
    initialWidgets: [{
      sitekey: '0x4AAAAAAA_existing_site',
      secret: '0x4AAAAAAA_existing_secret',
      name: 'CFSM Existing',
      domains: ['monitor.example.com'],
      mode: 'managed',
      region: 'world'
    }]
  });

  const reused = await autoSetupCloudflareTurnstile({
    accountId: DEMO_ACCOUNT_ID,
    token: 'demo_valid_tok',
    fallbackHost: 'monitor.example.com',
    fetchImpl: mockFetch
  });
  assert.equal(reused.ok, true);
  assert.equal(reused.action, 'reused');
  assert.equal(reused.sitekey, '0x4AAAAAAA_existing_site');
  assert.equal(reused.secret, '0x4AAAAAAA_existing_secret');
  // Reusing should GET list + GET widget detail, never POST a duplicate widget
  assert.equal(calls.filter(c => c.method === 'POST').length, 0);
  assert.equal(calls.filter(c => c.method === 'GET').length, 2);
});

test('Admin /admin/api turnstile_auto_setup creates, reuses, and maps upstream 403 to HTTP 400 with structured code', async () => {
  clearAllCaches(db);
  const { mockFetch, calls } = createTurnstileCloudflareMock();
  const originalFetch = globalThis.fetch;
  globalThis.fetch = mockFetch;

  try {
    await db.prepare('CREATE TABLE IF NOT EXISTS settings (key TEXT PRIMARY KEY, value TEXT)').run();
    await saveSiteOptions(db, {
      cloudflare_account_id: DEMO_ACCOUNT_ID,
      cloudflare_token: 'demo_valid_tok'
    });

    // 1. Unauthenticated call rejected with 401
    const unauthRes = await worker.fetch(new Request(`${ORIGIN}/admin/api`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ action: 'turnstile_auto_setup' })
    }), env, { waitUntil() {} });
    assert.equal(unauthRes.status, 401);

    // 2. Login as admin
    const loginRes = await worker.fetch(new Request(`${ORIGIN}/admin/api`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ action: 'login', username: 'admin', password: env.API_SECRET })
    }), env, { waitUntil() {} });
    assert.equal(loginRes.status, 200);
    const adminJwt = (await loginRes.json()).token;

    // 3. First call creates widget using request hostname fallback (monitor.example.com)
    const createRes = await worker.fetch(new Request(`${ORIGIN}/admin/api`, {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        Authorization: `Bearer ${adminJwt}`
      },
      body: JSON.stringify({
        action: 'turnstile_auto_setup',
        mode: 'managed'
      })
    }), env, { waitUntil() {} });
    assert.equal(createRes.status, 200);
    const createJson = await createRes.json();
    assert.equal(createJson.success, true);
    assert.equal(createJson.action, 'created');
    assert.match(createJson.sitekey, /^0x4AAAAAAA_demo_site_/);
    assert.match(createJson.secret, /^0x4AAAAAAA_demo_secret_/);
    assert.deepEqual(createJson.widget.domains, ['monitor.example.com']);

    // 4. Second call reuses the created widget without issuing another POST
    const postsAfterCreate = calls.filter(c => c.method === 'POST').length;
    const reuseRes = await worker.fetch(new Request(`${ORIGIN}/admin/api`, {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        Authorization: `Bearer ${adminJwt}`
      },
      body: JSON.stringify({
        action: 'turnstile_auto_setup',
        domains: 'monitor.example.com'
      })
    }), env, { waitUntil() {} });
    assert.equal(reuseRes.status, 200);
    const reuseJson = await reuseRes.json();
    assert.equal(reuseJson.action, 'reused');
    assert.equal(reuseJson.sitekey, createJson.sitekey);
    assert.equal(reuseJson.secret, createJson.secret);
    assert.equal(calls.filter(c => c.method === 'POST').length, postsAfterCreate);

    // 5. Upstream Cloudflare 403 permission error returns HTTP 400 (NOT 403) + structured code
    const permRes = await worker.fetch(new Request(`${ORIGIN}/admin/api`, {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        Authorization: `Bearer ${adminJwt}`
      },
      body: JSON.stringify({
        action: 'turnstile_auto_setup',
        cloudflare_account_id: DEMO_ACCOUNT_ID,
        cloudflare_token: 'demo_no_perm_tok'
      })
    }), env, { waitUntil() {} });
    assert.equal(permRes.status, 400);
    const permJson = await permRes.json();
    assert.equal(permJson.code, 'turnstile_permission_denied');
    assert.equal(permJson.error, 'turnstilePermissionDenied');
    assert.equal(permJson.upstream_status, 403);
  } finally {
    globalThis.fetch = originalFetch;
  }
});

test('Global Turnstile blocks anonymous /api/servers (403) but exempts authenticated admin sessions and marks /api/config verified', async () => {
  clearAllCaches(db);
  await initDatabase(db);
  await saveSiteOptions(db, {
    is_public: 'true',
    turnstile_enabled: 'true',
    turnstile_login_enabled: 'true',
    turnstile_site_key: '0x4AAAAAAA_demo_site',
    turnstile_secret_key: '0x4AAAAAAA_demo_secret'
  });

  // 1. Anonymous visitor is blocked on /api/servers and sees verified=false on /api/config
  const anonServers = await worker.fetch(new Request(`${ORIGIN}/api/servers`), env, { waitUntil() {} });
  assert.equal(anonServers.status, 403);

  const anonCfg = await (await worker.fetch(new Request(`${ORIGIN}/api/config`), env, { waitUntil() {} })).json();
  assert.equal(anonCfg.authorization, false);
  assert.equal(anonCfg.turnstile_enabled, true);
  assert.equal(anonCfg.verified, false);

  // 2. Mint an authenticated admin JWT (equivalent to having passed login + Turnstile)
  const originalFetch = globalThis.fetch;
  globalThis.fetch = async (url) => {
    if (String(url).includes('challenges.cloudflare.com/turnstile/v0/siteverify')) {
      return new Response(JSON.stringify({ success: true }), { status: 200, headers: { 'Content-Type': 'application/json' } });
    }
    return originalFetch(url);
  };
  let adminJwt = '';
  try {
    const loginRes = await worker.fetch(new Request(`${ORIGIN}/admin/api`, {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        'X-Turnstile-Token': 'valid-turnstile-token'
      },
      body: JSON.stringify({ action: 'login', username: 'admin', password: env.API_SECRET })
    }), env, { waitUntil() {} });
    assert.equal(loginRes.status, 200);
    adminJwt = (await loginRes.json()).token;
  } finally {
    globalThis.fetch = originalFetch;
  }

  // 3. Authenticated admin bypasses visitor global Turnstile on /api/servers and gets verified=true on /api/config
  const adminCfg = await (await worker.fetch(new Request(`${ORIGIN}/api/config`, {
    headers: { Authorization: `Bearer ${adminJwt}` }
  }), env, { waitUntil() {} })).json();
  assert.equal(adminCfg.authorization, true);
  assert.equal(adminCfg.verified, true);

  const adminServers = await worker.fetch(new Request(`${ORIGIN}/api/servers`, {
    headers: { Authorization: `Bearer ${adminJwt}` }
  }), env, { waitUntil() {} });
  assert.equal(adminServers.status, 200);
});
