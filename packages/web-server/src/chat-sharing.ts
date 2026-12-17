// Native agent chats have no Tether terminal. Bind Join to the immutable chat
// run, and resolve its working directory against this hub's project roots.
import { realpathSync } from 'node:fs'
import { resolve, sep } from 'node:path'
import type { ChatSessions } from '@aico/agent'
import type { TetherClient } from '@aico/tether-client'
import type { SessionControl } from './session-control'
import type { RequestUser } from './users'

type Summary = ReturnType<ChatSessions['summary']>
export const chatGeneration = (chat: Summary) => `chat:${chat.startedAt}`

async function projectLookup(tether: TetherClient) {
  const projects = (await tether.projects())
    .filter((p) => p.root)
    .map((p) => ({
      id: p.id,
      root: resolve(p.root),
    }))
    .sort((a, b) => b.root.length - a.root.length)
  const cache = new Map<string, string | null>()
  return (cwd: string) => {
    if (!cache.has(cwd)) {
      let path: string
      try {
        path = realpathSync(cwd)
      } catch {
        return null
      }
      const matches = projects.filter(({ root }) => path === root || path.startsWith(root + sep))
      cache.set(cwd, matches[0]?.root === matches[1]?.root ? null : (matches[0]?.id ?? null))
    }
    return cache.get(cwd) ?? null
  }
}

export async function chatDescriptors(chats: ChatSessions, tether: TetherClient) {
  const open = chats.listOpen()
  if (!open.length) return []
  const project = await projectLookup(tether).catch(() => null)
  if (!project) return []
  return open.map((chat) => ({
    id: chat.id,
    generation: chatGeneration(chat),
    projectId: project(chat.cwd),
    name: chat.title,
    available: true,
    status: 'running',
  }))
}

// One project read per request, never per streaming token. Recheck the grant
// against the current chat state before every frame and immediately before send.
export async function chatAccess(
  control: SessionControl | undefined,
  tether: TetherClient,
  user: RequestUser | undefined,
  id?: string,
) {
  if (!user?.email || !control?.hasChatGrant(user.email, id)) return null
  const project = await projectLookup(tether).catch(() => null)
  if (!project) return null
  return (chat: Summary) => {
    const target = {
      id: chat.id,
      generation: chatGeneration(chat),
      project_id: project(chat.cwd),
      host: null,
      owner_email: null,
      is_alive: chat.state !== 'ended',
      status: 'running',
    }
    return control.allows(user, target) ? target : null
  }
}

// Give a participant the conversation, never unsent drafts, owner decisions,
// tool calls and results, provider errors, model routing or capture handles.
export function sharedChatView(chat: ReturnType<ChatSessions['get']>) {
  const { id, title, role, state, startedAt, updatedAt, model, partial } = chat
  const { tokens, toolCalls } = chat.totals
  return {
    id,
    title,
    role,
    state,
    startedAt,
    updatedAt,
    model,
    partial,
    temporary_join: true,
    cwd: '',
    firstModel: null,
    nextModel: null,
    last: '',
    questions: [],
    draft: '',
    draftAttachments: [],
    queued: [],
    note: null,
    effort: null,
    parent: null,
    branchTurn: null,
    handoffs: [],
    tools: [],
    chain: [],
    outcome: null,
    totals: { startedAt, tokens, toolCalls },
    messages: chat.messages.flatMap((m) => {
      if (m.role !== 'assistant' && m.role !== 'user') return []
      const content = Array.isArray(m.content)
        ? m.content.filter((b) => b?.type === 'text').map((b) => ({ type: 'text', text: b.text }))
        : typeof m.content === 'string'
          ? m.content
          : ''
      if (!content.length) return []
      const { seq, role, model, turn, at, stop_reason, input, output, cache_read, cache_write } = m
      return [
        {
          seq,
          role,
          model,
          turn,
          at,
          stop_reason,
          input,
          output,
          cache_read,
          cache_write,
          content,
          meta: {},
          outcome: null,
        },
      ]
    }),
  }
}
