// Only local support agents can subscribe. The durable thread is the cursor source,
// so a report sent between a support reply and the wait command is still returned.
import { finished } from 'node:stream/promises'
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
  type Subscriber = (report?: string) => Promise<void> | undefined
  const subscribers = new Map<string, Set<Subscriber>>()
  router.on(
    'GET',
    '/api/setup-assist/wait',
    (ctx) => {
      const { query, req, res } = ctx
      const id = query.get('id') ?? ''
      const project = query.get('project') ?? ''
      let after = query.get('after')
      const until = query.get('until')
      if (!fromThisMachine(req) || ctx.user?.role !== 'owner' || !id || !project)
        throw new HttpError(403, 'Use the local Aico owner account.')
      if (until !== null && until !== 'blocked') throw new HttpError(422, 'Unknown wait mode.')
      function changes() {
        if (!allowed(ctx).some((p) => p.id === project)) return null
        const raw = store.setupThreads(undefined, project, id)[0]
        if (!raw) return null
        const thread = JSON.parse(raw) as {
          closed: boolean
          events: { id: string; state: string }[]
        }
        after ??= thread.events.findLast((e) => e.state === 'reply')?.id ?? 'start'
        const at = after === 'start' ? -1 : thread.events.findIndex((e) => e.id === after)
        if (after !== 'start' && at < 0) return null
        const events = thread.events.slice(at + 1).filter((e) => e.state !== 'reply')
        return { id, closed: thread.closed, events }
      }
      // Progress arrives one request at a time. Keep the listener available for
      // the first problem, then include the intervening reports for context.
      function ready(next: NonNullable<ReturnType<typeof changes>>) {
        return (
          next.closed ||
          next.events.some(
            (event) => !until || event.state === 'blocked' || event.state === 'failed',
          )
        )
      }
      const first = changes()
      if (!first) throw new HttpError(404, 'Check the project, setup thread and event ID.')
      if (after !== null) res.setHeader('X-Setup-Cursor', after)
      if (ready(first)) return first
      const waiting = subscribers.get(id) ?? new Set<Subscriber>()
      subscribers.set(id, waiting)
      res.writeHead(200, { 'Content-Type': 'application/json', 'Cache-Control': 'no-store' })
      // Whitespace keeps the JSON stream open while an install or sign-in is in progress.
      res.write('\n')
      const keep = setInterval(() => res.write('\n'), setupKeepAliveMs)
      const release = () => {
        clearInterval(keep)
        if (waiting.delete(send) && !waiting.size) subscribers.delete(id)
      }
      const send: Subscriber = (report) => {
        if (res.destroyed || res.writableEnded || req.socket.destroyed) {
          release()
          return
        }
        let next: ReturnType<typeof changes>
        try {
          next = changes()
        } catch {
          // A subscriber must never fail an incoming collaborator report.
          next = null
        }
        if (next && !ready(next)) return
        release()
        try {
          res.end(JSON.stringify(next ?? { detail: 'Setup thread unavailable.' }))
          if (report && next?.events.some((event) => event.id === report))
            return finished(res, { cleanup: true })
        } catch {
          // A failed write must leave the normal support launch available.
          res.destroy()
        }
      }
      waiting.add(send)
      res.once('close', release)
      return RAW
    },
    { ownerOnly: true },
  )
  return (id: string, report?: string) => {
    const deliveries: Promise<void>[] = []
    for (const send of subscribers.get(id) ?? []) {
      const delivery = send(report)
      if (delivery) deliveries.push(delivery)
    }
    // One completed response for this report suffices, even if another wait disconnected.
    if (deliveries.length)
      return Promise.any(deliveries).then(
        () => true,
        () => false,
      )
  }
}
