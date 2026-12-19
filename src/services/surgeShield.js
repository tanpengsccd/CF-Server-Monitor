import { SECURITY_DEFAULTS, SECURITY_FIELDS } from '../shared/securitySettings.js';

export const SHIELD_PATHS = new Set(['/api/servers', '/api/server', '/api/history/all', '/api/ws', '/api/config', '/theme']);
const fields = SECURITY_FIELDS.filter(key => key.startsWith('surge_shield_'));

export function shieldConfig(sys = {}) {
  const get = key => sys[key] ?? SECURITY_DEFAULTS[key];
  return {
    mode: get('surge_shield_mode'),
    req10s: +get('surge_shield_req_10s'),
    concurrent: +get('surge_shield_ws_concurrent'),
    connect10s: +get('surge_shield_ws_connect_10s'),
    cooldownSec: +get('surge_shield_cooldown_sec'),
    snapshotTtlSec: +get('surge_shield_snapshot_ttl_sec')
  };
}

// Fixed memory even under sustained load. Each bucket covers 100 ms.
export class RollingCount {
  buckets = new Map();
  count(now, increment = false) {
    const tick = Math.floor(now / 100);
    if (increment) this.buckets.set(tick, (this.buckets.get(tick) || 0) + 1);
    let total = 0;
    for (const [time, n] of this.buckets) {
      if (tick - time >= 100) this.buckets.delete(time);
      else total += n;
    }
    return total;
  }
}

export function shieldMetadata(cfg, state, now = Date.now()) {
  const permanent = cfg.mode === 'always_static';
  const active = permanent || (state.shieldActiveUntil > now && (state.manual || cfg.mode === 'auto'));
  if (!active) return null;
  return {
    active: true, mode: cfg.mode, reason: permanent ? 'always_static' : state.triggerReason,
    snapshotTtlSec: cfg.snapshotTtlSec,
    retryAfterSec: permanent ? cfg.snapshotTtlSec : Math.ceil((state.shieldActiveUntil - now) / 1000)
  };
}

export function pausedResponse(shield) {
  return Response.json({ error: 'realtime_paused', shield }, {
    status: 503, headers: { 'Retry-After': String(shield.retryAfterSec), 'Cache-Control': 'private, no-store' }
  });
}

export class IsolateShield {
  requests = new RollingCount();
  state = {};
  degradedRequests = 0;
  nextNotice = 0;

  observe(remote) {
    if ((this.state.manual || (this.state.shieldActiveUntil && this.state.triggerReason !== 'request_burst')) &&
        remote?.shieldActiveUntil === 0 && !remote.manual) {
      this.reset();
    }
    if (remote?.shieldActiveUntil > Date.now() &&
        (remote.manual || (!this.state.manual && remote.shieldActiveUntil >= (this.state.shieldActiveUntil || 0)))) {
      this.state = { shieldActiveUntil: remote.shieldActiveUntil, triggerReason: remote.triggerReason,
        triggeredAt: remote.triggeredAt, manual: remote.manual };
    }
  }

  reset() {
    this.state = {};
    this.snapshot = null;
    this.requests = new RollingCount();
    this.nextNotice = 0;
  }

  visit(cfg, notify, now = Date.now()) {
    if (this.state.manual && this.state.shieldActiveUntil <= now) this.reset();
    const n = this.requests.count(now, true);
    if (cfg.mode === 'auto' && !this.state.manual) {
      const until = this.state.shieldActiveUntil || 0;
      if (n > cfg.req10s && (now >= this.nextNotice || !until)) {
        this.nextNotice = now + 30000;
        this.state = { triggerReason: 'request_burst', triggeredAt: this.state.triggeredAt || now,
          shieldActiveUntil: Math.max(until, now + cfg.cooldownSec * 1000) };
        notify();
      } else if (until && now >= until) {
        if (n < cfg.req10s * 0.3) this.state = {};
        else this.state.shieldActiveUntil = now + 1000;
      }
    }
    const shield = shieldMetadata(cfg, this.state, now);
    if (shield) this.degradedRequests++;
    return shield;
  }
}

const isolates = new WeakMap();
export function isolateShield(env) {
  const key = env.DB || env;
  if (!isolates.has(key)) isolates.set(key, new IsolateShield());
  return isolates.get(key);
}

async function send(env, command, cfg, minutes) {
  const binding = env.METRICS_BROADCASTER;
  const stub = binding.get(binding.idFromName('global'));
  const res = await stub.fetch('http://internal/shield', {
    method: 'POST', body: JSON.stringify({ command, cfg, minutes })
  });
  if (!res.ok) throw new Error('shield unavailable');
  return res.json();
}

export function guestVisit(env, sys, ctx) {
  const cfg = shieldConfig(sys);
  const local = isolateShield(env);
  return local.visit(cfg, () => {
    if (!env.METRICS_BROADCASTER) return;
    const notice = send(env, 'burst', cfg).catch(() => console.warn('[shield] global notice unavailable'));
    ctx?.waitUntil?.(notice);
  });
}

export async function syncShieldSettings(env, saved, patch, previous = null) {
  if (!fields.some(key => Object.hasOwn(patch, key))) return;
  const changed = !previous || fields.some(key => (previous[key] ?? SECURITY_DEFAULTS[key]) !== (saved[key] ?? SECURITY_DEFAULTS[key]));
  if (!changed) return;
  const local = isolateShield(env);
  const modeChanged = Object.hasOwn(patch, 'surge_shield_mode') &&
    (!previous || (previous.surge_shield_mode ?? SECURITY_DEFAULTS.surge_shield_mode) !== (saved.surge_shield_mode ?? SECURITY_DEFAULTS.surge_shield_mode));
  if (modeChanged && !local.state.manual) local.reset();
  if (!env.METRICS_BROADCASTER) return;
  const status = await send(env, 'configure', shieldConfig(saved));
  local.observe(status);
}

export async function shieldAction(env, sys, data) {
  const cfg = shieldConfig(sys);
  const local = isolateShield(env);
  const override = data.action === 'surge_shield_override';
  const command = override ? data.command : 'status';
  if (override && (command !== 'release' && (command !== 'force' ||
      !Number.isInteger(data.minutes) || data.minutes < 1 || data.minutes > 1440))) {
    return { success: false, error: 'invalid_override', message: '请指定 force 和 1–1440 分钟或 release' };
  }
  try {
    const status = await send(env, command, cfg, data.minutes);
    if (override) local.reset();
    local.observe(status);
    const shield = shieldMetadata(cfg, local.state);
    return { success: true, ...status, ...(shield ? { active: true, reason: shield.reason,
      retryAfterSec: shield.retryAfterSec, triggeredAt: local.state.triggeredAt || status.triggeredAt,
      shieldActiveUntil: local.state.shieldActiveUntil || status.shieldActiveUntil } : {}),
      isolateRequests10s: local.requests.count(Date.now()), isolateDegradedRequests: local.degradedRequests };
  } catch {
    return { success: false, error: 'shield_unavailable', message: '暂时无法读取或更改全局护盾' };
  }
}
