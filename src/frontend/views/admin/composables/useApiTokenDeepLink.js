import { computed, shallowRef, watch } from 'vue'

export const parseTokenPrefill = (query) => {
  if (query.action !== 'create_token') return null
  const text = typeof query.name === 'string' ? query.name.trim() : ''
  const name = Array.from(text).slice(0, 64).join('').trim()
  return {
    name: /^[\p{L}\p{N} _.-]+$/u.test(name) ? name : 'uTools CFSM',
    scope: query.scope === 'full' ? 'full' : 'read'
  }
}

export const useApiTokenDeepLink = ({ route, router, isLoggedIn, activeTab, settingsReady }) => {
  const prefill = computed(() => {
    const query = route.query
    if (!isLoggedIn.value || query.edit || query.setting) return null
    return parseTokenPrefill(query)
  })

  watch([isLoggedIn, () => route.query.tab, prefill], ([loggedIn, tab, draft]) => {
    if (!loggedIn || route.query.edit || route.query.setting) return
    if (draft || tab === 'api_tokens' || tab === 'apiMcp') activeTab.value = 'apiMcp'
  }, { immediate: true })

  // 本地 JWT 可能已过期。等后台请求验证登录态后再消费参数，避免 401 刷新丢失目标。
  const applied = shallowRef(null)
  const consume = () => { applied.value = prefill.value }
  watch([applied, settingsReady], ([draft, ready]) => {
    if (!ready || !draft || draft !== prefill.value) return
    const { action, ...query } = route.query
    router.replace({ path: route.path, query: { ...query, tab: 'api_tokens' } })
  })

  return { prefill, consume }
}
