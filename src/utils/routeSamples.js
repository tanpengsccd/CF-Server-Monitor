const buckets = new Map();
const HOUR = 3600000;

function routeClass(path, method, websocket) {
  if (websocket) return 'upgrade';
  if (path === '/update' && method === 'POST') return 'update';
  if (path === '/api/servers') return 'list';
  if (path === '/api/server') return 'detail';
  if (path.startsWith('/api/history/')) return 'history';
  if (path === '/mcp' || path === '/api/mcp') return 'mcp';
  if (path === '/admin' || path.startsWith('/admin/')) return 'admin';
  return 'other';
}

function currentHour(now) {
  const hour = Math.floor(now / HOUR) * HOUR;
  for (const key of buckets.keys()) {
    if (key <= hour - 24 * HOUR || key > hour) buckets.delete(key);
  }
  return hour;
}

export function recordRouteSample(path, method, upgrade, status, now = Date.now()) {
  const hour = currentHour(now);
  const websocket = upgrade?.toLowerCase() === 'websocket';
  const protocol = websocket ? 'WSS' : 'HTTP';
  const route = routeClass(path, method, websocket);
  const statusClass = status >= 100 && status < 600 ? Math.floor(status / 100) + 'xx' : 'other';
  const key = [route, protocol, statusClass].join('/');
  if (!buckets.has(hour)) buckets.set(hour, new Map());
  const bucket = buckets.get(hour);
  if (!bucket.has(key)) bucket.set(key, { hour, route, protocol, statusClass, count: 0 });
  bucket.get(key).count++;
}

export function routeSampleSnapshot(now = Date.now()) {
  currentHour(now);
  const rows = [];
  for (const bucket of buckets.values()) {
    for (const row of bucket.values()) rows.push({ ...row });
  }
  return { scope: 'project_current_isolate', persistent: false, rows };
}
