// Frontend frames use ids. The DO stores these as serverIds in the attachment.
export const MAX_SUBSCRIBE_IDS = 500

export function subscriptionFrame(scope, serverIds) {
  const ids = scope === 'all' ? [...new Set(serverIds)] : [scope]
  return { type: 'subscribe', scope, ids }
}

export function subscriptionGroups(serverIds) {
  const ids = [...new Set(serverIds)]
  const groups = []
  for (let i = 0; i < ids.length; i += MAX_SUBSCRIBE_IDS) {
    groups.push(ids.slice(i, i + MAX_SUBSCRIBE_IDS))
  }
  return groups
}
