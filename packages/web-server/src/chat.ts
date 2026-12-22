// Same-origin transport for Aico's own harness. No gateway or free model catalog.

import { ChatError, type ChatSessions, HARNESS } from '@aico/agent'
import { agentName } from '@aico/shared/agent-name'
import type { TetherClient } from '@aico/tether-client'
import type { Ask, Asks } from './asks'
import type { CaptureDeps } from './captures'
import { chatAttachmentIds } from './chat-attachments'
import { chatAccess, chatGeneration, sharedChatView } from './chat-sharing'
import { sniffMedia } from './design-render'
import { API_CSP } from './guard'
import {
  objectBody,
  optionalString,
  RAW,
  type RequestContext,
  type Router,
  requiredString,
} from './http'
import type { SessionControl } from './session-control'
import { HttpError } from './tether'

const MAX_CHAT_STREAMS = 24

type ChatActivityHook = (event: {
  cwd: string
  userEmail: string | null
  sessionId: string
  submitted?: string
}) => void
const chatActivityHooks = new WeakMap<ChatSessions, ChatActivityHook>()

/** Attach an optional raw-activity callback for chat sends on `chats` (P6 time tracking). */
export function setChatActivityHook(chats: ChatSessions, hook: ChatActivityHook): void {
  chatActivityHooks.set(chats, hook)
}
/** The session that started a chat, when it is another session (`codex:<id>` or a bare id): where its asks go. */
export function chatStarter(chat: { startedBy: string | null } | undefined): string | null {
  const match = /^(?:[a-z][a-z0-9-]*:)?([0-9a-f]{8})$/.exec(chat?.startedBy ?? '')
  return match?.[1] ?? null
}
function chatQuestions(asks: readonly Ask[], id: string) {
  return asks.filter((ask) => !ask.host && ask.session === id && ask.state === 'open')
}
export function chatSession(
  chat: ReturnType<ChatSessions['summary']>,
  asks: Ask[],
  seenAt = 0,
  sharedProject?: string | null,
) {
  const shared = sharedProject !== undefined
  const questions = shared || chat.state === 'ended' ? [] : chatQuestions(asks, chat.id)
  const ended = chat.state === 'ended'
  return {
    id: chat.id,
    agent_name: agentName(chat.id),
    generation: chatGeneration(chat),
    ...(ended ? {} : { input_access: shared ? 'join' : 'type' }),
    ...(shared && { temporary_join: true }),
    seen_at: seenAt,

    name: chat.title,
    task: chat.title,
    user_id: null,
    project_id: sharedProject ?? null,
    working_dir: shared ? null : chat.cwd,
    mode: 'aico-chat',
    backend: 'aico-agent',
    display_order: 0,
    is_alive: !ended,
    created_at: new Date(chat.startedAt).toISOString(),
    last_accessed_at: new Date(chat.updatedAt).toISOString(),
    agent_state: chat.state === 'working' ? 'running' : 'stopped',
    activity: chat.state === 'working' ? 'working' : 'idle',
    activity_at: chat.updatedAt,
    activity_previous: 'idle',
    source: 'aico-chat',
    origin: 'aico',
    can_rename: !shared,
    can_respawn: false,
    can_end: !ended && !shared,
    is_external: false,
    asks: questions.map((ask) => ({
      id: ask.id,
      question: ask.question,
      blocking: true,
      created_at: ask.createdAt,
    })),
    chat: {
      ...chat,
      ...(shared && { cwd: '', startedBy: null, testing: false }),
      state: questions.length ? 'needs-you' : chat.state,
    },
  }
}
export function registerChatRoutes(
  router: Router,
  chats: ChatSessions,
  asks: Asks,
  tether: TetherClient,
  captures?: CaptureDeps,
  onActivity?: (event: { cwd: string; userEmail: string | null; sessionId: string }) => void,
  control?: SessionControl,
) {
  let streams = 0
  const handle = async <T>(work: () => T | Promise<T>): Promise<T> => {
    try {
      return await work()
    } catch (error) {
      if (error instanceof ChatError) throw new HttpError(error.status, error.message)
      throw error
    }
  }
  const participant = async (ctx: RequestContext) => {
    if (!ctx.user?.multiUser || ctx.user.role === 'owner') return null
    const id = ctx.params.id
    const allowed = await chatAccess(control, tether, ctx.user, id)
    if (!allowed) throw new HttpError(403, 'This chat is not shared with you.')
    return allowed
  }
  const withQuestions = (chat: ReturnType<ChatSessions['get']>, user?: RequestContext['user']) => {
    const { id } = chat
    const snapshot = asks.snapshot(user)
    const questions = chatQuestions(snapshot.asks, id)
    return {
      ...chat,
      state: questions.length && chat.state !== 'ended' ? 'needs-you' : chat.state,
      questions,
      questionsStatus: snapshot.state,
    }
  }
  const recordSend = (
    ctx: RequestContext,
    chat: ReturnType<ChatSessions['summary']>,
    submitted?: string,
  ) => {
    chatActivityHooks.get(chats)?.({
      cwd: chat.cwd,
      userEmail: ctx.user?.email ?? null,
      sessionId: chat.id,
      ...(submitted &&
      chat.startedBy === 'owner' &&
      !chat.testing &&
      ctx.user?.role !== 'collaborator'
        ? { submitted }
        : {}),
    })
  }
  const preferences = (body: Record<string, unknown>) => {
    const model = optionalString(body, 'model', { max: 200 })
    const effort = body.effort === null ? null : optionalString(body, 'effort', { max: 20 })
    if (effort && !['off', 'minimal', 'low', 'medium', 'high', 'xhigh', 'max'].includes(effort))
      throw new HttpError(422, 'Choose a supported effort.')
    return { model, effort }
  }
  const message = (body: Record<string, unknown>) => {
    const value = requiredString(body, 'message', { max: 100_000 }).trim()
    if (!value) throw new HttpError(422, 'Write a message first.')
    return value
  }
  const provenance = (body: Record<string, unknown>) => {
    if (body.testing !== undefined && typeof body.testing !== 'boolean')
      throw new HttpError(422, 'testing must be true or false.')
    return {
      startedBy: optionalString(body, 'startedBy', { max: 200 }),
      testing: body.testing as boolean | undefined,
    }
  }
  router.on('GET', '/api/chat/options', async (ctx) =>
    handle(async () => {
      const cwd = ctx.query.get('cwd') || ''
      return {
        defaultRole: HARNESS.chat.default_role,
        roles: cwd ? chats.choices(cwd) : [],
        projects: (await tether.projects()).map(({ id, name, root }) => ({ id, name, root })),
      }
    }),
  )
  router.on('POST', '/api/chat', async (ctx) =>
    handle(async () => {
      const body = objectBody(await ctx.body())
      const cwd = requiredString(body, 'cwd', { max: 4096 })
      const submitted = message(body)
      const started = await chats.start({
        role: requiredString(body, 'role', { max: 100 }),
        cwd,
        message: submitted,
        attachments: chatAttachmentIds(body.attachments, captures),
        ...preferences(body),
        ...provenance(body),
      })
      onActivity?.({ cwd, userEmail: ctx.user?.email ?? null, sessionId: started.id })
      recordSend(ctx, started, submitted)
      return started
    }),
  )
  router.on(
    'GET',
    '/api/chat/:id',
    (ctx) =>
      handle(async () => {
        const allowed = await participant(ctx)
        if (allowed) {
          const chat = chats.get(ctx.params.id)
          if (!allowed(chat)) throw new HttpError(403, 'This chat is not shared with you.')
          return sharedChatView(chat)
        }
        void asks.list().catch(() => {})
        return withQuestions(chats.get(ctx.params.id), ctx.user)
      }),
    { collaborator: true },
  )
  router.on('GET', '/api/chat/:id/images/:seq/:index', (ctx) =>
    handle(() => {
      const { id, seq, index } = ctx.params
      if (![seq, index].every((n) => /^\d+$/.test(n) && Number.isSafeInteger(Number(n))))
        throw new HttpError(400, 'Invalid chat image.')
      const bytes = chats.image(id, Number(seq), Number(index))
      const media = sniffMedia(bytes)
      if (media?.kind !== 'image') throw new HttpError(415, 'This image format is not supported.')
      ctx.res.writeHead(200, {
        'Content-Type': media.type,
        'Content-Length': bytes.length,
        'Cache-Control': 'no-store',
        'Content-Security-Policy': API_CSP,
        'X-Content-Type-Options': 'nosniff',
        'Cross-Origin-Resource-Policy': 'same-origin',
      })
      ctx.res.end(bytes)
      return RAW
    }),
  )
  router.on(
    'POST',
    '/api/chat/:id/send',
    async (ctx) =>
      handle(async () => {
        const body = objectBody(await ctx.body())
        const allowed = await participant(ctx)
        if (allowed) {
          if (Object.keys(body).some((key) => key !== 'message'))
            throw new HttpError(403, 'You can send text only in a shared chat.')
          if (!allowed(chats.summary(ctx.params.id)))
            throw new HttpError(403, 'This chat is not shared with you.')
        }
        const { model, effort } = preferences(body)
        const submitted = message(body)
        const sent = chats.send(
          ctx.params.id,
          submitted,
          model,
          effort,
          chatAttachmentIds(body.attachments, captures),
          !allowed,
        )
        onActivity?.({
          cwd: sent.cwd,
          userEmail: ctx.user?.email ?? null,
          sessionId: ctx.params.id,
        })
        recordSend(ctx, sent, allowed ? undefined : submitted)
        return allowed ? sharedChatView(sent) : withQuestions(sent)
      }),
    { collaborator: true },
  )
  router.on('POST', '/api/chat/:id/stop', (ctx) => handle(() => chats.stop(ctx.params.id)))
  router.on('POST', '/api/chat/:id/resume', async (ctx) =>
    handle(async () => {
      const prefs = preferences(objectBody(await ctx.body()))
      return chats.resume(ctx.params.id, prefs.model, prefs.effort)
    }),
  )
  router.on('POST', '/api/chat/:id/branch', async (ctx) =>
    handle(async () => {
      const body = objectBody(await ctx.body())
      if (!Number.isSafeInteger(body.turn) || Number(body.turn) < 1)
        throw new HttpError(422, 'Choose a reply to branch from.')
      const from = chats.get(ctx.params.id)
      const submitted = message(body)
      const branch = await chats.start({
        role: from.role,
        cwd: from.cwd,
        message: submitted,
        ...preferences(body),
        ...provenance(body),
        branch: { id: from.id, turn: Number(body.turn) },
      })
      recordSend(ctx, branch, submitted)
      return branch
    }),
  )
  router.on('PUT', '/api/chat/:id/draft', async (ctx) =>
    handle(async () => {
      const body = objectBody(await ctx.body())
      chats.draft(
        ctx.params.id,
        requiredString(body, 'draft', { max: 100_000 }),
        body.attachments === undefined ? undefined : chatAttachmentIds(body.attachments, captures),
      )
      return { saved: true }
    }),
  )
  router.on('POST', '/api/chat/:id/answer', async (ctx) =>
    handle(async () => {
      const body = objectBody(await ctx.body())
      const question = withQuestions(chats.get(ctx.params.id), ctx.user).questions.find(
        (ask) => ask.id === body.ask,
      )
      if (!question) throw new HttpError(409, 'That question is no longer waiting for an answer.')
      let full: string
      let reply: { option: number } | { text: string; note?: string }
      if (typeof body.option === 'number' && Number.isSafeInteger(body.option)) {
        const selected = question.options[body.option]
        if (!selected) throw new HttpError(422, 'Pick one of the choices.')
        full = selected
        reply = { option: body.option }
      } else {
        full = message(body)
        const summary = full.replace(/\s+/g, ' ').slice(0, 100)
        reply = { text: summary, ...(full !== summary && { note: full.slice(0, 1000) }) }
      }
      const attachments = chatAttachmentIds(body.attachments, captures)
      // A question that wants files takes the captures as its answer's files too.
      await asks.answer(
        question.id,
        {
          ...reply,
          ...(question.wantsFiles && attachments.length && { files: attachments }),
        },
        ctx.user,
      )
      chats.answer(
        ctx.params.id,
        question.id,
        question.question,
        full,
        attachments,
        typeof body.option !== 'number',
      )
      await asks.act(question.id, 'done', undefined, ctx.user)
      chats.changed(ctx.params.id)
      return withQuestions(chats.get(ctx.params.id), ctx.user)
    }),
  )
  router.on(
    'GET',
    '/api/chat/:id/stream',
    (ctx) =>
      handle(async () => {
        const allowed = await participant(ctx)
        if (streams >= MAX_CHAT_STREAMS) throw new HttpError(429, 'Too many chat streams are open.')
        if (!allowed) {
          chats.summary(ctx.params.id)
          void asks.list().catch(() => {})
        } else if (!allowed(chats.summary(ctx.params.id))) {
          throw new HttpError(403, 'This chat is not shared with you.')
        }
        const { res } = ctx
        res.writeHead(200, {
          'Content-Type': 'text/event-stream; charset=utf-8',
          'Cache-Control': 'no-store, no-transform',
          'Content-Security-Policy': API_CSP,
          'X-Accel-Buffering': 'no',
        })
        res.write(': open\n\n')
        streams++
        const revoke = () => {
          if (!res.destroyed && !res.writableEnded) res.end('event: revoked\ndata: {}\n\n')
        }
        const unsubscribeGrant =
          allowed &&
          control?.onChange((email, id) => {
            if (id === ctx.params.id && email === ctx.user?.email?.toLowerCase()) revoke()
          })
        const send = () => {
          if (res.destroyed || res.writableEnded) return
          try {
            const chat = chats.get(ctx.params.id)
            if (allowed && !allowed(chat)) return revoke()
            const data = allowed ? sharedChatView(chat) : withQuestions(chat, ctx.user)
            res.write(`data: ${JSON.stringify(data)}\n\n`)
          } catch {
            if (!res.destroyed) res.end()
          }
        }
        const unsubscribe = chats.subscribe(ctx.params.id, send)
        const heartbeat = setInterval(() => {
          if (!res.destroyed && !res.writableEnded) res.write(': keep-alive\n\n')
        }, 15_000)
        res.once('close', () => {
          streams--
          clearInterval(heartbeat)
          unsubscribe()
          unsubscribeGrant?.()
        })
        send()
        return RAW
      }),
    { collaborator: true },
  )
}
