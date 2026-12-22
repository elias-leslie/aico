import type { Registry } from '@aico/tasks'
import type { ActivityEventKind } from '@aico/time'
import policy from '../data/invoice-work.json' with { type: 'json' }
import { agreement } from './billing-cycle'
import type { WebStore } from './db'
import {
  fingerprint,
  mentions,
  projectScope,
  type publicTextPolicy,
  validOutcome,
} from './invoice-work'
import { HttpError } from './tether'

type Input = {
  userEmail: string
  sessionId?: string | null
  kind: ActivityEventKind
  at: number
  project: string
  source: string
  activity?: string
  until?: number
  hint?: string
}

// The source of cross-project work stays in memory. A hint can only open a
// review. No transcript, source project or foreign session link is copied.
export class WorkOutcomes {
  private readonly current = new Map<string, Input>()
  private readonly inputs = new Map<string, Input>()

  constructor(
    private readonly store: WebStore,
    private readonly registry?: Pick<Registry, 'list'>,
  ) {}

  // A send can identify the beneficiary even if the working agent never files
  // an outcome. Never inspect partial keystrokes or keep the submitted text.
  private beneficiary(input: Input, submitted: string, previous?: string) {
    const { source, userEmail, sessionId, at } = input
    if (!this.registry || !sessionId || !submitted.trim()) return
    const { crossProject, excludeReport } = policy.journal
    if (mentions(submitted, [...crossProject.skip, ...excludeReport])) return
    const scope = projectScope(submitted)
    const named = this.registry
      .list()
      .filter(
        (p) =>
          p.id !== source &&
          mentions(scope, [p.id, p.name]) &&
          (!p.supportRepo || this.store.billingEnabled(p.id)),
      )
    if (named.length > 1) return
    const project =
      named[0]?.id ??
      (previous && mentions(submitted, crossProject.followUp) ? previous : undefined)
    if (!project || !this.store.billingEnabled(project)) return
    const plan = agreement(this.store, project)
    if (!plan || plan.owner !== userEmail || !(at >= plan.trackingFrom)) return
    const creator = this.store.sessionOwner(sessionId, true)
    if (creator && creator.email.toLowerCase() !== userEmail) return
    return project
  }

  switched(user: string, session: string | null | undefined, project: string) {
    const prior = this.current.get(user)
    return (
      !prior ||
      prior.sessionId !== session ||
      prior.source !== project ||
      (prior.project !== '' && prior.project !== project)
    )
  }

  private stop(userEmail: string, at: number) {
    this.store.recordTimeActivity({ projectId: '', userEmail, kind: 'clock_stop', at })
  }

  observe(input: Input, submitted?: string) {
    const { userEmail, sessionId, at, kind } = input
    if (kind === 'git_commit' || kind === 'ws_visible') return
    const prior = this.current.get(userEmail)
    if (prior && at < prior.at) return
    // Within the same turn, scrolling or composing the next message neither
    // renews the idle window nor cuts the existing one short.
    if (
      prior?.hint &&
      prior.sessionId === sessionId &&
      prior.source === input.source &&
      !input.project &&
      submitted === undefined &&
      (kind === 'attention' || kind === 'ws_input' || kind === 'ask_answered')
    )
      return
    const sent = sessionId && (kind === 'ws_input' || kind === 'chat_send')
    const inputKey = userEmail + '\0' + sessionId
    const previous = sent ? this.inputs.get(inputKey) : undefined
    const hint =
      previous?.userEmail === userEmail && previous.source === input.source
        ? previous.hint
        : undefined
    if (sent && !input.project && submitted) {
      input.hint = this.beneficiary(input, submitted, hint)
      if (input.hint) {
        input.project = input.hint
        input.activity = this.store.recordTimeActivity({
          projectId: input.project,
          userEmail,
          at,
          kind,
          metaJson: JSON.stringify({ beneficiaryHint: true }),
        }).id
      }
    }
    if (prior) prior.until = at
    // On restart a clock may still be running from the preceding web process.
    if (!input.project && (prior ? prior.project : this.store.hasRunningClock(userEmail, at)))
      this.stop(userEmail, at)
    this.current.set(userEmail, input)
    // Typing after a switch leaves the outcome attached to the preceding
    // send. A new message (even an ambiguous edited line) replaces that send.
    const typing = hint && kind === 'ws_input' && !input.project && submitted === undefined
    if (sent && !typing) this.inputs.set(inputKey, input)
  }

  submit(
    project: string,
    userEmail: string,
    body: Record<string, unknown>,
    rules: ReturnType<typeof publicTextPolicy>,
    closed: (at: number, inserting: boolean) => boolean,
  ) {
    const { session, ref, title, summary, uncertain = false } = body
    if (
      typeof session !== 'string' ||
      !/^[a-f0-9]{8}$/.test(session) ||
      typeof ref !== 'string' ||
      !/^[a-zA-Z0-9][a-zA-Z0-9._:-]{0,199}$/.test(ref) ||
      typeof title !== 'string' ||
      typeof summary !== 'string' ||
      !validOutcome({ title, description: summary }, rules) ||
      typeof uncertain !== 'boolean' ||
      Object.keys(body).some(
        (k) => !['session', 'ref', 'title', 'summary', 'uncertain'].includes(k),
      )
    )
      throw new HttpError(
        422,
        'Use a short client-safe outcome without names, figures or technical details.',
      )
    const key = 'outcome:' + fingerprint([userEmail, session, ref])
    const signature = fingerprint([project, title.trim(), summary.trim(), uncertain])
    const saved = this.store.meta(key)
    if (saved) {
      if (saved !== signature)
        throw new HttpError(409, 'This work reference already has a different outcome.')
      return { saved: true, duplicate: true }
    }
    const input = this.inputs.get(userEmail + '\0' + session)
    const creator = this.store.sessionOwner(session, true)
    if (
      !input ||
      input.userEmail !== userEmail ||
      (creator && creator.email.toLowerCase() !== userEmail)
    )
      throw new HttpError(403, 'No matching owner input in this session.')
    const plan = agreement(this.store, project)
    const { at, kind } = input
    if (
      !plan ||
      (plan.owner && plan.owner !== userEmail) ||
      at < plan.trackingFrom ||
      (input.project && input.project !== project) ||
      closed(at, !input.activity)
    )
      throw new HttpError(
        409,
        'This input is already assigned elsewhere or outside an open tracking period.',
      )
    const outcome = { title: title.trim(), description: summary.trim(), uncertain }
    const db = this.store.syncHandle()
    const activity = db.transaction(() => {
      const id =
        input.activity ??
        this.store.recordTimeActivity({ id: key, projectId: project, userEmail, at, kind }).id
      if (!input.activity && input.until !== undefined) this.stop(userEmail, input.until)
      this.store.attachOutcome(id, outcome)
      db.setMeta(key, signature)
      return id
    })
    input.activity = activity
    input.project = project
    if (input.source !== project && !uncertain) input.hint = project
    return { saved: true, duplicate: false }
  }
}
