import assert from 'node:assert/strict';
import test, { after } from 'node:test';
import { Miniflare } from 'miniflare';

import worker from '../src/index.js';
import { clearAllCaches } from '../src/utils/cache.js';
import {
  normalizeAdminTheme,
  saveAppearanceOptions,
  saveSiteOptions,
  validateAdminTheme
} from '../src/utils/settings.js';
import { isAdminThemeBypassRequested } from '../src/frontend/utils/themeOptions.js';

const miniflare = new Miniflare({
  modules: true,
  script: 'export default { fetch() { return new Response("OK"); } }',
  d1Databases: {
    THEME_DB: 'admin-theme-gen2-test-db'
  }
});

const db = await miniflare.getD1Database('THEME_DB');

after(async () => {
  await miniflare.dispose();
});

const ORIGIN = 'https://monitor.example.com';
const BUILTIN_HTML = '<!DOCTYPE html><html><head><title>CFSM Builtin</title></head><body><div id="builtin-app"></div></body></html>';

const env = {
  API_SECRET: 'theme_admin_secret_2026',
  API_USER_NAME: 'admin',
  DB: db,
  ASSETS: {
    async fetch(req) {
      const u = new URL(req.url);
      if (u.pathname === '/dashboard.html') {
        return new Response(BUILTIN_HTML, { status: 200, headers: { 'Content-Type': 'text/html' } });
      }
      return new Response('Not Found', { status: 404 });
    }
  }
};

test('validateAdminTheme and normalizeAdminTheme enforce Gen-2 allowlist and reject legacy/invalid values', () => {
  assert.equal(validateAdminTheme(''), 'builtin');
  assert.equal(validateAdminTheme('builtin'), 'builtin');
  assert.equal(validateAdminTheme('follow'), 'follow');
  assert.equal(validateAdminTheme('FOLLOW'), 'follow');
  assert.equal(
    validateAdminTheme('https://github.com/acme/theme-gen2/tree/abcdef1234567890abcdef1234567890abcdef12'),
    'https://github.com/acme/theme-gen2/tree/abcdef1234567890abcdef1234567890abcdef12'
  );
  // Discarded built-in emerald-light value is no longer accepted and safely normalizes to builtin
  assert.equal(validateAdminTheme('emerald-light'), null);
  assert.equal(normalizeAdminTheme('emerald-light'), 'builtin');
  assert.equal(validateAdminTheme('https://evil.example.com/admin.html'), null);
  assert.equal(validateAdminTheme('javascript:alert(1)'), null);
  assert.equal(validateAdminTheme('https://github.com/acme/repo/blob/main/admin.html'), null);
});

test('isAdminThemeBypassRequested detects both query string and hash query emergency bypass', () => {
  assert.equal(isAdminThemeBypassRequested({ search: '?adminTheme=builtin', hash: '#/admin' }), true);
  assert.equal(isAdminThemeBypassRequested({ search: '', hash: '#/admin?adminTheme=builtin' }), true);
  assert.equal(isAdminThemeBypassRequested({ search: '?foo=bar', hash: '#/admin?tab=settings' }), false);
});

test('Gen-2 third-party admin theme protocol: follow, Gen-1 fallback, /admin/assets/* isolation, preview auth, and emergency bypass', async () => {
  clearAllCaches(db);
  await db.prepare('CREATE TABLE IF NOT EXISTS settings (key TEXT PRIMARY KEY, value TEXT)').run();
  await saveAppearanceOptions(db, { site_title: 'Gen2 Theme Test', display_mode: 'table' });

  const loginRes = await worker.fetch(new Request(`${ORIGIN}/admin/api`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ action: 'login', username: 'admin', password: env.API_SECRET })
  }), env, { waitUntil() {} });
  assert.equal(loginRes.status, 200);
  const adminJwt = (await loginRes.json()).token;

  const gen2Theme = 'https://github.com/acme/emerald-gen2/tree/0123456789abcdef0123456789abcdef01234567';
  const gen1Theme = 'https://github.com/acme/visitor-gen1/tree/1111111111111111111111111111111111111111';
  const otherAdminTheme = 'https://github.com/acme/admin-pro/tree/2222222222222222222222222222222222222222';
  const originalFetch = globalThis.fetch;

  globalThis.fetch = async (url) => {
    const s = String(url);
    if (s.includes('/acme/emerald-gen2/') && s.endsWith('/index.html')) {
      return new Response('<!DOCTYPE html><html><head><script src="./assets/shared.js"></script></head><body>GEN2_VISITOR</body></html>', {
        status: 200,
        headers: { 'Content-Type': 'text/html' }
      });
    }
    if (s.includes('/acme/emerald-gen2/') && s.endsWith('/admin.html')) {
      return new Response('<!DOCTYPE html><html><head><script src="./assets/shared.js"></script></head><body>GEN2_ADMIN</body></html>', {
        status: 200,
        headers: { 'Content-Type': 'text/html' }
      });
    }
    if (s.includes('/acme/emerald-gen2/') && s.endsWith('/assets/shared.js')) {
      return new Response('console.log("EMERALD_SHARED_JS");', {
        status: 200,
        headers: { 'Content-Type': 'application/javascript' }
      });
    }
    if (s.includes('/acme/visitor-gen1/') && s.endsWith('/index.html')) {
      return new Response('<!DOCTYPE html><html><head><script src="./assets/v1.js"></script></head><body>GEN1_VISITOR</body></html>', {
        status: 200,
        headers: { 'Content-Type': 'text/html' }
      });
    }
    if (s.includes('/acme/visitor-gen1/') && s.endsWith('/assets/v1.js')) {
      return new Response('console.log("GEN1_JS");', { status: 200 });
    }
    if (s.includes('/acme/admin-pro/') && s.endsWith('/admin.html')) {
      return new Response('<!DOCTYPE html><html><head><script src="./assets/admin-pro.js"></script></head><body>OTHER_ADMIN</body></html>', {
        status: 200,
        headers: { 'Content-Type': 'text/html' }
      });
    }
    if (s.includes('/acme/admin-pro/') && s.endsWith('/assets/admin-pro.js')) {
      return new Response('console.log("ADMIN_PRO_JS");', { status: 200 });
    }
    return new Response('Not Found', { status: 404 });
  };

  try {
    // 1. Follow mode with Gen-2 theme: /admin serves admin.html sharing /assets/* cache
    await saveSiteOptions(db, { theme_url: gen2Theme });
    const saveFollow = await worker.fetch(new Request(`${ORIGIN}/admin/api`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', Authorization: `Bearer ${adminJwt}` },
      body: JSON.stringify({ action: 'save_admin_theme', admin_theme: 'follow' })
    }), env, { waitUntil() {} });
    assert.equal(saveFollow.status, 200);
    assert.equal((await saveFollow.json()).admin_theme, 'follow');

    const cfg1 = await (await worker.fetch(new Request(`${ORIGIN}/api/config`), env, { waitUntil() {} })).json();
    assert.equal(cfg1.admin_theme, 'follow');
    assert.equal(cfg1.admin_theme_mode, 'third_party');

    const adminGen2Html = await (await worker.fetch(new Request(`${ORIGIN}/admin`), env, { waitUntil() {} })).text();
    assert.match(adminGen2Html, /GEN2_ADMIN/);
    assert.match(adminGen2Html, /src="\/assets\/shared\.js"/);

    // Emergency bypass /admin?adminTheme=builtin ALWAYS loads built-in admin
    const bypassHtml = await (await worker.fetch(new Request(`${ORIGIN}/admin?adminTheme=builtin`), env, { waitUntil() {} })).text();
    assert.match(bypassHtml, /builtin-app/);
    assert.doesNotMatch(bypassHtml, /GEN2_ADMIN/);

    // 2. Follow mode with Gen-1 visitor-only theme (no admin.html): /admin safely falls back to built-in
    await saveSiteOptions(db, { theme_url: gen1Theme });
    const visitorGen1Html = await (await worker.fetch(new Request(`${ORIGIN}/`), env, { waitUntil() {} })).text();
    assert.match(visitorGen1Html, /GEN1_VISITOR/);

    const adminGen1Fallback = await (await worker.fetch(new Request(`${ORIGIN}/admin`), env, { waitUntil() {} })).text();
    assert.match(adminGen1Fallback, /builtin-app/);

    // 3. Independent Gen-2 Admin theme (!== theme_url): rewrites assets to /admin/assets/* and isolates cleanly
    await saveAppearanceOptions(db, { admin_theme: otherAdminTheme });
    const anonCfg = await (await worker.fetch(new Request(`${ORIGIN}/api/config`), env, { waitUntil() {} })).json();
    assert.equal(anonCfg.admin_theme, 'external');
    assert.equal(anonCfg.admin_theme_mode, 'third_party');

    const authedCfg = await (await worker.fetch(new Request(`${ORIGIN}/api/config`, {
      headers: { Authorization: `Bearer ${adminJwt}` }
    }), env, { waitUntil() {} })).json();
    assert.equal(authedCfg.admin_theme, otherAdminTheme);

    const independentAdminHtml = await (await worker.fetch(new Request(`${ORIGIN}/admin`), env, { waitUntil() {} })).text();
    assert.match(independentAdminHtml, /OTHER_ADMIN/);
    assert.match(independentAdminHtml, /src="\/admin\/assets\/admin-pro\.js"/);

    // /admin/assets/* serves admin theme asset while /assets/* still serves visitor theme asset
    const adminAssetRes = await worker.fetch(new Request(`${ORIGIN}/admin/assets/admin-pro.js`), env, { waitUntil() {} });
    assert.equal(adminAssetRes.status, 200);
    assert.match(await adminAssetRes.text(), /ADMIN_PRO_JS/);

    const visitorAssetRes = await worker.fetch(new Request(`${ORIGIN}/assets/v1.js`), env, { waitUntil() {} });
    assert.equal(visitorAssetRes.status, 200);
    assert.match(await visitorAssetRes.text(), /GEN1_JS/);

    // 4. Admin theme preview requires admin authentication
    const previewUnauth = await worker.fetch(
      new Request(`${ORIGIN}/admin?admin_theme_url=${encodeURIComponent(gen2Theme)}`),
      env,
      { waitUntil() {} }
    );
    assert.equal(previewUnauth.status, 401);

    const previewAuthed = await worker.fetch(
      new Request(`${ORIGIN}/admin?admin_theme_url=${encodeURIComponent(gen2Theme)}`, {
        headers: { Authorization: `Bearer ${adminJwt}` }
      }),
      env,
      { waitUntil() {} }
    );
    assert.equal(previewAuthed.status, 200);
    const previewHtml = await previewAuthed.text();
    assert.match(previewHtml, /GEN2_ADMIN/);
    assert.match(previewHtml, /src="\/admin\/assets\/shared\.js"/);
  } finally {
    globalThis.fetch = originalFetch;
  }
});

test('Moving-branch theme HTML uses short Worker TTL, no-cache browser header, and self-heals on 404 hashed asset', async () => {
  clearAllCaches(db);
  await db.prepare('CREATE TABLE IF NOT EXISTS settings (key TEXT PRIMARY KEY, value TEXT)').run();
  const branchTheme = 'https://github.com/acme/emerald-branch/tree/dist';
  await saveSiteOptions(db, { theme_url: branchTheme });
  await saveAppearanceOptions(db, { site_title: 'Branch Cache Test', admin_theme: 'follow' });

  const cacheStore = new Map();
  const originalCaches = globalThis.caches;
  const originalFetch = globalThis.fetch;
  let buildVersion = 1;
  let misses = 0;
  let evictions = 0;

  globalThis.caches = {
    default: {
      async match(req) {
        const hit = cacheStore.get(req.url);
        return hit ? hit.clone() : undefined;
      },
      async put(req, res) {
        cacheStore.set(req.url, res.clone());
      },
      async delete(req) {
        evictions++;
        return cacheStore.delete(req.url);
      }
    }
  };

  globalThis.fetch = async (url) => {
    const s = String(url);
    if (s.endsWith('/index.html')) {
      return new Response(`<!DOCTYPE html><html><head><script src="./assets/index-v${buildVersion}.js"></script></head><body>V${buildVersion}</body></html>`, {
        status: 200,
        headers: { 'Content-Type': 'text/html' }
      });
    }
    if (s.endsWith('/admin.html')) {
      return new Response(`<!DOCTYPE html><html><head><script src="./assets/index-v${buildVersion}.js"></script></head><body>ADMIN_V${buildVersion}</body></html>`, {
        status: 200,
        headers: { 'Content-Type': 'text/html' }
      });
    }
    if (s.endsWith(`/assets/index-v${buildVersion}.js`)) {
      return new Response(`console.log(${buildVersion})`, { status: 200 });
    }
    misses++;
    return new Response('Not Found', { status: 404 });
  };

  try {
    // 1. Initial load caches v1 HTML with short TTL (60s) and sets browser no-cache header
    const resV1 = await worker.fetch(new Request(`${ORIGIN}/`), env, { waitUntil() {} });
    assert.equal(resV1.status, 200);
    assert.equal(resV1.headers.get('Cache-Control'), 'no-cache, must-revalidate');
    assert.match(await resV1.text(), /index-v1\.js/);

    const cachedIndexEntry = [...cacheStore.entries()].find(([k]) => k.includes('/index.html'));
    assert.ok(cachedIndexEntry, 'index.html should be stored in Worker cache');
    assert.equal(cachedIndexEntry[1].headers.get('Cache-Control'), 'public, max-age=60');

    // 2. Theme branch rebuilds to v2 (deleting v1 chunks); cached HTML is still v1 until healed
    buildVersion = 2;
    const stillV1 = await worker.fetch(new Request(`${ORIGIN}/`), env, { waitUntil() {} });
    assert.match(await stillV1.text(), /index-v1\.js/);

    const miss = async path => {
      const response = await worker.fetch(new Request(ORIGIN + path), env, {});
      assert.equal(response.status, 404);
    };
    for (const suffix of ['', '?v=2']) await miss('/assets/missing.js.map' + suffix);
    assert.equal(misses, 1);
    await miss('/assets/icon.png');
    assert.equal(evictions, 0);

    // 3. Requesting missing v1 chunk returns 404 and immediately evicts stale branch HTML cache
    const missingAsset = await worker.fetch(new Request(`${ORIGIN}/assets/AdminLoginView-v1.js`), env, { waitUntil() {} });
    assert.equal(missingAsset.status, 404);

    // 4. Immediate next HTML load self-heals to v2 without waiting for TTL expiry
    const healedV2 = await worker.fetch(new Request(`${ORIGIN}/`), env, { waitUntil() {} });
    assert.equal(healedV2.status, 200);
    assert.match(await healedV2.text(), /index-v2\.js/);
    assert.equal(evictions, 4);
    await miss('/admin/assets/other.css');
    assert.equal(evictions, 4);
    const later = Date.now() + 61_000;
    const originalNow = Date.now;
    try {
      Date.now = () => later;
      await miss('/assets/AdminLoginView-v1.js');
      assert.equal(evictions, 8);
    } finally {
      Date.now = originalNow;
    }
  } finally {
    globalThis.fetch = originalFetch;
    globalThis.caches = originalCaches;
  }
});

import { themeCacheLabel } from '../src/frontend/utils/themeOptions.js'

test('theme labels distinguish built-in, follow, mutable ref and full commit cache durations', () => {
  assert.match(themeCacheLabel('builtin'), /内置/)
  assert.match(themeCacheLabel('follow'), /跟随/)
  assert.match(themeCacheLabel('/tree/main'), /60 秒/)
  assert.match(themeCacheLabel('/tree/' + 'a'.repeat(40) + '/site'), /固定提交.*24 小时/)
})

test('missing assets on a built-in theme never fall through to HTML', async () => {
  clearAllCaches();
  await saveSiteOptions(db, { theme_url: '' });
  await saveAppearanceOptions(db, { admin_theme: 'builtin' });
  for (const path of ['/assets/missing.js', '/admin/assets/missing.css']) {
    const response = await worker.fetch(new Request(ORIGIN + path), env, {});
    assert.equal(response.status, 404);
    assert.doesNotMatch(await response.text(), /html/i);
  }
});
