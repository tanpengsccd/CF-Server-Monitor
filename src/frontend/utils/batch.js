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
  const results = new Map((result.data?.results || []).map(row => [row.id, row]))
  for (const item of targets) {
    const row = results.get(item.id)
    item.state = row?.ok ? 'done' : row || result.error ? 'failed' : 'pending'
    item.reason = row?.error || result.error || ''
  }
}
