import { isAgentName } from '@aico/shared/agent-name'
import type { SessionDescriptor } from '@aico/tether-client'

// Session proof uses the actual local connection. Never forward text to a
// URL from a project, a remote CLI override or an HTTP redirect.
type Io = {
  port?: number | null
  widget?: string
  fetcher: typeof fetch
  readStdin: () => Promise<string>
  out: (text: string) => void
  err: (text: string) => void
}
const help = `st sessions coordinate list             approved peers, agent state and unread counts
st sessions coordinate request NAME_OR_ID[@HOST]  ask the owner to link two live agents
st sessions coordinate read LINK        check incoming notes, receipts and replies
st sessions coordinate send LINK [--source-key KEY] < note.txt
st sessions coordinate stop LINK
Use st -P PROJECT sessions agents --live [--role ROLE] [--host HOST] for discovery.
Use your sessions on two managed guests in the same project or an owner coordinator and a
project agent. Check list first. On an active link send once. Keep a retry key for the same note.
Queued or delivered describes the wake only. Check read for readAt and an actual reply.
unread counts incoming notes. awaitingRead counts your notes the peer has not read.
An unknown peerState holds the wake. Do not resend or type into the terminal.
Reading acknowledges silently. Never reply just to acknowledge. For an unconfirmed shared
handoff use the existing authorized Team thread. Never forward private material.
A restart or verified recovery keeps the link, all unread notes and the latest 20 read notes.
If remainingUnread is positive, read again. Partial means some history is omitted.
Stop or session end closes the link. Keep durable work in Team and Plan.
Messages never grant access. Keep credentials, personal data and unrelated work out.`

type Local = Pick<Io, 'widget' | 'port' | 'fetcher'>
function call(io: Local, body: Record<string, unknown>) {
  const session = io.widget?.replace(/^aico-widget-/, '')
  if (!io.port || !session || !/^[0-9a-f]{8}$/.test(session)) return
  return io.fetcher('http://127.0.0.1:' + io.port + '/api/agent-coordination', {
    method: 'POST',
    redirect: 'error',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify({ session, ...body }),
  })
}

export async function approvedPeers(io: Local) {
  const result = await call(io, { action: 'list' })
  if (!result) return []
  if (!result.ok) throw new Error('Cannot verify approved links')
  const { links } = (await result.json()) as {
    links: {
      state: string
      peer: string
      host?: string
      project: string
      role?: string
      unread?: number
      peerState?: SessionDescriptor['state']
      awaitingRead?: number
    }[]
  }
  return links.filter((row) => row.state === 'active' && row.host)
}

export async function coordinate(args: string[], io: Io) {
  if (!args.length || args.includes('--help') || args.includes('-h')) {
    io.out(help)
    return 0
  }
  const [action, value, flag, sourceKey] = args
  const session = io.widget?.replace(/^aico-widget-/, '')
  if (!io.port || !session || !/^[0-9a-f]{8}$/.test(session)) {
    io.err('Use this from the Aico agent session.')
    return 1
  }
  const match =
    action === 'request' && value?.match(/^([a-f0-9]{8}|[a-zA-Z]+)(?:@([a-z0-9][a-z0-9-]{0,62}))?$/)
  const target = match && (/^[a-f0-9]{8}$/.test(match[1]) || isAgentName(match[1])) && match
  const valid =
    action === 'list'
      ? args.length === 1
      : (args.length === 2 ||
          (action === 'send' &&
            args.length === 4 &&
            flag === '--source-key' &&
            /^[a-zA-Z0-9_.:-]+$/.test(sourceKey))) &&
        (target || (['send', 'read', 'stop'].includes(action) && /^[a-f0-9]{32}$/.test(value)))
  if (!valid) {
    io.err(help)
    return 2
  }
  const input = {
    action,
    ...(target ? { target: target[1], targetHost: target[2] } : { id: value }),
    ...(action === 'send' ? { text: await io.readStdin(), sourceKey } : {}),
  }
  const reply = await call(io, input)!
  if (!reply.ok) {
    io.err(
      reply.status === 403
        ? 'Check the approved sessions, project and current access.'
        : reply.status === 422
          ? action === 'send'
            ? 'Use a short project note without secrets or control characters. Shorten full commit IDs.'
            : 'Check the agent name or use its session ID from st sessions agents.'
          : 'Could not confirm coordination. Check read for a reply. Use the authorized Team thread if needed.',
    )
    return 1
  }
  io.out(JSON.stringify(await reply.json()))
  return 0
}
