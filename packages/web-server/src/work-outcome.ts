import type { ActivityEventKind } from '@aico/time'
import { agreement } from './billing-cycle'
import type { WebStore } from './db'
import { fingerprint, type publicTextPolicy, validOutcome } from './invoice-work'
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
}

// The destination of a switch into untracked work stays in memory. Only a
// positive attribution can put that input on a client clock. No transcript,
// project name or foreign session link is copied to the beneficiary.
export class WorkOutcomes {
  private readonly current = new Map<string, Input>()
  private readonly inputs = new Map<string, Input>()

  constructor(private readonly store: WebStore) {}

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

  observe(input: Input) {
    const { userEmail, sessionId, at, kind } = input
    if (kind === 'git_commit' || kind === 'ws_visible') return
    const prior = this.current.get(userEmail)
    if (prior && at < prior.at) return
    if (prior) prior.until = at
    // On restart a clock may still be running from the preceding web process.
    if (!input.project && (prior ? prior.project : this.store.hasRunningClock(userEmail, at)))
      this.stop(userEmail, at)
    this.current.set(userEmail, input)
    if (sessionId && (kind === 'ws_input' || kind === 'chat_send'))
      this.inputs.set(sessionId, input)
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
    const input = this.inputs.get(session)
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
    return { saved: true, duplicate: false }
  }
}
