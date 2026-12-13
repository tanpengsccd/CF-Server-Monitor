import { recordRouteSample, routeSampleSnapshot } from '../src/utils/routeSamples.js';
import assert from 'node:assert/strict';
import { Miniflare } from 'miniflare';
import {
  estimateDurableObjectsBillableRequests,
  handleAdminAPI,
  getD1DailyUsage,
  sanitizeAdminSettings,
  summarizeDurableObjectsUsage
} from '../src/handlers/admin.js';
import { generateToken } from '../src/middleware/auth.js';
import {
  isValidThemeOptions,
  saveThemeOptions
} from '../src/utils/settings.js';

function makeSettingsDb(initialRows = {}) {
  const store = new Map(Object.entries(initialRows));
  const calls = [];
  return {
    store,
    calls,
    prepare(sql) {
      calls.push({ type: 'prepare', sql });
      const statement = {
        params: [],
        bind(...params) {
          statement.params = params;
          return statement;
        },
        async first() {
          calls.push({ type: 'first', sql, params: statement.params });
          throw new Error('saveThemeOptions should not read appearance_options before writing');
        },
        async run() {
          calls.push({ type: 'run', sql, params: statement.params });
          if (/INSERT INTO settings/.test(sql) && /json_set/.test(sql)) {
            const themeOptions = JSON.parse(statement.params[0]);
            let existing = {};
            try {
              const parsed = JSON.parse(store.get('appearance_options') || '{}');
              existing = parsed && typeof parsed === 'object' && !Array.isArray(parsed) ? parsed : {};
            } catch (_) {
              existing = {};
            }
            store.set('appearance_options', JSON.stringify({
              ...existing,
              theme_options: themeOptions
            }));
          }
          return { success: true };
        }
      };
      return statement;
    }
  };
}

assert.equal(estimateDurableObjectsBillableRequests(0), 0);
assert.equal(estimateDurableObjectsBillableRequests(1), 1);
assert.equal(estimateDurableObjectsBillableRequests(20), 1);
assert.equal(estimateDurableObjectsBillableRequests(21), 2);
assert.equal(estimateDurableObjectsBillableRequests(100), 5);
assert.equal(estimateDurableObjectsBillableRequests('101'), 6);

assert.equal(estimateDurableObjectsBillableRequests({
  httpRequests: 12,
  hibernationWakeups: 20,
  inboundWebSocketMessages: 21,
  outboundWebSocketMessages: 1000
}), 34);

const usage = summarizeDurableObjectsUsage([
  { dimensions: { type: 'fetch' }, sum: { requests: 10 } },
  { dimensions: { type: 'websocket_message' }, sum: { requests: 21 } },
  { dimensions: { type: 'webSocketHibernation' }, sum: { requests: 20 } }
], [
  { sum: { inboundWebsocketMsgCount: 39, outboundWebsocketMsgCount: 100 } },
  { sum: { inboundWebsocketMsgCount: '1', outboundWebsocketMsgCount: '20' } }
]);

const { raw, estimated, ...flat } = usage;
assert.deepEqual(estimated, { low: 14, high: 34, messageRequests: 4 });
assert.equal(raw.messages, 21);
assert.equal(raw.unknown, 20);
assert.equal(raw.byType[2].type, 'webSocketHibernation');
assert.equal(estimateDurableObjectsBillableRequests(usage), 34);
assert.deepEqual(flat, {
  httpRequests: 10,
  hibernationWakeups: 41,
  inboundWebSocketMessages: 40,
  outboundWebSocketMessages: 120,
  rawRequests: 51,
  billableRequests: 34
});

const grouped = summarizeDurableObjectsUsage(
  ['rpc', 'alarm', 'websocket_handshake', 'websocket_ping', 'hibernation_message', 'unknown']
    .map(type => ({ dimensions: { type }, sum: { requests: 1 } })),
  [{ sum: { inboundWebsocketMsgCount: 19, outboundWebsocketMsgCount: 50 } }]
);
assert.deepEqual(grouped.estimated, { low: 4, high: 5, messageRequests: 1 });

const hour = Date.UTC(2026, 1, 1);
recordRouteSample('/update', 'POST', null, 204, hour);
recordRouteSample('/update', 'POST', null, 200, hour);
recordRouteSample('/sensitive-path', 'GET', 'websocket', 101, hour);
const snapshot = routeSampleSnapshot(hour);
assert.equal(snapshot.rows[0].count, 2);
assert.equal(snapshot.rows[1].protocol, 'WSS');
assert.equal(JSON.stringify(snapshot).includes('sensitive-path'), false);
snapshot.rows[0].count = 10;
assert.equal(routeSampleSnapshot(hour).rows[0].count, 2);
assert.deepEqual(routeSampleSnapshot(hour + 86400000).rows, []);

const originalFetch = globalThis.fetch;
try {
  globalThis.fetch = async () => Response.json({ data: { viewer: { accounts: [{
    workersInvocationsAdaptive: [{ sum: { requests: 9 } }],
    d1AnalyticsAdaptiveGroups: [{ sum: { rowsRead: 25 } }, { sum: { rowsRead: 10 } }]
  }] } } });
  const { today, yesterday } = await getD1DailyUsage('fixture', 'fixture');
  for (const period of [today, yesterday]) {
    assert.equal(period.rowsRead, 35);
    assert.equal(period.raw.workersRequests, 9);
    assert.equal(period.scope.account.workersScriptFiltered, false);
    assert.equal(period.scope.account.durableObjectsNamespaceFiltered, false);
    assert.equal(period.scope.project.rowsRead, null);
  }
} finally {
  globalThis.fetch = originalFetch;
}

assert.equal(isValidThemeOptions({}), true);
assert.equal(isValidThemeOptions({ layout: 'compact' }), true);
assert.equal(isValidThemeOptions([]), false);
assert.equal(isValidThemeOptions(null), false);
assert.equal(isValidThemeOptions('{"layout":"compact"}'), false);

const safeAdminSettings = sanitizeAdminSettings({
  username: 'admin',
  password: 'pbkdf2_sha256$50000$salt$hash',
  jwt_secret: 'jwt-secret'
});
assert.equal(Object.hasOwn(safeAdminSettings, 'password'), false);
assert.equal(Object.hasOwn(safeAdminSettings, 'jwt_secret'), false);
assert.equal(safeAdminSettings.password_configured, true);
assert.equal(sanitizeAdminSettings({ password: '' }).password_configured, false);

const themeOptionsDb = makeSettingsDb({
  appearance_options: JSON.stringify({
    site_title: 'Keep Title',
    csp_api: 'https://api.example.com',
    theme_options: { old: true }
  }),
  site_options: JSON.stringify({
    is_public: 'false',
    theme_url: 'https://github.com/example/theme/tree/main'
  })
});

const savedAppearanceOptions = await saveThemeOptions(themeOptionsDb, {
  layout: 'compact',
  color: 'green'
});

assert.deepEqual(savedAppearanceOptions, {
  layout: 'compact',
  color: 'green'
});
assert.deepEqual(JSON.parse(themeOptionsDb.store.get('appearance_options')), {
  site_title: 'Keep Title',
  csp_api: 'https://api.example.com',
  theme_options: {
    layout: 'compact',
    color: 'green'
  }
});
assert.deepEqual(JSON.parse(themeOptionsDb.store.get('site_options')), {
  is_public: 'false',
  theme_url: 'https://github.com/example/theme/tree/main'
});
assert.equal(themeOptionsDb.calls.some(call => call.type === 'first'), false);
assert.equal(themeOptionsDb.calls.some(call => call.type === 'run' && /\$\.theme_options/.test(call.sql)), true);

function makeSortOrderDb() {
  const calls = [];
  const batches = [];
  return {
    calls,
    batches,
    prepare(sql) {
      calls.push({ type: 'prepare', sql });
      return {
        sql,
        params: [],
        async all() {
          return { results: [firstServerId, secondServerId].map((id, sort_order) => ({ id, sort_order })) };
        },
        bind(...params) {
          return {
            sql,
            params,
            async run() {
              calls.push({ type: 'run', sql, params });
              return { success: true };
            }
          };
        }
      };
    },
    async batch(statements) {
      batches.push(statements.map(stmt => ({ sql: stmt.sql, params: stmt.params })));
      return statements.map(() => ({ success: true }));
    }
  };
}

const adminSys = {
  username: 'admin'
};
const adminToken = await generateToken({ DB: makeSortOrderDb() }, adminSys);

const invalidOrderDb = makeSortOrderDb();
const invalidOrderResponse = await handleAdminAPI(
  new Request('https://monitor.example.com/admin/api', {
    method: 'POST',
    headers: {
      'Content-Type': 'application/json',
      Authorization: `Bearer ${adminToken}`
    },
    body: JSON.stringify({
      action: 'save_order',
      orders: ['11111111-1111-4111-8111-111111111111', 'invalid-uuid']
    })
  }),
  { DB: invalidOrderDb },
  adminSys
);
assert.equal(invalidOrderResponse.status, 400);
assert.equal(invalidOrderDb.calls.length, 0);
assert.equal(invalidOrderDb.batches.length, 0);

const validOrderDb = makeSortOrderDb();
const firstServerId = '11111111-1111-4111-8111-111111111111';
const secondServerId = '22222222-2222-4222-8222-222222222222';
const validOrderResponse = await handleAdminAPI(
  new Request('https://monitor.example.com/admin/api', {
    method: 'POST',
    headers: {
      'Content-Type': 'application/json',
      Authorization: `Bearer ${adminToken}`
    },
    body: JSON.stringify({
      action: 'save_order',
      orders: [secondServerId, firstServerId]
    })
  }),
  { DB: validOrderDb },
  adminSys
);
assert.equal(validOrderResponse.status, 200);
assert.equal(validOrderDb.calls.some(call => call.type === 'run'), false);
assert.equal(validOrderDb.batches.length, 1);
assert.deepEqual(validOrderDb.batches[0], [
  { sql: 'UPDATE servers SET sort_order = ? WHERE id = ?', params: [0, secondServerId] },
  { sql: 'UPDATE servers SET sort_order = ? WHERE id = ?', params: [1, firstServerId] }
]);

const miniflare = new Miniflare({
  modules: true,
  script: 'export default { fetch() { return new Response("OK"); } }',
  d1Databases: { DB: 'admin-save-order-test' }
});
try {
  const d1 = await miniflare.getD1Database('DB');
  await d1.prepare('CREATE TABLE servers (id TEXT PRIMARY KEY, sort_order INTEGER)').run();
  await d1.prepare('INSERT INTO servers (id, sort_order) VALUES (?, 0), (?, 1)').bind(firstServerId, secondServerId).run();

  const pushes = [];
  const adminEnv = { DB: d1, METRICS_BROADCASTER: {
    idFromName: () => 'global',
    get: () => ({ fetch: async (_, options) => { pushes.push(JSON.parse(options.body)); return Response.json({ ok: true }); } })
  } };
  const mutate = async data => handleAdminAPI(new Request('http://internal/admin/api', {
    method: 'POST', headers: { Authorization: 'Bearer ' + adminToken }, body: JSON.stringify(data)
  }), adminEnv, adminSys);
  const rejectedReorder = await handleAdminAPI(
    new Request('https://monitor.example.com/admin/api', {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        Authorization: `Bearer ${adminToken}`
      },
      body: JSON.stringify({
        action: 'save_order',
        orders: [secondServerId, 'invalid-uuid']
      })
    }),
    { DB: d1 },
    adminSys
  );
  assert.equal(rejectedReorder.status, 400);
  const unchangedRows = await d1.prepare('SELECT id, sort_order FROM servers ORDER BY sort_order ASC').all();
  assert.deepEqual(unchangedRows.results, [
    { id: firstServerId, sort_order: 0 },
    { id: secondServerId, sort_order: 1 }
  ]);

  const appliedReorder = await handleAdminAPI(
    new Request('https://monitor.example.com/admin/api', {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        Authorization: `Bearer ${adminToken}`
      },
      body: JSON.stringify({
        action: 'save_order',
        orders: [secondServerId, firstServerId]
      })
    }),
    { DB: d1 },
    adminSys
  );
  assert.equal(appliedReorder.status, 200);
  const updatedRows = await d1.prepare('SELECT id, sort_order FROM servers ORDER BY sort_order ASC').all();
  assert.deepEqual(updatedRows.results, [
    { id: secondServerId, sort_order: 0 },
    { id: firstServerId, sort_order: 1 }
  ]);
  const ids = [secondServerId, firstServerId];
  for (let sort = 2; sort < 31; sort++) {
    const id = crypto.randomUUID();
    ids.push(id);
    await d1.prepare('INSERT INTO servers VALUES (?, ?)').bind(id, sort).run();
  }
  assert.equal((await (await mutate({ action: 'save_order', orders: ids })).json()).changed_count, 0);
  [ids[2], ids[3]] = [ids[3], ids[2]];
  assert.equal((await (await mutate({ action: 'save_order', orders: ids })).json()).changed_count, 2);
  for (const definition of ["name TEXT DEFAULT 'test'", "note TEXT DEFAULT ''", 'report_interval INTEGER DEFAULT 60']) {
    await d1.prepare('ALTER TABLE servers ADD COLUMN ' + definition).run();
  }
  const edited = await mutate({ action: 'edit', id: ids[0], note: 'one' });
  assert.equal(edited.status, 200);
  const batch = { action: 'batch_edit', ids, fields: ['note'], patch: { note: 'all', report_interval: 30 } };
  const summary = await (await mutate({ ...batch, ids: [...ids, crypto.randomUUID()] })).json();
  assert.equal(summary.updated_count, 31);
  assert.equal(summary.results.at(-1).error, 'server_not_found');
  assert.equal(pushes.length, 0);
  assert.equal((await d1.prepare('SELECT count(*) AS n FROM servers WHERE report_interval=60').first()).n, 31);
  const change = { ...batch, fields: ['report_interval'] };
  assert.equal((await mutate(change)).status, 200);
  assert.deepEqual(pushes, [{ serverIds: ids }]);
  await mutate(change);
  assert.equal(pushes.length, 1);
} finally {
  await miniflare.dispose();
}

console.log('admin usage tests passed');
