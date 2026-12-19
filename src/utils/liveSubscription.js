// Frontend frames use ids. The DO stores these as serverIds in the attachment.
export const MAX_SUBSCRIBE_IDS = 500

export function subscriptionFrame(scope, serverIds) {
  const ids = scope === 'all' ? [...new Set(serverIds)] : [scope]
  return { type: 'subscribe', scope, ids }
}

export function subscriptionGroups(serverIds) {
  const ids = [...new Set(serverIds)]
  const groups = []
  // Leave space for the session metadata in the 1400-byte inline attachment.
  let size = 0
  for (const id of ids) {
    if (!groups.length || size + id.length + 3 > 1150 || groups.at(-1).length >= MAX_SUBSCRIBE_IDS) {
      groups.push([])
      size = 0
    }
    groups.at(-1).push(id)
    size += id.length + 3
  }
  return groups
}
