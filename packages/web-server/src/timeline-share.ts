import { randomUUID } from 'node:crypto'
import type { AskPort } from '@aico/notify'
import { ASK_LIMITS } from '@aico/tether-client/asks'
import { delivery } from './billing-mail'
import type { WebStore } from './db'
import {
  objectBody,
  optionalString,
  type RequestContext,
  type Router,
  requiredString,
} from './http'
import { fingerprint } from './invoice-work'
import type { Mail } from './mail'
import { ownerDay } from './owner-billing'
import {
  applyTimelineChange,
  type Milestone,
  milestoneDate,
  milestoneTitle,
  projectMilestones,
} from './project-milestones'
import { HttpError } from './tether'
import { canAccessProject, type UserDirectory } from './users'

type DateItem = Pick<Milestone, 'id' | 'title' | 'target' | 'confirmed' | 'done'>
interface Copy {
  project: string
  milestones: DateItem[]
  asOf: string
}
interface Share {
  id: string
  recipient: string
  snapshot: Copy
  status: 'sent' | 'shared' | 'unconfirmed'
}
interface Feedback {
  id: string
  kind: 'add' | 'date' | 'note'
  from: string
  at: number
  original?: DateItem
  title?: string
  target?: string
  note?: string
  notice?: string
  resolved?: 'apply' | 'dismiss'
}

interface Deps {
  store: WebStore
  registry: {
    get(
      id: string,
    ): { name: string; archived?: boolean; retired_at?: number | null } | null | undefined
  }
  asks: AskPort
  users: () => UserDirectory
  publicHost: string | null
  mail: Mail
}

const marker = '[Timeline link]'
const conflict = () =>
  new HttpError(409, 'The timeline or sharing settings changed. Review the latest version.')
const denied = () => new HttpError(403, 'Use the invited account and the latest timeline link.')

function applicable(reply: Feedback, items: DateItem[]) {
  if (reply.kind === 'add')
    return !items.some((m) => m.title.toLowerCase() === reply.title?.toLowerCase())
  if (reply.kind !== 'date' || !reply.original) return false
  const item = items.find((m) => m.id === reply.original?.id)
  return (
    !!item &&
    !item.done &&
    item.title === reply.original.title &&
    item.target === reply.original.target &&
    item.confirmed === reply.original.confirmed
  )
}

function suggestion(input: Record<string, unknown>, share: Share): Feedback {
  const { kind } = input
  const note = optionalString(input, 'note', { max: 2000 })?.trim() || undefined
  const original = share.snapshot.milestones.find((m) => m.id === input.milestoneId)
  if (input.milestoneId != null && !original)
    throw new HttpError(422, 'Choose a milestone on this timeline.')
  const target = milestoneDate(input, 'target') ?? undefined
  if (kind === 'date') {
    if (!original || original.done || !target || (target === original.target && original.confirmed))
      throw new HttpError(422, 'Choose an open milestone and a different date.')
  } else if (kind === 'add') {
    if (original) throw new HttpError(422, 'Enter a new milestone.')
  } else if (kind !== 'note' || !note || target)
    throw new HttpError(422, 'Enter a note or suggest a change.')
  const title = kind === 'add' ? milestoneTitle(input) : original?.title
  // One reply per submission, including when the connection drops after a save.
  const id = fingerprint([share.id, kind, original?.id, title, target, note])
  return { id, kind, from: share.recipient, at: Date.now(), original, title, target, note }
}

export function registerTimelineShare(router: Router, deps: Deps) {
  const { store, registry, mail, publicHost, asks } = deps
  const ownerPath = '/api/projects/:id/milestones/share'
  const reviewPath = '/api/projects/:id/milestones/shared/:shareId'
  const owner = { ownerOnly: true }
  const reviewer = { collaborator: true }
  const sending = new Set<string>()
  const key = (id: string) => 'timeline-share:' + id
  const replies = (id: string) => 'timeline-feedback:' + id
  const shared = (id: string): Share | null => JSON.parse(store.ownerBilling(key(id)) ?? 'null')
  function project(id: string) {
    const p = registry.get(id)
    if (!p || p.archived || p.retired_at != null) throw new HttpError(404, 'Project unavailable.')
    return p
  }
  function snapshot(id: string, items = projectMilestones(store, id)): Copy {
    return {
      project: project(id).name,
      asOf: ownerDay(Date.now()),
      milestones: items.map(({ id, title, target, confirmed, done }) => ({
        id,
        title,
        target,
        confirmed,
        done,
      })),
    }
  }
  function recipientFor(id: string) {
    const email = delivery(store, id).approver
    if (!publicHost || !email) return null
    const auth = deps.users().resolve({ viaCloudflare: true, email })
    return auth.ok && auth.user.role === 'collaborator' && canAccessProject(auth.user, id)
      ? email
      : null
  }
  function state(id: string) {
    const items = projectMilestones(store, id)
    const copy = snapshot(id, items)
    const prior = shared(id)
    const sender = mail.sender()
    const recipient = recipientFor(id)
    const feedback = store
      .listOwnerBilling(replies(id))
      .map(({ data }): Feedback => JSON.parse(data))
      .filter((r) => !r.resolved)
      .sort((a, b) => a.at - b.at)
      .map(({ original, notice, ...reply }) => ({
        ...reply,
        milestoneId: original?.id,
        applicable: applicable({ ...reply, original }, copy.milestones),
      }))
    const status = prior && sending.has(prior.id) ? 'sending' : prior?.status
    return {
      milestoneVersions: Object.fromEntries(items.map((m) => [m.id, m.version])),
      version: fingerprint([sender, recipient, copy, prior?.id, status, feedback]),
      sender,
      recipient,
      feedback,
      status,
      active: !!prior,
      subject: copy.project + ' · Can you review the timeline?',
      message: [
        'Could you look over the proposed dates for ' +
          copy.project +
          ' and let me know which goals and deadlines look right? It would help to know who can test the work and who can sign off.',
        marker,
        'Sign in with the account that received this email. You can suggest different dates, add milestones or leave a note. I’ll review your suggestions before updating the plan. This won’t authorize extra hours or costs.',
      ].join('\n\n'),
    }
  }

  // A saved suggestion or decision remains valid if Tether is unavailable.
  // Use the existing roadmap reminder pass to finish pending notifications.
  const notifying = new Set<string>()
  async function notify(row: string) {
    if (notifying.has(row)) return
    notifying.add(row)
    try {
      const reply: Feedback = JSON.parse(store.ownerBilling(row)!)
      const id = row.slice('timeline-feedback:'.length, row.lastIndexOf(':'))
      const p = registry.get(id)
      if (!p || p.archived || p.retired_at != null) return
      if (!reply.resolved && !reply.notice) {
        const suffix = ' (#' + reply.id.slice(0, 6) + ')'
        const title = 'Review timeline feedback for ' + p.name
        const notice = await asks.create({
          origin: 'notice',
          requester: 'Aico Roadmap',
          options: [],
          command: null,
          question: title.slice(0, ASK_LIMITS.question - suffix.length - 1) + '?' + suffix,
          body: 'Open Roadmap to review the suggestion. Your plan and billing are unchanged.',
          open: publicHost
            ? 'https://' +
              publicHost +
              '/projects?id=' +
              encodeURIComponent(id) +
              '&tab=roadmap#milestones'
            : null,
        })
        const latest: Feedback = JSON.parse(store.ownerBilling(row)!)
        store.saveOwnerBilling(row, { ...latest, notice })
      }
      const latest: Feedback = JSON.parse(store.ownerBilling(row)!)
      if (latest.resolved && latest.notice) {
        await asks.close(latest.notice, 'done')
        store.saveOwnerBilling(row, { ...latest, notice: undefined })
      }
    } catch {
      console.warn('[aico-web] Timeline feedback saved. Needs you update pending.')
    } finally {
      notifying.delete(row)
    }
  }

  router.on('GET', ownerPath, ({ params }) => state(params.id), owner)
  router.on(
    'POST',
    ownerPath,
    async (ctx) => {
      const input = objectBody(await ctx.body())
      const { id } = ctx.params
      const current = state(id)
      if (current.version !== input.version || current.status === 'sending') throw conflict()
      const { action } = input
      if (action === 'send' || action === 'share') {
        const { recipient, sender } = current
        if (!recipient || !publicHost)
          throw new HttpError(422, 'Choose a project contact with access.')
        const share: Share = {
          id: randomUUID(),
          recipient,
          snapshot: snapshot(id),
          status: 'shared',
        }
        if (!share.snapshot.milestones.length) throw new HttpError(422, 'Add a milestone first.')
        if (action === 'share') {
          if (input.approveShare !== true)
            throw new HttpError(422, 'Review the timeline before sharing.')
          store.saveOwnerBilling(key(id), share)
          return state(id)
        }
        if (input.approveSend !== true || !sender || !mail.sendText)
          throw new HttpError(
            422,
            'Review the sender, contact and timeline before approving delivery.',
          )
        const subject = requiredString(input, 'subject', { max: 160 }).trim()
        const message = requiredString(input, 'message', { max: 8000 })
        if (
          !subject ||
          /[\r\n]/.test(subject) ||
          message.split(marker).length !== 2 ||
          !message.split(/\r?\n/).some((l) => l.trim() === marker)
        )
          throw new HttpError(422, 'Enter a subject and keep [Timeline link] once on its own line.')
        const link =
          'https://' +
          publicHost +
          '/review-timeline?project=' +
          encodeURIComponent(id) +
          '&id=' +
          share.id
        // Publish exactly the approved copy before sending. If Gmail loses the
        // response, keep the link revocable and never retry the send automatically.
        store.saveOwnerBilling(key(id), { ...share, status: 'unconfirmed' })
        sending.add(share.id)
        try {
          await mail.sendText(recipient, { subject, message: message.replace(marker, link) })
          if (shared(id)?.id === share.id)
            store.saveOwnerBilling(key(id), { ...share, status: 'sent' })
        } catch {
          throw new HttpError(502, 'Couldn’t confirm delivery. Check Gmail before sending again.')
        } finally {
          sending.delete(share.id)
        }
      } else if (action === 'revoke') {
        store.saveOwnerBilling(key(id), null)
      } else if (action === 'apply' || action === 'dismiss') {
        const found = current.feedback.find((f) => f.id === input.id)
        if (!found || (action === 'apply' && !found.applicable)) throw conflict()
        const row = replies(id) + ':' + found.id
        const reply: Feedback = JSON.parse(store.ownerBilling(row)!)
        if (action === 'apply')
          applyTimelineChange(
            store,
            id,
            found.milestoneId ?? randomUUID(),
            reply.title!,
            reply.target ?? null,
          )
        store.saveOwnerBilling(row, { ...reply, resolved: action })
        await notify(row)
      } else throw new HttpError(422, 'Unknown sharing action.')
      return state(id)
    },
    owner,
  )

  function invitation({ user, params: { id } }: RequestContext) {
    project(id)
    const share = shared(id)
    if (
      !share ||
      user?.mode !== 'cloudflare-access' ||
      !user.multiUser ||
      user.role !== 'collaborator' ||
      !canAccessProject(user, id) ||
      user.email !== share.recipient ||
      share.recipient !== recipientFor(id)
    )
      return null
    return share
  }
  router.on(
    'GET',
    '/api/projects/:id/milestones/invitation',
    (ctx) => ({ id: invitation(ctx)?.id ?? null }),
    reviewer,
  )
  function authorized(ctx: RequestContext) {
    const share = invitation(ctx)
    if (!share || share.id !== ctx.params.shareId) throw denied()
    return share
  }
  router.on(
    'GET',
    reviewPath,
    (ctx) => {
      if (ctx.params.shareId === 'preview' && ctx.user?.role === 'owner')
        return { ...snapshot(ctx.params.id), preview: true }
      return { ...authorized(ctx).snapshot, preview: false }
    },
    reviewer,
  )
  router.on(
    'POST',
    reviewPath,
    async (ctx) => {
      const input = objectBody(await ctx.body())
      const share = authorized(ctx)
      const { id } = ctx.params
      const reply = suggestion(input, share)
      const row = replies(id) + ':' + reply.id
      const prior: Feedback | null = JSON.parse(store.ownerBilling(row) ?? 'null')
      if (prior?.notice || prior?.resolved) return { ok: true }
      if (!prior) store.saveOwnerBilling(row, reply)
      await notify(row)
      return { ok: true }
    },
    reviewer,
  )

  return async function syncFeedbackNotices() {
    for (const { id, data } of store.listOwnerBilling('timeline-feedback')) {
      const reply: Feedback = JSON.parse(data)
      if (!!reply.resolved === !!reply.notice) await notify(id)
    }
  }
}
