// Pure global search across live sessions, recent sessions, projects, pages and note titles.
// No DOM/React dependencies so unit tests run directly in Vitest's node environment.

import { conversationMatcher } from '@aico/shared/conversation-search'
import {
  type HistorySearchPage,
  messageHref,
  sessionLabel,
  toolName,
} from '../history'

export type SearchGroupId =
  | 'messages'
  | 'sessions'
  | 'recent'
  | 'projects'
  | 'pages'
  | 'notes'

export interface SearchLiveSession {
  id: string
  sessionId?: string | null
  name: string
  agentName?: string | null
  project?: string | null
  branch?: string | null
  firstPrompt?: string | null
  host?: string | null
  state?: 'need' | 'work' | 'quiet' | 'idle' | 'done'
}

export interface SearchRecentSession {
  id: string
  title: string
  project?: string | null
  branch?: string | null
  firstPrompt?: string | null
  tool?: string | null
  href: string
}

export interface SearchProject {
  id: string
  name: string
  branch?: string | null
  summary?: string | null
  href: string
}

export interface SearchPage {
  id: string
  label: string
  hint?: string
  href?: string
  action?: 'notes' | 'files'
  keywords?: readonly string[]
}

export interface SearchNote {
  id: string
  title: string
  project?: string | null
  labels?: readonly string[]
}

export type SearchHit =
  | {
      kind: 'message'
      id: string
      label: string
      detail: string
      mark: string
      href: string
    }
  | {
      kind: 'session'
      id: string
      label: string
      detail?: string
      state?: SearchLiveSession['state']
      session: SearchLiveSession
    }
  | {
      kind: 'recent'
      id: string
      label: string
      detail?: string
      href: string
    }
  | {
      kind: 'project'
      id: string
      label: string
      detail?: string
      href: string
    }
  | {
      kind: 'page'
      id: string
      label: string
      detail?: string
      href?: string
      action?: 'notes' | 'files'
    }
  | {
      kind: 'note'
      id: string
      label: string
      detail?: string
      note: SearchNote
    }

export interface SearchGroup {
  id: SearchGroupId
  title: string
  items: SearchHit[]
}

export interface GlobalSearchInput {
  query: string
  messages?: HistorySearchPage
  liveSessions: readonly SearchLiveSession[]
  recentSessions: readonly SearchRecentSession[]
  projects: readonly SearchProject[]
  pages: readonly SearchPage[]
  notes: readonly SearchNote[]
  /** Live conversation ids already shown as live sessions (skipped from recent). */
  liveConversationIds?: ReadonlySet<string>
  /** Max items per group. Defaults to 6 when querying, 4 when browsing empty query. */
  limitPerGroup?: number
}

function tokenize(query: string): string[] {
  return query
    .trim()
    .toLowerCase()
    .split(/\s+/)
    .filter((token) => token.length > 0)
}

/** Score a candidate against tokens: higher = better match, 0 = no match. */
function scoreCandidate(
  tokens: readonly string[],
  primary: string,
  secondary: ReadonlyArray<string | null | undefined>,
): number {
  if (tokens.length === 0) return 1
  const main = primary.toLowerCase()
  const extra = secondary
    .filter((part): part is string => Boolean(part))
    .join(' ')
    .toLowerCase()
  const all = extra ? `${main} ${extra}` : main
  let score = 0
  let close = false
  for (const token of tokens) {
    if (!all.includes(token)) {
      if (close || !conversationMatcher(token)(all).next().value) return 0
      close = true
      continue
    }
    if (main === token) score += 100
    else if (main.startsWith(token)) score += 60
    else if (main.includes(token)) score += 35
    else score += 15
  }
  return close ? 1 : score
}

function topMatches<T>(
  items: readonly T[],
  scoreOf: (item: T) => number,
  limit: number,
): T[] {
  const ranked: Array<{ item: T; score: number; index: number }> = []
  for (let index = 0; index < items.length; index++) {
    const item = items[index]
    const score = scoreOf(item)
    if (score > 0) ranked.push({ item, score, index })
  }
  ranked.sort((a, b) => b.score - a.score || a.index - b.index)
  return ranked.slice(0, limit).map((entry) => entry.item)
}

export function buildGlobalSearchResults(
  input: GlobalSearchInput,
): SearchGroup[] {
  const tokens = tokenize(input.query)
  const limit = input.limitPerGroup ?? (tokens.length > 0 ? 6 : 4)
  const liveIds = input.liveConversationIds ?? new Set<string>()

  const sessions: SearchHit[] = topMatches(
    input.liveSessions,
    (session) =>
      scoreCandidate(tokens, session.name, [
        session.agentName,
        session.project,
        session.branch,
        session.firstPrompt,
        session.host,
      ]),
    limit,
  ).map((session) => ({
    kind: 'session',
    id: `session:${session.id}`,
    label: session.name,
    detail: [session.agentName, session.project, session.branch, session.host]
      .filter(Boolean)
      .join(' · '),
    state: session.state,
    session,
  }))

  const recentPool = input.recentSessions.filter(
    (session) => !liveIds.has(session.id),
  )
  // On empty query, show recent sessions only when searching or when few live sessions exist.
  const recent: SearchHit[] =
    tokens.length > 0
      ? topMatches(
          recentPool,
          (session) =>
            scoreCandidate(tokens, session.title, [
              session.project,
              session.branch,
              session.firstPrompt,
              session.tool,
            ]),
          limit,
        ).map((session) => ({
          kind: 'recent',
          id: `recent:${session.id}`,
          label: session.title,
          detail: [session.project, session.branch, session.tool]
            .filter(Boolean)
            .join(' · '),
          href: session.href,
        }))
      : []

  const projects: SearchHit[] = topMatches(
    input.projects,
    (project) =>
      scoreCandidate(tokens, project.name, [
        project.id,
        project.branch,
        project.summary,
      ]),
    limit,
  ).map((project) => ({
    kind: 'project',
    id: `project:${project.id}`,
    label: project.name,
    detail: project.branch || undefined,
    href: project.href,
  }))

  const pages: SearchHit[] = topMatches(
    input.pages,
    (page) =>
      scoreCandidate(tokens, page.label, [page.hint, ...(page.keywords ?? [])]),
    tokens.length > 0 ? limit : 5,
  ).map((page) => ({
    kind: 'page',
    id: `page:${page.id}`,
    label: page.label,
    detail: page.hint,
    href: page.href,
    action: page.action,
  }))

  const notes: SearchHit[] =
    tokens.length > 0 || input.notes.length > 0
      ? topMatches(
          input.notes,
          (note) =>
            scoreCandidate(tokens, note.title || 'Untitled note', [
              note.project,
              ...(note.labels ?? []),
            ]),
          tokens.length > 0 ? limit : 3,
        ).map((note) => ({
          kind: 'note',
          id: `note:${note.id}`,
          label: note.title || 'Untitled note',
          detail: note.project || undefined,
          note,
        }))
      : []

  const messages: SearchHit[] = []
  for (const { session, hits } of input.messages?.items ?? []) {
    if (session.test) continue
    const live = input.liveSessions.find(
      (item) =>
        !item.host && session.sessionId && item.sessionId === session.sessionId,
    )
    const label = sessionLabel(session, live?.name)
    // Include the first close spelling even when newer messages repeat the literal typo.
    const shown = new Set<string>()
    for (const hit of hits) {
      const mark = hit.match ?? input.query
      if (shown.has(mark.toLowerCase())) continue
      shown.add(mark.toLowerCase())
      messages.push({
        kind: 'message',
        id: `message:${session.id}:${hit.offset}:${hit.part ?? 0}`,
        label: `${label} · ${toolName(session.tool)}`,
        detail: hit.snippet,
        mark,
        href: messageHref(session.id, hit, input.query),
      })
    }
  }
  const groups: SearchGroup[] = [
    { id: 'sessions', title: 'Sessions', items: sessions },
    { id: 'messages', title: 'Messages', items: messages },
    { id: 'recent', title: 'Recent sessions', items: recent },
    { id: 'projects', title: 'Projects', items: projects },
    { id: 'pages', title: 'Pages', items: pages },
    { id: 'notes', title: 'Notes', items: notes },
  ]
  return groups.filter((group) => group.items.length > 0)
}
