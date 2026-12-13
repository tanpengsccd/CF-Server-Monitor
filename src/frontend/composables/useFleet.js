import { computed, nextTick, ref } from 'vue'
import { matchesServer } from '../utils/fleet.js'

export function useFleet(rows, online, now, latest) {
  const text = ref('')
  const filter = ref('all')
  const active = computed(() => !!text.value.trim() || filter.value !== 'all')
  const matches = (row, status) => matchesServer(row, text.value, status,
    (status === 'online' || status === 'offline') && online(row),
    status === 'expiry' ? now.value : undefined,
    status === 'behind' ? latest(row) : undefined)
  const results = computed(() => active.value ? rows.value.filter(row => matches(row, filter.value)) : rows.value)
  const options = computed(() => [
    ['all', '全部'], ['online', '在线'], ['offline', '离线'], ['expiry', '7 天内到期及已过期'], ['behind', '版本落后']
  ].map(([key, title]) => ({ key, title, count: rows.value.filter(row => matches(row, key)).length })))
  let scrollTop
  function select(key) {
    if (filter.value === 'all') scrollTop = window.scrollY
    filter.value = key === filter.value ? 'all' : key
    if (filter.value === 'all' && scrollTop != null) nextTick(() => window.scrollTo(0, scrollTop))
  }
  return { text, filter, active, results, options, select }
}
