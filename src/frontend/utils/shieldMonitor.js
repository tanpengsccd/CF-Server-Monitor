// One timer per site, shared by all subscription groups. A failed read cannot
// be taken as evidence that live service has recovered.
export function monitorSite({ initial, load, connect, onPause, onResume }) {
  let closed = false
  let sockets = []
  let timer
  let shield
  let pending
  const read = () => {
    pending ??= Promise.resolve().then(load).catch(() => null).finally(() => { pending = null })
    return pending
  }
  const stopSockets = () => {
    for (const socket of sockets) socket.close()
    sockets = []
  }
  const schedule = () => {
    clearTimeout(timer)
    const ttl = Math.min(300, Math.max(10, Number(shield.snapshotTtlSec) || 45))
    timer = setTimeout(poll, ttl * 1000)
  }
  const pause = value => {
    if (closed) return
    shield = value
    stopSockets()
    onPause(shield)
    schedule()
  }
  const start = () => {
    // Browser WebSocket errors hide the handshake HTTP status and body.
    // On a failed handshake use the ordinary data endpoint before retrying.
    sockets = connect({
      onShield: pause,
      probeShield: async () => (await read())?.shield
    })
  }
  async function poll() {
    if (closed) return
    if (typeof document !== 'undefined' && document.hidden) return schedule()
    const data = await read()
    if (closed) return
    if (!data || data.shield?.active) return pause(data?.shield || shield)
    shield = null
    onResume?.()
    start()
  }
  if (initial?.active) pause(initial)
  else start()
  return {
    close() {
      closed = true
      clearTimeout(timer)
      stopSockets()
    },
    reconnect() {
      if (!closed && !shield) sockets.forEach(socket => socket.reconnect())
    }
  }
}
