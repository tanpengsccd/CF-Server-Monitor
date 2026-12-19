// Shared by the admin form and OAuth consent. Reserve a slot before any
// asynchronous password work so concurrent attempts cannot bypass the limit.
const failures = new Map();
const WINDOW = 15 * 60_000;

export function reserveLogin(request, now = Date.now()) {
  const ip = request.headers.get('CF-Connecting-IP') || 'unknown';
  let entry = failures.get(ip);
  if (!entry || now >= entry.expires) {
    entry = { count: 0, expires: now + WINDOW };
    failures.delete(ip);
    if (failures.size >= 4096) failures.delete(failures.keys().next().value);
    failures.set(ip, entry);
  }
  if (entry.count >= 8) return null;
  entry.count++;
  return () => {
    if (failures.get(ip) === entry) failures.delete(ip);
  };
}
