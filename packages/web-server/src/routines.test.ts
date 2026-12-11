import { Readable } from 'node:stream'
import { describe, expect, it } from 'vitest'
import { Router } from './http'
import { ROUTINES_FRESH_MS, registerRoutineRoutes } from './routines'
import { HttpError } from './tether'

function setup() {
  let clock = 1_000_000
  const calls: string[][] = []
  const router = new Router()
  registerRoutineRoutes(
    router,
    async (args) => {
      calls.push(args)
      if (args[0] === 'log') return Array.from({ length: 250 }, (_, i) => `line ${i}`).join('\n')
      return args[0] === 'list'
        ? JSON.stringify([{ kind: 'k', n: calls.length }])
        : `${args[0]} ${args[1]}`
    },
    () => clock,
  )
  const call = async (method: string, path: string, body?: unknown) => {
    let text = ''
    const res = {
      statusCode: 0,
      setHeader() {},
      writeHead(code: number) {
        this.statusCode = code
      },
      end(chunk: string) {
        text = chunk
      },
    }
    const req = Object.assign(
      Readable.from(body === undefined ? [] : [Buffer.from(JSON.stringify(body))]),
      {
        method,
        headers: {},
      },
    )
    await router.handle(req as never, res as never, new URL(`http://x${path}`))
    return { status: res.statusCode, body: text ? JSON.parse(text) : null }
  }
  return {
    calls,
    call,
    advance: (ms: number) => {
      clock += ms
    },
  }
}

describe('routines routes', () => {
  it('lists through aico routines list and reuses a young listing', async () => {
    const t = setup()
    expect((await t.call('GET', '/api/routines')).body).toEqual({ routines: [{ kind: 'k', n: 1 }] })
    t.advance(ROUTINES_FRESH_MS - 1)
    await t.call('GET', '/api/routines')
    expect(t.calls).toEqual([['list', '--json']])
    t.advance(2)
    expect((await t.call('GET', '/api/routines')).body).toEqual({ routines: [{ kind: 'k', n: 2 }] })
  })

  it('runs, pauses and resumes by kind, and refuses a kind that is not one', async () => {
    const t = setup()
    await t.call('GET', '/api/routines')
    for (const verb of ['run', 'pause', 'resume'])
      expect(
        (await t.call('POST', `/api/routines/${verb}`, { kind: 'school-check' })).body,
      ).toEqual({
        message: `${verb} school-check`,
      })
    expect(t.calls.slice(1)).toEqual([
      ['run', 'school-check'],
      ['pause', 'school-check'],
      ['resume', 'school-check'],
    ])
    expect((await t.call('POST', '/api/routines/run', { kind: '--machine x' })).status).toBe(422)
    expect((await t.call('POST', '/api/routines/run', {})).status).toBe(422)
    // A change drops the young listing so the page reads the new state.
    await t.call('GET', '/api/routines')
    expect(t.calls.filter((c) => c[0] === 'list')).toHaveLength(2)
  })

  it('gives a systemd timer its last output as lines, cut to the last 200', async () => {
    const t = setup()
    const answer = await t.call('POST', '/api/routines/log', {
      kind: 'aico-pve-trim@davion-gem',
    })
    expect(t.calls).toEqual([['log', 'aico-pve-trim@davion-gem']])
    expect(answer.body).toMatchObject({ ok: true, truncated: true })
    expect(answer.body.lines).toHaveLength(200)
    expect(answer.body.lines.at(-1)).toBe('line 249')
    expect((await t.call('POST', '/api/routines/log', { kind: '--machine x' })).status).toBe(422)
  })

  it('updates a registered routine schedule via PATCH and invalidates cache', async () => {
    const t = setup()
    await t.call('GET', '/api/routines')
    const res = await t.call('PATCH', '/api/routines/school-check', {
      at: '08:30',
      on: 'mon',
      tz: 'America/New_York',
    })
    expect(res.status).toBe(200)
    expect(t.calls.at(-1)).toEqual([
      'edit',
      'school-check',
      '--at',
      '08:30',
      '--on',
      'mon',
      '--tz',
      'America/New_York',
    ])
    // Cache invalidated
    await t.call('GET', '/api/routines')
    expect(t.calls.filter((c) => c[0] === 'list')).toHaveLength(2)

    const clearOn = await t.call('PATCH', '/api/routines/school-check', { at: '09:00', on: null })
    expect(clearOn.status).toBe(200)
    expect(t.calls.at(-1)).toEqual(['edit', 'school-check', '--at', '09:00', '--no-on'])

    const interval = await t.call('PATCH', '/api/routines/school-check', { every_min: 15 })
    expect(interval.status).toBe(200)
    expect(t.calls.at(-1)).toEqual(['edit', 'school-check', '--every', '15'])
  })

  it('rejects invalid PATCH payloads with 400 and maps built-in/systemd/missing to 403/404', async () => {
    const t = setup()
    expect((await t.call('PATCH', '/api/routines/school-check', {})).status).toBe(400)
    expect(
      (await t.call('PATCH', '/api/routines/school-check', { at: '09:00', every_min: 10 })).status,
    ).toBe(400)
    expect((await t.call('PATCH', '/api/routines/school-check', { at: '9am' })).status).toBe(400)
    expect((await t.call('PATCH', '/api/routines/school-check', { every_min: 0 })).status).toBe(400)
    expect(
      (await t.call('PATCH', '/api/routines/school-check', { every_min: 10, on: 'mon' })).status,
    ).toBe(400)
    expect(
      (await t.call('PATCH', '/api/routines/school-check', { tz: 'Mars/Olympus' })).status,
    ).toBe(400)
    expect((await t.call('PATCH', '/api/routines/school-check', { command: ['rm'] })).status).toBe(
      400,
    )

    const router = new Router()
    registerRoutineRoutes(router, async (args) => {
      if (args[1] === 'caretaker')
        throw new HttpError(422, 'aico routines edit: caretaker is built in; pause it instead')
      if (args[1] === 'timer@aico')
        throw new HttpError(422, 'aico routines remove: timer@aico is a systemd timer; pause it')
      if (args[1] === 'ghost') throw new HttpError(422, "aico routines remove: no routine 'ghost'")
      return `ok ${args.join(' ')}`
    })
    const send = async (method: string, path: string, body?: unknown) => {
      let text = ''
      const res = {
        statusCode: 0,
        setHeader() {},
        writeHead(code: number) {
          this.statusCode = code
        },
        end(chunk: string) {
          text = chunk
        },
      }
      const req = Object.assign(
        Readable.from(body === undefined ? [] : [Buffer.from(JSON.stringify(body))]),
        { method, headers: {} },
      )
      await router.handle(req as never, res as never, new URL(`http://x${path}`))
      return { status: res.statusCode, body: text ? JSON.parse(text) : null }
    }
    expect((await send('PATCH', '/api/routines/caretaker', { every_min: 5 })).status).toBe(403)
    expect((await send('DELETE', '/api/routines/timer@aico')).status).toBe(403)
    expect((await send('DELETE', '/api/routines/ghost')).status).toBe(404)
    expect((await send('DELETE', '/api/routines/school-check')).status).toBe(200)
  })
})
