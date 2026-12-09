/**
 * 月流量告警共用工具
 * - 规范化：limit(GB) 与阈值百分比，读写两侧唯一入口，避免 "1000"/"1000.0"/1000 之类
 *   字符串/浮点格式差异导致相等判定失真。
 * - getTrafficUsageBytes：与前端 useServerCardData.getTrafficUsageBytes 算法逐一对齐
 *   （total/ul/dl/max，GB = 1024³）。
 */

export const GB = 1024 * 1024 * 1024;
export const TRAFFIC_OVERAGE_ACTIONS = Object.freeze(['none', 'throttle', 'shutdown']);
export const MAX_TRAFFIC_THROTTLE_KBPS = 10_000_000;

// 规范化流量用尽超量策略：仅接受 none / throttle / shutdown
export function normalizeTrafficOverageAction(value) {
  const raw = String(value ?? '').trim().toLowerCase();
  return TRAFFIC_OVERAGE_ACTIONS.includes(raw) ? raw : 'none';
}

// 规范化流量用尽限速值（单位 kb/s）：空值返回 null，正整数夹取到 1..10_000_000
export function normalizeTrafficThrottleKbps(value) {
  if (value === null || value === undefined || value === '') return null;
  const n = typeof value === 'number' ? Math.round(value) : parseInt(String(value).trim(), 10);
  if (!Number.isFinite(n) || n <= 0) return null;
  return Math.min(MAX_TRAFFIC_THROTTLE_KBPS, n);
}

// 联动归一化：非 throttle 模式自动剥离残留的限速值，保证单源契约无脏数据
export function normalizeTrafficOveragePolicy(action, throttleKbps) {
  const normalizedAction = normalizeTrafficOverageAction(action);
  return {
    traffic_overage_action: normalizedAction,
    traffic_throttle_kbps: normalizedAction === 'throttle'
      ? normalizeTrafficThrottleKbps(throttleKbps)
      : null
  };
}

// 规范化 traffic_limit（单位 GB）：有限正数否则 0
export function normalizeTrafficLimitGb(value) {
  const n = typeof value === 'number' ? value : parseFloat(value);
  return Number.isFinite(n) && n > 0 ? n : 0;
}

// 规范化阈值百分比：整数并夹取到 0..100
export function normalizePct(value) {
  const n = typeof value === 'number' ? value : parseInt(value, 10);
  return Number.isFinite(n) ? Math.max(0, Math.min(100, n)) : 0;
}

// 逐台月流量告警阈值三态规范化：
// - null / undefined / ''（未设置）→ null：跟随全局阈值
// - 其余（含显式 0）→ 夹取到 0..100 的整数：0 = 该服务器显式关闭告警
export function normalizePctOrNull(value) {
  if (value === null || value === undefined || value === '') return null;
  const n = typeof value === 'number' ? value : parseInt(value, 10);
  if (!Number.isFinite(n)) return null;
  return Math.max(0, Math.min(100, n));
}

// 按计算类型取当月已用字节
export function getTrafficUsageBytes(rxMonthly, txMonthly, calcType) {
  const rx = parseFloat(rxMonthly) || 0;
  const tx = parseFloat(txMonthly) || 0;
  switch (calcType) {
    case 'dl': return rx;
    case 'ul': return tx;
    case 'max': return Math.max(rx, tx);
    default: return rx + tx; // total
  }
}
