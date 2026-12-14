import { usageRows, usageBreakdown } from '../src/frontend/utils/usage.js';
import { submitBatch, deletionFeedback } from '../src/frontend/utils/batch.js';
import { buildAgentConfig, agentProtocolState } from '../src/utils/agentConfig.js';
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
  hasWssScheduleChange,
  isValidThemeOptions,
  saveThemeOptions
} from '../src/utils/settings.js';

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
    durableObjectsInvocationsAdaptiveGroups: [
      { dimensions: { type: 'http' }, sum: { requests: 2 } },
      { dimensions: { type: 'unknown' }, sum: { requests: 7 } }
    ],
    durableObjectsPeriodicGroups: [],
    d1AnalyticsAdaptiveGroups: [{ sum: { rowsRead: 25 } }, { sum: { rowsRead: 10 } }]
  }] } } });
  recordRouteSample('/api/servers', 'GET', null, 200);
  const { today, yesterday, routeSamples } = await getD1DailyUsage('fixture', 'fixture');
  assert.equal(routeSamples.scope, 'project_current_isolate');
  assert.equal(routeSamples.rows[0].route, 'list');
  for (const period of [today, yesterday]) {
    assert.equal(period.rowsRead, 35);
    assert.equal(period.raw.workersRequests, 9);
    assert.equal(period.scope.account.workersScriptFiltered, false);
    assert.equal(period.scope.account.durableObjectsNamespaceFiltered, false);
    assert.equal(period.scope.project.rowsRead, null);
    const rows = usageRows(period, new Date(), period === today);
    assert.deepEqual(rows.map(row => row.used), [35, 0, 9, 9, 0]);
    assert.equal(rows[3].low, 2);
    assert.ok(rows.every(row => row.project === null));
    assert.equal(new Map(usageBreakdown(period)).get('未分类调用'), 7);
  }
  globalThis.fetch = async () => Response.json({ data: { viewer: { accounts: [{}] } } });
  const missing = (await getD1DailyUsage('fixture', 'fixture')).today;
  assert.ok(usageRows(missing, new Date(), true).every(row => row.used === null));
  assert.deepEqual(usageBreakdown(missing), []);
} finally {
  globalThis.fetch = originalFetch;
}

const schedule = { wss_report_enabled: 'true', wss_report_hours: [8, 9] };
assert.equal(hasWssScheduleChange(schedule, { wss_report_enabled: true, wss_report_hours: [9, 8] }), false);
assert.equal(hasWssScheduleChange(schedule, { wss_report_enabled: false }), true);
assert.equal(hasWssScheduleChange(schedule, { wss_report_hours: [8] }), true);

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

async function checkThemeOptionsPatch(db) {
  await db.prepare('CREATE TABLE settings (key TEXT PRIMARY KEY, value TEXT)').run();
  const appearance = {
    site_title: 'Keep Title', display_mode: 'ring',
    theme_options: { three_net_panel_count: 0, other: { keep: true, obsolete: 'remove' } }
  };
  const site = { is_public: 'false' };
  await db.prepare('INSERT INTO settings (key, value) VALUES (?, ?), (?, ?)')
    .bind('appearance_options', JSON.stringify(appearance), 'site_options', JSON.stringify(site)).run();

  // 用真实 D1 检查单条语句合并和返回值，禁止在写入前读出旧值再覆盖。
  const writes = [];
  const observed = {
    prepare(sql) {
      writes.push(sql);
      return db.prepare(sql);
    }
  };
  const saved = await saveThemeOptions(observed, {
    layout: 'compact', other: { obsolete: null, enabled: false }, missing: null
  });
  assert.equal(writes.length, 1);
  assert.deepEqual(saved, {
    three_net_panel_count: 0, other: { keep: true, enabled: false }, layout: 'compact'
  });
  assert.deepEqual(await saveThemeOptions(db, {}), saved);
  const read = async key => JSON.parse((await db.prepare('SELECT value FROM settings WHERE key = ?').bind(key).first()).value);
  assert.deepEqual(await read('appearance_options'), { ...appearance, theme_options: saved });
  assert.deepEqual(await read('site_options'), site);
  await Promise.all([
    saveThemeOptions(db, { layout: null, themeA: { dense: true, drop: null } }),
    saveThemeOptions(db, { palette: ['blue'], themeB: { columns: 2 } })
  ]);
  assert.deepEqual((await read('appearance_options')).theme_options, {
    three_net_panel_count: 0,
    other: { keep: true, enabled: false },
    palette: ['blue'],
    themeA: { dense: true },
    themeB: { columns: 2 }
  });
  // 数组按 RFC 7396 整体替换，不逐元素合并。
  assert.deepEqual(
    (await saveThemeOptions(db, { palette: ['green'] })).palette,
    ['green']
  );

  // 库中旧值为缺失、NULL、空串、损坏 JSON 或非对象 JSON 时，json_patch 不应抛错。
  const malformedValues = [
    undefined,
    null,
    '',
    '{broken',
    '[]',
    '"abc"',
    '123',
    'null',
    JSON.stringify({ site_title: 'Keep', theme_options: [] }),
    JSON.stringify({ site_title: 'Keep', theme_options: 'abc' }),
    JSON.stringify({ site_title: 'Keep', theme_options: null })
  ];
  for (const rawValue of malformedValues) {
    await db.prepare("DELETE FROM settings WHERE key = 'appearance_options'").run();
    if (rawValue !== undefined) {
      await db.prepare("INSERT INTO settings (key, value) VALUES ('appearance_options', ?)").bind(rawValue).run();
    }
    const patched = await saveThemeOptions(db, { accent: 'teal', removed: null });
    assert.deepEqual(patched, { accent: 'teal' });
    const stored = await read('appearance_options');
    assert.deepEqual(stored.theme_options, { accent: 'teal' });
  }
  await db.prepare("DELETE FROM settings WHERE key = 'appearance_options'").run();
  assert.deepEqual(await saveThemeOptions(db, { removed: null }), {});
}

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
  d1Databases: { DB: 'admin-save-order-test', THEMES: 'theme-options-test' }
});
try {
  const d1 = await miniflare.getD1Database('DB');
  await checkThemeOptionsPatch(await miniflare.getD1Database('THEMES'));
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

  await d1.prepare("ALTER TABLE servers ADD COLUMN connection_mode TEXT DEFAULT 'http'").run();
  await d1.prepare('ALTER TABLE servers ADD COLUMN history_partition_id INTEGER').run();
  adminSys.wss_report_enabled = 'false';
  const targets = [ids[0], crypto.randomUUID()].map(id => ({ id, state: 'pending' }));
  const warning = await submitBatch(targets, { connection_mode: 'auto' }, false, () => true, async payload => {
    assert.equal(payload.action, 'batch_edit');
    assert.deepEqual(payload.fields, ['connection_mode']);
    const data = await (await mutate(payload)).json();
    assert.deepEqual([data.success, data.updated_count, data.failed_count], [false, 1, 1]);
    return { data };
  });
  assert.equal(warning, undefined);
  assert.deepEqual(targets.map(item => item.state), ['done', 'failed']);
  assert.equal((await mutate({ action: 'edit', id: ids[0], connection_mode: 'invalid' })).status, 400);
  await mutate({ action: 'edit', id: ids[0], note: 'preserve' });
  const saved = await d1.prepare('SELECT * FROM servers WHERE id = ?').bind(ids[0]).first();
  assert.equal(saved.connection_mode, 'auto');
  assert.equal(buildAgentConfig(saved, adminSys).connection_mode, 'http');
  assert.equal(agentProtocolState(saved, { active: false }).effective_mode, 'http');
  assert.equal(agentProtocolState(saved, { active: true }).effective_mode, 'wss');
  assert.equal(pushes.length, 1);

  const deleted = await (await mutate({ action: 'batch_delete', ids: [ids[0], ids[1]] })).json();
  assert.deepEqual(deleted.affected, { servers: 2, metrics_history: 0, metrics_history_old: 0 });
  assert.equal(deletionFeedback(deleted, 2).success, true);
  const repeated = await (await mutate({ action: 'delete', id: ids[0] })).json();
  assert.equal(deletionFeedback(repeated, 1).success, false);
} finally {
  await miniflare.dispose();
}

console.log('admin usage tests passed');
