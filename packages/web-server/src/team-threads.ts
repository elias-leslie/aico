import { createHash } from 'node:crypto'
import type { PlanItem } from '@aico/shared/project-plan'
import { driveLink, driveText, hasPrivateDriveLink } from '@aico/shared/team-drive-links'
import type {
  TeamRequest,
  TeamThread,
  ThreadAction,
  ThreadOutcome,
  ThreadPlan,
  ThreadPost,
  ThreadReference,
  ThreadReferenceInput,
  ThreadSnapshot,
} from '@aico/shared/team-threads'
import { threadSubject } from '@aico/shared/team-threads'
import type { WebStore } from './db'
import { objectBody, optionalString, requiredString } from './http'
import { type Change, decodeChange, plainText, recordData, recordId } from './project-record-format'
import { agentReplyText } from './team-agents'
import type { TeamFile } from './team-files'
import { HttpError } from './tether'

// Each transition or revision is a signed, parentless comment. Existing v1
// peers can sync it without rewriting the opening post or linked Plan item.
export function isThreadRecord(change: Change) {
  return change.kind === 'comment' && change.data?.source === 'team-thread'
}

type ThreadRoom = {
  id: string
  scope: string
  me: string
  names: Map<string, string>
  roomId: string
  canSend: boolean
}
type Action = ThreadAction['action']
type Mode = NonNullable<ThreadAction['mode']>
type Event = {
  action: Action
  seq: number
  intent: string
  threadId?: string
  title?: string
  text?: string
  post?: string
  mode?: Mode
  planId?: string
  requested?: string[]
  outcome?: ThreadOutcome
  answerId?: string
  summary?: string
  references?: ThreadReferenceInput[]
  planVersion?: string
  base?: string
  filePosts?: string[]
  removed?: string[]
}
type Entry = Event & Pick<Change, 'id' | 'author' | 'device' | 'at'> & { version: string }
type Message = ThreadPost & {
  retracted?: boolean
  agentRequest?: boolean
  remoteIds?: string[]
  attachments: TeamFile[]
  remoteFiles?: { count: number; urls: string[] }
}
interface Context {
  store: Pick<WebStore, 'teamThreadEvents' | 'teamFilePost'>
  team: ThreadRoom
  personal: boolean
  respondents: Set<string>
  plans: PlanItem[]
  canAskAgent: boolean
  message(id: string): Message | undefined
  origin(device: string): { local: boolean; url?: string }
}
const actions: Action[] = [
  'start',
  'edit',
  'reply',
  'request',
  'answer',
  'settle',
  'reopen',
  'link',
  'reference',
  'ask-agent',
]
const outcomes: ThreadOutcome[] = ['answered', 'noted', 'dismissed', 'planned']
const modes: Mode[] = ['review', 'work', 'plan']
const version = /^[0-9a-f]{64}$/
const bad = (message = 'Check the thread action and try again.') => new HttpError(422, message)
const stale = () =>
  new HttpError(409, 'This discussion or Plan item changed. Review it and try again.')
const hash = (data: unknown) => createHash('sha256').update(JSON.stringify(data)).digest('hex')
function choice<T extends string>(options: T[], value: unknown): T {
  const selected = options.find((o) => o === value)
  if (!selected) throw bad()
  return selected
}

function reference(raw: unknown): ThreadReferenceInput {
  const r = objectBody(raw)
  if (r.kind === 'file') return { kind: 'file', id: requiredString(r, 'id', { pattern: recordId }) }
  const title = optionalString(r, 'title', { max: 240 })?.trim()
  if (r.kind === 'link') {
    const input = requiredString(r, 'url', { max: 2048 }).trim()
    const url = driveLink(input)?.wire ?? input
    if (!URL.canParse(url) || !url.startsWith('https://') || /[\s"'<>]/u.test(url))
      throw bad('Use an HTTPS link.')
    plainText(url)
    return { kind: 'link', url, title }
  }
  if (r.kind !== 'design' || !title) throw bad('Choose a design from this project.')
  const updatedAt = requiredString(r, 'updatedAt', { max: 40 })
  if (!Number.isFinite(Date.parse(updatedAt))) throw bad()
  return {
    kind: 'design',
    id: requiredString(r, 'id', { pattern: /^[a-f0-9]{12}$/ }),
    title,
    updatedAt,
    // Resolve the design ID against the viewer's project catalog. Machine
    // names and private view URLs stay off the shared Git channel.
  }
}

function fields(input: Record<string, unknown>) {
  const action = choice(actions, input.action)
  const threadId = optionalString(input, 'threadId', { pattern: version })
  if (action === 'edit') {
    if (!threadId) throw bad()
    const title = optionalString(input, 'title', { max: 240 })?.trim()
    const text = optionalString(input, 'text', { max: 4000 })?.trim()
    if (title && /[\r\n]/.test(title)) throw bad('Keep the title on one line.')
    if (text === '') throw bad('Write a message.')
    if (title === undefined && text === undefined) throw bad('Change the title or message.')
    for (const value of [title, text]) {
      if (!value) continue
      if (agentReplyText(value).agent || value.startsWith('[#'))
        throw bad('Enter the thread text without an agent or topic header.')
      plainText(value)
      if (hasPrivateDriveLink(value))
        throw bad('Use a shareable Drive link without a resource key.')
    }
    return { action, threadId, title, text }
  }
  const planId = optionalString(input, 'planId', { pattern: recordId })
  const answerId = optionalString(input, 'answerId', { pattern: version })
  const summary = optionalString(input, 'summary', { max: 500 })?.trim() || undefined
  const outcome = action === 'settle' ? choice(outcomes, input.outcome) : undefined
  const mode = action === 'ask-agent' ? choice(modes, input.mode ?? 'review') : undefined
  let requested: string[] | undefined
  if (input.requested !== undefined) {
    if (
      !['request', 'start'].includes(action) ||
      !Array.isArray(input.requested) ||
      !input.requested.every((s) => typeof s === 'string' && /^[a-z0-9][a-z0-9_-]{0,62}$/.test(s))
    )
      throw bad()
    requested = [...new Set<string>(input.requested)]
  }
  let references: ThreadReferenceInput[] | undefined
  if (input.references !== undefined) {
    if (!Array.isArray(input.references) || input.references.length > 8)
      throw bad('Choose up to eight references.')
    references = input.references.map(reference)
  }
  return { action, threadId, planId, requested, outcome, answerId, summary, mode, references }
}

// Third-party hubs may have been upgraded independently. Only consume the
// fields we understand, and derive attribution from the signed envelope.
function events(store: Context['store'], scope: string, withdrawals?: Map<string, Set<string>>) {
  const rows: Entry[] = []
  for (const row of store.teamThreadEvents(scope)) {
    const change = decodeChange(row.document)
    if (change.parents.length || !isThreadRecord(change)) continue
    try {
      const data = objectBody(JSON.parse(String(change.data?.body)))
      if (data.action === 'retract') {
        const post = requiredString(data, 'post', { pattern: version })
        if (withdrawals) {
          const posts = withdrawals.get(change.author) ?? new Set<string>()
          posts.add(post)
          withdrawals.set(change.author, posts)
        }
        continue
      }
      const { seq } = data
      if (typeof seq !== 'number' || !Number.isSafeInteger(seq) || seq < 0) continue
      const { id, author, device, at } = change
      const ids = (value: unknown) =>
        Array.isArray(value)
          ? value.filter((s) => typeof s === 'string' && version.test(s))
          : undefined
      rows.push({
        filePosts: ids(data.filePosts),
        removed: ids(data.removed),
        ...fields(data),
        id,
        author,
        device,
        at,
        version: row.version,
        seq,
        intent: requiredString(data, 'intent', { pattern: version }),
        planVersion: optionalString(data, 'planVersion', { pattern: version }),
        base: optionalString(data, 'base', { pattern: version }),
        post: optionalString(data, 'post', { pattern: version }),
      })
    } catch {
      /* Unrecognized comments must not prevent access to the room. */
    }
  }
  return rows.sort((a, b) => a.seq - b.seq || a.version.localeCompare(b.version))
}

// A retraction is a signed comment, never a message or a discussion transition.
// Keep the original version in the replay so later settlements still validate.
export function teamPostRules(store: Context['store'], scope: string) {
  const withdrawn = new Map<string, Set<string>>()
  const protectedPosts = new Set<string>()
  for (const e of events(store, scope, withdrawn)) {
    if (e.threadId) protectedPosts.add(e.threadId)
    if (e.post && e.action !== 'reply') {
      // A request, answer or reference is protected at creation. A later
      // link on an offline peer must never bring a withdrawn message back.
      protectedPosts.add(e.post)
      withdrawn.get(e.author)?.delete(e.post)
    }
    if (e.answerId) protectedPosts.add(e.answerId)
  }
  return { withdrawn, protectedPosts }
}

function add(refs: ThreadReference[], ref: ThreadReference) {
  if (!refs.some((r) => r.id === ref.id)) refs.push(ref)
}
function post(source: Message, refs: ThreadReference[]): ThreadPost {
  const { attachments, remoteFiles, id, name, author, at, agent, agentRole } = source
  const text = driveText(source.text, 'href').replace(/^\[#([^\]\r\n]+)\]\r?\n/u, '')
  const p = {
    id,
    name,
    text,
    author,
    at,
    agent,
    agentRole,
    ...(source.canRetract && { canRetract: true }),
  }

  for (const file of attachments)
    add(refs, {
      id: file.id,
      fileId: file.id,
      kind: 'file',
      title: file.name,
      type: file.type,
      size: file.size,
      at,
      author,
      available: true,
    })
  if (remoteFiles)
    for (let i = 0; i < remoteFiles.count; i++) {
      const url = remoteFiles.urls[i]
      add(refs, {
        id: source.remoteIds?.[i] ?? hash([p.id, i]),
        fileId: source.remoteIds?.[i],
        kind: 'file',
        title: 'File on original hub',
        at,
        author,
        available: false,
        url,
      })
    }
  for (const match of p.text.matchAll(/https:\/\/[^\s<>"']+/g)) {
    const url = match[0].replace(/[.,;!)\]]+$/, '')
    if (URL.canParse(url))
      add(refs, {
        id: hash(url),
        kind: 'link',
        title: new URL(url).hostname,
        url,
        at,
        author,
        available: true,
      })
  }
  return p
}

function addRefs(ctx: Context, entry: Entry, refs: ThreadReference[]) {
  for (const id of entry.filePosts ?? []) {
    const source = ctx.message(id)
    if (!source) continue
    const files: ThreadReference[] = []
    post(source, files)
    for (const f of files)
      if (
        f.kind === 'file' &&
        entry.references?.some((r) => r.kind === 'file' && r.id === f.fileId)
      )
        add(refs, f)
  }
  const { at, author, device } = entry
  for (const ref of entry.references ?? []) {
    if (ref.kind === 'link') {
      const drive = driveLink(ref.url)
      const url = drive?.href ?? ref.url
      add(refs, {
        id: hash(url),
        kind: 'link',
        title: ref.title || drive?.kind || new URL(url).hostname,
        url,
        at,
        author,
        available: true,
      })
    }
    if (ref.kind === 'design') {
      const origin = ctx.origin(device)
      const query = new URLSearchParams({ project: ctx.team.id })
      const path = '/api/mockups/' + ref.id + '/view?' + query
      add(refs, {
        kind: 'design',
        id: hash([device, ref.id, ref.updatedAt]),
        designId: ref.id,
        title: ref.title,
        updatedAt: ref.updatedAt,
        at,
        author,
        available: origin.local,
        url: origin.local ? path : origin.url ? origin.url + path : undefined,
      })
    }
  }
}

export function threadState(ctx: Context, decisionThread?: string) {
  const { team, plans } = ctx
  const all = events(ctx.store, team.scope)
  // Include an authorized shared decision even when nobody asked for a reply.
  const mine = ctx.personal
    ? new Set(all.filter((e) => e.requested?.includes(team.me)).map((e) => e.threadId))
    : undefined
  if (decisionThread) mine?.add(decisionThread)
  const rows = mine ? all.filter((e) => e.threadId && mine.has(e.threadId)) : all
  const byId = new Map<string, TeamThread>()
  const linked = new Map<string, ThreadPlan>()
  const requests = new Map<string, Map<string, Entry>>()
  const messages = new Map<string, Message>()
  const read = (id: string) => {
    const found = messages.get(id) ?? ctx.message(id)
    if (found) messages.set(id, found)
    return found
  }
  for (const item of plans) {
    if (!item.conflict)
      linked.set(item.id, {
        id: item.id,
        version: item.version,
        title: item.title,
        target: item.target,
        done: item.done,
        lane: item.lane,
        references: [],
      })
  }
  // An attributed result may arrive after a human decision or at the
  // same sequence on another hub. It cannot change decision state.
  const result = (e: Entry) => e.action === 'reply' && e.post && read(e.post)?.agent
  // Only signed events can affect replay, including concurrent decisions.
  // A plain chat dispatch also has a local receipt, but other hubs don't.
  const addressed = new Set<string>()
  for (const e of all) if (e.action === 'ask-agent' && e.post) addressed.add(e.post)
  const editableBy = (id: string, author: string) => {
    const original = read(id)
    return (
      original?.author === author && !original.retracted && !original.agent && !addressed.has(id)
    )
  }
  const competing = new Set<string>()
  const seen = new Set<string>()
  for (const e of rows) {
    if (result(e)) continue
    if (
      e.action === 'edit' &&
      (!e.threadId || !e.base || !e.text || !editableBy(e.threadId, e.author))
    )
      continue
    const key = e.threadId + ':' + e.seq
    if (seen.has(key)) competing.add(key)
    seen.add(key)
  }
  for (const e of rows) {
    const p = e.planId ? linked.get(e.planId) : undefined
    const m = e.post ? read(e.post) : undefined
    if (e.action === 'reference' && !e.threadId) {
      if (p) {
        addRefs(ctx, e, p.references)
        if (m && m.author === e.author) post(m, p.references)
      }
      continue
    }
    if (!e.threadId) continue
    let t = byId.get(e.threadId)
    if (!t) {
      if (e.action !== 'start' && e.action !== 'ask-agent') continue
      const root = read(e.threadId)
      if (!root) continue
      const references: ThreadReference[] = []
      t = {
        id: e.threadId,
        version: '',
        root: post(root, references),
        updatedAt: e.at,
        replies: [],
        requested: [],
        references,
        planIds: [],
      }
      byId.set(t.id, t)
      requests.set(t.id, new Map())
    }
    if (e.action === 'edit') {
      // An independently signed edit can arrive from another hub. Derive the
      // author from the immutable opening post, never the person who linked it.
      if (t.settled || !e.base || !e.text || !editableBy(t.id, e.author)) continue
      t.revisions ??= []
      t.revisions.push({
        id: e.version,
        at: e.at,
        title: e.title ? driveText(e.title, 'href') : undefined,
        text: driveText(e.text, 'href'),
      })
      t.updatedAt = Math.max(t.updatedAt, e.at)
      t.version = hash([t.version, e.version])
      continue
    }
    const waiting = requests.get(t.id)!
    if (p && !t.planIds.includes(p.id)) t.planIds.push(p.id)
    const hidden = e.action === 'reply' && m?.retracted
    if (m && !hidden && m.author === e.author && m.id !== t.id) {
      const reply = post(m, t.references)
      if (e.action === 'reference' || e.action === 'start') {
        t.filePostIds ??= []
        t.filePostIds.push(m.id)
      } else if (!t.replies.some((x) => x.id === m.id)) {
        if (e.action === 'answer' && !reply.agent) {
          reply.answer = true
          const current = waiting.get(e.author)
          if (current && e.removed?.includes(hash([e.author, current.version])))
            waiting.delete(e.author)
        }
        t.replies.push(reply)
      }
    }
    if (!hidden) addRefs(ctx, e, t.references)
    if (e.requested) {
      for (const [member, event] of waiting)
        if (e.removed?.includes(hash([member, event.version])) && !e.requested.includes(member))
          waiting.delete(member)
      for (const member of e.requested) waiting.set(member, e)
    }
    if (
      e.action === 'settle' &&
      e.outcome &&
      e.base === t.version &&
      !competing.has(e.threadId + ':' + e.seq)
    ) {
      t.settled = {
        by: e.author,
        at: e.at,
        outcome: e.outcome,
        answerId: e.answerId,
        summary: e.summary,
      }
      waiting.clear()
      delete t.conflict
    } else if (e.action === 'settle' && e.outcome) {
      t.conflict = { by: e.author, at: e.at, outcome: e.outcome }
    } else if (e.action === 'reopen') {
      delete t.settled
      delete t.conflict
    }
    if (!result(e)) t.version = hash([t.version, e.version])
    t.updatedAt = Math.max(t.updatedAt, e.at)
    t.requested = [...waiting.keys()]
  }
  // Local dispatch receipts block new writes here. Thread revisions never
  // replace the signed chat message that was actually sent to an agent.
  for (const t of byId.values()) {
    if (team.canSend && !t.settled && editableBy(t.id, team.me) && !read(t.id)?.agentRequest)
      t.canEdit = true
  }
  for (const item of plans) {
    const thread = item.messageId && byId.get(item.messageId)
    if (thread && linked.has(item.id) && !thread.planIds.includes(item.id))
      thread.planIds.push(item.id)
  }
  // A Plan dispatch sees the same references as the expanded Plan row.
  for (const t of byId.values())
    for (const id of t.planIds) {
      const plan = linked.get(id)
      if (plan) for (const ref of t.references) add(plan.references, ref)
    }
  const snapshot: ThreadSnapshot = {
    project: team.id,
    roomId: team.roomId,
    me: team.me,
    canSend: team.canSend,
    canAskAgent: ctx.canAskAgent,
    members: [...team.names].map(([id, name]) => ({
      id,
      name,
      canRespond: ctx.respondents.has(id),
    })),
    threads: [...byId.values()].sort((a, b) => b.updatedAt - a.updatedAt),
    plans: [...linked.values()],
    untrusted: true,
  }
  return {
    snapshot,
    rows,
    byId,
    linked,
    requests,
    personal(name: string): TeamRequest[] {
      return snapshot.threads.flatMap((t) => {
        const e = requests.get(t.id)?.get(team.me)
        return e && !t.settled
          ? [
              {
                project: team.id,
                projectName: name,
                threadId: t.id,
                title: threadSubject(t),
                from:
                  t.root.agent && e.post === t.id
                    ? t.root.agent + ' · Agent for ' + t.root.name
                    : (team.names.get(e.author) ?? e.author),
                at: e.at,
              },
            ]
          : []
      })
    },
    context(message: string) {
      const event = rows.find((e) => e.action === 'ask-agent' && e.post === message)
      const thread = event?.threadId && byId.get(event.threadId)
      if (!thread || !event) return
      return {
        thread,
        roomId: team.roomId,
        mode: event.mode,
        source: {
          requester: event.author,
          planId: event.planId,
          planVersion: event.planVersion,
          threadVersion: event.base,
        },
        plans: snapshot.plans.filter((p) => thread.planIds.includes(p.id)),
        related: event.planId
          ? snapshot.threads.filter((t) => t.id !== thread.id && t.planIds.includes(event.planId!))
          : undefined,
      }
    },
  }
}

interface Writer {
  send(id: string, text: string, attachments: string[]): string
  save(id: string, body: string): void
}

export function writeThread(ctx: Context, body: Record<string, unknown>, writer: Writer) {
  const { team } = ctx
  const edit = fields(
    body.action === 'edit'
      ? {
          ...body,
          title: typeof body.title === 'string' ? driveText(body.title, 'wire') : body.title,
          text: typeof body.text === 'string' ? driveText(body.text, 'wire') : body.text,
        }
      : body,
  )
  const { action, planId, requested, answerId, outcome, references } = edit
  const id = requiredString(body, 'id', { pattern: recordId })
  const messageId = optionalString(body, 'messageId', { pattern: version })
  const supplied =
    action === 'edit' ? undefined : optionalString(body, 'text', { max: 3600 })?.trim()
  const text = supplied ? driveText(supplied, 'wire') : undefined
  const at = optionalString(body, 'at', { pattern: version })
  const intent = hash([
    edit,
    text,
    messageId,
    body.target,
    at,
    body.session,
    body.version,
    body.planVersion,
  ])
  if (
    !team.canSend ||
    (body.session &&
      (['answer', 'ask-agent', 'edit', 'settle', 'reopen', 'request'].includes(action) ||
        requested?.some((m) => m !== team.me) ||
        (requested?.length && messageId)))
  )
    throw new HttpError(403, 'You cannot do this in Team.')
  if (team.roomId !== body.roomId) throw stale()
  const state = threadState(ctx)
  const prior = state.rows.find((e) => e.id === id)
  if (prior) {
    if (prior.author !== team.me || prior.intent !== intent) throw stale()
    return prior
  }
  const thread = edit.threadId ? state.byId.get(edit.threadId) : undefined
  if (
    at &&
    (!body.session || action !== 'reply' || !thread || state.context(at)?.thread.id !== thread.id)
  )
    throw new HttpError(403, 'Reply to the addressed discussion.')
  if (edit.threadId && (!thread || thread.version !== body.version)) throw stale()
  if (action === 'edit') {
    if (!thread?.canEdit) throw new HttpError(403, 'Only the author can edit an open discussion.')
    if (
      Object.keys(body).some(
        (key) => !['action', 'id', 'threadId', 'roomId', 'version', 'title', 'text'].includes(key),
      )
    )
      throw bad()
    const latest = thread.revisions?.at(-1)
    const previous = latest?.text ?? thread.root.text
    edit.title ??= latest?.title && driveText(latest.title, 'wire')
    edit.text ??= driveText(previous, 'wire')
    if (!edit.text) throw bad('Write a message.')
    if (
      driveText(edit.text, 'href') === previous &&
      (edit.title ? driveText(edit.title, 'href') : '') === (latest?.title ?? '')
    )
      throw bad('Change the title or message.')
  }
  if (planId && state.linked.get(planId)?.version !== (body.planVersion ?? '')) throw stale()
  if (requested?.some((m) => !team.names.has(m) || !ctx.respondents.has(m)))
    throw bad('Choose someone on this project.')
  if (action === 'start') {
    if (thread || !!messageId === !!text) throw bad()
    if (
      messageId &&
      (!ctx.message(messageId) ||
        ctx.message(messageId)?.retracted ||
        state.byId.has(messageId) ||
        state.snapshot.threads.some(
          (t) => t.filePostIds?.includes(messageId) || t.replies.some((r) => r.id === messageId),
        ))
    )
      throw stale()
  } else if (action === 'reference' || action === 'ask-agent') {
    if (!!thread === !!planId) throw bad()
  } else if (!thread) throw bad()
  if (action !== 'start' && messageId) throw bad()
  if (planId && !['link', 'start', 'reference', 'ask-agent', 'settle'].includes(action)) throw bad()
  if (
    references?.length &&
    !['start', 'reply', 'answer', 'ask-agent', 'reference'].includes(action)
  )
    throw bad()
  if (action !== 'settle' && (answerId || edit.summary)) throw bad()
  if (!at && (action === 'reopen') !== !!thread?.settled) throw stale()
  if (action === 'request' && !requested) throw bad()
  if (action === 'reference' && !references?.length) throw bad('Choose a reference.')
  if ((action === 'link' && !planId) || (outcome === 'planned' && !planId))
    throw bad('Choose a Plan item.')
  if (
    (outcome === 'answered' && !answerId) ||
    (answerId && !thread?.replies.some((r) => r.id === answerId))
  )
    throw bad('Choose a reply.')
  if (action === 'answer' && !thread?.requested.includes(team.me)) throw stale()
  if (['ask-agent', 'reply', 'answer'].includes(action) && !text) throw bad('Write a message.')
  if (text && !['start', 'reply', 'answer', 'ask-agent'].includes(action)) throw bad()
  const filePosts: string[] = []
  const files: string[] = []
  for (const ref of references ?? []) {
    if (ref.kind !== 'file') continue
    const existing = ctx.store.teamFilePost(team.scope, ref.id)
    if (existing) filePosts.push(existing)
    else files.push(ref.id)
  }
  const event: Event = {
    ...edit,
    intent,
    // A simultaneous answer must not be undone by editing a different recipient.
    requested:
      thread && action === 'request'
        ? requested?.filter((m) => !thread.requested.includes(m))
        : requested,
    threadId: edit.threadId ?? messageId,
    seq: thread
      ? state.rows.reduce(
          (n, row) => (row.threadId === thread.id ? Math.max(n, row.seq + 1) : n),
          0,
        )
      : 0,
    base: thread?.version,
    planVersion: planId ? state.linked.get(planId)?.version : undefined,
    removed:
      thread && (action === 'request' || action === 'answer')
        ? Array.from(state.requests.get(thread.id) ?? [])
            .filter(([member]) =>
              action === 'answer' ? member === team.me : !requested?.includes(member),
            )
            .map(([member, e]) => hash([member, e.version]))
        : undefined,
    filePosts: filePosts.length ? filePosts : undefined,
  }
  // Reject unsafe reference details before creating a visible Team message.
  recordData('comment', {
    title: 'Team discussion',
    source: 'team-thread',
    body: JSON.stringify(event),
  })
  if (text || files.length) {
    event.post = writer.send(id, text || 'Attached a reference', files)
    if (action === 'start' || action === 'ask-agent') event.threadId ??= event.post
  }
  writer.save(id, JSON.stringify(event))
  return event
}

// Agent delivery can complete after settlement. Keep the result attached,
// without reopening or completing any person's outstanding request.
export function attachAgentReply(
  ctx: Context,
  request: string,
  post: string,
  id: string,
  save: Writer['save'],
) {
  const state = threadState(ctx)
  const thread = state.context(request)?.thread
  if (!thread || state.rows.some((row) => row.id === id && row.post === post)) return
  const seq = state.rows.reduce(
    (n, row) => (row.threadId === thread.id ? Math.max(n, row.seq + 1) : n),
    0,
  )
  const event: Event = {
    action: 'reply',
    threadId: thread.id,
    post,
    seq,
    intent: hash([request, post]),
    base: thread.version,
  }
  save(id, JSON.stringify(event))
}
