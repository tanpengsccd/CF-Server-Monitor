import { http, DEFAULT_REQUEST_TIMEOUT_MS } from './http.js'
import { getApiBases } from './config.js'
import { getTurnstileState } from './turnstileStorage.js'

const TURNSTILE_SCRIPT_SRC = 'https://challenges.cloudflare.com/turnstile/v0/api.js'

let turnstileScriptPromise = null

export const isTurnstileValueEnabled = (value) => value === true || value === 'true'

const normalizeTurnstileSiteKey = (value) => String(value || '').trim()

// A challenge belongs to one API only. Parallel callbacks share its request,
// and ordinary requests can wait for the ticket without sending the challenge.
export const exchangeTurnstileToken = (token, apiIndex = 0) => {
  const baseUrl = getApiBases()[apiIndex]
  if (!baseUrl || !token) return Promise.resolve(false)
  const site = getTurnstileState(baseUrl)
  if (site.exchange) return site.exchange.promise

  const exchange = { token }
  exchange.promise = http.get('/api/config', {
    baseUrl,
    turnstileToken: exchange.token,
    includeAuth: false,
    includeTurnstileVerified: false,
    autoRedirect: false,
    timeoutMs: DEFAULT_REQUEST_TIMEOUT_MS
  }).then(({ data }) => data?.verified === true && !!(data.turnstile_verified || data.authorization))
    .finally(() => { site.exchange = null })
  site.exchange = exchange
  return exchange.promise
}

export const getTurnstileEnabledSites = (results, mode = 'global') => {
  return results
    .map((result, index) => ({ result, index }))
    .filter(({ result }) => {
      if (result.error || !result.data) return false
      if (mode === 'login') {
        return isTurnstileValueEnabled(result.data.turnstile_enabled) || isTurnstileValueEnabled(result.data.turnstile_login_enabled)
      }
      return isTurnstileValueEnabled(result.data.turnstile_enabled)
    })
    .map(({ result, index }) => ({
      index,
      data: result.data,
      siteKey: normalizeTurnstileSiteKey(result.data.turnstile_site_key),
      verified: result.data.verified === true
    }))
}

const configOptions = { autoRedirect: false, timeoutMs: DEFAULT_REQUEST_TIMEOUT_MS }

export const fetchAllTurnstileConfigs = () => http.getAll('/api/config', configOptions)

export const fetchTurnstileConfigByIndex = (apiIndex = 0) =>
  http.getByIndex('/api/config', apiIndex, configOptions)

export const loadTurnstileScript = () => {
  if (typeof window !== 'undefined' && window.turnstile) {
    return Promise.resolve()
  }

  if (turnstileScriptPromise) {
    return turnstileScriptPromise
  }

  turnstileScriptPromise = new Promise((resolve, reject) => {
    const script = document.createElement('script')
    script.src = TURNSTILE_SCRIPT_SRC
    script.async = true
    script.onload = resolve
    script.onerror = (error) => {
      turnstileScriptPromise = null
      reject(error)
    }
    document.head.appendChild(script)
  })

  return turnstileScriptPromise
}
