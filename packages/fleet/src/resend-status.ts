// Fixed operation. Never return the provider response, recipient, headers or content.
const statuses = new Set([
  'sent',
  'delivered',
  'delivery_delayed',
  'complained',
  'bounced',
  'opened',
  'clicked',
  'failed',
  'scheduled',
  'canceled',
  'queued',
  'suppressed',
])
export function deliveryTarget(message: unknown, from: unknown) {
  if (
    typeof message !== 'string' ||
    !/^[a-f\d]{8}(?:-[a-f\d]{4}){3}-[a-f\d]{12}$/i.test(message) ||
    typeof from !== 'string' ||
    from.length > 254 ||
    !/^[a-z0-9._%+-]+@[a-z0-9.-]+\.[a-z]+$/i.test(from)
  )
    return null
  return { message: message.toLowerCase(), from: from.toLowerCase() }
}

export async function resendStatus(key: Buffer, target: { message: string; from: string }) {
  const desired = deliveryTarget(target.message, target.from)
  const value = key.toString().trim()
  if (!desired || !/^re_[a-zA-Z0-9_-]+$/.test(value))
    throw new Error('Check the Resend login and sender.')
  const response = await fetch('https://api.resend.com/emails/' + desired.message, {
    headers: { Authorization: 'Bearer ' + value },
    redirect: 'error',
  })
  if (!response.ok) throw new Error('Could not check delivery.')
  const row = (await response.json()) as { id?: unknown; from?: unknown; last_event?: unknown }
  const sender =
    typeof row.from === 'string'
      ? (/^[^<>\r\n]*<([^<>]+)>$/.exec(row.from)?.[1] ?? row.from).toLowerCase()
      : null
  if (
    row.id !== desired.message ||
    sender !== desired.from ||
    typeof row.last_event !== 'string' ||
    !statuses.has(row.last_event)
  )
    throw new Error('Could not verify this message and sender.')
  return row.last_event
}
