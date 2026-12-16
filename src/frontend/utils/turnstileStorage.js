import { STORAGE } from './constants.js'
import { safeStorage } from './safeStorage.js'

const sites = new Map()

export const getTurnstileState = (baseUrl) => {
  const url = new URL(baseUrl, window.location.origin)
  const base = url.origin + url.pathname.replace(/\/+$/, '')
  if (!sites.has(base)) {
    const key = `${STORAGE.TURNSTILE_VERIFIED}:${base}`
    let verified = safeStorage.getItem(key)
    // Legacy tickets have no audience. Only migrate to the document's own API.
    // A persisted challenge may already have been spent and must never be replayed.
    safeStorage.removeItem(STORAGE.TURNSTILE_TOKEN)
    if (base === window.location.origin) {
      const legacy = safeStorage.getItem(STORAGE.TURNSTILE_VERIFIED)
      if (!verified && legacy) {
        verified = legacy
        safeStorage.setItem(key, verified)
      }
      safeStorage.removeItem(STORAGE.TURNSTILE_VERIFIED)
    }
    sites.set(base, { key, verified: verified || '', exchange: null })
  }
  return sites.get(base)
}

export const saveVerified = (site, ticket) => {
  site.verified = ticket
  safeStorage.setItem(site.key, ticket)
}

export const clearVerified = (site, sent) => {
  // A late rejection for an earlier ticket must not undo a fresh exchange.
  if (!sent || site.verified !== sent) return
  site.verified = ''
  if (safeStorage.getItem(site.key) === sent) safeStorage.removeItem(site.key)
}
