const finite = value => value == null || value === '' || !Number.isFinite(Number(value)) ? null : Number(value)

export function usageRows(day = {}, at, today) {
  const midnight = Date.UTC(at.getUTCFullYear(), at.getUTCMonth(), at.getUTCDate())
  const fraction = (at.getTime() - midnight) / 86400000
  return [
    ['rowsRead', 'D1 读取行', 5000000],
    ['rowsWritten', 'D1 写入行', 100000],
    ['workersRequests', 'Workers 请求', 100000],
    ['durableObjectsRequests', 'DO 请求 · 估算', 100000],
    ['durableObjectsDuration', 'DO 时长 · GB-s', 13000]
  ].map(([key, label, limit]) => {
    const range = day.estimated?.[key]
    const low = finite(range?.low)
    const used = finite(range?.high ?? day.scope?.account?.[key] ?? day[key] ?? day.raw?.[key])
    const project = finite(day.scope?.project?.[key] ?? day.project?.[key])
    const remaining = finite(day.remaining?.[key]) ?? (used == null ? null : Math.max(0, limit - used))
    const forecast = finite(day.forecast?.[key]) ?? (today && fraction > 0 && used != null ? used / fraction : null)
    return { key, label, limit, low, used, project, remaining, forecast }
  })
}

export function usageBreakdown(day = {}) {
  const raw = day.raw?.durableObjects
  return [
    ['原始调用', raw?.invocations ?? day.durableObjectsRawRequests],
    [raw ? '请求类调用' : 'HTTP 请求', raw?.requests ?? day.durableObjectsHttpRequests],
    ['休眠唤醒 · 原始量', day.durableObjectsHibernationWakeups],
    ['消息类调用', raw?.messages],
    ['未分类调用', raw?.unknown],
    ['入站消息', raw?.inboundWebSocketMessages ?? day.durableObjectsInboundWebSocketMessages],
    ['出站消息', raw?.outboundWebSocketMessages ?? day.durableObjectsOutboundWebSocketMessages],
    ['消息折算请求', day.estimated?.durableObjectsRequests?.messageRequests]
  ].filter(([,value]) => value != null)
}
