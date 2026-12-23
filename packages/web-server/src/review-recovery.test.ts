import { createHash } from 'node:crypto'
import { mkdir, mkdtemp, rm, symlink, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { reviewRecovery } from './review-recovery'

const run = vi.hoisted(() => vi.fn<(args: string[]) => [number, string]>())
vi.mock('node:child_process', () => ({
  execFile(
    name: string,
    args: string[],
    _options: unknown,
    cb: (err: { code: number } | null, stdout: string) => void,
  ) {
    if (name !== 'aico') throw new Error('Unexpected program')
    const [code, output] = run(args)
    cb(code ? { code } : null, output)
  },
}))

const project = 'seeyousunday'
const database = 'seeyousunday-review-directory'
const kind = 'seeyousunday-review-d1'
const request = ['routines', 'request', kind]
const capture = '2026-01-02T03:04:05.123456+00:00'
const archive = `${database}-20260102T030405.123456Z.sqlite`
const started = Date.parse('2026-01-02T03:04:00Z')
const messages: Record<string, string> = {
  [kind]: 'Encrypted and verified 2 tables. Match with confidential.',
  'seeyousunday-national-restore':
    'Rebuilt pinned search SQL byte-for-byte offline, 12345 listings and 123 counties.',
  'seeyousunday-git-recovery':
    'Verified private assets (1) and Review changes (6) including 0 NATIONAL. Unverified attempts (0).',
  'seeyousunday-sites':
    'Verified 4 branch archives and release ZIP, 13 DNS records, 3 Access apps, 5 Workers, 2 routes, 0 R2 buckets and 3 Vercel projects. Cloudflare settings captured 2026-01-01T12:10:10.100000+00:00.',
}
let root: string
let folder: string
let db: Record<string, unknown>
let reply: [number, string]
const recheck = vi.fn(async () => {})
const calls = () => run.mock.calls.filter(([args]) => args[0] === 'routines')

async function pair(edit: Record<string, unknown> = {}) {
  await writeFile(join(folder, `${archive}.age`), 'encrypted fixture')
  await writeFile(
    join(folder, `${archive}.receipt.json`),
    JSON.stringify({
      version: 1,
      database,
      captured: capture,
      edition: 'confidential',
      schemaSha256: '1'.repeat(64),
      sha256: createHash('sha256').update('encrypted fixture').digest('hex'),
      tables: { confidential: 2, internal: 3 },
      ...edit,
    }),
  )
}

describe('Review recovery for a delegated guest', () => {
  beforeEach(async () => {
    root = await mkdtemp(join(tmpdir(), 'review-recovery-'))
    folder = join(root, 'directory')
    await mkdir(folder)
    vi.stubEnv('AICO_STATUS_SEEYOUSUNDAY_RECOVERY_ROOT', root)
    db = {}
    reply = [0, 'queued\n']
    run.mockImplementation((args) => {
      if (args[0] === 'routines') return reply
      const key = args[2]
      if (args.join(' ') !== `jobs list ${key} --json` || !messages[key])
        throw new Error('Unexpected query')
      const state = {
        kind: key,
        paused: false,
        runNow: false,
        leaseId: null,
        leaseExpires: null,
        nextRun: Date.now() + 60_000,
        lastState: 'ok',
        lastRun: started,
        lastMeaning: messages[key],
        lastMachine: 'confidential',
        ...(key === kind ? db : {}),
      }
      return [
        0,
        JSON.stringify([
          { kind: `${key}-other`, state: null },
          { kind: key, state },
        ]),
      ]
    })
  })

  afterEach(async () => {
    vi.unstubAllEnvs()
    vi.clearAllMocks()
    await rm(root, { recursive: true })
  })

  it('reports verified capture evidence separately from run time and pending work', async () => {
    await pair()
    db.runNow = true
    const result = await reviewRecovery(project, false, recheck)
    expect(result).toMatchObject({
      db: {
        state: 'queued',
        lastRunAt: new Date(started).toISOString(),
        capturedAt: '2026-01-02T03:04:05.123Z',
        receipt: 'verified',
        tables: 2,
      },
      national: { state: 'ok', listings: 12345, counties: 123 },
      git: { state: 'ok', changes: 6, nationalChanges: 0, unverified: 0 },
      settings: { state: 'ok', capturedAt: '2026-01-01T12:10:10.100Z' },
    })
    expect(JSON.stringify(result)).not.toMatch(
      /confidential|internal|\.sqlite|sha256|assets|lastMeaning/i,
    )
    expect(result).not.toHaveProperty('request')
    expect(result?.national).not.toHaveProperty('capturedAt')
    expect(calls()).toEqual([])
  })

  it('retains the prior copy after a failed run without returning provider diagnostics', async () => {
    await pair()
    db = { lastState: 'failed', lastMeaning: '/path/to/confidential', lastRun: started + 10_000 }
    const result = await reviewRecovery(project, false, recheck)
    expect(result?.db).toMatchObject({ state: 'failed', tables: 2 })
    expect(JSON.stringify(result)).not.toContain('confidential')
  })

  it.each([
    { sha256: '2'.repeat(64) },
    { captured: '2026-01-02T03:04:05.123457+00:00' },
    { database: 'another' },
    { tables: { name: -1 } },
  ])('withholds a mismatched or invalid receipt %j', async (edit) => {
    await pair(edit)
    const result = await reviewRecovery(project, false, recheck)
    expect(result?.db).toMatchObject({ receipt: 'unavailable' })
    expect(result?.db).not.toHaveProperty('capturedAt')
    expect(result?.db).not.toHaveProperty('tables')
  })

  it('does not follow a link to an unrelated archive', async () => {
    await pair()
    await rm(join(folder, `${archive}.age`))
    await writeFile(join(root, 'other'), 'encrypted fixture')
    await symlink(join(root, 'other'), join(folder, `${archive}.age`))
    expect((await reviewRecovery(project, false, recheck))?.db).not.toHaveProperty('capturedAt')
  })

  it.each([
    [{ paused: true }, 'inactive'],
    [{ runNow: true }, 'already-due'],
    [{ nextRun: started }, 'already-due'],
    [{ leaseId: 'lease', leaseExpires: Date.now() + 60_000 }, 'running'],
    [{ paused: null }, 'unavailable'],
    [{ kind: 'other' }, 'unavailable'],
  ] as const)('never forces a request for %j', async (patch, state) => {
    db = patch
    expect((await reviewRecovery(project, true, recheck))?.request).toBe(state)
    expect(calls()).toEqual([])
  })

  it.each([
    [0, 'queued', 'queued'],
    [0, 'running', 'running'],
    [0, 'already-due', 'already-due'],
    [1, 'inactive', 'inactive'],
    [1, 'queued', 'unavailable'],
    [0, 'confidential', 'unavailable'],
    [1, 'unavailable', 'unavailable'],
  ] as const)(
    'restricts atomic requests and recognizes exit %i with %s',
    async (code, output, state) => {
      reply = [code, output]
      const result = await reviewRecovery(project, true, recheck)
      expect(result?.request).toBe(state)
      expect(calls()).toEqual([[request]])
      expect(recheck).toHaveBeenCalledTimes(1)
      expect(recheck.mock.invocationCallOrder[0]).toBeLessThan(
        run.mock.invocationCallOrder.at(-1) ?? 0,
      )
      expect(JSON.stringify(result)).not.toContain('confidential')
    },
  )

  it('never requests a backup when authority changes and ignores unrelated projects', async () => {
    expect(await reviewRecovery('other', true, recheck)).toBeUndefined()
    expect(run).not.toHaveBeenCalled()
    recheck.mockRejectedValueOnce(new Error('confidential'))
    expect(await reviewRecovery(project, true, recheck)).toBeUndefined()
    expect(calls()).toEqual([])
  })

  it('keeps unavailable or malformed scheduler output out of ordinary receipts', async () => {
    run.mockReturnValue([0, '{confidential'])
    expect(await reviewRecovery(project, true, recheck)).toBeUndefined()
    expect(calls()).toEqual([])
    run.mockImplementation(() => {
      throw new Error('confidential')
    })
    expect(await reviewRecovery(project, false, recheck)).toBeUndefined()
  })
})
