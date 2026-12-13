import { normalizeTimestamp } from './time.js'

export const serverKey = ({ source, id }) => `${source || ''}:${id}`
export const sampleTime = row => normalizeTimestamp(row.sample_timestamp ?? row.report_timestamp ?? row.last_updated, 0)
export function ageText(timestamp, now) {
  const time = normalizeTimestamp(timestamp)
  if (!time) return '暂无样本'
  const seconds = Math.max(0, Math.floor((now - time) / 1000))
  if (seconds < 60) return seconds + ' 秒前'
  if (seconds < 3600) return Math.floor(seconds / 60) + ' 分钟前'
  if (seconds < 86400) return Math.floor(seconds / 3600) + ' 小时前'
  return Math.floor(seconds / 86400) + ' 天前'
}

export function behind(version, latest) {
  const parse = v => /^v?(\d+(?:\.\d+)*)/i.exec(String(v || '').trim())?.[1].split('.').map(Number)
  const a = parse(version), b = parse(latest)
  if (!a || !b) return false
  for (let i = 0; i < Math.max(a.length, b.length); i++) {
    const diff = (a[i] || 0) - (b[i] || 0)
    if (diff) return diff < 0
  }
  return false
}

export function matchesServer(row, text, filter, online, now, latest) {
  if (text && ![row.name, row.tags, row.server_group || 'Default'].some(v =>
    String(v || '').toLowerCase().includes(text.trim().toLowerCase()))) return false
  switch (filter) {
    case 'offline': return !online
    case 'online': return !!online
    case 'expiry': return !!row.expire_date && Date.parse(row.expire_date) <= now + 7 * 86400000
    case 'behind': return behind(row.agent_version, latest)
    default: return true
  }
}
