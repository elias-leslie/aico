import { driveLink } from './team-drive-links'

// Team discussions use the original signed message as their identity.
// References point to existing Team posts, files, links and Workbench designs.
export type ThreadReferenceInput =
  | { kind: 'link'; url: string; title?: string }
  | { kind: 'design'; id: string; title: string; updatedAt: string; host?: string }
  | { kind: 'file'; id: string }

export interface ThreadReference {
  id: string
  kind: 'link' | 'file' | 'design'
  title: string
  author: string
  at: number
  url?: string
  fileId?: string
  designId?: string
  updatedAt?: string
  host?: string
  available: boolean
  type?: string
  size?: number
}
export interface ThreadPost {
  id: string
  author: string
  name: string
  agent?: string
  agentRole?: string
  at: number
  text: string
  canRetract?: boolean
  answer?: boolean
}
export type ThreadOutcome = 'answered' | 'noted' | 'dismissed' | 'planned'
export interface TeamThread {
  id: string
  version: string
  root: ThreadPost
  /** The signed chat message stays intact, including when it was an agent request. */
  revisions?: { id: string; title?: string; text: string; at: number }[]
  canEdit?: boolean
  replies: ThreadPost[]
  requested: string[]
  planIds: string[]
  filePostIds?: string[]
  conflict?: { by: string; at: number; outcome: ThreadOutcome }
  references: ThreadReference[]
  updatedAt: number
  settled?: { by: string; at: number; outcome: ThreadOutcome; answerId?: string; summary?: string }
}

export function threadSubject(thread: TeamThread) {
  const latest = thread.revisions?.at(-1)
  return latest?.title || latest?.text || thread.root.text || 'Shared files'
}
export interface ThreadPlan {
  id: string
  version: string
  title: string
  target: string | null
  done: boolean
  lane: 'now' | 'next' | 'later'
  references: ThreadReference[]
}
export interface ThreadSnapshot {
  project: string
  roomId: string
  me: string
  canSend: boolean
  canAskAgent: boolean
  members: { id: string; name: string; canRespond?: boolean }[]
  threads: TeamThread[]
  plans: ThreadPlan[]
  threadId?: string
  untrusted: true
}
export interface TeamRequest {
  project: string
  projectName: string
  threadId: string
  title: string
  from: string
  at: number
  /** Read-only link to a shared decision. It is never a Team reply or an approval. */
  decision?: { kind: 'first-launch'; version: string; expiresAt: string }
}

/** Direct hub response only. Never attach a browser challenge to a Team record. */
export interface FirstLaunchView {
  candidate: {
    revision: string
    siteVersion: string
    directoryVersion: string
    emailStatus: string
    accessStatus: string
    limitations: string
    preview: string
    canonical: string
    www: string
    site: string
    directory: string
    scope: string
  }
  proof?: string
  decision?: { choice: 'approve' | 'hold'; by: string; at: string }
  delivery?: 'pending' | 'running' | 'verified' | 'restored' | 'attention'
}
export interface ThreadAction {
  action:
    | 'start'
    | 'edit'
    | 'reply'
    | 'request'
    | 'answer'
    | 'settle'
    | 'reopen'
    | 'link'
    | 'reference'
    | 'ask-agent'
  id: string
  roomId: string
  threadId?: string
  version?: string
  at?: string
  messageId?: string
  title?: string
  text?: string
  requested?: string[]
  planId?: string
  planVersion?: string
  outcome?: ThreadOutcome
  answerId?: string
  summary?: string
  references?: ThreadReferenceInput[]
  target?:
    | { kind: 'session'; id: string; generation: string; host?: string }
    | { kind: 'fresh'; host?: string; tool?: string }
  mode?: 'review' | 'work' | 'plan'
  session?: string
}

// Share search and priority between the compact Team list and ST. Keep settled
// answers searchable even when the UI collapses that section.
export function threadList(snapshot: ThreadSnapshot, search = '') {
  const query = search.toLocaleLowerCase().trim()
  const matches = snapshot.threads.filter((t) => {
    if (!query) return true
    return [
      t.revisions?.at(-1)?.title,
      t.revisions?.at(-1)?.text,
      t.settled?.summary,
      t.settled?.outcome,
      ...[t.root, ...t.replies].flatMap((p) => [p.text, p.name, p.agent]),
      ...t.references.map((r) => r.title),
      ...snapshot.plans.filter((p) => t.planIds.includes(p.id)).map((p) => p.title),
    ].some((text) => text?.toLocaleLowerCase().includes(query))
  })
  const priority = (t: TeamThread) => (t.settled ? 2 : t.requested.includes(snapshot.me) ? 0 : 1)
  return matches.sort((a, b) => priority(a) - priority(b) || b.updatedAt - a.updatedAt)
}

type Design = Omit<Extract<ThreadReferenceInput, { kind: 'design' }>, 'kind'>

// Parse first so ST can load the design catalog only when a design is referenced.
export function parseReferenceUrl(
  input: string,
  project: string,
): { kind: 'link'; url: string } | { kind: 'design'; id: string; host?: string } | undefined {
  const raw = input.trim()
  if (!raw.startsWith('https://') || /[\s"'<>\\]/.test(raw)) return
  const drive = driveLink(raw)
  if (drive) return { kind: 'link', url: drive.wire }
  if (!URL.canParse(raw)) return
  const url = new URL(raw)
  if (url.protocol !== 'https:' || url.username || url.password) return
  if (['drive.google.com', 'docs.google.com'].includes(url.hostname)) return
  const view = /^\/api\/mockups\/([a-f0-9]{12})\/view\/?$/.exec(url.pathname)
  const params = url.searchParams
  if (view || (url.pathname === '/workbench' && params.get('tab') === 'designs')) {
    if (params.get('project') !== project) return
    const id = view?.[1] ?? params.get('design')
    if (!id || !/^[a-f0-9]{12}$/.test(id)) return
    return { kind: 'design', id, host: params.get('host') ?? undefined }
  }
  if (url.search || (url.hash && !/^#L\d+(?:-L\d+)?$/.test(url.hash))) return
  return { kind: 'link', url: raw }
}

// Never sign a private view URL or fetch the pasted host. Only link an
// accessible revision from this project's catalog.
export function designReference(id: string, host: string | undefined, designs: readonly Design[]) {
  const matches = designs.filter((d) => d.id === id && (!host || d.host === host))
  if (matches.length !== 1) return
  const item = matches[0]
  return {
    kind: 'design' as const,
    id,
    host: item.host,
    title: item.title,
    updatedAt: item.updatedAt,
  }
}

export function normalizeReferenceUrl(
  input: string,
  project: string,
  designs: readonly Design[],
): ThreadReferenceInput | undefined {
  const ref = parseReferenceUrl(input, project)
  return ref?.kind === 'design' ? designReference(ref.id, ref.host, designs) : ref
}
