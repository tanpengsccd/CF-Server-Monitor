import { onScopeDispose, ref, watch } from 'vue'
import { normalizeTimestamp } from '../../../utils/time.js'

export function useReportCheck(servers, load, manualOpen, discoveryOpen, site) {
  const status = ref('')
  const copied = ref(false)
  let generation = 0
  let timer
  let match
  function stop() {
    generation++
    clearTimeout(timer)
    match = null
    status.value = ''
  }
  watch([manualOpen, discoveryOpen, site], stop, { flush: 'sync' })
  watch(site, () => { copied.value = false })
  onScopeDispose(stop)

  function check() {
    if (!match) return
    const row = servers.value.find(match)
    if (row) {
      stop()
      status.value = '已收到上报 · ' + row.name
    }
  }
  watch(servers, check)

  function start(id, name, seconds) {
    stop()
    const epoch = generation
    copied.value = true
    const baseline = new Map(servers.value.map(row => [row.id, normalizeTimestamp(row.last_updated, 0)]))
    match = row => (id ? row.id === id : !baseline.has(row.id) && (!name || row.name === name)) &&
      normalizeTimestamp(row.last_updated, 0) > (baseline.get(row.id) || 0)
    status.value = '等待首次上报 · 最多检查两次'
    const interval = Math.max(1, Number(seconds) || 60) * 1000
    const attempt = async n => {
      if (epoch !== generation) return
      await load()
      if (epoch !== generation) return
      check()
      if (epoch !== generation) return
      if (n === 1) timer = setTimeout(() => attempt(2), interval)
      else status.value = '暂未确认上报。请核对探针进程、版本、主机名与分组、系统时间、服务地址和最后一次响应状态。'
    }
    timer = setTimeout(() => attempt(1), interval)
  }
  return { status, copied, start }
}
