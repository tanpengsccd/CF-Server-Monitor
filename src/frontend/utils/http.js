import { getApiBases } from './config.js'
import { STORAGE } from './constants.js'
import { safeStorage } from './safeStorage.js'
import { clearVerified, getTurnstileState, saveVerified } from './turnstileStorage.js'

const DEFAULT_ERROR_MESSAGES = {
  401: 'Unauthorized',
  403: 'Forbidden',
  404: 'Not Found',
  500: 'Internal Server Error'
}

// 启动路径等关键请求的超时时长，需通过 options.timeoutMs 显式启用；
// 未启用的请求（如 /updateDatabase、长历史查询）保持无超时，避免误伤合法慢接口
export const DEFAULT_REQUEST_TIMEOUT_MS = 15_000

const getAdminPath = () => {
  return '/admin'
}

const redirectToAdminLogin = () => {
  if (typeof window === 'undefined') return

  const adminPath = getAdminPath()
  if (window.location.pathname === adminPath || window.location.pathname.startsWith(`${adminPath}/`)) {
    // 401 时 handleResponse 已清除 jwt_token，reload 后后台落到登录页，不会再次触发 401
    window.location.reload()
    return
  }

  window.location.assign(adminPath)
}

const createHeaders = (site, turnstileToken, { includeAuth = true, includeTurnstileVerified = true }) => {
  const headers = { 'Content-Type': 'application/json' }
  if (includeAuth) {
    const token = safeStorage.getItem(STORAGE.JWT_TOKEN)
    if (token) headers.Authorization = 'Bearer ' + token
  }
  if (turnstileToken) {
    headers['X-Turnstile-Token'] = turnstileToken
  } else if (includeTurnstileVerified && site.verified) {
    headers['X-Turnstile-Verified'] = site.verified
  }
  return headers
}

const handleResponse = async (res, { autoRedirect = true }) => {
  let payload
  try { payload = await res.json() } catch { payload = null }
  if (res.ok) return { data: payload, status: res.status }

  const code = payload?.code ?? res.status
  const message = payload?.message ?? null
  const error = payload?.error || (typeof code === 'string' && code) || message ||
    DEFAULT_ERROR_MESSAGES[res.status] || 'Request failed'
  if (res.status === 401) {
    safeStorage.removeItem(STORAGE.JWT_TOKEN)
    if (autoRedirect) redirectToAdminLogin()
  }
  return { error, code, status: res.status, message }
}

export const isVerificationFailure = (result) => result.status === 403 &&
  [result.error, result.code, result.message].some(value =>
    value === 'Turnstile verification failed' || value === 'verificationFailed')

const doFetch = async (url, init, timeoutMs = null) => {
  if (!timeoutMs) {
    return fetch(url, init)
  }
  const controller = new AbortController()
  const abort = () => controller.abort()
  if (init.signal?.aborted) abort()
  init.signal?.addEventListener('abort', abort)
  const timer = setTimeout(abort, timeoutMs)
  try {
    return await fetch(url, { ...init, signal: controller.signal })
  } finally {
    init.signal?.removeEventListener('abort', abort)
    clearTimeout(timer)
  }
}

// Only single-target requests may supply a challenge, never getAll/postAll.
const fetchWithBase = async (baseUrl, url, options, method = 'GET', body = null, turnstileToken = '') => {
  const site = getTurnstileState(baseUrl)
  if (site.exchange && !turnstileToken && options.includeTurnstileVerified !== false) {
    await site.exchange.promise
  }

  const headers = createHeaders(site, turnstileToken, options)
  const sent = headers['X-Turnstile-Verified']
  const fetchOnce = async (requestHeaders) => {
    const res = await doFetch(`${baseUrl.replace(/\/+$/, '')}${url}`, {
      method, headers: requestHeaders, body, signal: options.signal, credentials: 'include'
    }, options.timeoutMs)
    return handleResponse(res, options)
  }

  try {
    let result = await fetchOnce(headers)
    const isConfig = method === 'GET' && url === '/api/config'
    // Old Workers reject stale config tickets. Never replay a challenge, a
    // write, or an unrelated permission denial.
    if (sent && method === 'GET' && (isVerificationFailure(result) ||
        (isConfig && result.status === 403 && result.error === 'Forbidden'))) {
      clearVerified(site, sent)
      result = await fetchOnce(createHeaders(site, '', options))
    }
    if (isConfig && result.data?.verified === false) clearVerified(site, sent)
    if (isConfig && result.data?.verified === true && result.data.turnstile_verified) {
      saveVerified(site, result.data.turnstile_verified)
    }
    return { ...result, baseUrl }
  } catch (e) {
    if (e.name === 'AbortError') {
      return { error: 'timeout', status: 0, baseUrl, timeout: true }
    }
    throw e
  }
}

const request = async (method, url, body, options = {}) => {
  const baseUrl = options.baseUrl || getApiBases()[0]
  try {
    const payload = body != null ? JSON.stringify(body) : null
    return await fetchWithBase(baseUrl, url, options, method, payload, options.turnstileToken)
  } catch (e) {
    return { error: e.message || 'Network error', status: 0, baseUrl }
  }
}

export const http = {
  get(url, options = {}) {
    return request('GET', url, null, options)
  },

  post(url, body = {}, options = {}) {
    return request('POST', url, body, options)
  },

  put(url, body = {}, options = {}) {
    return request('PUT', url, body, options)
  },

  delete(url, options = {}) {
    return request('DELETE', url, null, options)
  },

  async getAll(url, options = {}) {
    const bases = getApiBases()
    if (bases.length === 0) {
      const result = await this.get(url, options)
      return [{ ...result, baseUrl: getApiBases()[0] }]
    }

    const promises = bases.map(baseUrl =>
      fetchWithBase(baseUrl, url, options, 'GET', null)
    )

    const settled = await Promise.allSettled(promises)
    return settled.map((r, i) => r.status === 'fulfilled' ? r.value : { error: r.reason?.message || 'Request failed', status: 0, baseUrl: bases[i] })
  },

  async getAllWithProgress(url, onResult, options = {}) {
    const bases = getApiBases()
    if (bases.length === 0) {
      const result = await this.get(url, options)
      onResult({ ...result, baseUrl: getApiBases()[0] })
      return
    }

    const promises = bases.map(baseUrl =>
      fetchWithBase(baseUrl, url, options, 'GET', null)
        .then(result => {
          onResult({ ...result, baseUrl })
        })
        .catch(e => {
          const isCors = /failed to fetch|networkerror|cors/i.test(e.message)
          onResult({ error: e.message, status: 0, baseUrl, corsError: isCors })
        })
    )

    await Promise.allSettled(promises)
  },

  async postAll(url, body = {}, options = {}) {
    const bases = getApiBases()
    if (bases.length === 0) {
      const result = await this.post(url, body, options)
      return [{ ...result, baseUrl: getApiBases()[0] }]
    }

    const promises = bases.map(baseUrl =>
      fetchWithBase(baseUrl, url, options, 'POST', JSON.stringify(body))
    )

    const settled = await Promise.allSettled(promises)
    return settled.map(r => r.status === 'fulfilled' ? r.value : { error: r.reason?.message || 'Request failed', status: 0, baseUrl: '' })
  },

  getByIndex(url, index = 0, options = {}) {
    const bases = getApiBases()
    const base = (bases.length > 0 && bases[index] !== undefined) ? bases[index] : getApiBases()[0]
    return this.get(url, { ...options, baseUrl: base })
  },

  postByIndex(url, body = {}, index = 0, options = {}) {
    const bases = getApiBases()
    const base = (bases.length > 0 && bases[index] !== undefined) ? bases[index] : getApiBases()[0]
    return this.post(url, body, { ...options, baseUrl: base })
  }
}

export const isAdminLoggedIn = () => {
  return !!safeStorage.getItem(STORAGE.JWT_TOKEN)
}

export default http
