// The Routines list's API. The scheduler owns routines (packages/jobs); this asks the installed
// `aico routines` so the page and the CLI always agree:
//
//   GET    /api/routines                  every routine (built in and registered): schedule, next run,
//                                         last result, paused, running (aico routines list --json)
//   POST   /api/routines/run    {kind}    make it due now; its worker starts it within seconds
//   POST   /api/routines/pause  {kind}    stop its scheduled runs
//   POST   /api/routines/resume {kind}    schedule it again
//   POST   /api/routines/log    {kind}    the last output: {ok, truncated, lines} (aico routines log;
//                                         a systemd timer's is its service's journal)
//   PATCH  /api/routines/:kind  {at?, on?, every_min?, tz?}
//                                         update a registered routine's schedule (built-in & systemd: 403)
//   DELETE /api/routines/:kind            remove a registered routine (built-in & systemd: 403)
//
// Routine creation stays on the CLI (a project adds its own with `aico routines add`).

import { spawn } from 'node:child_process'
import { objectBody, type Router, requiredString } from './http'
import { HttpError } from './tether'

export type RoutinesCommand = (args: string[]) => Promise<string>

// A routine's kind; a systemd timer's is unit@host (e.g. host-steward-heartbeat@aico).
const KIND = /^[a-z0-9][a-z0-9.-]{0,95}(?:@[a-z0-9-]{1,63})?$/
const AT = /^([01]\d|2[0-3]):([0-5]\d)$/
const ON =
  /^(?:(sun|mon|tue|wed|thu|fri|sat)|(1st|2nd|3rd|4th|last)-(sun|mon|tue|wed|thu|fri|sat)|day-(\d{1,2}))$/
const TZ = /^[A-Za-z0-9_+-]+(?:\/[A-Za-z0-9_+-]+){0,3}$/
const VERBS = ['run', 'pause', 'resume'] as const
const PATCH_KEYS = new Set(['at', 'on', 'every_min', 'tz'])
/** The last output shown for a routine (aico routines log prints up to 200 lines). */
const LOG_LINES = 200

const routinesCommand: RoutinesCommand = (args) =>
  new Promise((resolve, reject) => {
    const child = spawn('aico', ['routines', ...args], { stdio: ['ignore', 'pipe', 'pipe'] })
    let out = ''
    let err = ''
    child.stdout.on('data', (data) => {
      out = (out + String(data)).slice(-(4 << 20))
    })
    child.stderr.on('data', (data) => {
      err = (err + String(data)).slice(-2000)
    })
    child.on('error', () => reject(new HttpError(503, 'Routines could not start on this machine.')))
    child.on('close', (code) => {
      if (code !== 0)
        return reject(
          new HttpError(code === 2 ? 422 : 502, err.trim() || 'Routines did not answer.'),
        )
      resolve(out.trim())
    })
  })

/** Maps CLI refusal text on PATCH/DELETE into clear 403/404/400 HTTP statuses. */
function mapMutationError(error: unknown): never {
  if (error instanceof HttpError) {
    const detail = error.detail
    if (/is built in|is a systemd timer/i.test(detail)) throw new HttpError(403, detail)
    if (/no routine '/i.test(detail)) throw new HttpError(404, detail)
    if (error.status === 422) throw new HttpError(400, detail)
    throw error
  }
  const detail = error instanceof Error ? error.message : 'Routines did not answer.'
  if (/is built in|is a systemd timer/i.test(detail)) throw new HttpError(403, detail)
  if (/no routine '/i.test(detail)) throw new HttpError(404, detail)
  throw new HttpError(502, detail)
}

function buildEditArgs(kind: string, raw: unknown): string[] {
  const body = objectBody(raw)
  for (const key of Object.keys(body)) {
    if (!PATCH_KEYS.has(key)) throw new HttpError(400, `unknown field ${key}`)
  }
  const hasAt = Object.hasOwn(body, 'at') && body.at !== undefined
  const hasOn = Object.hasOwn(body, 'on') && body.on !== undefined
  const hasEvery = Object.hasOwn(body, 'every_min') && body.every_min !== undefined
  const hasTz = Object.hasOwn(body, 'tz') && body.tz !== undefined
  if (!hasAt && !hasOn && !hasEvery && !hasTz)
    throw new HttpError(400, 'Give a schedule change: at, on, every_min, or tz.')
  if (hasAt && hasEvery)
    throw new HttpError(400, 'Give either at (HH:MM) or every_min (whole minutes), not both.')

  const args = ['edit', kind]
  if (hasEvery) {
    const every = body.every_min
    if (typeof every !== 'number' || !Number.isInteger(every) || every < 1 || every > 1440)
      throw new HttpError(400, 'every_min must be a whole number of minutes from 1 to 1440.')
    if (
      (hasOn && body.on !== null && body.on !== '') ||
      (hasTz && body.tz !== null && body.tz !== '')
    )
      throw new HttpError(400, 'on and tz only apply with at.')
    args.push('--every', String(every))
    return args
  }
  if (hasAt) {
    if (typeof body.at !== 'string' || !AT.test(body.at))
      throw new HttpError(400, 'at must be HH:MM (24-hour clock).')
    args.push('--at', body.at)
  }
  if (hasOn) {
    if (body.on === null || body.on === '') {
      args.push('--no-on')
    } else if (typeof body.on !== 'string' || !ON.test(body.on)) {
      throw new HttpError(
        400,
        'on must be a weekday (mon), nth weekday (1st-sat), or day-1..day-28.',
      )
    } else {
      const dayMatch = /^day-(\d{1,2})$/.exec(body.on)
      if (dayMatch && (Number(dayMatch[1]) < 1 || Number(dayMatch[1]) > 28))
        throw new HttpError(400, 'on day-N must be between 1 and 28.')
      args.push('--on', body.on)
    }
  }
  if (hasTz) {
    if (body.tz === null || body.tz === '') {
      args.push('--no-tz')
    } else if (typeof body.tz !== 'string' || !TZ.test(body.tz)) {
      throw new HttpError(400, 'tz must be an IANA time zone name (e.g. America/New_York or UTC).')
    } else {
      try {
        new Intl.DateTimeFormat('en-US', { timeZone: body.tz })
      } catch {
        throw new HttpError(400, `Unknown time zone: ${body.tz}`)
      }
      args.push('--tz', body.tz)
    }
  }
  return args
}

/** A listing this young is answered from memory (the page polls; the CLI reads sockets of other machines). */
export const ROUTINES_FRESH_MS = 4_000

export function registerRoutineRoutes(
  router: Router,
  run: RoutinesCommand = routinesCommand,
  now: () => number = Date.now,
): void {
  let cached: { value: unknown; at: number } | null = null
  let reading: Promise<unknown> | null = null
  const read = () => {
    reading ??= run(['list', '--json'])
      .then((text) => {
        let value: unknown
        try {
          value = JSON.parse(text)
        } catch {
          throw new HttpError(502, 'Routines returned an unreadable list.')
        }
        cached = { value, at: now() }
        return value
      })
      .finally(() => {
        reading = null
      })
    return reading
  }
  router.on('GET', '/api/routines', async () => {
    const routines = cached && now() - cached.at <= ROUTINES_FRESH_MS ? cached.value : await read()
    return { routines }
  })
  router.on('POST', '/api/routines/log', async (ctx) => {
    const kind = requiredString(objectBody(await ctx.body()), 'kind', { pattern: KIND })
    const lines = (await run(['log', kind])).split('\n')
    const truncated = lines.length > LOG_LINES
    return { ok: true, truncated, lines: truncated ? lines.slice(-LOG_LINES) : lines }
  })
  for (const verb of VERBS)
    router.on('POST', `/api/routines/${verb}`, async (ctx) => {
      const kind = requiredString(objectBody(await ctx.body()), 'kind', { pattern: KIND })
      const message = await run([verb, kind])
      cached = null
      return { message }
    })
  router.on('PATCH', '/api/routines/:kind', async (ctx) => {
    const kind = ctx.params.kind ?? ''
    if (!KIND.test(kind)) throw new HttpError(400, 'kind is invalid')
    const args = buildEditArgs(kind, await ctx.body())
    try {
      const message = await run(args)
      cached = null
      return { message }
    } catch (error) {
      mapMutationError(error)
    }
  })
  router.on('DELETE', '/api/routines/:kind', async (ctx) => {
    const kind = ctx.params.kind ?? ''
    if (!KIND.test(kind)) throw new HttpError(400, 'kind is invalid')
    try {
      const message = await run(['remove', kind])
      cached = null
      return { message }
    } catch (error) {
      mapMutationError(error)
    }
  })
}
