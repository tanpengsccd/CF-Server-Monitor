import { ref, onScopeDispose } from 'vue'

export function useCompactTable() {
  const media = window.matchMedia('(max-width: 720px)')
  const compact = ref(media.matches)
  const expanded = ref(new Set())
  function sync() { compact.value = media.matches }
  media.addEventListener('change', sync)
  onScopeDispose(() => media.removeEventListener('change', sync))
  function toggleRow(key) {
    if (expanded.value.has(key)) expanded.value.delete(key)
    else expanded.value.add(key)
  }
  return { compact, expanded, toggleRow }
}
