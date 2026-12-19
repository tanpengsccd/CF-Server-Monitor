// The runtime owns the sockets. Only derived indexes live here.
export const AGENT_REPORT_KIND = 'agent-report';
export const isAgent = a => a?.kind === AGENT_REPORT_KIND || a?.role === 'agent';

function changeCount(map, id, by) {
  const count = (map.get(id) || 0) + by;
  if (count > 0) map.set(id, count);
  else map.delete(id);
}

function subscription(a) {
  const scope = a.scope || 'all';
  const ids = scope === 'all' ? [...new Set(a.serverIds || [])].sort() : [scope];
  const view = a.view === 'admin' ? 'admin' : 'public';
  // Demand can conservatively include old themes. Delivery still requires
  // explicit IDs, as before. Never turn an empty filter into a wildcard.
  const active = !a.pending && a.visible !== false;
  return { ...a, scope, view, active, ids: new Set(ids),
    key: view + '|' + ids.join(',') };
}

export class SessionRegistry {
  agents = new Set();
  unauthenticated = new Set();
  deadlines = new Map();
  waiting = new Set();
  byServer = new Map();
  frontends = new Map();
  fullSubscribers = 0;
  subscribers = 0;
  tables = 0;
  subscribedServerRefCount = new Map();
  tableRefs = new Map();

  constructor(owner, closing) {
    this.owner = owner;
    const sockets = new Set(owner.state.getWebSockets());
    // The runtime can remove the closing socket before delivering its event.
    if (closing) sockets.add(closing);
    for (const ws of sockets) {
      const a = ws.deserializeAttachment() || {};
      if (isAgent(a)) {
        this.trackAgent(ws, a);
        if (a.authenticated && a.serverId) {
          if (a.onDisk) {
            this.pending ??= [];
            this.pending.push([ws, a]);
          } else owner._restoreCheckpoint(a);
        }
      } else if (a.idsKey) {
        // Retire pre-upgrade, disk-backed subscriptions without touching storage.
        ws.close(1013, 'resubscribe');
      } else {
        this.replace(ws, a);
        if (a.expiresAt) this.armDeadline(ws, a.expiresAt);
      }
    }
  }

  async ready() {
    if (!this.pending?.length) return;
    if (!this.loading) {
      this.loading = (async () => {
        const restore = async ([, a]) => {
          await this.owner._loadDisconnectedHistory(a.serverId, a.revision);
          const state = this.owner.agentHistoryWrites.get(a.serverId);
          if (state) state.onDisk = true;
        };
        for (let i = 0; i < this.pending.length; i += 8) {
          await Promise.all(this.pending.slice(i, i + 8).map(restore));
        }
        this.pending = null;
      })().finally(() => { this.loading = null; });
    }
    await this.loading;
  }

  cancelDeadline(ws) {
    clearTimeout(this.deadlines.get(ws));
    this.deadlines.delete(ws);
  }

  armDeadline(ws, expiresAt, agent = false) {
    this.cancelDeadline(ws);
    const timer = setTimeout(() => {
      this.deadlines.delete(ws);
      try {
        if (agent && this.unauthenticated.has(ws)) ws.close(4001, 'auth timeout');
        if (!agent && this.frontends.has(ws)) ws.close(4002, 'session timeout');
      } catch { /* Already closed. */ }
    }, Math.max(0, expiresAt - Date.now()));
    timer.unref?.();
    this.deadlines.set(ws, timer);
  }

  canAcceptFrontend(ip, authenticated = false) {
    // Reserve the existing per-IP and total quotas independently for verified
    // clients, so a busy shared NAT cannot consume all administrator slots.
    let count = 0;
    let total = 0;
    for (const sub of this.frontends.values()) {
      if ((sub.authenticated ?? (sub.view === 'admin')) !== authenticated) continue;
      if (++total >= 120) return false;
      if ((sub.ip || 'unknown') === ip && ++count >= 6) return false;
    }
    return true;
  }

  trackAgent(ws, a) {
    this.agents.add(ws);
    if (!a.authenticated || !a.serverId) {
      this.unauthenticated.add(ws);
      this.armDeadline(ws, a.authDeadline || Date.now() + 10_000, true);
      return;
    }
    this.unauthenticated.delete(ws);
    this.cancelDeadline(ws);
    if (!this.byServer.has(a.serverId)) this.byServer.set(a.serverId, new Set());
    this.byServer.get(a.serverId).add(ws);
  }

  forgetAgent(ws, id) {
    this.cancelDeadline(ws);
    this.unauthenticated.delete(ws);
    this.agents.delete(ws);
    const group = this.byServer.get(id);
    if (group?.delete(ws) && !group.size) this.byServer.delete(id);
  }

  hasDemand(id) {
    return this.fullSubscribers > 0 || this.subscribedServerRefCount.has(id);
  }

  hasTableDemand(id) {
    return this.tableRefs.has(id);
  }

  count(sub, by) {
    if (!sub?.active) return;
    this.subscribers += by;
    if (!sub.ids.size) this.fullSubscribers += by;
    if (sub.scope === 'all') this.tables += by;
    for (const id of sub.ids) {
      changeCount(this.subscribedServerRefCount, id, by);
      if (sub.scope === 'all') changeCount(this.tableRefs, id, by);
    }
  }

  replace(ws, a) {
    const prev = this.frontends.get(ws);
    const next = a && subscription(a);
    const full = (prev?.active && !prev.ids.size) || (next?.active && !next.ids.size);
    const ids = full ? this.byServer.keys() : new Set([...(prev?.ids || []), ...(next?.ids || [])]);
    const before = new Map();
    for (const id of ids) before.set(id, this.hasDemand(id));
    this.count(prev, -1);
    if (next?.pending) this.waiting.add(ws);
    else this.waiting.delete(ws);
    if (next) this.frontends.set(ws, next);
    else {
      this.cancelDeadline(ws);
      this.frontends.delete(ws);
    }
    this.count(next, 1);
    return [...before.keys()].filter(id => before.get(id) !== this.hasDemand(id));
  }

  activateLegacy(now = Date.now()) {
    // A client without a subscribe frame counts conservatively after one
    // handshake round trip. No timer is needed while the object is asleep.
    for (const ws of this.waiting) {
      const sub = this.frontends.get(ws);
      if (now >= sub.pending) this.replace(ws, { ...sub, pending: false });
    }
  }

  health() {
    let authenticated = 0;
    for (const group of this.byServer.values()) authenticated += group.size;
    return {
      ok: true, subscribers: this.subscribers, sockets: this.frontends.size + this.agents.size,
      frontendSockets: this.frontends.size, fullSubscribers: this.fullSubscribers,
      agentSockets: this.byServer.size, uniqueAgents: this.byServer.size,
      authenticatedAgentSockets: authenticated, pendingAgentSockets: this.agents.size - authenticated,
      duplicateAgentSockets: authenticated - this.byServer.size, standardAgentSockets: 0
    };
  }
}

// IDs have already passed the ASCII alphabet and length checks. An empty
// result must never turn a rejected filter into demand for every server.
export function storeSubscription(ws, current, scope, ids, known, visible, now = Date.now()) {
  if (current.lastSubscribe !== undefined && now - current.lastSubscribe < 1000) return null;
  const value = {
    v: 1, role: 'frontend', authenticated: current.authenticated ?? (current.view === 'admin'), view: current.view, ip: current.ip, expiresAt: current.expiresAt,
    lastSubscribe: now, scope: scope === 'all' || known(scope) ? scope : 'all',
    visible: false, serverIds: []
  };
  let bytes = new TextEncoder().encode(JSON.stringify(value)).length;
  const candidates = scope === 'all' ? ids : [scope];
  for (const id of candidates) {
    if (!known(id)) continue;
    bytes += id.length + 3;
    if (bytes > 1400) break;
    value.serverIds.push(id);
  }
  value.visible = !!visible && value.serverIds.length > 0;
  ws.serializeAttachment(value);
  return value;
}
