const masked = value => value?.length > 4 ? '•••' + value.slice(-3) : '•••'
export function notificationPreview(draft) {
  const errors = []
  const webhook = draft.notification_webhook_enabled === 'true'
  const token = String(draft.tg_bot_token || '').trim()
  const chat = String(draft.tg_chat_id || '').trim()
  let channel = '内置通知'
  let target = '已隐藏凭据'
  if (webhook || /^https?:/i.test(token)) {
    channel = 'Webhook'
    try {
      const url = new URL(webhook ? draft.notification_webhook_url : token)
      if (!['http:', 'https:'].includes(url.protocol)) throw new Error()
      target = url.hostname.slice(0, 2) + '•••'
    } catch { errors.push('请填写完整的 HTTP 或 HTTPS 目标地址') }
    const headers = webhook && draft.notification_webhook_headers?.trim()
    if (headers) {
      try {
        if (headers.startsWith('{')) JSON.parse(headers)
        else if (headers.split(/\r?\n/).some(line => line.trim() && line.indexOf(':') <= 0)) throw new Error()
      } catch { errors.push('请求头需要 JSON 对象或每行一个名称和值') }
    }
  } else if (/^smtp:/i.test(token)) {
    channel = 'SMTP'
    try {
      const recipients = new URL(token).searchParams.get('to')
      target = masked(recipients)
      if (!recipients) errors.push('请填写收件人')
    } catch { errors.push('请检查 SMTP 设置') }
  } else if (!token) errors.push('请填写通知目标或机器人凭据')
  else if (/^\d+:/.test(token) || token.startsWith('onebot:')) {
    channel = token.startsWith('onebot:') ? 'OneBot' : 'Telegram'
    target = masked(chat)
    if (!chat) errors.push('请填写聊天目标 ID')
  }
  return { channel, target, errors }
}
