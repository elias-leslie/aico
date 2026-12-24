// An explicit, already staged release can replace the private preview until
// the first human decision. The signed launch relay alone owns public routes.
import { randomUUID } from 'node:crypto'
import {
  closeSync,
  existsSync,
  fsyncSync,
  openSync,
  renameSync,
  unlinkSync,
  writeFileSync,
} from 'node:fs'
import { join } from 'node:path'
import {
  DeploymentError,
  firstLaunchDelivery,
  type ProductionRequest,
  privateLaunchReceipt,
  ReviewRejected,
} from '@aico/checks/review'
import { boundRelay } from './first-launch'
import { candidate, parseCandidate, readPrivate } from './first-launch-record'
import { allowsProjectDecision } from './project-delegation'

type Options = {
  dataDir: string
  root: () => string
  current: (actor: string, email: string, id: string, version: string) => boolean
  connect?: typeof firstLaunchDelivery
  receipt?: typeof privateLaunchReceipt
}
type Job = {
  actor: string
  peer?: string
  request: ProductionRequest
  ticket: number
  previous: string
  deliveryRevision: string
  activation?: number
  next?: string
}
const blocked = () =>
  new DeploymentError(
    'Private Launch is changing or no longer available. Inspect status before publishing.',
  )
function requireValid(ok: unknown): asserts ok {
  if (!ok) throw blocked()
}

export function privateLaunchRefresh(options: Options) {
  const folder = join(options.dataDir, 'first-launch', 'seeyousunday')
  const lock = join(folder, 'refresh.json')
  const last = join(folder, 'last-refresh.json')
  const voted = () => existsSync(join(folder, 'decision.json'))
  const connect = options.connect ?? firstLaunchDelivery
  const receipt = options.receipt ?? privateLaunchReceipt
  let stopped = false
  let active: Job | undefined
  const flush = () => {
    const fd = openSync(folder, 'r')
    try {
      fsyncSync(fd)
    } finally {
      closeSync(fd)
    }
  }
  function save(file: string, data: unknown) {
    const temp = join(folder, '.' + randomUUID())
    writeFileSync(temp, JSON.stringify(data) + '\n', { mode: 0o600, flag: 'wx', flush: true })
    renameSync(temp, file)
    flush()
  }
  function validate(job: Job) {
    const spec = candidate(folder)
    const email = spec.approvers[job.actor]
    requireValid(
      !stopped &&
        !voted() &&
        typeof email === 'string' &&
        (spec.id === job.previous || (job.next && spec.id === job.next)) &&
        (boundRelay(folder, job.previous) === job.deliveryRevision ||
          boundRelay(folder, spec.id) === job.deliveryRevision) &&
        allowsProjectDecision(spec.authority, {
          project: 'seeyousunday',
          action: 'first-launch',
          targetDigest: spec.id,
          member: job.actor,
          email,
          at: new Date().toISOString(),
        }) &&
        options.current(job.actor, email, spec.threadId, spec.threadVersion),
    )
    return spec
  }
  function complete(job: Job, success: boolean) {
    requireValid(!stopped && readPrivate(lock).ticket === job.ticket)
    save(last, { ...job, success })
    unlinkSync(lock)
    flush()
  }
  async function finish(job: Job) {
    const spec = validate(job)
    const { request, activation } = job
    requireValid(existsSync(lock) && readPrivate(lock).ticket === job.ticket)
    const result = await receipt(
      options.root(),
      job.actor,
      job.peer,
      {
        ...request,
        run: activation,
      },
      { ticket: job.ticket, deliveryRevision: job.deliveryRevision },
    )
    validate(job)
    requireValid(
      typeof result.run === 'number' &&
        Number.isSafeInteger(result.run) &&
        result.run > job.ticket &&
        (!activation || result.run === activation),
    )
    if (!activation) {
      job.activation = result.run
      save(lock, job)
    }
    if (result.state === 'failed') {
      // Restore availability only after proving the original pair stayed active.
      requireValid(spec.id === job.previous)
      const before = await connect(options.root(), {
        ...spec.details,
        deliveryRevision: job.deliveryRevision,
      })
      const run = await before.submit('preflight', () => '')
      requireValid((await before.observe('preflight', run)).state === 'verified')
      validate(job)
      complete(job, false)
      return
    }
    const pair = result.candidate as
      | { site: string; directory: string; revision: string; build: string }
      | undefined
    const checks = result.checks as Record<string, unknown>
    requireValid(
      result.state === 'published' &&
        pair &&
        pair.site === request.version &&
        pair.revision === request.revision &&
        result.active === pair.site &&
        (result.directory as { active: string }).active === pair.directory &&
        checks.routesChanged === false &&
        checks.site &&
        checks.directory &&
        checks.mail &&
        checks.projections &&
        checks.alternateUrlsDisabled &&
        checks.source,
    )
    const versions = {
      revision: pair.revision,
      siteVersion: pair.site,
      directoryVersion: pair.directory,
    }
    const after = await connect(options.root(), {
      ...versions,
      deliveryRevision: job.deliveryRevision,
    })
    const run = await after.submit('preflight', () => '')
    const proof = await after.observe('preflight', run)
    requireValid(proof.state === 'verified' && proof.build === pair.build)
    validate(job)
    requireValid(readPrivate(lock).ticket === job.ticket)
    // Keep the decision unavailable until both files describe the new pair.
    // A restart between writes revalidates the same receipt; it never resubmits.
    const path = join(folder, 'candidate.json')
    const replacement = { ...readPrivate(path), ...versions }
    job.next = parseCandidate(replacement).id
    save(lock, job)
    save(path, replacement)
    save(join(folder, 'relay.json'), {
      candidateId: job.next,
      deliveryRevision: job.deliveryRevision,
    })
    validate(job)
    complete(job, true)
  }
  function track(job: Job, task: Promise<void>) {
    active = job
    return task
      .catch(() => {
        if (!stopped) {
          if (!existsSync(lock)) save(last, { ...job, success: false })
          console.error(
            'Private Launch refresh could not be confirmed. Inspect the activation receipt.',
          )
        }
      })
      .finally(() => {
        active = undefined
      })
  }
  return {
    start() {
      if (stopped || active || !existsSync(lock)) return
      try {
        const job = readPrivate(lock) as Job
        return track(job, finish(job))
      } catch {
        console.error('Could not read the private Launch activation. Check its record.')
      }
    },
    stop() {
      stopped = true
    },
    forPeer(peer?: string) {
      return async (
        actor: string,
        request: ProductionRequest,
        recheck: () => void,
        publish: (beforePublish: () => void) => Promise<number>,
      ) => {
        requireValid(
          !stopped &&
            request.project === 'seeyousunday' &&
            request.action === 'production' &&
            request.revision &&
            request.version,
        )
        const same = (j: Job) =>
          j.actor === actor &&
          j.peer === peer &&
          j.request.source === request.source &&
          j.request.revision === request.revision &&
          j.request.version === request.version
        if (!request.run && !active && existsSync(lock)) {
          const prior = readPrivate(lock) as Job
          requireValid(same(prior))
          recheck()
          validate(prior)
          void track(prior, finish(prior))
          return { state: 'submitted', run: prior.ticket }
        }
        if (request.run) {
          if (active?.ticket === request.run && same(active))
            return { state: 'pending', run: request.run }
          if (!existsSync(last)) return
          const done = readPrivate(last) as Job & { success: boolean }
          if (done.ticket !== request.run || !same(done)) return
          requireValid(done.success && candidate(folder).id === done.next)
          return {
            state: 'published',
            run: done.activation,
            active: request.version,
            privatePreview: true,
            decisionUpdated: true,
          }
        }
        if (active && same(active)) return { state: 'submitted', run: active.ticket }
        requireValid(!active && !existsSync(lock) && !voted())
        const prior = candidate(folder)
        const deliveryRevision = boundRelay(folder, prior.id)
        requireValid(deliveryRevision)
        const job: Job = { actor, peer, request, ticket: 0, previous: prior.id, deliveryRevision }
        validate(job)
        if (
          prior.details.siteVersion === request.version &&
          prior.details.revision === request.revision
        )
          return { state: 'unchanged', active: request.version, privatePreview: true }
        const before = await connect(options.root(), { ...prior.details, deliveryRevision })
        job.ticket = await before.submit('preflight', () => {
          recheck()
          validate(job)
          return ''
        })
        requireValid(!active && !existsSync(lock))
        void track(
          job,
          (async () => {
            requireValid((await before.observe('preflight', job.ticket)).state === 'verified')
            recheck()
            validate(job)
            try {
              job.activation = await publish(() => {
                // Synchronous with the vote checks in first-launch.ts on the owner hub.
                recheck()
                validate(job)
                writeFileSync(lock, JSON.stringify(job), { mode: 0o600, flag: 'wx', flush: true })
                flush()
              })
            } catch (error) {
              if (stopped || !existsSync(lock) || readPrivate(lock).ticket !== job.ticket)
                throw error
              // A definite dispatch rejection has no run to reconcile.
              if (error instanceof ReviewRejected) {
                validate(job)
                complete(job, false)
                return
              }
              return finish(job)
            }
            save(lock, job)
            await finish(job)
          })(),
        )
        return { state: 'submitted', run: job.ticket }
      }
    },
  }
}
