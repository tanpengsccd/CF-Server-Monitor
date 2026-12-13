import { ref } from 'vue'
import {
  clearTurnstileToken,
  fetchTurnstileConfigByIndex,
  getTurnstileToken,
  hasSharedTurnstileVerified,
  isTurnstileValueEnabled,
  loadTurnstileScript,
  setTurnstileToken
} from '../../../utils/turnstile'

export function useTurnstile() {
  const turnstileEnabled = ref(false)
  const turnstileLoginEnabled = ref(false)
  const turnstileSiteKey = ref('')
  const turnstileToken = ref('')
  const turnstileVerified = ref(false)
  const verification = ref('config')
  let widgetGeneration = 0
  let widgetId = null
  let configRequestVersion = 0

  const removeTurnstile = (containerSelector) => {
    ++widgetGeneration
    if (typeof window !== 'undefined' && window.turnstile && widgetId != null) {
      try {
        window.turnstile.remove(widgetId)
      } catch (e) {
        // Ignore stale widget ids and clear the container below.
      }
    }
    widgetId = null

    if (typeof document === 'undefined') return
    const container = document.querySelector(containerSelector)
    if (container) container.innerHTML = ''
  }

  const renderTurnstile = (containerSelector, siteKey, callbacks = {}) => {
    if (typeof window !== 'undefined' && window.turnstile) {
      removeTurnstile(containerSelector)
      const generation = widgetGeneration
      verification.value = 'challenge'
      widgetId = window.turnstile.render(containerSelector, {
        sitekey: siteKey,
        size: 'flexible',
        callback: (token) => {
          if (generation !== widgetGeneration) return
          verification.value = 'verified'
          turnstileToken.value = token
          setTurnstileToken(token)
          callbacks.onSuccess?.(token)
        },
        'error-callback': () => {
          if (generation !== widgetGeneration) return
          verification.value = 'failed'
          turnstileToken.value = ''
          clearTurnstileToken()
          callbacks.onError?.()
        },
        'expired-callback': () => {
          if (generation !== widgetGeneration) return
          verification.value = 'expired'
          turnstileToken.value = ''
          clearTurnstileToken()
          callbacks.onExpired?.()
        }
      })
    }
  }

  const resetTurnstile = (containerSelector) => {
    if (typeof window === 'undefined' || !window.turnstile || widgetId == null) return
    try {
      verification.value = 'challenge'
      window.turnstile.reset(widgetId)
    } catch {
      removeTurnstile(containerSelector)
      verification.value = 'failed'
    }
  }

  const applyTurnstileConfig = async (config) => {
    if (!config) return false

    turnstileEnabled.value = isTurnstileValueEnabled(config.turnstile_enabled)
    turnstileLoginEnabled.value = isTurnstileValueEnabled(config.turnstile_login_enabled)

    const requiresTurnstile = turnstileEnabled.value || turnstileLoginEnabled.value
    turnstileSiteKey.value = requiresTurnstile ? (config.turnstile_site_key || '') : ''
    turnstileVerified.value = turnstileEnabled.value && (config.verified === true || hasSharedTurnstileVerified())

    if (turnstileSiteKey.value && (turnstileLoginEnabled.value || (turnstileEnabled.value && !turnstileVerified.value))) {
      verification.value = 'loading'
      await loadTurnstileScript()
      return true
    }
    return false
  }

  const loadTurnstileConfig = async (selectedApiIndex, _isMultipleMode, loginError, initial) => {
    const version = ++configRequestVersion
    try {
      verification.value = 'config'
      turnstileEnabled.value = false
      turnstileLoginEnabled.value = false
      turnstileSiteKey.value = ''
      turnstileToken.value = getTurnstileToken()
      turnstileVerified.value = false
      if (loginError) loginError.value = ''
      removeTurnstile('#admin-turnstile-container')

      const result = initial ? { data: initial } : await fetchTurnstileConfigByIndex(selectedApiIndex)
      if (version !== configRequestVersion) return false
      if (!result.error) {
        await applyTurnstileConfig(result.data)
      }
      if (version !== configRequestVersion) return false
      turnstileToken.value = getTurnstileToken()
      const config = result.data
      const valid = !result.error && !!config && ['turnstile_enabled', 'turnstile_login_enabled']
        .every(key => [true, false, 'true', 'false'].includes(config[key]))
      verification.value = valid ? 'ready' : 'failed'
      return valid
    } catch (e) {
      if (version !== configRequestVersion) return false
      turnstileToken.value = getTurnstileToken()
      verification.value = 'failed'
      console.error('Failed to load Turnstile config:', e)
      return false
    }
  }

  const clearTurnstile = () => {
    turnstileToken.value = ''
    clearTurnstileToken()
  }

  return {
    verification,
    dispose() {
      configRequestVersion++
      removeTurnstile('#admin-turnstile-container')
    },
    turnstileEnabled,
    turnstileLoginEnabled,
    turnstileSiteKey,
    turnstileToken,
    turnstileVerified,
    hasSharedTurnstileVerified,
    loadTurnstileConfig,
    renderTurnstile,
    resetTurnstile,
    clearTurnstile
  }
}
