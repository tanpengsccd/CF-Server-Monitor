import assert from 'node:assert/strict';
import test from 'node:test';
import { Miniflare } from 'miniflare';
import { buildWorkerBundle } from '../docker/build-worker.mjs';

test('workerd isolates hidden-host worker routes on D1-only bindings while static assets bypass Worker', { timeout: 30_000 }, async t => {
  const key = crypto.randomUUID();
  const secret = crypto.randomUUID();
  const panel = 'https://panel.example.com';
  const ingest = 'https://ingest.example.com';
  const policy = { agent_report_host: 'ingest.example.com', agent_report_path: '/u/ExamplePath' };
  const mf = new Miniflare({
    modules: true, script: (await buildWorkerBundle()).code, compatibilityDate: '2024-12-01',
    compatibilityFlags: ['nodejs_compat'], bindings: { API_SECRET: secret, MCP_API_KEY: key },
    d1Databases: ['DB'],
    durableObjects: { METRICS_BROADCASTER: { className: 'MetricsBroadcaster', useSQLite: true } },
    assets: { directory: './public', binding: 'ASSETS', routerConfig: {
      has_user_worker: true
    } }
  });
  t.after(() => mf.dispose());
  const get = (path, init) => mf.dispatchFetch(panel + path, init);
  const save = settings => get('/api/v1/settings', {
    method: 'PATCH', headers: { 'X-API-Key': key }, body: JSON.stringify(settings)
  });
  const upgrade = (url, headers = {}) => mf.dispatchFetch(url, { headers: { Upgrade: 'websocket', ...headers } });
  assert.equal((await get('/api/config')).status, 200);
  // Public static assets are served directly by Static Assets without invoking the Worker.
  assert.equal((await get('/favicon.ico')).status, 200);
  assert.equal((await get('/flags/ad.svg')).status, 200);
  assert.equal((await get('/install-agent.sh')).status, 200);
  const db = await mf.getD1Database('DB');
  const nodes = Array.from({ length: 32 }, () => crypto.randomUUID());
  await db.batch(nodes.map((id, index) => db.prepare('INSERT INTO servers (id, history_partition_id) VALUES (?, ?)').bind(id, index + 1)));
  const report = id => JSON.stringify({ id, secret, metrics: { cpu: 25 } });
  for (const id of nodes) {
    assert.equal((await get('/update', { method: 'POST', body: report(id) })).status, 200);
  }
  assert.equal((await save(policy)).status, 200);
  // All Worker-routed pages, APIs, and 404 paths on the hidden host return an empty 404.
  for (const path of ['/', '/admin', '/api/config', '/api/servers', '/api/ws', '/mcp', '/oauth/authorize', '/theme', '/assets/index.js', '/nonexistent-route']) {
    const hidden = await mf.dispatchFetch(ingest + path);
    assert.equal(hidden.status, 404, path);
    assert.equal(await hidden.text(), '');
  }
  const agent = await upgrade(panel + '/update');
  assert.equal(agent.status, 101);
  const messages = [];
  const closed = new Promise(resolve => agent.webSocket.addEventListener('close', resolve));
  agent.webSocket.addEventListener('message', event => messages.push(event.data));
  agent.webSocket.accept();
  agent.webSocket.send('ping');
  assert.equal((await closed).code, 4001);
  assert.ok(!messages.includes('pong'));
  const dedicated = await upgrade(ingest + policy.agent_report_path, { 'X-CFSM-Secret': secret });
  assert.equal(dedicated.status, 101);
  const ack = new Promise(resolve => dedicated.webSocket.addEventListener('message', event => {
    const frame = JSON.parse(event.data);
    if (frame.type !== 'hello') resolve(frame);
  }));
  dedicated.webSocket.accept();
  dedicated.webSocket.send(report(nodes[0]));
  assert.equal((await ack).type, 'ack');
  dedicated.webSocket.close();
  const subscribers = [];
  for (let i = 0; i < 6; i++) {
    const viewer = await upgrade(panel + '/api/ws');
    assert.equal(viewer.status, 101);
    viewer.webSocket.accept();
    subscribers.push(viewer.webSocket);
  }
  assert.equal((await upgrade(panel + '/api/ws')).status, 429);
  for (const ws of subscribers) ws.close();
  assert.equal((await save({ agent_allow_legacy_update: 'false', agent_report_host_only: 'true', agent_ws_require_handshake_auth: 'true' })).status, 200);
  assert.equal((await upgrade(panel + '/update')).status, 404);
  assert.equal((await upgrade(ingest + '/update')).status, 404);
  assert.equal((await upgrade(ingest + policy.agent_report_path)).status, 401);
});
