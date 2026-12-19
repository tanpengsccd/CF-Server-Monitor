import test from 'node:test';
import assert from 'node:assert/strict';
import { serialize } from 'node:v8';
import { subscriptionFrame, subscriptionGroups } from '../src/utils/liveSubscription.js';
import { MetricsBroadcaster } from '../src/durable/MetricsBroadcaster.js';
import { agentProtocolState } from '../src/utils/agentConfig.js';
import { HISTORY_INSERT_COLUMNS } from '../src/utils/historyFields.js';

globalThis.WebSocketRequestResponsePair = class {
  constructor(request, response) { Object.assign(this, { request, response }); }
};

function socket(initial) {
  let attachment = structuredClone(initial);
  return {
    sent: [], closed: [],
    deserializeAttachment() { return structuredClone(attachment); },
    serializeAttachment(value) {
      if (serialize(value).length > 2048) throw new RangeError('oversize attachment');
      attachment = structuredClone(value);
    },
    send(value) { this.sent.push(JSON.parse(value)); },
    close(code) { this.closed.push(code); }
  };
}

function agent(serverId, extra) {
  return socket({
    kind: 'agent-report', serverId, authenticated: true, historyPartitionId: 12,
    reportIntervalMs: 60000, wssReportIntervalMs: 2000, intervalExpiresAt: Date.now() + 120000,
    ...extra
  });
}

function runtime(sockets) {
  const disk = new Map();
  const rows = [];
  const alarms = [];
  const state = {
    getWebSockets: () => [...sockets],
    setWebSocketAutoResponse(pair) {
      assert.equal(pair, undefined);
    },
    storage: {
      async get(key) { return structuredClone(disk.get(key)); },
      async put(key, value) {
        if (typeof key === 'object') {
          for (const [id, part] of Object.entries(key)) disk.set(id, structuredClone(part));
        } else disk.set(key, structuredClone(value));
      },
      async delete(key) { disk.delete(key); },
      async setAlarm(at) { alarms.push(at); },
      async getAlarm() { return alarms.at(-1) ?? null; },
      async deleteAlarm() { alarms.push(null); }
    }
  };
  const env = {
    API_SECRET: 'fixture',
    DB: { prepare() {
      return { bind(...args) {
        return {
          first: async () => ({ id: args[0], history_partition_id: 12, report_interval: 60 }),
          run: async () => { rows.push(args); return { meta: { changes: 1 } }; }
        };
      } };
    } }
  };
  return { disk, rows, alarms, wake: () => new MetricsBroadcaster(state, env) };
}

const health = async obj => (await obj.fetch(new Request('http://internal/health'))).json();
const post = async (obj, path, body) => (await obj.fetch(new Request('http://internal/' + path, {
  method: 'POST', body: JSON.stringify(body)
}))).json();
const subscribe = (obj, ws, scope, ids) =>
  obj.webSocketMessage(ws, JSON.stringify({ type: 'subscribe', scope, ids }));

test('ten agents, overlapping viewers and cold close only change the demanded interval', async () => {
  const agents = Array.from({ length: 10 }, (_, i) => agent('node-' + i));
  const first = socket({ scope: 'all', pending: Date.now() + 10000 });
  const second = socket({ scope: 'all', pending: Date.now() + 10000 });
  const sockets = [...agents, first, second];
  const { wake } = runtime(sockets);
  let obj = wake();
  await subscribe(obj, first, 'node-4');
  await subscribe(obj, second, 'all', ['node-4', 'node-4']);
  assert.deepEqual(agents.map(ws => ws.sent.length), [0, 0, 0, 0, 1, 0, 0, 0, 0, 0]);
  assert.equal(agents[4].sent[0].nextWssReportAfterMs, 2000);
  assert.equal(agents[4].sent[0].sampleNow, true);
  obj = wake();
  assert.equal((await health(obj)).subscribers, 2);
  assert.equal(obj.sessions.subscribedServerRefCount.get('node-4'), 2);
  assert.equal(obj._getAgentRealtimeState(Date.now(), 'node-1').frontendActive, false);
  sockets.splice(sockets.indexOf(first), 1);
  await obj.webSocketClose(first);
  assert.equal(agents[4].sent.length, 1);
  sockets.pop();
  obj = wake();
  await obj.webSocketClose(second);
  assert.equal(agents[4].sent.at(-1).nextWssReportAfterMs, 60000);
  assert.equal(agents.flatMap(ws => ws.sent).length, 2);
  assert.equal((await health(obj)).subscribers, 0);
});

test('frontend subscription frames isolate detail demand, release on hide and resume after wake', async t => {
  t.mock.timers.enable({ apis: ['Date'], now: Date.now() });
  const target = agent('Node-4');
  const other = agent('node-7');
  const viewer = socket({ scope: 'all', pending: Date.now() + 10000 });
  const { wake } = runtime([target, other, viewer]);
  const send = msg => {
    t.mock.timers.tick(1000);
    return wake().webSocketMessage(viewer, JSON.stringify(msg));
  };
  const frame = subscriptionFrame('Node-4', ['node-7']);
  await send(frame);
  assert.deepEqual(viewer.deserializeAttachment().serverIds, ['Node-4']);
  assert.equal(target.sent.at(-1).sampleNow, true);
  await send({ type: 'unsubscribe', scope: frame.scope });
  assert.equal(target.sent.at(-1).nextWssReportAfterMs, 60000);
  await send(frame);
  assert.equal(target.sent.at(-1).nextWssReportAfterMs, 2000);
  assert.equal(other.sent.length, 0);
  const groups = subscriptionGroups(Array.from({ length: 501 }, (_, i) => 'node-' + i));
  assert.equal(groups.flat().length, 501);
  assert.ok(groups.every(group => JSON.stringify(group).length <= 1152));
  await send(subscriptionFrame('all', groups[0]));
  assert.equal(other.sent.at(-1).sampleNow, true);
  await send({ type: 'subscribe', scope: 'all', serverIds: groups[1] });
  assert.equal(other.sent.at(-1).sampleNow, false);
  assert.equal(wake().sessions.hasDemand('node-500'), false);
});

test('health counts authenticated distinct hosts, pending peers, duplicates and legacy demand', async () => {
  const { wake } = runtime([agent('one'), agent('one'), agent('two'),
    socket({ kind: 'agent-report', authenticated: false }),
    socket({ scope: 'all' }), socket({ scope: 'one', visible: false })]);
  const h = await health(wake());
  assert.equal(h.sockets, 6);
  assert.equal(h.agentSockets, 2);
  assert.equal(h.uniqueAgents, 2);
  assert.equal(h.duplicateAgentSockets, 1);
  assert.equal(h.pendingAgentSockets, 1);
  assert.equal(h.fullSubscribers, 1);
  assert.equal(h.subscribers, 1);
});

test('authenticated frames restore the watermark, aggregate and open alert minute without replaying replicas', async t => {
  const start = Date.UTC(2026, 3, 10, 12, 0, 1);
  t.mock.timers.enable({ apis: ['Date'], now: start });
  const ws = socket({ kind: 'agent-report', authenticated: false });
  const sockets = [ws];
  const { wake, rows } = runtime(sockets);
  let obj = wake();
  await post(obj, 'evaluate-resource-alerts', {
    rules: [{ ruleId: 'cpu', serverIds: ['restore'], windowMinutes: 5, thresholds: { cpuPercent: 80 } }]
  });
  await obj.webSocketMessage(ws, JSON.stringify({ id: 'restore', secret: 'fixture', metrics: { cpu: 20 } }));
  assert.equal(ws.sent.at(-1).persisted, true);
  t.mock.timers.tick(2000);
  obj = wake();
  await obj.webSocketMessage(ws, JSON.stringify({
    samples: Array.from({ length: 300 }, (_, i) => ({
      ts: Date.now() - 299 + i, metrics: { cpu: 90, net_in_speed: i }
    }))
  }));
  assert.equal(ws.sent.at(-1).persisted, false);
  assert.equal(ws.sent.at(-1).nextWssReportAfterMs, 60000);
  const a = ws.deserializeAttachment();
  assert.equal(a.lastD1WriteTs, start);
  assert.equal(a.authenticated, true);
  assert.equal(a.historyPartitionId, 12);
  assert.ok(!JSON.stringify(a).includes('fixture'));
  assert.ok(a.pending.byteLength < 512);
  assert.ok(serialize(a).length < 2048);
  sockets.push(socket(a));
  obj = wake();
  await health(obj);
  await obj._ensureResourceAlertSnapshotLoaded();
  assert.equal(obj._shouldCacheResourceAlertSamples(), true);
  assert.equal(obj.resourceAlertWindows.get('restore').samples.at(-1).cpu, 90);
  const pending = obj.agentHistoryWrites.get('restore').pendingHistoryAggregate;
  assert.equal(pending.avg.cpu.count, 300);
  assert.equal(pending.max.net_in_speed, 299);
  t.mock.timers.tick(60000);
  await obj.webSocketMessage(ws, JSON.stringify({ type: 'update', payload: { metrics: { cpu: 90, net_in_speed: 2 } } }));
  assert.equal(rows.length, 2);
  assert.equal(rows[1][HISTORY_INSERT_COLUMNS.indexOf('net_in_speed')], 299);
  assert.equal(sockets[1].deserializeAttachment().lastD1WriteTs, Date.now());
  assert.equal(sockets[1].deserializeAttachment().pending, undefined);
});

test('last agent close spills pending history and reconnect consumes the checkpoint once', async t => {
  t.mock.timers.enable({ apis: ['Date'], now: Date.UTC(2026, 3, 10) });
  const first = agent('returning', { lastD1WriteTs: Date.now() });
  const sockets = [first];
  const { wake, disk, rows } = runtime(sockets);
  const obj = wake();
  await obj.webSocketMessage(first, JSON.stringify({ metrics: { cpu: 40 } }));
  sockets.pop();
  await obj.webSocketClose(first);
  assert.ok(disk.has('history:v1:returning'));
  t.mock.timers.tick(61000);
  const second = socket({ kind: 'agent-report' });
  sockets.push(second);
  await wake().webSocketMessage(second, JSON.stringify({
    id: 'returning', secret: 'fixture', metrics: { cpu: 80 }
  }));
  assert.equal(rows[0][HISTORY_INSERT_COLUMNS.indexOf('cpu')], 60);
  assert.equal(disk.has('history:v1:returning'), false);
});

test('oversize filters are bounded inline and viewer activity never writes replay or subscriptions', async t => {
  t.mock.timers.enable({ apis: ['Date'], now: Date.now() });
  const ws = socket({ scope: 'all' });
  const ids = Array.from({ length: 500 }, () => crypto.randomUUID());
  const { wake, disk } = runtime([ws]);
  const obj = wake();
  for (const id of ids) obj.latestReportUpdates.set(id, { serverId: id, samples: [] });
  await subscribe(obj, ws, 'all', ['unknown', ...ids.slice(1)]);
  const stored = ws.deserializeAttachment();
  assert.ok(JSON.stringify(stored).length <= 1400);
  assert.ok(stored.serverIds.length > 0 && stored.serverIds.length < ids.length);
  assert.ok(!stored.serverIds.includes('unknown'));
  assert.equal(wake().sessions.subscribedServerRefCount.size, stored.serverIds.length);
  await subscribe(obj, ws, 'all', []);
  assert.equal(obj.sessions.subscribers, 1);
  t.mock.timers.tick(1000);
  await subscribe(obj, ws, 'all', ['unknown']);
  assert.equal(obj.sessions.subscribers, 0);
  await obj.webSocketClose(ws);
  assert.equal(disk.size, 0);
});

test('same filter in either order shares a serialization within its role', t => {
  const sockets = [
    socket({ scope: 'all', serverIds: ['a', 'b'] }),
    socket({ scope: 'all', serverIds: ['b', 'a'] }),
    socket({ scope: 'all', serverIds: ['a', 'b'], view: 'admin' })
  ];
  const obj = runtime(sockets).wake();
  const stringify = JSON.stringify;
  let builds = 0;
  t.mock.method(JSON, 'stringify', value => {
    if (value?.type === 'batchUpdate') builds++;
    return stringify(value);
  });
  obj._broadcastBatch([{ serverId: 'a', samples: [{ data: { ip_v4: '192.0.2.1' } }] }]);
  assert.equal(builds, 2);
  assert.deepEqual(sockets[0].sent, sockets[1].sent);
  assert.equal(sockets[0].sent[0].updates[0].samples[0].data.ip_v4, '1');
  assert.equal(sockets[2].sent[0].updates[0].samples[0].data.ip_v4, '192.0.2.1');
});

test('latest-only HTTP still reaches a new viewer and survives a cold replay with protocol diagnostics', async () => {
  const viewer = socket({ scope: 'hybrid' });
  const { wake } = runtime([viewer]);
  const obj = wake();
  await obj.protocols.record('hybrid', 'wss');
  await post(obj, 'batch-push', { latestReportOnly: true, updates: [{
    serverId: 'hybrid', reason: '409_window_closed', samples: [{ ts: Date.now(), data: { cpu: 42 } }]
  }] });
  assert.equal(viewer.sent[0].updates[0].samples[0].data.cpu, 42);
  const cold = wake();
  const ids = { serverIds: ['hybrid'] };
  const latest = await post(cold, 'latest-report-updates', ids);
  assert.equal(latest.updates[0].samples[0].data.cpu, 42);
  const observed = await post(cold, 'agent-protocols', ids);
  assert.deepEqual(agentProtocolState({ connection_mode: 'auto' }, { active: false }, observed.hybrid), {
    configured_mode: 'auto', effective_mode: 'http', observed_protocol: 'mixed', last_fallback_reason: '409_window_closed'
  });
  assert.equal(agentProtocolState({}, { active: true }, observed.hybrid, Date.now() + 86400001).observed_protocol, null);
  assert.equal((await health(obj)).httpBatchesSinceWake.hosts, 1);
});

test('only the first actual UTC exit is scheduled, including across midnight', async t => {
  const now = Date.UTC(2026, 3, 10, 23, 10);
  t.mock.timers.enable({ apis: ['Date'], now });
  const { wake, alarms } = runtime([agent('utc')]);
  const settings = { wss_report_enabled: 'true', wss_report_hours: [23, 0, 1, 4] };
  await wake()._scheduleAgentWssHourAlarm(settings);
  await wake()._scheduleAgentWssHourAlarm(settings);
  assert.deepEqual(alarms, [Date.UTC(2026, 3, 11, 2)]);
  await wake()._scheduleAgentWssHourAlarm({ wss_report_enabled: 'true' });
  assert.equal(alarms.at(-1), null);
});

test('attachment size rejection falls back to one host checkpoint and cleans it after commit', async t => {
  t.mock.timers.enable({ apis: ['Date'], now: Date.UTC(2026, 4, 10) });
  const ws = agent('spill', { lastD1WriteTs: Date.now() });
  const store = ws.serializeAttachment.bind(ws);
  ws.serializeAttachment = a => {
    if (a.pending) throw new RangeError('attachment budget');
    store(a);
  };
  const { wake, disk, rows } = runtime([ws]);
  await wake().webSocketMessage(ws, JSON.stringify({ metrics: { cpu: 25 } }));
  assert.equal(ws.deserializeAttachment().onDisk, true);
  assert.ok(disk.has('history:v1:spill'));
  t.mock.timers.tick(61000);
  await wake().webSocketMessage(ws, JSON.stringify({ metrics: { cpu: 75 } }));
  assert.equal(rows[0][HISTORY_INSERT_COLUMNS.indexOf('cpu')], 50);
  assert.equal(disk.has('history:v1:spill'), false);
});

test('fresh attachments need no lookup and expired hints use at most six concurrent lookups', async () => {
  const agents = Array.from({ length: 30 }, (_, i) => agent('hint-' + i, {
    intervalExpiresAt: i < 20 ? 0 : Date.now() + 10000
  }));
  const viewer = socket({ scope: 'all', pending: Date.now() + 10000 });
  const obj = runtime([...agents, viewer]).wake();
  let peak = 0, active = 0, reads = 0;
  obj._getAgentServerDetail = async id => {
    reads++;
    peak = Math.max(peak, ++active);
    await Promise.resolve();
    active--;
    return { id, wss_report_interval: 3 };
  };
  await subscribe(obj, viewer, 'all', agents.map(ws => ws.deserializeAttachment().serverId));
  assert.equal(reads, 20);
  assert.equal(peak, 6);
  assert.equal(agents[0].sent[0].nextWssReportAfterMs, 3000);
  assert.equal(agents.at(-1).sent[0].nextWssReportAfterMs, 2000);
});

test('duplicate lookups share D1 work and stale details are pruned lazily', async () => {
  const obj = runtime([]).wake();
  let reads = 0;
  obj.env.DB.prepare = () => ({
    bind: id => ({ first: async () => { reads++; return { id }; } })
  });
  obj.agentServerDetails.set('expired', { data: {}, time: Date.now() - 121000 });
  await Promise.all(Array.from({ length: 10 }, () => obj._getAgentServerDetail('coalesced-host')));
  assert.equal(reads, 1);
  assert.equal(obj.detailQueries.size, 0);
  assert.equal(obj.agentServerDetails.has('expired'), false);
  for (let i = 0; i < 1100; i++) obj._cacheDetail(String(i), {});
  assert.equal(obj.agentServerDetails.size, 1000);
});

test('irrelevant table filters start no timer and slow peers cannot block another viewer', () => {
  const slow = socket({ scope: 'target' });
  slow.bufferedAmount = 3 * 1024 * 1024;
  const fast = socket({ scope: 'target' });
  const table = socket({ scope: 'all', serverIds: ['elsewhere'] });
  const obj = runtime([slow, fast, table]).wake();
  const updates = [{ serverId: 'target', samples: [{ ts: Date.now(), data: { cpu: 5 } }] }];
  obj._queueFrontendBroadcastBatch(updates);
  assert.equal(obj.frontendBroadcastTimer, null);
  obj._broadcastBatch(updates);
  assert.deepEqual(slow.closed, [1013]);
  assert.equal(fast.sent.length, 1);
  assert.equal(table.sent.length, 0);
});

test('pending agents time out, reject pings, and cannot exceed sixteen', async t => {
  t.mock.timers.enable({ apis: ['Date', 'setTimeout'], now: Date.now() });
  const pending = Array.from({ length: 16 }, () => socket({ role: 'agent', authenticated: false }));
  const obj = runtime(pending).wake();
  await health(obj);
  await obj.webSocketMessage(pending[0], 'ping');
  await obj.webSocketMessage(pending[1], '{"type":"ping"}');
  await obj.webSocketMessage(pending[2], JSON.stringify({ id: 'node', secret: 'incorrect' }));
  assert.deepEqual(pending[0].closed, [4001]);
  for (const ws of pending.slice(0, 3)) {
    assert.equal(ws.closed.length, 1);
    assert.ok(!ws.sent.some(frame => frame.type === 'pong'));
  }
  obj.env.DB.prepare = () => ({ first: async () => ({ value: JSON.stringify({ jwt_secret: crypto.randomUUID() }) }), all: async () => ({ results: [] }) });
  const denied = await obj.fetch(new Request('http://internal/update', { headers: { Upgrade: 'websocket' } }));
  assert.equal(denied.status, 429);
  t.mock.timers.tick(9999);
  assert.deepEqual(pending[3].closed, []);
  t.mock.timers.tick(1);
  assert.deepEqual(pending[3].closed, [4001]);
});

test('frontend lifetime and connection quotas survive hibernation', async t => {
  t.mock.timers.enable({ apis: ['Date', 'setTimeout'], now: Date.now() });
  const viewers = Array.from({ length: 120 }, (_, i) => socket({
    role: 'frontend', ip: 'group-' + Math.floor(i / 6), expiresAt: Date.now() + 60_000
  }));
  const upgrade = ip => new Request('http://internal/ws', { headers: { Upgrade: 'websocket', 'CF-Connecting-IP': ip } });
  const full = runtime(viewers).wake();
  assert.equal((await full.fetch(upgrade('new'))).status, 429);
  const partial = runtime(viewers.slice(0, 6)).wake();
  assert.equal((await partial.fetch(upgrade('group-0'))).status, 429);
  t.mock.timers.tick(60_000);
  assert.deepEqual(viewers[119].closed, [4002]);
});

test('Surge Shield removes guest demand, preserves authenticated subscriptions and survives hibernation', async t => {
  t.mock.timers.enable({ apis: ['Date'], now: Date.now() });
  const [one, two] = [agent('one'), agent('two')];
  const guest = socket({ role: 'frontend', authenticated: false, scope: 'all', serverIds: ['one', 'two'] });
  const admin = socket({ role: 'frontend', authenticated: true, scope: 'two' });
  const sockets = [one, two, guest, admin];
  const { wake } = runtime(sockets);
  const obj = wake();
  const override = await post(obj, 'shield', { command: 'force', minutes: 1 });
  assert.equal(override.adminWs, 1);
  assert.equal(override.guestWs, 0);
  assert.deepEqual(guest.closed, [4008]);
  assert.equal(guest.sent[0].type, 'shield_mode');
  assert.equal(admin.closed.length, 0);
  assert.equal(one.sent.at(-1).nextWssReportAfterMs, 60000);
  assert.equal(two.sent.length, 0);
  sockets.splice(2, 1);
  const cold = wake();
  assert.equal((await post(cold, 'shield', { command: 'status' })).manual, true);
  assert.equal((await post(cold, 'latest-report-updates', { serverIds: ['one'] })).shieldActiveUntil, override.shieldActiveUntil);
  await cold.webSocketClose(admin);
  assert.equal(two.sent.at(-1).nextWssReportAfterMs, 60000);
  t.mock.timers.tick(60000);
  assert.equal((await post(cold, 'shield', { command: 'status' })).active, false);
});
