// Recent sessions for the web app: Tether reads each tool's transcripts and
// keeps the totals (docs/api-v1.md "Session history"); this route passes its
// answer on.

import type { ChatSessions } from '@aico/agent'
import {
  CONVERSATION_LIMIT,
  type ConversationMessage,
  conversationMatcher,
  conversationMessage,
  MESSAGE_PAGE_SIZE,
  MessageCache,
  messageBytes,
  searchMessages,
} from '@aico/shared/conversation-search'
import { maskKnownSecrets } from '@aico/shared/secrets'
import type {
  HistoryEvent,
  HistoryEventPage,
  HistorySearchPage,
  HistorySearchResult,
  TetherClient,
} from '@aico/tether-client'
import { eventImages, historyImages } from './history-images'
import type { Router } from './http'
import { tetherCall } from './lifecycle'
import { SHELL_MODE } from './sessions'
import { isTestRun } from './test-runs'
import { HttpError } from './tether'

export type LiveActivity = 'working' | 'idle' | 'blocked' | 'unknown'

/** One running session and where its newest conversation last wrote. */
export interface LiveSession {
  session: string
  /** The newest conversation Tether tied to the session, or null. */
  conversation: string | null
  activity: LiveActivity
  /** The agent's last transcript write (ms): Tether gives no other output time. null: unknown. */
  lastWriteAt: number | null
  /** An open blocking ask from this session. */
  asking: boolean
}

const ACTIVITIES: readonly string[] = ['working', 'idle', 'blocked', 'unknown']

/** Agent sessions running on this computer, with their newest conversation's last write.
 * Same set the web session list shows (Tether's live sessions), minus shells, other
 * computers' sessions and Aico chats. A conversation that cannot be read has a null write time. */
export async function liveSessions(
  tether: Pick<TetherClient, 'listSessions' | 'history'>,
): Promise<LiveSession[]> {
  const descriptors = await tether.listSessions()
  const here = descriptors.filter(
    (d) =>
      typeof d.id === 'string' &&
      !d.host &&
      d.tool !== 'aico-agent' &&
      !(d.tool === SHELL_MODE || !d.tool),
  )
  return Promise.all(
    here.map(async (d): Promise<LiveSession> => {
      const newest = await tether
        .history({ session: d.id, limit: 1 })
        .then((page) => page.items[0] ?? null)
        .catch(() => null)
      return {
        session: d.id,
        conversation: newest?.id ?? null,
        activity: ACTIVITIES.includes(d.state ?? '') ? (d.state as LiveActivity) : 'unknown',
        lastWriteAt: newest && typeof newest.endedAt === 'number' ? newest.endedAt : null,
        asking: (d.asks ?? []).some((ask) => ask.blocking === true),
      }
    }),
  )
}

/** How long the live answer is reused. */
const LIVE_CACHE_MS = 10_000

/** Recent sessions of Claude Code, Codex and Pi, from Tether's session history. */
export function registerHistoryRoutes(
  router: Router,
  tether: TetherClient,
  chats?: ChatSessions,
  now: () => number = Date.now,
) {
  const chatIndex = new MessageCache<{
    messages: ConversationMessage[]
    testing: boolean
    bytes: number
    dispose: () => void
  }>(16 << 20)
  let live: { at: number; answer: Promise<{ items: Omit<LiveSession, 'asking'>[] }> } | null = null
  const number = (value: string | null) => {
    if (value === null) return undefined
    if (!/^\d+$/.test(value) || !Number.isSafeInteger(Number(value)))
      throw new HttpError(400, 'Invalid request')
    return Number(value)
  }
  router.on('GET', '/api/history', async (ctx) => {
    const page = await tetherCall(() =>
      tether.history({
        limit: number(ctx.query.get('limit')),
        tool: ctx.query.get('tool') ?? undefined,
        project: ctx.query.get('project') ?? undefined,
        // The conversations one Tether session owned: its context fill, live.
        session: ctx.query.get('session') ?? undefined,
      }),
    )
    // `test`: a smoke or scratch run, so Recent can leave it out.
    return {
      ...page,
      items: page.items.map((item) => ({ ...item, test: isTestRun(item) })),
    }
  })
  // Only the owner can open history. Use a distinct route so an older server can never
  // silently turn a pane search into a global one by ignoring its session parameter.
  router.on('GET', '/api/history/search/messages', async (ctx) => {
    const query = (ctx.query.get('q') ?? '').trim().replace(/\s+/g, ' ')
    if (query.length < 2 || query.length > 200)
      throw new HttpError(400, 'Search for 2 to 200 characters')
    const session = ctx.query.get('session') ?? undefined
    if (session !== undefined && !/^[0-9a-f]{8}$/.test(session))
      throw new HttpError(400, 'Invalid session')
    const tool = ctx.query.get('tool') ?? undefined
    const project = ctx.query.get('project') ?? undefined
    const limit = Math.max(1, Math.min(number(ctx.query.get('limit')) ?? CONVERSATION_LIMIT, 200))
    const hits = session ? MESSAGE_PAGE_SIZE : 3
    const gone = new AbortController()
    ctx.res.once('close', () => gone.abort())
    const cursor = ctx.query.get('cursor') ?? undefined
    const skip = session ? (number(ctx.query.get('skip')) ?? 0) : undefined
    const options = {
      messages: true,
      tool,
      project,
      session,
      limit,
      hits,
      signal: gone.signal,
      cursor,
      skip,
    }
    const start = now()
    const page = await tetherCall(() => tether.historySearch(query, options))
    const items = page.items.filter((item) => session || !isTestRun(item.session))
    const covers = new Set(page.covers)
    const searched = { ...page.searched }
    // Only retained history rows are eligible. The chat owner supplies the bodies,
    // using exactly the event ordering (including non-text blocks) of the jump route.
    const testing = new Set<string>()
    if (
      !cursor &&
      chats &&
      (!tool || tool === 'aico-agent') &&
      (!session || tool === 'aico-agent')
    ) {
      covers.add('aico-agent')
      const match = conversationMatcher(query)
      const eligible = page.chats ?? []
      if (!session && !project) {
        const kept = new Set(eligible.map((row) => row.id))
        chatIndex.prune((key) => kept.has(key))
      }
      let slice = performance.now()
      for (const row of eligible) {
        if (performance.now() - slice > 12) {
          await new Promise<void>((resolve) => setImmediate(resolve))
          slice = performance.now()
        }
        if (gone.signal.aborted) break
        if (!session && isTestRun(row)) continue
        const id = row.id.slice('aico-agent:'.length)
        if ((session && session !== id) || !chats.has(id)) continue
        let cached = chatIndex.get(row.id)
        if (!cached) {
          const chat = chats.get(id)
          if (!session && chat.testing) continue
          const messages = chatEventList(chat.messages).flatMap(
            ({ offset, at, role, kind, text }) =>
              kind === 'text' && (role === 'user' || role === 'assistant')
                ? [conversationMessage({ offset, at, role, kind, text })]
                : [],
          )
          const bytes = messages.reduce((sum, msg) => sum + messageBytes(msg), 256)
          const dispose = chats.subscribe(id, () => chatIndex.remove(row.id))
          cached = { messages, testing: chat.testing, dispose, bytes }
          chatIndex.put(row.id, cached)
        }
        if (!session && cached.testing) continue
        searched.sessions++
        if (row.startedAt !== null)
          searched.since = Math.min(searched.since ?? Infinity, row.startedAt)
        const found = searchMessages(cached.messages, match, hits, skip)
        if (cached.testing) testing.add(row.id)
        if (found.matches) items.push({ session: row, ...found })
      }
    }
    const exact = (item: HistorySearchResult) =>
      Number(item.hits[0]?.match?.toLowerCase() === query.toLowerCase())
    if (!session)
      items.sort(
        (a, b) =>
          exact(b) - exact(a) ||
          (b.session.endedAt ?? b.session.startedAt ?? 0) -
            (a.session.endedAt ?? a.session.startedAt ?? 0),
      )
    const stop = page.stop ?? (!session && items.length > limit ? 'limit' : null)
    searched.ms = now() - start
    return {
      query,
      ...(page.next && { next: page.next }),
      searched,
      covers: [...covers],
      stop,
      more: !!stop,
      items: (session ? items : items.slice(0, limit)).map((item) => ({
        ...item,
        session: { ...item.session, test: testing.has(item.session.id) || isTestRun(item.session) },
      })),
    }
  })
  // Before '/api/history/:id', which would take "search" for an id.
  router.on('GET', '/api/history/search', async (ctx) => {
    const text = (ctx.query.get('q') ?? '').trim()
    if (text.length < 2 || text.length > 200)
      throw new HttpError(400, 'Search for 2 to 200 characters')
    // The browser dropped the request (a newer search replaced it): Tether stops reading.
    const gone = new AbortController()
    ctx.res.once('close', () => gone.abort())
    const page = await tetherCall(() =>
      tether.historySearch(text, {
        limit: number(ctx.query.get('limit')),
        tool: ctx.query.get('tool') ?? undefined,
        project: ctx.query.get('project') ?? undefined,
        signal: gone.signal,
      }),
    )
    // `test`: a smoke or scratch run, so the page can leave it out like Recent does.
    return {
      ...page,
      items: page.items.map((item) => ({
        ...item,
        session: { ...item.session, test: isTestRun(item.session) },
      })),
    }
  })
  // Before '/api/history/:id', which would take "live" for an id.
  router.on('GET', '/api/history/live', async () => {
    if (!live || now() - live.at >= LIVE_CACHE_MS) {
      const answer = tetherCall(() => liveSessions(tether)).then((items) => ({
        items: items.map(({ asking: _asking, ...item }) => item),
      }))
      const entry = { at: now(), answer }
      live = entry
      // A failed read is not kept: the next ask tries again.
      answer.catch(() => {
        if (live === entry) live = null
      })
    }
    return live.answer
  })
  router.on('GET', '/api/history/:id', (ctx) =>
    tetherCall(() => tether.historySession(ctx.params.id)),
  )
  router.on('GET', '/api/history/:id/images', async (ctx) => {
    const id = ctx.params.id
    const chat = id.startsWith('aico-agent:') ? id.slice('aico-agent:'.length) : null
    if (chat && chats?.has(chat)) {
      const items = chatEventList(chats.get(chat).messages, chat).flatMap(eventImages)
      return { items: [...new Set(items)] }
    }
    const items = await historyImages(
      (before) => tetherCall(() => tether.historyEvents(id, { before, limit: 500 })),
      () => ctx.res.destroyed,
    )
    return { items }
  })
  router.on('GET', '/api/history/:id/events', (ctx) => {
    const options = {
      limit: number(ctx.query.get('limit')),
      before: number(ctx.query.get('before')),
      from: number(ctx.query.get('from')),
      ...(ctx.query.get('full') === '1' && { full: 1 as const }),
    }
    const id = ctx.params.id.startsWith('aico-agent:')
      ? ctx.params.id.slice('aico-agent:'.length)
      : null
    if (id && chats?.has(id)) {
      return chatEvents(chats.get(id).messages, options)
    }
    return tetherCall(() => tether.historyEvents(ctx.params.id, options))
  })
}

/** The chat owner retains message bodies; Tether's pushed history has totals only.
 * Project those retained messages into the existing read-only history contract. */
export function chatEvents(
  messages: ReturnType<ChatSessions['get']>['messages'],
  options: { limit?: number; before?: number; from?: number },
): HistoryEventPage {
  const all = chatEventList(messages)
  return chatEventPage(all, options)
}

function chatEventList(messages: ReturnType<ChatSessions['get']>['messages'], chat?: string) {
  const all: (HistoryEvent & { attachment?: { chat: string; seq: number; index: number } })[] = []
  for (const message of messages) {
    const role =
      message.role === 'user' || message.role === 'assistant'
        ? message.role
        : message.role === 'toolResult'
          ? 'tool'
          : 'system'
    const blocks: unknown[] =
      typeof message.content === 'string'
        ? [{ type: 'text', text: message.content }]
        : Array.isArray(message.content)
          ? message.content
          : []
    for (const [index, value] of blocks.entries()) {
      if (!value || typeof value !== 'object') continue
      const block = value as Record<string, unknown>
      let kind: HistoryEvent['kind'] = role === 'tool' ? 'tool_result' : 'text'
      let text: string
      if (block.type === 'text' && typeof block.text === 'string') text = block.text
      else if (block.type === 'thinking' && typeof block.thinking === 'string') {
        kind = 'thinking'
        text = block.thinking
      } else if (block.type === 'toolCall' && typeof block.name === 'string') {
        kind = 'tool_call'
        text = JSON.stringify(block.arguments ?? {})
      } else if (block.type === 'image') {
        kind = 'note'
        text = 'Image attachment'
      } else continue
      all.push({
        offset: all.length,
        ...(chat && block.type === 'image'
          ? { attachment: { chat, seq: message.seq, index } }
          : {}),
        at: Date.parse(message.at),
        role,
        kind,
        text: maskKnownSecrets(text),
        ...(typeof block.name === 'string' ? { tool: block.name } : {}),
        ...(message.model ? { model: message.model } : {}),
      })
    }
  }
  return all
}

function chatEventPage(
  all: HistoryEvent[],
  options: { limit?: number; before?: number; from?: number },
): HistoryEventPage {
  const limit = Math.max(1, Math.min(options.limit ?? 100, 1000))
  const end = Math.min(options.before ?? all.length, all.length)
  const start =
    options.from !== undefined ? Math.min(options.from, all.length) : Math.max(0, end - limit)
  const stop = options.from !== undefined ? Math.min(start + limit, all.length) : end
  return {
    items: all.slice(start, stop),
    older: start > 0 ? start : null,
    newer: stop < all.length ? stop : null,
    size: all.length,
  }
}
