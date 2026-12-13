import { LATEST_REPORT_CACHE_MAX_SERVERS } from '../../utils/config.js';

const key = id => 'protocol:v1:' + id;
const reasons = new Set(['client_legacy_schema', '409_disabled', '409_window_closed', 'auth_retry']);

// Write on transition and periodically instead of recording every 2s frame.
// A rejected, unauthenticated handshake must never change another host's state.
export class ProtocolObservations {
  entries = new Map();
  loads = new Map();

  constructor(storage) {
    this.storage = storage;
  }

  async read(id) {
    if (this.entries.has(id)) return this.entries.get(id);
    if (!this.loads.has(id)) {
      this.loads.set(id, this.storage.get(key(id)).then(value => {
        this.entries.set(id, value || {});
        if (this.entries.size > LATEST_REPORT_CACHE_MAX_SERVERS) {
          this.entries.delete(this.entries.keys().next().value);
        }
        return this.entries.get(id);
      }).finally(() => this.loads.delete(id)));
    }
    return this.loads.get(id);
  }

  async record(id, protocol, reason, now = Date.now()) {
    try {
      const value = await this.read(id);
      const fallback = reasons.has(reason) ? reason : null;
      const changed = (protocol && value.last !== protocol) || value.fallback !== fallback;
      if (protocol) {
        value[protocol] = now;
        value.last = protocol;
      }
      value.fallback = fallback;
      if (protocol === 'http') value.legacy = fallback === 'client_legacy_schema';
      if (fallback) {
        value.reason = fallback;
        value.reasonAt = now;
      }
      if (changed || now - (value.savedAt || 0) >= 300000) {
        await this.storage.put(key(id), { ...value, savedAt: now });
        value.savedAt = now;
      }
    } catch {
      console.warn('[metrics] protocol observation unavailable');
    }
  }
}
