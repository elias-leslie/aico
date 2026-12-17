// Same-origin invalidations only. Re-fetching through the normal route always
// uses the viewer's current identity, grants and visible history.
import type { RequestContext } from './http'
import { RAW } from './http'

function expiration(ctx: RequestContext) {
  // server.ts already verified this assertion. An untrusted value here can
  // only shorten the caller's stream, never establish an identity.
  const token = ctx.req.headers['cf-access-jwt-assertion']
  if (token === undefined) return Infinity
  try {
    if (typeof token === 'string') {
      const { exp } = JSON.parse(Buffer.from(token.split('.')[1]!, 'base64url').toString())
      if (typeof exp === 'number') return exp * 1000
    }
  } catch {
    /* End invalid streams. */
  }
  return 0
}

export class TeamEvents {
  private viewers = new Map<string, Set<(event: string) => void>>()
  private pending = new Set<string>()
  watch(ctx: RequestContext, scope: string, allowed: () => boolean) {
    const { res } = ctx
    const viewers = this.viewers.get(scope) ?? new Set()
    this.viewers.set(scope, viewers)
    const expires = expiration(ctx)
    const emit = (event: string) => {
      if (event && !res.writableEnded && Date.now() < expires && !res.writableNeedDrain) {
        try {
          if (allowed()) {
            res.write(event)
            return
          }
        } catch {
          /* User, room or membership changed. */
        }
      }
      res.end()
    }
    const timer = setInterval(() => emit(': ping\n\n'), 25000)
    timer.unref()
    viewers.add(emit)
    res.once('close', () => {
      clearInterval(timer)
      viewers.delete(emit)
      if (!viewers.size) this.viewers.delete(scope)
    })
    res.writeHead(200, {
      'Content-Type': 'text/event-stream',
      'Cache-Control': 'private, no-store, no-transform',
      'X-Accel-Buffering': 'no',
    })
    emit('data: ready\n\n')
    return RAW
  }
  notify(scope: string) {
    if (this.pending.has(scope) || !this.viewers.has(scope)) return
    this.pending.add(scope)
    queueMicrotask(() => {
      this.pending.delete(scope)
      for (const send of this.viewers.get(scope) ?? []) send('data: changed\n\n')
    })
  }
  stop() {
    for (const group of this.viewers.values()) for (const send of group) send('')
    this.viewers.clear()
  }
}
