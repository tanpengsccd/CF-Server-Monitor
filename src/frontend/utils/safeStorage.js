// Accessing the storage object itself can throw in a third-party frame.
// Keep failed writes (including deletions) authoritative for this document.
const fallback = new Map()

export const safeStorage = {
  getItem(key) {
    if (fallback.has(key)) return fallback.get(key)
    try { return localStorage.getItem(key) } catch { return null }
  },
  setItem(key, value) {
    try {
      localStorage.setItem(key, value)
      fallback.delete(key)
    } catch {
      fallback.set(key, String(value))
    }
  },
  removeItem(key) {
    try {
      localStorage.removeItem(key)
      fallback.delete(key)
    } catch {
      fallback.set(key, null)
    }
  }
}
