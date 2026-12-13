export function moveRow(rows, from, to) {
  if (from < 0 || to < 0 || from >= rows.length || to >= rows.length || from === to) return rows
  const order = rows.slice()
  order.splice(to, 0, ...order.splice(from, 1))
  return order
}

export async function runBatch(items, retry, current, send) {
  for (const item of items) {
    if (!current()) return
    if (item.state !== (retry ? 'failed' : 'pending')) continue
    try {
      const result = await send(item.id)
      item.state = result.error ? 'failed' : 'done'
      item.reason = result.error ? result.message || result.error : ''
      if ([401, 403, 429].includes(result.status)) break
    } catch {
      item.state = 'failed'
      item.reason = '请求失败'
    }
  }
}

// Never replay an ambiguous write (transport failure, timeout or partial result).
export async function submitBatch(items, patch, retry, current, send, legacy) {
  const targets = items.filter(item => item.state === (retry ? 'failed' : 'pending'))
  if (!targets.length || !current()) return
  let result
  try {
    result = await send({ action: 'batch_edit', ids: targets.map(item => item.id), fields: Object.keys(patch), patch })
  } catch {
    result = { error: '请求中断，请核对实际结果' }
  }
  if (!current()) return
  if ([result.code, result.error, result.message].includes('unknownAction')) {
    return runBatch(items, retry, current, legacy)
  }
  const { results = [], updated_count, failed_count } = result.data || {}
  const byId = new Map((Array.isArray(results) ? results : []).map(row => [row.id, row]))
  for (const item of targets) {
    const row = byId.get(item.id)
    const rejected = row?.ok === false || (result.error && result.status >= 400 && result.status < 500)
    item.state = row?.ok === true ? 'done' : rejected ? 'failed' : 'unknown'
    item.reason = row?.error || result.error || (item.state === 'unknown' ? '缺少逐项回执，请刷新核对' : '')
  }
  // A retry only covers failed IDs. Compare the totals against this request.
  if ((updated_count != null && updated_count !== targets.filter(item => item.state === 'done').length) ||
      (failed_count != null && failed_count !== targets.filter(item => item.state === 'failed').length)) {
    return '批量计数与逐项回执不一致，请刷新核对'
  }
}

export function deletionFeedback(data, expected, fallback) {
  if (!data || data.success === false) return { success: false, error: data?.error || '未确认删除结果，请刷新核对' }
  const counts = data.affected
  if (!counts) return { success: true, message: fallback }
  const message = `删除主机 ${counts.servers}/${expected} 台，历史记录 ${counts.metrics_history} 行，旧历史记录 ${counts.metrics_history_old} 行`
  return counts.servers === expected
    ? { success: true, message }
    : { success: false, error: message + '。实际删除数量与选择不符，请核对列表。' }
}
