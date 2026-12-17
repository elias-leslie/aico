// One HTTP server for the web app: the guard and headers on every request,
// the JSON API, the page (static.ts), and the terminal WebSocket upgrade.

import { createServer, type IncomingMessage, type Server } from 'node:http'
import type { Duplex } from 'node:stream'
import { WebSocketServer } from 'ws'
import { AccessVerifier } from './access'
import {
  applySecurityHeaders,
  checkRequest,
  checkUpgrade,
  type GuardConfig,
  HOST_HEADER,
  isPhoneHost,
} from './guard'
import { type Router, sendJson } from './http'
import { EXCHANGE, type Exchange } from './maintenance-link'
import type { StaticSite } from './static'
import { TERMINAL_PATH, type TerminalHub } from './terminal'
import { type RequestUser, UserDirectory } from './users'

/** Answer an upgrade we will not accept, then drop the socket. */
function refuseUpgrade(socket: Duplex, status: number, reason: string, error: string): void {
  const body = JSON.stringify({ error })
  socket.end(
    `HTTP/1.1 ${status} ${reason}\r\nContent-Type: application/json\r\nContent-Length: ${Buffer.byteLength(body)}\r\nConnection: close\r\n\r\n${body}`,
  )
}

export function createWebServer(
  guard: GuardConfig,
  router: Router,
  terminals: TerminalHub,
  site?: StaticSite,
  access: AccessVerifier = new AccessVerifier(guard.access ?? null),
  users: UserDirectory = new UserDirectory(null),
  maintenance?: Exchange,
): Server {
  // Terminal frames are text, and a seed is a whole screen plus history: deflate
  // shrinks a seed of code about 3.7x (0.74 MB in ~12 ms of zlib's thread
  // pool). Frames under a kilobyte (typed echoes) go as they are.
  const sockets = new WebSocketServer({
    noServer: true,
    maxPayload: 4 << 20,
    perMessageDeflate: { threshold: 1024, zlibDeflateOptions: { level: 6 } },
  })
  const server = createServer((req, res) => {
    applySecurityHeaders(res)
    if (guard.hostName) res.setHeader(HOST_HEADER, guard.hostName)
    const refused = checkRequest(req.method ?? 'GET', req.headers, guard, req.url)
    if (refused) return sendJson(res, 403, { error: refused })
    const url = new URL(req.url ?? '/', 'http://localhost')
    const phoneHost = isPhoneHost(req.headers.host, guard)
    if (maintenance && req.url === EXCHANGE && !phoneHost) {
      void maintenance(req, res).catch(() => {
        if (!res.headersSent) sendJson(res, 503, { error: 'maintenance_unavailable' })
      })
      return
    }
    access
      .verify(req.headers)
      .then((verified) => {
        if (!verified.ok) {
          console.warn(
            `[aico-web] refused a tunnel request to ${req.headers.host}: ${verified.refusal}`,
          )
          sendJson(res, 403, { error: verified.refusal })
          return true
        }
        const resolved = users.resolve(verified.identity, { phoneHost })
        if (!resolved.ok) {
          console.warn(
            `[aico-web] refused an unlisted user on ${req.headers.host}: ${resolved.refusal}`,
          )
          sendJson(res, 403, { error: resolved.refusal })
          return true
        }
        return router.handle(req, res, url, resolved.user)
      })
      .then((handled) => {
        if (handled) return
        if (!url.pathname.startsWith('/api/') && site?.handle(req, res, url)) return
        sendJson(res, 404, { detail: 'Not Found' })
      })
      .catch((error) => {
        console.error('[aico-web] request failed:', error)
        if (!res.headersSent) sendJson(res, 500, { detail: 'Unexpected error' })
        else res.destroy()
      })
  })
  server.on('upgrade', (req, socket, head) => {
    socket.on('error', () => {})
    const refused = checkUpgrade(req.headers, guard)
    if (refused) return refuseUpgrade(socket, 403, 'Forbidden', refused)
    access
      .verify(req.headers)
      .then((verified) => {
        if (!verified.ok) return refuseUpgrade(socket, 403, 'Forbidden', verified.refusal)
        const { expiresAt } = verified
        if (verified.identity.viaCloudflare && (!expiresAt || expiresAt <= Date.now()))
          return refuseUpgrade(socket, 403, 'Forbidden', 'access_required')
        const resolved = users.resolve(verified.identity)
        if (!resolved.ok) return refuseUpgrade(socket, 403, 'Forbidden', resolved.refusal)
        upgrade(req, socket, head, resolved.user, expiresAt)
      })
      .catch(() => refuseUpgrade(socket, 500, 'Internal Server Error', 'unexpected'))
  })
  function upgrade(
    req: IncomingMessage,
    socket: Duplex,
    head: Buffer,
    user: RequestUser,
    expiresAt: number | null,
  ) {
    const match = TERMINAL_PATH.exec(new URL(req.url ?? '/', 'http://localhost').pathname)
    if (!match) return refuseUpgrade(socket, 404, 'Not Found', 'not_found')
    let sessionId: string
    try {
      sessionId = decodeURIComponent(match[1])
    } catch {
      return refuseUpgrade(socket, 400, 'Bad Request', 'invalid_session')
    }
    sockets.handleUpgrade(req, socket, head, (ws) => {
      terminals.serve(ws, req, sessionId, user, expiresAt).catch((error) => {
        console.error(`[aico-web] terminal ${sessionId} failed:`, error)
        ws.close(1011, 'internal error')
      })
    })
  }
  return server
}
