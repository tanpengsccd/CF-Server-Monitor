import { normalizeTimestamp } from './time.js'
import { behind } from './fleet.js'

export function setupSteps(settings, servers, copied) {
  const reported = servers.some(row => row.is_online || normalizeTimestamp(row.last_updated))
  const notifications = settings.notification_webhook_enabled
    ? settings.notification_webhook_url : settings.tg_bot_token
  return [
    !!settings.password_configured,
    servers.length > 0,
    !!copied || reported,
    reported,
    !!(notifications && settings.cloudflare_account_id && settings.cloudflare_token)
  ]
}

export function reportingPlan(settings, preference, interval, wss, version, date = new Date()) {
  const hours = settings.wss_report_hours ?? Array.from({ length: 24 }, (_, hour) => hour)
  const reason = preference === 'http' ? '单机仅 HTTP' : !settings.wss_report_enabled
    ? 'WSS 总开关关闭' : behind(version, '1.0.10') ? '版本过低' : ''
  const activeHours = reason ? 0 : hours.length
  const http = Math.ceil((24 - activeHours) * 3600 / (Number(interval) || 60))
  return {
    mode: reason ? 'HTTP · ' + reason : hours.includes(date.getUTCHours()) ? '允许 WSS' : 'HTTP · 当前时段关闭',
    http,
    messages: Math.ceil(activeHours * 3600 / (Number(wss) || 2)),
    fallback: Math.ceil(86400 / (Number(interval) || 60))
  }
}

export function nextSwitch(hours, now) {
  const selected = hours.includes(now.getUTCHours())
  const next = new Date(now)
  next.setUTCMinutes(0, 0, 0)
  for (let i = 0; i < 24; i++) {
    next.setUTCHours(next.getUTCHours() + 1)
    if (hours.includes(next.getUTCHours()) !== selected) return next
  }
  return null
}
