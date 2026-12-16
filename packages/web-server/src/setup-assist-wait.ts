// Only local support agents can subscribe. The durable thread is the cursor source,
// so a report sent between a support reply and the wait command is still returned.
import type { WebStore } from './db'
import { fromThisMachine } from './guard'
import { RAW, type RequestContext, type Router } from './http'
import { HttpError } from './tether'

const setupKeepAliveMs = 15_000

export function registerSetupWait(
  router: Router,
  store: Pick<WebStore, 'setupThreads'>,
  allowed: (ctx: RequestContext) => { id: string }[],
) {
  const subscribers = new Map<string, Set<() => void>>()
  router.on(
    'GET',
    '/api/setup-assist/wait',
    (ctx) => {
      const { query, req, res } = ctx
      const id = query.get('id') ?? ''
      const project = query.get('project') ?? ''
      const after = query.get('after')
      if (!fromThisMachine(req) || ctx.user?.role !== 'owner' || !id || !project)
        throw new HttpError(403, 'Use the local Aico owner account.')
      function changes() {
        if (!allowed(ctx).some((p) => p.id === project)) return null
        const raw = store.setupThreads(undefined, project, id)[0]
        if (!raw) return null
        const thread = JSON.parse(raw) as {
          closed: boolean
          events: { id: string; state: string }[]
        }
        const at = after
          ? thread.events.findIndex((e) => e.id === after)
          : thread.events.findLastIndex((e) => e.state === 'reply')
        if (after && at < 0) return null
        const events = thread.events.slice(at + 1).filter((e) => e.state !== 'reply')
        return { id, closed: thread.closed, events }
      }
      const first = changes()
      if (!first) throw new HttpError(404, 'Check the project, setup thread and event ID.')
      if (first.closed || first.events.length) return first
      const waiting = subscribers.get(id) ?? new Set()
      subscribers.set(id, waiting)
      res.writeHead(200, { 'Content-Type': 'application/json', 'Cache-Control': 'no-store' })
      // Whitespace keeps the JSON stream open while an install or sign-in is in progress.
      res.write('\n')
      const keep = setInterval(() => res.write('\n'), setupKeepAliveMs)
      const release = () => {
        clearInterval(keep)
        if (waiting.delete(send) && !waiting.size) subscribers.delete(id)
      }
      const send = () => {
        let next: ReturnType<typeof changes>
        try {
          next = changes()
        } catch {
          // A subscriber must never fail an incoming collaborator report.
          next = null
        }
        if (next && !next.closed && !next.events.length) return
        release()
        res.end(JSON.stringify(next ?? { detail: 'Setup thread unavailable.' }))
      }
      waiting.add(send)
      res.once('close', release)
      return RAW
    },
    { ownerOnly: true },
  )
  return (id: string) => {
    for (const send of subscribers.get(id) ?? []) send()
  }
}
