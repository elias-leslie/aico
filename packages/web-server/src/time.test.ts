import { execFileSync } from 'node:child_process'
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import type { IncomingMessage, ServerResponse } from 'node:http'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { Readable } from 'node:stream'
import { saveAutomaticAi } from '@aico/agent'
import type { Registry } from '@aico/tasks'
import type { TetherClient } from '@aico/tether-client'
import { afterEach, describe, expect, it, vi } from 'vitest'
import { registerTimeApi } from './api'
import { resolveTime } from './billing-reconciliation'
import { CollabStateSync } from './collab-state-sync'
import { WebStore } from './db'
import { Router } from './http'
import { registerMail } from './mail'
import { applyPage, changesSince, createCollaboratorWebFilter } from './sync/engine'
import { TimeActivityRecorder } from './time'
import { type RequestUser, resolvePermissions, UserDirectory } from './users'

const tempDirs: string[] = []
afterEach(() => {
  for (const dir of tempDirs.splice(0)) rmSync(dir, { recursive: true, force: true })
})

function makeTempDir(prefix: string): string {
  const dir = mkdtempSync(join(tmpdir(), prefix))
  tempDirs.push(dir)
  return dir
}

async function invoke(
  router: Router,
  method: string,
  path: string,
  options: {
    body?: unknown
    user?: RequestUser
    headers?: Record<string, string>
    responseHeaders?: Record<string, string>
  } = {},
): Promise<{ status: number; body: Record<string, unknown> }> {
  const rawBody = options.body !== undefined ? JSON.stringify(options.body) : ''
  const req = Readable.from(rawBody ? [Buffer.from(rawBody, 'utf8')] : []) as IncomingMessage
  req.method = method
  req.url = path
  req.headers = { ...(rawBody ? { 'content-type': 'application/json' } : {}), ...options.headers }

  let status = 200
  let out = ''
  const headers: Record<string, string> = options.responseHeaders ?? {}
  const res = {
    set statusCode(code: number) {
      status = code
    },
    get statusCode() {
      return status
    },
    setHeader(name: string, value: string | number) {
      headers[name.toLowerCase()] = String(value)
    },
    end(chunk?: string | Buffer) {
      if (chunk) out += Buffer.isBuffer(chunk) ? chunk.toString('utf8') : chunk
    },
  } as unknown as ServerResponse

  const url = new URL(path, 'http://localhost')
  const handled = await router.handle(req, res, url, options.user)
  if (!handled) return { status: 404, body: { detail: 'Not Found' } }
  if (headers['content-type']?.startsWith('text/csv'))
    return { status, body: { csv: out, headers } }
  return { status, body: out ? (JSON.parse(out) as Record<string, unknown>) : {} }
}

const OWNER: RequestUser = {
  email: 'kasadis@example.com',
  name: 'Kasadis',
  role: 'owner',
  mode: 'cloudflare-access',
  multiUser: true,
  permissions: resolvePermissions('owner'),
}

const NATE: RequestUser = {
  email: 'nate@example.com',
  name: 'Nate Freeman',
  role: 'collaborator',
  mode: 'cloudflare-access',
  multiUser: true,
  permissions: resolvePermissions('collaborator', {
    projects: ['seeyousunday'],
    hosts: ['nate-mbp'],
    viewChanges: true,
    reviewChanges: true,
  }),
}

function makeRegistry(): Pick<Registry, 'list' | 'get'> {
  const items = [
    { id: 'seeyousunday', name: 'See You Sunday', root_path: '/tmp/nonexistent-seeyousunday' },
    { id: 'aico', name: 'Aico', root_path: '/tmp/nonexistent-aico' },
    { id: 'secret-client', name: 'Secret Client', root_path: '/tmp/nonexistent-secret' },
  ] as ReturnType<Registry['list']>
  return {
    list: () => items,
    get: (id: string) => items.find((p) => p.id === id) ?? null,
  }
}

function makeUsers(): UserDirectory {
  return new UserDirectory({
    users: [
      { email: 'kasadis@example.com', name: 'Kasadis', role: 'owner' },
      {
        email: 'nate@example.com',
        name: 'Nate Freeman',
        role: 'collaborator',
        permissions: NATE.permissions,
      },
    ],
  })
}

const base = '/api/time/projects/seeyousunday'
const december = { range_start: '2026-12-01', range_end: '2026-12-31' }
async function readyWork(router: Router, ids?: string[]) {
  const list = await invoke(router, 'GET', base + '?from=2026-12-01&to=2026-12-31', { user: OWNER })
  const entries = list.body.entries as { id: string; review: { revision: string } }[]
  if (ids) expect(entries.map((e) => e.id)).toEqual(expect.arrayContaining(ids))
  for (const { id, review } of entries) {
    if (ids && !ids.includes(id)) continue
    const result = await invoke(router, 'POST', base + '/work/' + id, {
      user: OWNER,
      body: {
        revision: review.revision,
        state: 'ready',
        title: 'Checkout',
        description: 'Made payment confirmation easier to understand.',
      },
    })
    expect(result.status).toBe(200)
  }
}

describe('TimeActivityRecorder & time routes', () => {
  it('refreshes Time using the current sync configuration without probing logins', async () => {
    const dir = makeTempDir('aico-time-refresh-')
    const store = new WebStore(':memory:', { hostName: 'test' })
    try {
      store.upsertProjectSettings('seeyousunday', { billingEnabled: true })
      const hasSecret = vi.fn(() => false)
      const sync = new CollabStateSync({
        dataDir: dir,
        configPath: join(dir, 'config.json'),
        hostName: 'test',
        store,
        secrets: { hasSecret, readSecret: () => null },
        allowLocalRepo: true,
      })
      const entries = vi.spyOn(sync, 'readTimeEntries')
      const router = new Router()
      registerTimeApi(router, {
        store,
        registry: makeRegistry(),
        hostName: 'test',
        collabStateSync: sync,
      })
      const refresh = () => invoke(router, 'GET', base + '?cycle=0', { user: OWNER })
      expect((await refresh()).status).toBe(200)
      expect(entries).not.toHaveBeenCalled()
      expect(hasSecret).not.toHaveBeenCalled()

      const status = sync.updateConfig({ repoUrl: join(dir, 'state.git') })
      expect(status.configured).toBe(true)
      expect(hasSecret).toHaveBeenCalled()
      hasSecret.mockClear()
      expect((await refresh()).status).toBe(200)
      expect(entries).toHaveBeenCalledWith({ projectId: 'seeyousunday' })
      expect(hasSecret).not.toHaveBeenCalled()
    } finally {
      store.close()
    }
  })

  it('audits visible time and local evidence without writes or model calls, and only edits a current ordinary note', async () => {
    const at = Date.parse('2026-12-08T10:00:00.000Z')
    const store = new WebStore(':memory:', { hostName: 'example', now: () => at })
    try {
      const projectId = 'seeyousunday'
      store.upsertProjectSettings(projectId, { billingEnabled: true, billingIdleMin: 8 })
      store.upsertProjectSettings('secret-client', { billingEnabled: true })
      const add = (id: string, user = OWNER, offset = 0) =>
        store.createTimeEntry({
          id,
          projectId,
          userEmail: user.email!,
          userName: user.name,
          source: 'manual',
          startedAt: new Date(at + offset).toISOString(),
          endedAt: new Date(at + offset + 600000).toISOString(),
          rawMinutes: 10,
          billableMinutes: 15,
          status: 'draft',
          billable: true,
          note: id + ' work',
        })
      const first = add('first')
      const second = add('second', NATE)
      const locked = add('locked', OWNER, 3600000)
      const enrolled = add('enrolled', OWNER, 60000)
      const passive = store.createTimeEntry({
        id: 'passive',
        projectId,
        userEmail: OWNER.email!,
        source: 'auto',
        sourceRef: 'clock:passive',
        startedAt: new Date(at + 7200000).toISOString(),
        endedAt: new Date(at + 7800000).toISOString(),
        rawMinutes: 10,
        billableMinutes: 15,
      })
      store.recordTimeActivity({
        projectId,
        userEmail: OWNER.email!,
        kind: 'ws_visible',
        at: at + 7200000,
      })
      store.saveOwnerBilling('manual-work:' + projectId + ':' + enrolled.id, 'submission')
      store.saveOwnerBilling('agreement:' + projectId, {
        first: '2026-12-01',
        owner: OWNER.email,
        trackingFrom: at,
        priorAuthor: 'former@example.com',
        openingPaid: 0,
        dueDays: 1,
        expenseLimit: 0,
      })
      for (const u of [OWNER, NATE]) {
        store.recordTimeActivity({
          projectId,
          userEmail: u.email!,
          kind: 'ws_input',
          at,
          sessionId: u.name + '-session',
          ref: 'internal',
          metaJson: '{"text":"private raw event"}',
        })
      }
      const router = new Router()
      const draftWork = vi.fn()
      const git = vi.fn()
      const tether = { history: vi.fn(), historyEvents: vi.fn() }
      const sync = {
        configured: true,
        readInvoices: () => [
          {
            id: 'private-invoice',
            project_id: projectId,
            issued_at: first.ended_at,
            lines: [{ entry_id: locked.id }],
          },
        ],
        appendTimeEntry: vi.fn().mockResolvedValue(undefined),
      } as unknown as CollabStateSync
      registerTimeApi(router, {
        store,
        hostName: 'example',
        registry: makeRegistry(),
        users: makeUsers,
        now: () => at,
        collabStateSync: sync,
        tether,
        draftWork,
        git,
      })
      const audit = (query: string, user = OWNER) =>
        invoke(router, 'GET', base + '/audit?' + query, { user })
      const patch = (id: string, body: unknown, user = OWNER, path = base) =>
        invoke(router, 'PATCH', path + '/entries/' + id + '/note', { body, user })
      const changes = () =>
        store.syncHandle().db.prepare('select total_changes() as count').get()?.count
      const initial = changes()
      const result = await audit('from=2026-12-08&to=2026-12-08')
      expect(result.status).toBe(200)
      expect(result.body).toMatchObject({
        project_id: projectId,
        idle_min: 8,
        activity: expect.arrayContaining([
          { at, user_email: OWNER.email, kind: 'ws_input', session_id: OWNER.name + '-session' },
        ]),
      })
      expect(JSON.stringify(result.body)).not.toMatch(
        /cents|invoice_id|private-invoice|private raw event|internal|meta_json/,
      )
      type Row = { id: string; revision: string; note: string }
      const get = async (id: string, user = OWNER) =>
        ((await audit('entry=' + id, user)).body.entries as Row[])[0]
      const row = await get(first.id)
      expect(row).toMatchObject({ locked: false, pending: true, flagged: false })
      expect(await get(enrolled.id)).toMatchObject({
        flagged: true,
        pending: false,
        use_note_for_review: true,
      })
      expect(await get(locked.id)).toMatchObject({ locked: true })
      expect(await get(passive.id)).toMatchObject({
        inactive: true,
        pending: false,
        flagged: false,
      })
      expect((await audit('entry=first&from=2026-12-08')).status).toBe(422)
      expect((await audit('entry=first', NATE)).status).toBe(404)
      expect((await audit('entry=first', { ...NATE, email: '' })).status).toBe(403)
      expect((await audit('refresh=1')).status).toBe(422)
      const own = await audit('from=2026-12-08&to=2026-12-08', NATE)
      expect(own.body).toMatchObject({
        entries: [{ id: second.id }],
        activity: [{ user_email: NATE.email, session_id: null }],
      })
      expect(JSON.stringify(own.body)).not.toMatch(/review|kasadis|first work/)
      expect(changes()).toBe(initial)
      for (const call of [
        draftWork,
        git,
        tether.history,
        tether.historyEvents,
        sync.appendTimeEntry,
      ])
        expect(call).not.toHaveBeenCalled()
      const edit = { note: 'Revised work note', revision: row.revision }
      expect((await patch(first.id, edit, OWNER, '/api/time/projects/secret-client')).status).toBe(
        404,
      )
      expect((await patch(first.id, edit, NATE)).status).toBe(404)
      expect((await patch(first.id, { note: edit.note })).status).toBe(422)
      expect((await patch(first.id, { ...edit, status: 'approved' })).status).toBe(422)
      expect((await patch(first.id, { ...edit, billable: false })).status).toBe(422)
      for (const id of [locked.id, enrolled.id, passive.id])
        expect((await patch(id, { ...edit, revision: (await get(id)).revision })).status).toBe(409)
      expect(changes()).toBe(initial)
      const saved = await patch(first.id, edit)
      expect(saved.status).toBe(200)
      expect(saved.body).toMatchObject({ note: edit.note, locked: false, pending: true })
      expect(saved.body.revision).not.toBe(edit.revision)
      expect((await patch(first.id, { ...edit, note: 'Stale' })).status).toBe(409)
      expect(store.getTimeEntry(first.id)).toEqual(first)
      expect((await get(first.id)).note).toBe(edit.note)
      expect(store.getTimeEntry(locked.id)).toEqual(locked)
      expect(sync.appendTimeEntry).not.toHaveBeenCalled()
      const overlay = { note: 'Private assessment', revision: (await get(second.id)).revision }
      expect((await patch(second.id, overlay)).body.note).toBe(overlay.note)
      expect((await get(second.id, NATE)).note).toBe(second.note)
      expect(store.getTimeEntry(second.id)).toEqual(second)
      expect(
        (await patch(second.id, { ...edit, revision: (await get(second.id, NATE)).revision }, NATE))
          .status,
      ).toBe(200)
      expect((await get(second.id)).note).toBe(overlay.note)
      expect((await get(second.id, NATE)).note).toBe(edit.note)
      store.saveInvoiceReview(
        projectId,
        JSON.stringify({
          period: 'month',
          appendix: false,
          aliases: { [NATE.email!]: OWNER.email, 'unrelated@example.com': OWNER.email },
        }),
      )
      const day = 'from=2026-12-08&to=2026-12-08'
      expect((await audit(day)).body.aliases).toEqual({ [NATE.email!]: OWNER.email })
      expect((await audit(day, NATE)).body).not.toHaveProperty('aliases')
      resolveTime(
        store,
        projectId,
        {
          flags: [
            {
              id: enrolled.id,
              started_at: enrolled.started_at,
              minutes: 15,
              canInclude: true,
              reason: 'Check this interval.',
              evidence: [],
              suggestion: '',
            },
          ],
          reconciled: [],
        },
        [{ id: enrolled.id, action: 'omit', reason: 'Private decision' }],
        15,
        at,
      )
      const decided = await get(enrolled.id)
      expect(decided).toMatchObject({
        billable: true,
        pending: false,
        flagged: false,
        resolution: { action: 'omit', recorded_minutes: 15, minutes: 0 },
      })
      expect(JSON.stringify(decided)).not.toContain('Private decision')
      expect((await audit(day)).body.clock_from).toBe(at)
      expect((await audit(day, NATE)).body).not.toHaveProperty('clock_from')
    } finally {
      store.close()
    }
  })

  it('keeps a later note from a stale hub separate from a concurrent approval and exclusion', async () => {
    const at = Date.parse('2026-12-08T10:00:00.000Z')
    let now = at
    const primary = new WebStore(':memory:', { hostName: 'primary', now: () => now })
    const stale = new WebStore(':memory:', { hostName: 'stale', now: () => now })
    try {
      const projectId = 'seeyousunday'
      primary.upsertProjectSettings(projectId, { billingEnabled: true })
      const entry = primary.createTimeEntry({
        projectId,
        userEmail: OWNER.email!,
        source: 'manual',
        startedAt: new Date(at - 600000).toISOString(),
        endedAt: new Date(at).toISOString(),
        rawMinutes: 10,
        billableMinutes: 15,
        note: 'Original note',
      })
      const sync = (source: WebStore, target: WebStore) =>
        applyPage(target.syncHandle(), changesSince(source.syncHandle(), 0, 200).rows)
      sync(primary, stale)
      const appendTimeEntry = vi.fn().mockResolvedValue(undefined)
      const router = (store: WebStore) => {
        const api = new Router()
        registerTimeApi(api, {
          store,
          registry: makeRegistry(),
          users: makeUsers,
          hostName: store.hostName,
          now: () => now,
          collabStateSync: {
            configured: true,
            readInvoices: () => [],
            appendTimeEntry,
          } as unknown as CollabStateSync,
        })
        return api
      }
      const a = router(primary)
      const b = router(stale)
      const show = async (api: Router) =>
        (
          (await invoke(api, 'GET', base + '/audit?entry=' + entry.id, { user: OWNER })).body
            .entries as { revision: string }[]
        )[0]
      const { revision } = await show(b)
      now += 60000
      const approved = primary.updateTimeEntry(entry.id, {
        status: 'approved',
        billable: false,
        adjustmentMin: 5,
      })
      now += 60000
      const note = 'Checked this work offline'
      const edited = await invoke(b, 'PATCH', base + '/entries/' + entry.id + '/note', {
        user: OWNER,
        body: { note, revision },
      })
      expect(edited.status).toBe(200)
      expect(edited.body.revision).not.toBe(revision)
      expect(stale.getTimeEntry(entry.id)).toEqual(entry)
      expect(appendTimeEntry).not.toHaveBeenCalled()
      sync(stale, primary)
      sync(primary, stale)
      expect(primary.getTimeEntry(entry.id)).toEqual(approved)
      expect(stale.getTimeEntry(entry.id)).toEqual(approved)
      for (const api of [a, b])
        expect(await show(api)).toMatchObject({ note, status: 'approved', billable: false })
      // Subsequent edits from Time use the same note and no billing clock.
      const changed = await invoke(a, 'PATCH', '/api/time/entries/' + entry.id, {
        user: OWNER,
        body: { note: 'Revised from Time' },
      })
      expect(changed.body.note).toBe('Revised from Time')
      expect(primary.getTimeEntry(entry.id)).toEqual(approved)
      expect(appendTimeEntry).not.toHaveBeenCalled()

      // The request body arrives asynchronously. A concurrent deletion must
      // still prevent a note write even though it no longer edits the time row.
      const inFlight = invoke(a, 'PATCH', '/api/time/entries/' + entry.id, {
        user: OWNER,
        body: { note: 'Too late' },
      })
      expect(primary.deleteTimeEntry(entry.id)).toBe(true)
      expect((await inFlight).status).toBe(404)
    } finally {
      primary.close()
      stale.close()
    }
  })

  it('records raw local activity ONLY when billing_enabled is true and sessionizes with project config', async () => {
    let wall = Date.parse('2026-12-08T10:00:00.000Z')
    const store = new WebStore(':memory:', { hostName: 'kasadis-gem', now: () => wall })
    try {
      store.upsertProjectSettings('seeyousunday', {
        billingEnabled: true,
        billingClient: 'Mara Events',
        billingRates: { default: 150, 'nate@example.com': 120 },
        billingRoundMin: 10,
        billingIdleMin: 8,
      })
      store.upsertProjectSettings('aico', { billingEnabled: false })

      const registry = makeRegistry()
      const users = makeUsers()
      const recorder = new TimeActivityRecorder({
        store,
        registry,
        users: () => users,
        now: () => wall,
        throttleMs: 30_000,
      })

      // Non-billing project records nothing.
      expect(
        recorder.record({
          projectId: 'aico',
          userEmail: OWNER.email,
          kind: 'ws_input',
          sessionId: 's1',
        }),
      ).toBe(false)
      expect(store.listTimeActivity({ projectId: 'aico' })).toHaveLength(0)

      expect(
        recorder.record({
          projectId: 'seeyousunday',
          userEmail: OWNER.email,
          kind: 'ws_visible',
          sessionId: 's1',
        }),
      ).toBe(false)
      // Billing-enabled project records and throttles rapid ws_input bursts.
      expect(
        recorder.record({
          projectId: 'seeyousunday',
          userEmail: OWNER.email,
          kind: 'ws_input',
          sessionId: 's1',
        }),
      ).toBe(true)
      const lookup = vi.spyOn(store, 'billingEnabled')
      wall += 5_000 // within 30s throttle
      expect(
        recorder.record({
          projectId: 'seeyousunday',
          userEmail: OWNER.email,
          kind: 'ws_input',
          sessionId: 's1',
        }),
      ).toBe(false)
      expect(lookup).not.toHaveBeenCalled()
      lookup.mockRestore()
      wall += 7 * 60_000 // 7m later (<= 8m idleMin) -> merges into same block
      expect(
        recorder.record({
          projectId: 'seeyousunday',
          userEmail: OWNER.email,
          kind: 'change_review',
          ref: 'seeyousunday:abc1234',
        }),
      ).toBe(true)

      const tether = {
        history: async () => ({
          items: [
            {
              id: 'agent-1',
              tool: 'codex',
              parentId: null,
              project: 'seeyousunday',
              cwd: '/srv/workspaces/projects/seeyousunday',
              model: 'gpt',
              startedAt: Date.parse('2026-12-08T06:00:00.000Z'),
              endedAt: Date.parse('2026-12-08T07:15:00.000Z'),
              outcome: 'done',
              tokens: { input: 10, cacheRead: 0, cacheWrite: 0, output: 10 },
              toolCalls: 2,
              filesWritten: 1,
            },
          ],
          next: null,
        }),
      } as unknown as Pick<TetherClient, 'history'>

      const router = new Router()
      registerTimeApi(router, {
        store,
        registry,
        hostName: 'kasadis-gem',
        tether,
        users: () => users,
        now: () => wall,
      })

      const res = await invoke(
        router,
        'GET',
        '/api/time/projects/seeyousunday?from=2026-12-07&to=2026-12-13',
        { user: OWNER },
      )
      expect(res.status).toBe(200)
      const entries = res.body.entries as Array<Record<string, unknown>>
      expect(entries).toHaveLength(1)
      expect(entries[0]).toMatchObject({
        raw_minutes: 8,
        billable_minutes: 10, // project billing_round_min = 10
        effective_minutes: 10,
        status: 'draft',
        source: 'auto',
      })
      expect(entries[0].sources).toEqual(['ws_input', 'change_review'])

      const agentHours = res.body.agent_hours as Array<Record<string, unknown>>
      expect(agentHours).toHaveLength(1)
      expect(agentHours[0]).toMatchObject({
        day: '2026-12-08',
        unattended_minutes: 75,
        rounded_minutes: 80, // 75m rounded up to 10m increment
        included: false,
      })

      const draft = await invoke(router, 'POST', '/api/time/projects/seeyousunday/entries', {
        user: OWNER,
        body: {
          started_at: agentHours[0].started_at,
          raw_minutes: agentHours[0].unattended_minutes,
          source: 'agent',
          source_ref: 'agent:2026-12-08',
          billable: true,
        },
      })
      expect(draft.body).toMatchObject({
        status: 'draft',
        billable: true,
        billable_minutes: agentHours[0].rounded_minutes,
        raw_minutes: 75,
      })

      // Non-billing project refuses GET /api/time/projects/aico.
      const nonBilling = await invoke(router, 'GET', '/api/time/projects/aico', { user: OWNER })
      expect(nonBilling.status).toBe(400)
    } finally {
      store.close()
    }
  })

  it('previews grouped suggestions for 34 draft human sessions without changing the retainer invoice', async () => {
    const at = Date.parse('2026-12-08T10:00:00.000Z')
    const store = new WebStore(':memory:', { hostName: 'example', now: () => at })
    try {
      store.upsertProjectSettings('seeyousunday', {
        billingEnabled: true,
        billingBaseRateCents: 12500,
        billingRoundMin: 15,
        billingIdleMin: 5,
        billingRetainerCents: 300000,
        billingRetainerIncludesHours: true,
        billingRecurringExpenses: [
          {
            id: 'hosting',
            description: 'Hosting',
            amountCents: 40000,
            active: true,
            category: 'Web',
          },
        ],
      })
      const router = new Router()
      const description = 'Guests can change their reservation.'
      const otherOutcome = 'Booked dates are hidden from the calendar.'
      const draftWork = vi.fn(async () => ({
        items: [
          ...[0, 1, 2].map((index) => ({
            index,
            kind: 'outcome',
            title: 'Reservations',
            description: index === 1 ? otherOutcome : description,
          })),
          { index: 3, kind: 'uncertain', title: 'Unverified', description: 'Possibly complete' },
        ],
      }))
      registerTimeApi(router, {
        store,
        registry: makeRegistry(),
        hostName: 'example',
        now: () => at,
        draftWork,
        users: makeUsers,
      })
      for (let i = 0; i < 34; ++i) {
        store.recordTimeActivity({
          projectId: 'seeyousunday',
          userEmail: (i % 2 ? OWNER : NATE).email as string,
          at: at - (34 - i) * 3600000,
          kind: i < 4 ? 'git_commit' : 'ws_input',
          ref: 'sample' + i,
          metaJson: i < 4 ? JSON.stringify({ subject: 'Allow reservation changes' }) : null,
        })
      }
      const post = (path: string, body: unknown) =>
        invoke(router, 'POST', base + path, { user: OWNER, body })
      const list = await invoke(router, 'GET', base + '?from=2026-12-01&to=2026-12-31', {
        user: OWNER,
      })
      expect(list.body.entries).toHaveLength(34)
      expect(
        (
          await post('/suggest-work', {
            from: december.range_start,
            to: december.range_end,
            automatic: true,
          })
        ).body,
      ).toEqual({ updated: 3 })
      store.recordTimeActivity({
        projectId: 'seeyousunday',
        userEmail: OWNER.email as string,
        at,
        kind: 'ws_input',
      })
      const before = store.listTimeEntries()
      const bill = { ...december, includeRetainer: true, recurringExpenseIds: ['hosting'] }
      for (const options of [bill, { ...bill, include_drafts: true }]) {
        const { body } = await post('/invoices/preview', options)
        expect(body).toMatchObject({
          ok: true,
          draftCount: 35,
          reviewCount: 0,
          draftInvoice: {
            total_minutes: 525,
            total_cents: 340000,
            retainer_summary: { used_minutes: 525, remaining_minutes: 915 },
            presentation: {
              deliverables: [
                { title: 'Reservations', minutes: 45 },
                {
                  title: 'Project planning',
                  minutes: 480,
                  description: expect.stringContaining('Reviewed'),
                },
              ],
            },
          },
          behindPeers: [{ email: NATE.email }],
          pending: {
            minutes: 525,
            unconfirmedCount: 35,
            summary: description + ' ' + otherOutcome,
            deliverables: [{ title: 'Reservations', minutes: 45, description, count: 3 }],
          },
          invoice: {
            total_minutes: 0,
            total_cents: 340000,
            line_items: [],
            retainer_summary: { used_minutes: 0, overage_minutes: 0 },
            presentation: { summary: '', deliverables: [] },
          },
        })
        expect(JSON.stringify(body.invoice)).not.toContain(description)
        const rows = (body.pending as { entries: { needsRefresh: boolean }[] }).entries
        expect(rows).toHaveLength(35)
        expect(rows.filter((row) => row.needsRefresh)).toHaveLength(1)
        expect(JSON.stringify(body)).not.toMatch(
          /Allow reservation|Unverified|Possibly complete|meta_json|sample0/,
        )
      }
      for (const scope of [{ people: [] }, { includeTimeEntries: false }, { entry_ids: [] }]) {
        const { body } = await post('/invoices/preview', { ...bill, ...scope })
        expect(body).toMatchObject({ draftCount: 0, reviewCount: 0 })
        expect(body.pending).toBeUndefined()
        expect(body.draftInvoice).toBeUndefined()
      }
      const scoped = { ...bill, people: [OWNER.email] }
      expect((await post('/invoices/preview', scoped)).body).toMatchObject({
        draftCount: 18,
        draftInvoice: { total_minutes: 270 },
        pending: { minutes: 270, deliverables: [{ minutes: 15 }] },
      })
      const noEvidence = { ...december, entry_ids: [before[3].id, before[5].id] }
      expect((await post('/invoices/preview', noEvidence)).body).toMatchObject({
        ok: false,
        error: 'work_review',
        draftInvoice: {
          total_minutes: 30,
          presentation: { deliverables: [{ title: 'Project planning', minutes: 30 }] },
        },
        draftCount: 2,
        pending: { minutes: 30, unconfirmedCount: 2, summary: '', deliverables: [] },
      })
      expect(draftWork).toHaveBeenCalledTimes(1)
      expect(store.listTimeEntries()).toEqual(before)
      expect(store.listInvoices()).toEqual([])

      // Re-check saved suggestions against the current client list.
      store.upsertProjectSettings('secret-client', { billingClient: 'Reservations' })
      const foreign = await post('/invoices/preview', bill)
      expect(foreign.body.pending).toMatchObject({ summary: '', deliverables: [] })
      expect(JSON.stringify(foreign.body)).not.toMatch(
        /Reservations|Booked dates|Guests can change/,
      )
      store.upsertProjectSettings('secret-client', { billingClient: 'Other Lodge' })

      // Revalidate when the evidence, project overlap, or owner decision changes.
      const [stale, mixed, excluded] = before
      store.recordTimeActivity({
        projectId: 'seeyousunday',
        userEmail: stale.user_email,
        kind: 'git_commit',
        at: Date.parse(stale.started_at),
        ref: 'changed',
        metaJson: JSON.stringify({ subject: 'Restore prior dates' }),
      })
      store.recordTimeActivity({
        projectId: 'aico',
        userEmail: mixed.user_email,
        kind: 'ws_input',
        at: Date.parse(mixed.started_at),
      })
      const { body } = await post('/invoices/preview', bill)
      const rows = (body.pending as { entries: { id: string; revision: string }[] }).entries
      expect(rows.some((row) => row.id === mixed.id)).toBe(false)
      expect(
        (
          await post('/work/' + excluded.id, {
            state: 'excluded',
            revision: rows.find((row) => row.id === excluded.id)?.revision,
          })
        ).status,
      ).toBe(200)
      const checked = await post('/invoices/preview', bill)
      expect(checked.body.pending).toMatchObject({ summary: '', deliverables: [] })
      expect(JSON.stringify(checked.body)).not.toMatch(
        /Booked dates|Guests can change|Restore prior/,
      )
      expect(JSON.stringify(checked.body.pending)).not.toContain(excluded.id)
      expect(JSON.stringify(checked.body.draftInvoice)).not.toContain(excluded.id)
      expect(JSON.stringify(checked.body.draftInvoice)).not.toContain(mixed.id)
    } finally {
      store.close()
    }
  })

  it('keeps pending human work separate from approved charges, rollover and locks', async () => {
    const store = new WebStore(':memory:', { hostName: 'example' })
    try {
      store.upsertProjectSettings('seeyousunday', {
        billingEnabled: true,
        billingRetainerCents: 300000,
        billingBaseRateCents: 12500,
        billingRetainerIncludesHours: true,
        billingRetainerRollover: true,
        billingRoundMin: 15,
      })
      const router = new Router()
      registerTimeApi(router, { store, registry: makeRegistry(), hostName: 'example' })
      const post = (path: string, body: unknown) =>
        invoke(router, 'POST', base + path, { user: OWNER, body })
      const add = async (day: number, status: string, minutes: number) => {
        const response = await post('/entries', {
          started_at: '2026-12-0' + day + 'T10:00:00Z',
          status,
          raw_minutes: minutes,
          note: 'Private scratchpad',
        })
        return String(response.body.id)
      }
      const approved = await add(1, 'approved', 1380)
      const draft = await add(2, 'draft', 120)
      await readyWork(router, [approved])
      const list = await invoke(router, 'GET', base + '?from=2026-12-01&to=2026-12-31', {
        user: OWNER,
      })
      const [, row] = list.body.entries as { review: { revision: string } }[]
      expect(
        (
          await post('/work/' + draft, {
            state: 'ready',
            revision: row.review.revision,
            title: 'Calendar',
            description: 'Blocked reserved dates.',
          })
        ).status,
      ).toBe(200)
      const bill = { ...december, includeRetainer: true }
      const preview = await post('/invoices/preview', bill)
      expect(preview.body).toMatchObject({
        draftCount: 1,
        reviewCount: 0,
        blockingCount: 0,
        invoice: {
          total_minutes: 1380,
          retainer_summary: { used_minutes: 1380, remaining_minutes: 60, overage_minutes: 0 },
          presentation: { summary: 'Made payment confirmation easier to understand.' },
        },
        pending: { minutes: 120, unconfirmedCount: 0, summary: 'Blocked reserved dates.' },
      })
      expect(JSON.stringify(preview.body)).not.toContain('Private scratchpad')
      const proposal = {
        summary: 'Blocked reserved dates.',
        summarySources: [
          (preview.body.pending as { entries: { outcomeKey: string }[] }).entries[0].outcomeKey,
        ],
      }
      expect((await post('/invoices/preview', { ...bill, ...proposal })).status).toBe(409)
      expect((await post('/invoices', { ...bill, ...proposal })).status).toBe(409)
      for (const scope of [{ include_drafts: true }, { entry_ids: [approved, draft] }]) {
        const selected = { ...bill, ...scope }
        expect((await post('/invoices/preview', selected)).body).toMatchObject({
          blockingCount: 1,
          invoice: { total_minutes: 1380, total_cents: 300000 },
        })
        expect((await post('/invoices', selected)).status).toBe(409)
      }
      const issued = await post('/invoices', { ...bill, revision: preview.body.revision })
      expect(issued.status).toBe(200)
      expect(issued.body.invoice).toMatchObject({
        total_minutes: 1380,
        line_items: [{ entry_id: approved }],
      })
      expect(JSON.stringify(issued.body)).not.toContain('Blocked reserved')
      expect(store.getTimeEntry(draft)?.status).toBe('draft')
      expect(store.getTimeEntry(approved)?.status).toBe('invoiced')
      const rowRevision = (preview.body.pending as { entries: { revision: string }[] }).entries[0]
        .revision
      const approve = await invoke(router, 'PATCH', '/api/time/entries/' + draft, {
        user: OWNER,
        body: { status: 'approved', revision: rowRevision },
      })
      expect(approve.status).toBe(200)
      expect((await post('/invoices/preview', { ...december, ...proposal })).status).toBe(200)
      expect((await post('/invoices/preview', december)).body).toMatchObject({
        draftCount: 0,
        reviewCount: 0,
        invoice: { total_minutes: 120, presentation: { summary: 'Blocked reserved dates.' } },
      })
    } finally {
      store.close()
    }
  })

  it('requires approval and human review, protects private notes and rechecks the preview revision', async () => {
    const at = Date.parse('2026-12-08T10:00:00.000Z')
    const store = new WebStore(':memory:', { hostName: 'example', now: () => at })
    try {
      store.upsertProjectSettings('seeyousunday', {
        billingEnabled: true,
        billingRates: { default: 120 },
        billingRoundMin: 15,
        billingRetainerCents: 300000,
      })
      const router = new Router()
      const draftWork = vi.fn(async () => ({
        items: [
          {
            index: 0,
            kind: 'outcome',
            title: 'Checkout',
            description: 'Added payment confirmation.',
          },
        ],
      }))
      registerTimeApi(router, {
        store,
        registry: makeRegistry(),
        hostName: 'example',
        now: () => at,
        draftWork,
      })
      const post = (path: string, body: unknown, user = OWNER) =>
        invoke(router, 'POST', base + path, { user, body })
      for (const path of ['/invoice-preferences', '/suggest-work', '/work/anything'])
        expect((await post(path, {}, NATE)).status).toBe(403)
      const range = { from: december.range_start, to: december.range_end }
      store.recordTimeActivity({
        projectId: 'seeyousunday',
        userEmail: OWNER.email as string,
        kind: 'git_commit',
        at,
        ref: 'fake',
        metaJson: JSON.stringify({ subject: 'Add payment confirmation' }),
      })
      const listing = await invoke(
        router,
        'GET',
        base + '?from=' + range.from + '&to=' + range.to,
        { user: OWNER },
      )
      const [entry] = listing.body.entries as { id: string }[]
      const patch = (body: unknown) =>
        invoke(router, 'PATCH', '/api/time/entries/' + entry.id, { user: OWNER, body })
      expect((await post('/suggest-work', range)).body).toEqual({ updated: 1 })
      expect(draftWork).toHaveBeenCalledWith([['Add payment confirmation']], expect.any(String))
      const body = { ...december, includeRetainer: true }
      const first = await post('/invoices/preview', body)
      expect(first.body).toMatchObject({
        draftCount: 1,
        reviewCount: 0,
        pending: { summary: 'Added payment confirmation.' },
      })
      const revision = (first.body.pending as { entries: { revision: string }[] }).entries[0]
        .revision
      expect(
        (await patch({ note: 'Internal session 123', status: 'approved', revision })).status,
      ).toBe(200)
      expect((await patch({ status: 'draft', revision })).status).toBe(409)
      expect((await post('/invoices/preview', body)).body).toMatchObject({
        ok: true,
        draftCount: 0,
        reviewCount: 1,
        pending: { summary: 'Added payment confirmation.', minutes: 0, approvedMinutes: 15 },
        invoice: { total_minutes: 0 },
      })
      expect((await post('/invoices', body)).status).toBe(409)
      await readyWork(router, [entry.id])
      expect(
        (await post('/invoices/preview', { ...body, summary: 'Internal SSH session' })).status,
      ).toBe(422)
      const preview = await post('/invoices/preview', body)
      expect(preview.body).toMatchObject({
        ok: true,
        reviewCount: 0,
        invoice: { total_minutes: 15 },
      })
      expect(JSON.stringify(preview.body)).not.toContain('Internal session')
      expect((await patch({ adjustment_min: 10 })).status).toBe(200)
      expect((await post('/invoices', { ...body, revision: preview.body.revision })).status).toBe(
        409,
      )
      const agent = {
        started_at: '2026-12-09T12:00:00Z',
        raw_minutes: 60,
        source: 'agent',
        source_ref: 'agent:2026-12-09',
      }
      expect((await post('/entries', { ...agent, status: 'approved' })).status).toBe(422)
      const added = await post('/entries', agent)
      const id = String(added.body.id)
      await readyWork(router, [id])
      const all = { ...body, include_drafts: true, entry_ids: [entry.id, id] }
      const withAgent = (await post('/invoices/preview', all)).body
      expect(withAgent.pending).toBeUndefined()
      expect(withAgent).toMatchObject({
        ok: true,
        draftCount: 1,
        invoice: { total_minutes: 25 },
      })
      expect((await post('/invoices', all)).status).toBe(409)
      expect(store.listInvoices()).toEqual([])
      expect(store.getTimeEntry(id)?.status).toBe('draft')
    } finally {
      store.close()
    }
  })

  it('shares setup only by explicit payer link and keeps private paperwork out of client and CPA views', async () => {
    const now = () => Date.parse('2028-01-18T13:00:00Z')
    const store = new WebStore(':memory:', { hostName: 'sample', now })
    const router = new Router()
    const next = '/api/time/projects/aico'
    const setup = base + '/onboarding'
    const get = (url: string) => invoke(router, 'GET', url, { user: OWNER })
    const post = (url: string, body: unknown) => invoke(router, 'POST', url, { user: OWNER, body })
    try {
      registerTimeApi(router, { store, registry: makeRegistry(), hostName: 'sample', now })
      expect((await get('/api/billing')).status).toBe(404)
      expect((await post('/api/billing/tax-payment', {})).status).toBe(404)
      for (const id of ['seeyousunday', 'aico'])
        store.upsertProjectSettings(id, {
          billingEnabled: true,
          billingClient: 'Lakeside',
          billingRole: 'Product engineer',
          billingRates: { default: 125 },
          billingRetainerCents: 300000,
        })
      for (const path of [setup, '/api/billing', '/api/billing/csv'])
        expect((await invoke(router, 'GET', path, { user: NATE })).status).toBe(403)
      for (const path of [
        setup + '/associate',
        setup + '/step',
        '/api/billing/tax-payment',
        '/api/billing/checklist',
        '/api/billing/form',
      ])
        expect((await invoke(router, 'POST', path, { user: NATE, body: {} })).status).toBe(403)
      const empty = await get(setup)
      expect(empty.body).toMatchObject({
        payer: null,
        choices: [],
        role: 'Product engineer',
        effective_rate_cents: 12500,
        w9: expect.stringContaining('www.irs.gov'),
      })
      expect(store.listOwnerBilling('step')).toEqual([])
      const associate = async (path: string) => {
        expect((await post(path + '/onboarding/associate', { name: 'Lakeside' })).status).toBe(200)
        return ((await get(path + '/onboarding')).body.payer as { id: string }).id
      }
      const first = await associate(base)
      const other = await associate(next)
      expect(first).not.toBe(other)
      const mark = {
        payer_id: first,
        item: 'w9_completed',
        date: '2027-12-10',
        reference: 'Vault / Lakeside paperwork',
      }
      for (const bad of [
        'https://example.test/share',
        '123-45-6789',
        '12-3456789',
        'token abc',
        '//files',
        'my.site',
        'secret',
        'key=abc',
        'bearer private',
      ]) {
        expect((await post(setup + '/step', { ...mark, reference: bad })).status).toBe(422)
      }
      expect((await post(setup + '/step', mark)).status).toBe(200)
      const nextSetup = next + '/onboarding'
      expect((await get(nextSetup)).body.payer).toMatchObject({
        checklist: { w9_completed: { date: null } },
      })
      expect((await post(nextSetup + '/associate', { payer_id: first })).status).toBe(200)
      expect((await get(nextSetup)).body.payer).toMatchObject({
        checklist: {
          w9_completed: { date: mark.date, reference: mark.reference },
          w9_supplied: { date: null },
        },
      })
      expect((await post(nextSetup + '/step', { ...mark, payer_id: other })).status).toBe(409)
      expect((await post(nextSetup + '/step', { ...mark, date: null })).status).toBe(200)
      expect((await get(setup)).body.payer).toMatchObject({
        checklist: { w9_completed: { date: null } },
      })
      const issued = await post(base + '/invoices', {
        range_start: '2027-12-01',
        range_end: '2027-12-31',
        includeRetainer: true,
        includeTimeEntries: false,
      })
      expect(issued.status).toBe(200)
      expect(JSON.stringify(issued.body)).not.toMatch(
        /Vault|paperwork|payer_id|w9|1099|tax_payment/i,
      )
      const invoice = issued.body.invoice as Record<string, unknown>
      const paid = { status: 'paid', paid_on: '2027-12-31', invoice_id: invoice.id }
      expect((await post(base + '/owner-billing/payment', paid)).status).toBe(200)
      const path = '/api/billing?year=2027'
      const prior = (await get(path)).body
      expect(prior).toMatchObject({
        totals: { received_cents: 300000, reserve_cents: 90000 },
        remaining_cents: 90000,
        payers: [{ id: first, totals: { received_cents: 300000 } }],
      })
      expect((prior.periods as { due: string }[])[3].due).toBe('2028-01-18')
      expect((await get('/api/billing')).body.review_year).toBe(2027)
      const payment = { tax_year: 2027, paid_on: '2028-01-18', quarter: 4, amount_cents: 51000 }
      expect((await post('/api/billing/tax-payment', payment)).status).toBe(200)
      const checklist = { year: 2027, item: 'receipts', date: '2028-01-18' }
      expect((await post('/api/billing/checklist', checklist)).status).toBe(200)
      const form = {
        payer_id: first,
        year: 2027,
        expected: true,
        received_on: '2028-01-17',
        amount_cents: 295000,
        reviewed_on: '2028-01-18',
      }
      expect((await post('/api/billing/form', { ...form, received_on: null })).status).toBe(422)
      expect((await post('/api/billing/form', form)).status).toBe(200)
      const updated = (await get(path)).body
      expect(updated).toMatchObject({
        tax_paid_cents: 51000,
        remaining_cents: 39000,
        totals: { net_cents: 300000, cost_cents: 0 },
        checklist: { receipts: checklist.date, filed: null },
        payers: [
          {
            form: { amount_cents: 295000, reviewed_on: form.reviewed_on },
            totals: { received_cents: 300000 },
          },
        ],
      })
      expect((await get('/api/billing')).body).toMatchObject({
        year: 2028,
        tax_paid_cents: 0,
        checklist: { receipts: null },
      })
      const csv = (await get('/api/billing/csv?year=2027')).body.csv
      expect(csv).toContain(invoice.id)
      expect(csv).toContain(invoice.display_number)
      expect(csv).toContain('510.00')
      expect(csv).toContain('2950.00')
      expect(csv).not.toMatch(/Lakeside|paperwork|vault|w9|reviewed_on|payer_id/i)
      const id = (updated.tax_payments as { id: string }[])[0].id
      expect(
        (await post('/api/billing/tax-payment', { ...payment, id, amount_cents: 110000 })).status,
      ).toBe(200)
      expect((await get(path)).body.remaining_cents).toBe(0)
      expect((await post('/api/billing/tax-payment', { id, void: true })).status).toBe(200)
      expect((await post('/api/billing/checklist', { ...checklist, date: null })).status).toBe(200)
      expect((await get(path)).body).toMatchObject({
        remaining_cents: 90000,
        checklist: { receipts: null },
      })
      expect((await post(nextSetup + '/associate', { payer_id: null })).status).toBe(200)
      expect((await get(nextSetup)).body.payer).toBeNull()
      expect((await get(path)).body.payers).toHaveLength(2)
    } finally {
      store.close()
    }
  })

  it('keeps the owner calendar year through local midnight on a UTC hub', async () => {
    vi.stubEnv('TZ', 'America/New_York')
    let clock = Date.parse('2027-01-01T01:00:00Z')
    const now = () => clock
    const store = new WebStore(':memory:', { hostName: 'sample', now })
    try {
      store.upsertProjectSettings('seeyousunday', { billingEnabled: true })
      const router = new Router()
      registerTimeApi(router, { store, registry: makeRegistry(), hostName: 'sample', now })
      const report = () => invoke(router, 'GET', base + '/owner-billing', { user: OWNER })
      expect((await report()).body).toMatchObject({ year: 2026, today: '2026-12-31' })
      const cost = () =>
        invoke(router, 'POST', base + '/owner-billing/cost', {
          user: OWNER,
          body: { description: 'Materials', amount_cents: 1250, incurred_on: '2027-01-01' },
        })
      expect((await cost()).status).toBe(422)
      clock = Date.parse('2027-01-01T05:00:00Z')
      expect((await cost()).status).toBe(200)
      expect((await report()).body).toMatchObject({
        year: 2027,
        today: '2027-01-01',
        totals: { cost_cents: 1250 },
      })
    } finally {
      store.close()
      vi.unstubAllEnvs()
    }
  })
  it('records expense payments once and applies them only to later frozen statements', async () => {
    const now = () => Date.parse('2026-12-14T16:00:00Z')
    const store = new WebStore(':memory:', { hostName: 'one', now })
    const peer = new WebStore(':memory:', { hostName: 'two', now })
    const earlyPeer = new WebStore(':memory:', { hostName: 'early', now })
    try {
      store.upsertProjectSettings('seeyousunday', { billingEnabled: true, billingClient: 'Client' })
      store.upsertProjectSettings('aico', { billingEnabled: true })
      const dir = makeTempDir('aico-expense-receipt-state-')
      const remote = join(dir, 'state.git')
      execFileSync('git', ['init', '--bare', '-b', 'main', remote])
      const stateSync = new CollabStateSync({
        dataDir: join(dir, 'hub'),
        configPath: join(dir, 'config.json'),
        hostName: 'one',
        store,
        allowLocalRepo: true,
        now,
      })
      stateSync.updateConfig({ repoUrl: remote, personId: 'owner' })
      const router = new Router()
      registerTimeApi(router, {
        store,
        registry: makeRegistry(),
        hostName: 'one',
        now,
        collabStateSync: stateSync,
      })
      const post = (path: string, body: unknown, user = OWNER) =>
        invoke(router, 'POST', base + path, { user, body })
      const get = (path: string, user = OWNER) => invoke(router, 'GET', base + path, { user })
      const root = '/owner-billing'
      const receipt = { id: 'receipt-one', amount_cents: 7000, received_on: '2026-12-10' }
      expect((await post(root + '/expense-receipt', receipt, NATE)).status).toBe(403)
      expect((await get(root, NATE)).status).toBe(403)
      expect(
        (await post(root + '/expense-receipt', { ...receipt, received_on: '2026-02-30' })).status,
      ).toBe(422)
      expect((await post(root + '/expense-receipt', receipt)).status).toBe(200)
      expect((await post(root + '/expense-receipt', receipt)).status).toBe(200)
      expect(
        (await post(root + '/expense-receipt', { ...receipt, amount_cents: 8000 })).status,
      ).toBe(409)
      expect((await get(root)).body).toMatchObject({
        expense_receipts: [receipt],
        expense_credit_cents: 7000,
        totals: {
          received_cents: 7000,
          reimbursement_cents: 7000,
          service_cents: 0,
          cost_cents: 0,
        },
      })
      const firstExpense = await post('/expenses', {
        incurred_on: '2026-12-03',
        amount_cents: 10000,
        description: 'Materials',
        status: 'approved',
      })
      expect(firstExpense.status).toBe(200)
      const bill = {
        range_start: '2026-12-01',
        range_end: '2026-12-07',
        includeTimeEntries: false,
        includeRetainer: false,
        expenseIds: [firstExpense.body.id],
      }
      const preview = (await post('/invoices/preview', bill)).body
      expect(preview).toMatchObject({ ok: true })
      expect(preview.invoice).toMatchObject({
        expenses_cents: 10000,
        expense_credit_cents: 7000,
        total_cents: 3000,
        discount_cents: 0,
      })
      expect(
        (
          await post(root + '/expense-receipt', {
            id: 'receipt-extra',
            amount_cents: 1000,
            received_on: '2026-12-10',
          })
        ).status,
      ).toBe(200)
      expect((await post('/invoices', { ...bill, revision: preview.revision })).status).toBe(409)
      const updated = (await post('/invoices/preview', bill)).body
      const issued = (await post('/invoices', { ...bill, revision: updated.revision })).body
        .invoice as { id: string }
      expect(issued).toMatchObject({ expense_credit_cents: 8000, total_cents: 2000 })
      const locked = store.getInvoice(issued.id)
      const mirrored = stateSync
        .readInvoices('seeyousunday')
        .find((invoice) => invoice.id === issued.id)!
      expect(mirrored).not.toHaveProperty('expense_credit_cents')
      expect(mirrored.owner_invoice_sync_required).toBe(true)
      expect(mirrored).toMatchObject({
        expenses_cents: 10000,
        subtotal_cents: 10000,
        total_cents: 10000,
        discount_cents: 0,
      })
      expect((await get(root)).body.expense_credit_cents).toBe(0)
      expect(
        (
          await post(root + '/payment', {
            invoice_id: issued.id,
            status: 'paid',
            paid_on: '2026-12-14',
          })
        ).status,
      ).toBe(200)
      const later = { id: 'receipt-two', amount_cents: 10000, received_on: '2026-12-14' }
      expect((await post(root + '/expense-receipt', later)).status).toBe(200)
      expect(store.getInvoice(issued.id)).toEqual(locked)
      const readback = await invoke(router, 'GET', '/api/time/invoices/' + issued.id, {
        user: OWNER,
      })
      expect(readback.body.invoice).toMatchObject({ expense_credit_cents: 8000, total_cents: 2000 })
      const secondExpense = await post('/expenses', {
        incurred_on: '2026-12-09',
        amount_cents: 4000,
        description: 'Supplies',
        status: 'approved',
      })
      expect(secondExpense.status).toBe(200)
      const next = {
        ...bill,
        range_start: '2026-12-08',
        range_end: '2026-12-14',
        expenseIds: [secondExpense.body.id],
      }
      const nextPreview = (await post('/invoices/preview', next)).body
      expect(nextPreview.invoice).toMatchObject({
        expenses_cents: 4000,
        expense_credit_cents: 4000,
        total_cents: 0,
      })
      expect((await post('/invoices', { ...next, revision: nextPreview.revision })).status).toBe(
        200,
      )
      expect(
        (
          await invoke(router, 'POST', '/api/time/projects/aico/owner-billing/expense-receipt', {
            user: OWNER,
            body: { id: 'other-project', amount_cents: 9999, received_on: '2026-12-14' },
          })
        ).status,
      ).toBe(200)
      expect(
        (await invoke(router, 'GET', '/api/billing', { user: OWNER })).body.totals,
      ).toMatchObject({ received_cents: 29999 })
      const report = (await get(root)).body
      expect(report).toMatchObject({
        expense_credit_cents: 6000,
        totals: {
          received_cents: 20000,
          reimbursement_cents: 20000,
          service_cents: 0,
          cost_cents: 0,
        },
      })
      const csv = (await get(root + '/csv?year=2026')).body.csv as string
      expect(csv.match(/Expense payment/g)).toHaveLength(3)
      expect(csv).not.toContain('aico')
      // The shared redacted invoice can arrive before the private owner row.
      // Do not spend funds based on that incomplete view.
      const page = changesSince(store.syncHandle(), 0, 200).rows
      applyPage(
        earlyPeer.syncHandle(),
        page.filter((entry) => entry.table !== 'invoices'),
      )
      const earlyRouter = new Router()
      registerTimeApi(earlyRouter, {
        store: earlyPeer,
        registry: makeRegistry(),
        hostName: 'early',
        now,
        collabStateSync: stateSync,
      })
      expect((await invoke(earlyRouter, 'GET', base + root, { user: OWNER })).status).toBe(409)
      expect((await invoke(earlyRouter, 'GET', '/api/billing/csv', { user: OWNER })).status).toBe(
        409,
      )
      expect((await invoke(earlyRouter, 'GET', base + '/invoices', { user: OWNER })).status).toBe(
        409,
      )
      expect(
        (await invoke(earlyRouter, 'GET', '/api/time/invoices/' + issued.id, { user: OWNER }))
          .status,
      ).toBe(409)
      const earlyExpense = await invoke(earlyRouter, 'POST', base + '/expenses', {
        user: OWNER,
        body: {
          incurred_on: '2026-12-14',
          amount_cents: 3000,
          description: 'Materials',
          status: 'approved',
        },
      })
      const earlyBill = {
        range_start: '2026-12-14',
        range_end: '2026-12-14',
        includeTimeEntries: false,
        includeRetainer: false,
        expenseIds: [earlyExpense.body.id],
      }
      expect(
        (
          await invoke(earlyRouter, 'POST', base + '/invoices/preview', {
            user: OWNER,
            body: earlyBill,
          })
        ).status,
      ).toBe(409)
      applyPage(
        earlyPeer.syncHandle(),
        page.filter((entry) => entry.table === 'invoices'),
      )
      expect((await invoke(earlyRouter, 'GET', base + root, { user: OWNER })).body).toMatchObject({
        expense_credit_cents: 6000,
      })
      expect(
        (await invoke(earlyRouter, 'GET', '/api/time/invoices/' + issued.id, { user: OWNER })).body
          .invoice,
      ).toMatchObject({ expense_credit_cents: 8000, total_cents: 2000 })
      const afterSync = await invoke(earlyRouter, 'POST', base + '/invoices/preview', {
        user: OWNER,
        body: earlyBill,
      })
      expect(afterSync.body.invoice).toMatchObject({ expense_credit_cents: 3000, total_cents: 0 })
      applyPage(peer.syncHandle(), changesSince(store.syncHandle(), 0, 200).rows)
      expect(peer.ownerBilling('expense-receipt:seeyousunday:receipt-one')).toBeTruthy()
      expect(peer.getInvoice(issued.id)).toEqual(locked)
      const peerRouter = new Router()
      registerTimeApi(peerRouter, {
        store: peer,
        registry: makeRegistry(),
        hostName: 'two',
        now,
        collabStateSync: stateSync,
      })
      const synced = await invoke(peerRouter, 'GET', base + root, { user: OWNER })
      expect(synced.body).toMatchObject({
        expense_credit_cents: 6000,
        totals: { received_cents: 20000 },
      })
      const peerInvoice = await invoke(peerRouter, 'GET', '/api/time/invoices/' + issued.id, {
        user: OWNER,
      })
      expect(peerInvoice.body.invoice).toMatchObject({
        expense_credit_cents: 8000,
        total_cents: 2000,
      })
      await stateSync.writeInvoice('unrelated', 'OTHER-2026-001', {
        id: 'OTHER-2026-001',
        project_id: 'unrelated',
        issued_at: '2026-12-14T16:00:00Z',
        owner_invoice_sync_required: true,
      })
      expect((await invoke(peerRouter, 'GET', '/api/billing', { user: OWNER })).status).toBe(200)
      expect(
        createCollaboratorWebFilter({ allowedProjects: 'all' }).allowTable('owner_billing'),
      ).toBe(false)
    } finally {
      earlyPeer.close()
      peer.close()
      store.close()
    }
  })
  it('keeps frozen payee details, payments and actual costs separate on owner hubs', async () => {
    const now = () => Date.parse('2026-12-14T10:00:00Z')
    const store = new WebStore(':memory:', { hostName: 'one', now })
    const peer = new WebStore(':memory:', { hostName: 'two', now })
    try {
      const router = new Router()
      store.upsertProjectSettings('seeyousunday', {
        billingEnabled: true,
        billingClient: 'See You Sunday',
        billingRole: 'Design consultant',
        billingRetainerCents: 300000,
        billingRecurringExpenses: [
          { id: 'hosting', description: 'Website subscription', active: true, amountCents: 40000 },
        ],
      })
      store.upsertProjectSettings('aico', { billingEnabled: true })
      registerTimeApi(router, { store, registry: makeRegistry(), hostName: 'one', now })
      const get = (path: string) => invoke(router, 'GET', base + path, { user: OWNER })
      const post = (path: string, body: unknown) =>
        invoke(router, 'POST', base + path, { user: OWNER, body })
      const profile = '/billing-profile'
      const root = '/owner-billing'
      for (const [method, path] of [
        ['GET', profile],
        ['POST', profile],
        ['GET', root],
        ['GET', root + '/csv'],
        ['POST', root + '/cost'],
        ['POST', root + '/payment'],
        ['POST', root + '/reserve'],
      ]) {
        expect((await invoke(router, method, base + path, { user: NATE })).status).toBe(403)
      }
      expect((await get(profile)).body).toMatchObject({ payee: '', prefix: '' })
      const payee = {
        payee: 'Jamie Stone',
        business: 'Forest Design',
        instructions: 'Please pay by check.',
        terms: 'Net 30',
        contact: 'hello@example.test',
        prefix: 'FD',
      }
      for (const invalid of [
        { instructions: 'W-9 on file' },
        { payee: '123-45-6789' },
        { contact: '12-3456789' },
        { prefix: '!BAD' },
        { terms: 'https://example.test/secret' },
        { business: 'Secret Client' },
      ]) {
        expect((await post(profile, { ...payee, ...invalid })).status).toBe(422)
      }
      expect((await post(profile, payee)).status).toBe(200)
      const bill = {
        ...december,
        includeTimeEntries: false,
        includeRetainer: true,
        recurringExpenseIds: ['hosting'],
      }
      const preview = await post('/invoices/preview', bill)
      expect(preview.body).toMatchObject({
        ok: true,
        invoice: {
          billing_profile: payee,
          total_cents: 340000,
          role_title: 'Design consultant',
          client_name_confirmed: true,
        },
      })
      await post(profile, { ...payee, terms: 'Net 15' })
      expect((await post('/invoices', { ...bill, revision: preview.body.revision })).status).toBe(
        409,
      )
      await post(profile, payee)
      const issued = await post('/invoices', { ...bill, revision: preview.body.revision })
      const invoice = issued.body.invoice as Record<string, unknown>
      expect(invoice).toMatchObject({
        id: 'ONE-2026-001',
        display_number: expect.stringMatching(/^FD-[A-F0-9]+-2026-001$/),
      })
      const id = String(invoice.id)
      const locked = store.getInvoice(id)
      await post(profile, { ...payee, payee: 'Later name' })
      expect((await get(root)).body).toMatchObject({
        invoices: [{ status: 'unpaid', paid_on: null }],
        totals: { received_cents: 0, cost_count: 0, reserve_percent: 30 },
      })
      const payment = { invoice_id: id, status: 'paid', paid_on: '2026-12-14' }
      for (const date of ['2026-02-30', '2026-12-15', null])
        expect((await post(root + '/payment', { ...payment, paid_on: date })).status).toBe(422)
      expect((await post(root + '/payment', payment)).status).toBe(200)
      expect(
        (
          await invoke(router, 'POST', '/api/time/projects/aico/owner-billing/payment', {
            user: OWNER,
            body: payment,
          })
        ).status,
      ).toBe(404)
      expect((await get(root)).body).toMatchObject({
        totals: {
          service_cents: 300000,
          subscription_cents: 40000,
          cost_cents: 0,
          reserve_cents: 102000,
        },
      })
      const cost = { description: 'Supplies', amount_cents: 10000, incurred_on: '2026-12-01' }
      expect((await post(root + '/cost', { ...cost, description: 'EIN for vendor' })).status).toBe(
        422,
      )
      expect((await post(root + '/cost', cost)).status).toBe(200)
      expect((await post(root + '/reserve', { reserve_percent: 101 })).status).toBe(422)
      expect((await post(root + '/reserve', { reserve_percent: 25 })).status).toBe(200)
      const report = (await get(root)).body
      expect(report).toMatchObject({
        invoices: [{ ...{ status: 'paid', paid_on: payment.paid_on } }],
        totals: {
          received_cents: 340000,
          cost_cents: 10000,
          net_cents: 330000,
          reserve_cents: 82500,
        },
      })
      const exportFile = (await get(root + '/csv?year=2026')).body
      expect(exportFile.csv).toContain('Supplies')
      expect(exportFile.csv).not.toMatch(/hello@|Jamie Stone|Net 30|private|reserve_percent/i)
      expect(exportFile.headers).toMatchObject({ 'cache-control': 'private, no-store' })
      expect((await get(root + '?year=2025')).body).toMatchObject({
        totals: { received_cents: 0, cost_cents: 0 },
      })
      const costId = (report.costs as { id: string }[])[0].id
      expect(
        (
          await invoke(router, 'POST', '/api/time/projects/aico/owner-billing/cost', {
            user: OWNER,
            body: { id: costId, void: true },
          })
        ).status,
      ).toBe(404)
      expect((await post(root + '/cost', { ...cost, id: costId, amount_cents: 9000 })).status).toBe(
        200,
      )
      expect((await get(root)).body).toMatchObject({ totals: { cost_cents: 9000 } })
      expect((await post(root + '/cost', { id: costId, void: true })).status).toBe(200)
      expect(
        (await post(root + '/payment', { ...payment, status: 'unknown', paid_on: null })).status,
      ).toBe(200)
      expect((await get(root)).body).toMatchObject({
        totals: { received_cents: 0, cost_count: 0, unknown_payments: 1 },
      })
      expect(store.getInvoice(id)).toEqual(locked)
      const reopened = await invoke(router, 'GET', '/api/time/invoices/' + id, { user: OWNER })
      expect(reopened.body.invoice).toMatchObject({
        billing_profile: payee,
        display_number: invoice.display_number,
      })
      expect(JSON.stringify(reopened.body.invoice)).not.toMatch(
        /Supplies|reserve|paid_on|Later name/,
      )
      expect(
        createCollaboratorWebFilter({ allowedProjects: 'all' }).allowTable('owner_billing'),
      ).toBe(false)
      applyPage(peer.syncHandle(), changesSince(store.syncHandle(), 0, 200).rows)
      expect(peer.ownerBilling('reserve')).toBe('25')
      expect(peer.getInvoice(id)).toEqual(locked)
    } finally {
      peer.close()
      store.close()
    }
  })

  it('enforces collaborator isolation (own entries only, cannot edit others or invoiced, cannot issue invoices)', async () => {
    const nowMs = Date.parse('2026-12-10T12:00:00.000Z')
    const store = new WebStore(':memory:', { hostName: 'kasadis-gem', now: () => nowMs })
    try {
      store.upsertProjectSettings('seeyousunday', {
        billingEnabled: true,
        billingClient: 'Mara Events',
        billingRates: { default: 150, 'nate@example.com': 120 },
        billingRoundMin: 15,
        billingIdleMin: 5,
      })
      store.upsertProjectSettings('secret-client', { billingEnabled: true })

      const ownerEntry = store.createTimeEntry({
        projectId: 'seeyousunday',
        userEmail: OWNER.email as string,
        userName: OWNER.name,
        startedAt: '2026-12-08T10:00:00.000Z',
        endedAt: '2026-12-08T10:45:00.000Z',
        rawMinutes: 45,
        billableMinutes: 45,
        source: 'manual',
        note: 'Owner work',
      })
      const nateEntry = store.createTimeEntry({
        projectId: 'seeyousunday',
        userEmail: NATE.email as string,
        userName: NATE.name,
        startedAt: '2026-12-09T10:00:00.000Z',
        endedAt: '2026-12-09T11:00:00.000Z',
        rawMinutes: 60,
        billableMinutes: 60,
        source: 'manual',
        note: 'Nate work',
      })

      const router = new Router()
      const users = makeUsers()
      registerTimeApi(router, {
        store,
        registry: makeRegistry(),
        hostName: 'kasadis-gem',
        users: () => users,
        now: () => nowMs,
      })

      // Collaborator sees ONLY their own entries even if attempting ?person=kasadis@example.com
      const listAsNate = await invoke(
        router,
        'GET',
        '/api/time/projects/seeyousunday?from=2026-12-07&to=2026-12-13&person=kasadis@example.com',
        { user: NATE },
      )
      expect(listAsNate.status).toBe(200)
      const nateEntries = listAsNate.body.entries as Array<Record<string, unknown>>
      expect(nateEntries.map((e) => e.id)).toEqual([nateEntry.id])

      // Collaborator cannot access ungranted project
      const deniedProj = await invoke(router, 'GET', '/api/time/projects/secret-client', {
        user: NATE,
      })
      expect(deniedProj.status).toBe(403)

      // Collaborator cannot create entry on behalf of another user
      const spoofCreate = await invoke(router, 'POST', '/api/time/projects/seeyousunday/entries', {
        user: NATE,
        body: {
          started_at: '2026-12-09T14:00:00.000Z',
          raw_minutes: 30,
          user_email: OWNER.email,
        },
      })
      expect(spoofCreate.status).toBe(403)

      // Collaborator CAN edit their own entry
      const editOwn = await invoke(router, 'PATCH', `/api/time/entries/${nateEntry.id}`, {
        user: NATE,
        body: { adjustment_min: 15, note: 'Updated by Nate', status: 'approved' },
      })
      expect(editOwn.status).toBe(200)
      expect(editOwn.body).toMatchObject({
        effective_minutes: 75,
        note: 'Updated by Nate',
        status: 'approved',
      })

      const ownerEdit = await invoke(router, 'PATCH', `/api/time/entries/${nateEntry.id}`, {
        user: OWNER,
        body: { note: 'Private owner review' },
      })
      expect(ownerEdit.body.note).toBe('Private owner review')
      expect(store.getTimeEntry(nateEntry.id)?.note).toBe('Updated by Nate')
      const contributor = await invoke(router, 'GET', base + '?from=2026-12-07&to=2026-12-13', {
        user: NATE,
      })
      expect(contributor.body.entries).toMatchObject([{ note: 'Updated by Nate' }])
      expect(JSON.stringify(contributor.body)).not.toContain('Private owner review')

      // Collaborator CANNOT edit or delete owner's entry
      const editOwner = await invoke(router, 'PATCH', `/api/time/entries/${ownerEntry.id}`, {
        user: NATE,
        body: { note: 'hijack' },
      })
      expect(editOwner.status).toBe(403)
      const delOwner = await invoke(router, 'DELETE', `/api/time/entries/${ownerEntry.id}`, {
        user: NATE,
      })
      expect(delOwner.status).toBe(403)

      // Collaborator CANNOT list, preview, or issue invoices
      expect(
        (await invoke(router, 'GET', '/api/time/projects/seeyousunday/invoices', { user: NATE }))
          .status,
      ).toBe(403)
      expect(
        (
          await invoke(router, 'POST', '/api/time/projects/seeyousunday/invoices/preview', {
            user: NATE,
            body: { range_start: '2026-12-07', range_end: '2026-12-13' },
          })
        ).status,
      ).toBe(403)
      expect(
        (
          await invoke(router, 'POST', '/api/time/projects/seeyousunday/invoices', {
            user: NATE,
            body: { range_start: '2026-12-07', range_end: '2026-12-13' },
          })
        ).status,
      ).toBe(403)

      // Owner sees all entries on the project
      const listAsOwner = await invoke(
        router,
        'GET',
        '/api/time/projects/seeyousunday?from=2026-12-07&to=2026-12-13',
        { user: OWNER },
      )
      expect((listAsOwner.body.entries as Array<Record<string, unknown>>).map((e) => e.id)).toEqual(
        [ownerEntry.id, nateEntry.id],
      )
      expect(listAsOwner.body.entries).toMatchObject([{}, { note: 'Private owner review' }])
      const onBehalf = await invoke(router, 'POST', base + '/entries', {
        user: OWNER,
        body: {
          user_email: NATE.email,
          started_at: '2026-12-10T14:00:00Z',
          raw_minutes: 30,
          note: 'Owner only',
        },
      })
      expect(onBehalf.body.note).toBe('Owner only')
      expect(store.getTimeEntry(String(onBehalf.body.id))?.note).toBe('')
    } finally {
      store.close()
    }
  })

  it('enforces peer-watermark guard, mirrors to aico-collab-state, locks invoiced entries, and preserves frozen snapshot over HLC sync', async () => {
    const dir = makeTempDir('aico-time-state-')
    const bareRemote = join(dir, 'collab-state.git')
    execFileSync('git', ['init', '--bare', '-b', 'main', bareRemote])

    const nowMs = Date.parse('2026-12-14T10:00:00.000Z')
    const storeA = new WebStore(':memory:', { hostName: 'kasadis-gem', now: () => nowMs })
    const storeB = new WebStore(':memory:', { hostName: 'nate-mbp', now: () => nowMs })
    try {
      storeA.upsertProjectSettings('seeyousunday', {
        billingEnabled: true,
        billingClient: 'Mara Events',
        billingRates: { default: 150, 'nate@example.com': 120 },
        billingRoundMin: 15,
        billingIdleMin: 5,
      })

      const stateSync = new CollabStateSync({
        dataDir: join(dir, 'hub-a'),
        configPath: join(dir, 'hub-a-config.json'),
        hostName: 'kasadis-gem',
        store: storeA,
        allowLocalRepo: true,
        now: () => nowMs,
      })
      stateSync.updateConfig({ repoUrl: bareRemote, personId: 'kasadis' })

      const router = new Router()
      const users = makeUsers()
      registerTimeApi(router, {
        store: storeA,
        registry: makeRegistry(),
        hostName: 'kasadis-gem',
        users: () => users,
        collabStateSync: stateSync,
        now: () => nowMs,
      })

      // Owner logs & approves entry; mirrored to people/kasadis/time/2026-12.jsonl
      const created = await invoke(router, 'POST', '/api/time/projects/seeyousunday/entries', {
        user: OWNER,
        body: {
          started_at: '2026-12-08T10:00:00.000Z',
          raw_minutes: 50, // rounds up to 60m
          status: 'approved',
          note: 'Stripe payment sheet',
        },
      })
      expect(created.status).toBe(200)
      expect(created.body.billable_minutes).toBe(60)
      const ownerEntryId = String(created.body.id)

      // Collaborator logs entry (watermark at Dec 10, BEFORE Dec 13 period end!)
      await stateSync.appendTimeEntry(
        {
          id: 'nate-entry-1',
          project_id: 'seeyousunday',
          user_email: 'nate@example.com',
          user_name: 'Nate Freeman',
          started_at: '2026-12-09T15:00:00.000Z',
          ended_at: '2026-12-09T16:00:00.000Z',
          raw_minutes: 60,
          billable_minutes: 60,
          minutes: 60,
          status: 'approved',
          note: 'Hero polish',
          source: 'auto',
          updated_at: '2026-12-09T16:00:00.000Z',
        },
        { personId: 'nate@example.com' },
      )
      await stateSync.writeWatermark('nate@example.com', '2026-12-10T18:00:00.000Z')

      const alias = {
        period: 'month',
        appendix: false,
        aliases: { 'nate@example.com': OWNER.email },
      }
      expect(
        (await invoke(router, 'POST', base + '/invoice-preferences', { user: OWNER, body: alias }))
          .status,
      ).toBe(200)
      await readyWork(router, [ownerEntryId, 'nate-entry-1'])
      const draft = await invoke(router, 'POST', base + '/invoices/preview', {
        user: OWNER,
        body: december,
      })
      expect(draft.body).toMatchObject({
        ok: true,
        behindPeers: [{ email: NATE.email }],
        invoice: {
          total_minutes: 120,
          presentation: { appendix: false, deliverables: [{ minutes: 120 }] },
        },
      })
      expect(JSON.stringify(draft.body)).not.toMatch(/Stripe payment sheet|Hero polish/)
      expect(storeA.listInvoices()).toHaveLength(0)
      // Attempt to issue invoice for Dec 7-13 -> REFUSED 409 peer_watermark_behind!
      const blocked = await invoke(router, 'POST', '/api/time/projects/seeyousunday/invoices', {
        user: OWNER,
        body: { range_start: '2026-12-07', range_end: '2026-12-13' },
      })
      expect(blocked.status).toBe(409)
      expect(blocked.body.error).toBe('peer_watermark_behind')
      expect(blocked.body.peers).toEqual([
        expect.objectContaining({
          email: 'nate@example.com',
          synced_at: '2026-12-10T18:00:00.000Z',
        }),
      ])

      // Sync exactly at the inclusive period end is enough.
      const wmRes = await invoke(router, 'POST', '/api/time/watermark', {
        user: NATE,
        body: { synced_at: '2026-12-13T23:59:59.999Z' },
      })
      expect(wmRes.status).toBe(200)

      const issued = await invoke(router, 'POST', '/api/time/projects/seeyousunday/invoices', {
        user: OWNER,
        body: { range_start: '2026-12-07', range_end: '2026-12-13' },
      })
      expect(issued.status).toBe(200)
      const invoice = issued.body.invoice as Record<string, unknown>
      expect(invoice.number).toBe('KASADIS-GEM-2026-001')
      expect(invoice.total_minutes).toBe(120)
      expect(invoice.subtotal_cents).toBe(27_000) // 1h * $150 + 1h * $120

      // Frozen invoice written to aico-collab-state repo
      const stateInvoices = stateSync.readInvoices('seeyousunday')
      expect(stateInvoices.map((i) => i.id)).toContain('KASADIS-GEM-2026-001')
      expect(stateInvoices[0]).not.toHaveProperty('billing_profile')
      // Append-only JSONL mirrored (and locked entry mirrored as invoiced!)
      const mirroredOwner = stateSync.readTimeEntries({
        projectId: 'seeyousunday',
        personId: 'kasadis@example.com',
      })
      expect(mirroredOwner).toHaveLength(1)
      expect(mirroredOwner[0]).toMatchObject({
        id: ownerEntryId,
        status: 'invoiced',
        invoice_id: 'KASADIS-GEM-2026-001',
      })

      // Invoiced entries are now locked against edits & deletes (409)
      const lockedPatch = await invoke(router, 'PATCH', `/api/time/entries/${ownerEntryId}`, {
        user: OWNER,
        body: { note: 'After invoice' },
      })
      expect(lockedPatch.status).toBe(409)
      expect(
        (
          await invoke(router, 'POST', base + '/work/nate-entry-1', {
            user: OWNER,
            body: { state: 'excluded' },
          })
        ).status,
      ).toBe(409)
      expect(
        createCollaboratorWebFilter({ allowedProjects: 'all' }).allowTable('invoice_reviews'),
      ).toBe(false)
      // HLC sync replicates time_entries & invoices to peer hubB; frozen invoice snapshot stays intact
      applyPage(storeB.syncHandle(), changesSince(storeA.syncHandle(), 0, 200).rows)
      expect(JSON.parse(storeB.invoiceReview('seeyousunday') ?? '{}')).toEqual(alias)
      expect(storeB.invoiceReview('seeyousunday', 'nate-entry-1')).toEqual(
        storeA.invoiceReview('seeyousunday', 'nate-entry-1'),
      )
      const syncedInv = storeB.getInvoice('KASADIS-GEM-2026-001')
      expect(syncedInv?.subtotal_cents).toBe(27_000)
      expect(JSON.parse(syncedInv?.line_items_json ?? '[]')).toHaveLength(2)

      // GET /api/time/invoices/:id returns the frozen invoice
      const fetched = await invoke(router, 'GET', '/api/time/invoices/KASADIS-GEM-2026-001', {
        user: OWNER,
      })
      expect(fetched.status).toBe(200)
      expect((fetched.body.invoice as Record<string, unknown>).presentation).toEqual(
        invoice.presentation,
      )
      expect((fetched.body.invoice as Record<string, unknown>).number).toBe('KASADIS-GEM-2026-001')
    } finally {
      storeA.close()
      storeB.close()
    }
  })

  it('serves GET /api/time/today scoped to billing-enabled projects and user permissions', async () => {
    const nowMs = Date.parse('2026-12-08T16:00:00.000Z')
    const store = new WebStore(':memory:', { hostName: 'kasadis-gem', now: () => nowMs })
    try {
      store.upsertProjectSettings('seeyousunday', { billingEnabled: true })
      store.upsertProjectSettings('secret-client', { billingEnabled: true })
      store.createTimeEntry({
        projectId: 'seeyousunday',
        userEmail: NATE.email as string,
        userName: NATE.name,
        startedAt: '2026-12-08T10:00:00.000Z',
        endedAt: '2026-12-08T10:30:00.000Z',
        rawMinutes: 30,
        billableMinutes: 30,
        source: 'auto',
      })
      store.createTimeEntry({
        projectId: 'secret-client',
        userEmail: OWNER.email as string,
        userName: OWNER.name,
        startedAt: '2026-12-08T11:00:00.000Z',
        endedAt: '2026-12-08T12:00:00.000Z',
        rawMinutes: 60,
        billableMinutes: 60,
        source: 'manual',
      })

      const router = new Router()
      const users = makeUsers()
      registerTimeApi(router, {
        store,
        registry: makeRegistry(),
        hostName: 'kasadis-gem',
        users: () => users,
        now: () => nowMs,
      })

      const ownerToday = await invoke(router, 'GET', '/api/time/today', { user: OWNER })
      expect(ownerToday.status).toBe(200)
      expect(ownerToday.body.total_minutes).toBe(90)

      const nateToday = await invoke(router, 'GET', '/api/time/today', { user: NATE })
      expect(nateToday.status).toBe(200)
      expect(nateToday.body.total_minutes).toBe(30)
      expect(
        (nateToday.body.items as Array<Record<string, unknown>>).map((i) => i.project_id),
      ).toEqual(['seeyousunday'])
    } finally {
      store.close()
    }
  })

  it('keeps deleted and un-approved mirrored entries consistent across state-repo ingestion without 500s', async () => {
    const dir = makeTempDir('aico-time-regressions-')
    const bareRemote = join(dir, 'collab-state.git')
    execFileSync('git', ['init', '--bare', '-b', 'main', bareRemote])

    let wall = Date.parse('2026-12-08T10:00:00.000Z')
    const store = new WebStore(':memory:', { hostName: 'kasadis-gem', now: () => wall })
    try {
      store.upsertProjectSettings('seeyousunday', {
        billingEnabled: true,
        billingClient: 'Mara Events',
        billingRates: { default: 150 },
        billingRoundMin: 15,
        billingIdleMin: 5,
      })

      const stateSync = new CollabStateSync({
        dataDir: join(dir, 'hub-a'),
        configPath: join(dir, 'hub-a-config.json'),
        hostName: 'kasadis-gem',
        store,
        allowLocalRepo: true,
        now: () => wall,
      })
      stateSync.updateConfig({ repoUrl: bareRemote, personId: 'kasadis' })

      const router = new Router()
      const users = makeUsers()
      registerTimeApi(router, {
        store,
        registry: makeRegistry(),
        hostName: 'kasadis-gem',
        users: () => users,
        collabStateSync: stateSync,
        now: () => wall,
      })

      // 1. Delete a mirrored entry -> subsequent GET & invoice preview return 200 (never 500) and stay deleted.
      const toDelete = await invoke(router, 'POST', '/api/time/projects/seeyousunday/entries', {
        user: OWNER,
        body: {
          started_at: '2026-12-08T09:00:00.000Z',
          raw_minutes: 30,
          status: 'draft',
          note: 'Disposable entry',
        },
      })
      expect(toDelete.status).toBe(200)
      const deletedId = String(toDelete.body.id)

      wall += 5_000
      const delRes = await invoke(router, 'DELETE', `/api/time/entries/${deletedId}`, {
        user: OWNER,
      })
      expect(delRes.status).toBe(200)

      wall += 5_000
      const afterDelGet = await invoke(
        router,
        'GET',
        '/api/time/projects/seeyousunday?from=2026-12-07&to=2026-12-13',
        { user: OWNER },
      )
      expect(afterDelGet.status).toBe(200)
      expect(afterDelGet.body.entries).toEqual([])

      // 2. Approve a mirrored entry, then un-approve back to draft + edit note -> stays draft after GET!
      const created = await invoke(router, 'POST', '/api/time/projects/seeyousunday/entries', {
        user: OWNER,
        body: {
          started_at: '2026-12-08T11:00:00.000Z',
          raw_minutes: 45,
          status: 'draft',
          note: 'Initial note',
        },
      })
      expect(created.status).toBe(200)
      const entryId = String(created.body.id)

      wall += 5_000
      const approved = await invoke(router, 'PATCH', `/api/time/entries/${entryId}`, {
        user: OWNER,
        body: { status: 'approved' },
      })
      expect(approved.status).toBe(200)
      expect(approved.body.status).toBe('approved')

      wall += 5_000
      const reverted = await invoke(router, 'PATCH', `/api/time/entries/${entryId}`, {
        user: OWNER,
        body: { status: 'draft', note: 'Back to draft for edit', adjustment_min: 15 },
      })
      expect(reverted.status).toBe(200)
      expect(reverted.body.status).toBe('draft')

      wall += 5_000
      const afterRevertGet = await invoke(
        router,
        'GET',
        '/api/time/projects/seeyousunday?from=2026-12-07&to=2026-12-13',
        { user: OWNER },
      )
      expect(afterRevertGet.status).toBe(200)
      const entries = afterRevertGet.body.entries as Array<Record<string, unknown>>
      expect(entries).toHaveLength(1)
      expect(entries[0]).toMatchObject({
        id: entryId,
        status: 'draft',
        note: 'Back to draft for edit',
        adjustment_min: 15,
      })

      // 3. Explicit empty people: [] returns no_billable_entries (never silently includes everyone).
      const emptyPeople = await invoke(
        router,
        'POST',
        '/api/time/projects/seeyousunday/invoices/preview',
        {
          user: OWNER,
          body: {
            range_start: '2026-12-07',
            range_end: '2026-12-13',
            people: [],
            include_drafts: true,
          },
        },
      )
      expect(emptyPeople.status).toBe(200)
      expect(emptyPeople.body).toEqual({ ok: false, error: 'no_billable_entries' })
    } finally {
      store.close()
    }
  })

  it('tracks expenses with collaborator isolation, mirrors tombstones, computes monthly retainer burn, and invoices retainer + overage/waiver + subscriptions + one-off expenses', async () => {
    const dir = makeTempDir('aico-retainer-expenses-')
    const bareRemote = join(dir, 'collab-state.git')
    execFileSync('git', ['init', '--bare', '-b', 'main', bareRemote])

    let wall = Date.parse('2026-12-15T12:00:00.000Z')
    const store = new WebStore(':memory:', { hostName: 'kasadis-gem', now: () => wall })
    try {
      store.upsertProjectSettings('seeyousunday', {
        billingEnabled: true,
        billingClient: 'See You Sunday',
        billingRole: 'Director of Engineering, Security, and Architecture',
        billingBaseRateCents: 17_500,
        billingDiscounts: [
          {
            id: 'np',
            label: 'Non-profit discount',
            kind: 'rate_cents',
            amount: 2_500,
            active: true,
          },
          {
            id: 'ret',
            label: 'Retainer discount',
            kind: 'rate_cents',
            amount: 2_500,
            active: true,
          },
        ],
        billingRoundMin: 15,
        billingIdleMin: 5,
        billingRetainerCents: 300_000,
        billingRetainerLabel: 'Monthly retainer',
        billingRetainerIncludesHours: true,
        billingRetainerRollover: false,
        billingOverageRateCents: 12_500,
        billingRecurringExpenses: [
          {
            id: 'codex',
            description: 'Codex Pro subscription',
            amountCents: 20_000,
            category: 'AI',
            active: true,
          },
          {
            id: 'gemini',
            description: 'Gemini subscription',
            amountCents: 20_000,
            category: 'AI',
            active: true,
          },
        ],
      })

      const stateSync = new CollabStateSync({
        dataDir: join(dir, 'hub-a'),
        configPath: join(dir, 'hub-a-config.json'),
        hostName: 'kasadis-gem',
        store,
        allowLocalRepo: true,
        now: () => wall,
      })
      stateSync.updateConfig({ repoUrl: bareRemote, personId: 'kasadis' })

      const router = new Router()
      const users = makeUsers()
      registerTimeApi(router, {
        store,
        registry: makeRegistry(),
        hostName: 'kasadis-gem',
        users: () => users,
        collabStateSync: stateSync,
        now: () => wall,
      })

      // Owner logs 27.5h of approved work in Dec 2026 (24h covered by retainer + 3.5h overage)
      store.createTimeEntry({
        projectId: 'seeyousunday',
        userEmail: OWNER.email as string,
        userName: OWNER.name,
        startedAt: '2026-12-05T10:00:00.000Z',
        endedAt: '2026-12-05T18:00:00.000Z',
        rawMinutes: 1650,
        billableMinutes: 1650,
        status: 'approved',
        source: 'manual',
        note: 'Core architecture & security',
      })

      // Owner creates an expense; Collaborator creates their own expense
      const ownerExp = await invoke(router, 'POST', '/api/time/projects/seeyousunday/expenses', {
        user: OWNER,
        body: {
          incurred_on: '2026-12-10',
          description: 'Domain renewal',
          category: 'Infra',
          amount_cents: 1_500,
          status: 'approved',
          note: 'Annual renewal',
        },
      })
      expect(ownerExp.status).toBe(200)
      const ownerExpId = String(ownerExp.body.id)

      const nateExp = await invoke(router, 'POST', '/api/time/projects/seeyousunday/expenses', {
        user: NATE,
        body: {
          incurred_on: '2026-12-11',
          description: 'Stock photography',
          amount_cents: 4_500,
        },
      })
      expect(nateExp.status).toBe(200)
      const nateExpId = String(nateExp.body.id)

      // Collaborator isolation: Nate sees ONLY his own expense, cannot edit/delete owner's or spoof user_email
      const nateList = await invoke(
        router,
        'GET',
        '/api/time/projects/seeyousunday/expenses?person=kasadis@example.com',
        { user: NATE },
      )
      expect(nateList.status).toBe(200)
      expect((nateList.body.expenses as Array<Record<string, unknown>>).map((e) => e.id)).toEqual([
        nateExpId,
      ])
      expect(nateList.body.recurring_expenses).toEqual([])

      expect(
        (
          await invoke(router, 'POST', '/api/time/projects/seeyousunday/expenses', {
            user: NATE,
            body: {
              incurred_on: '2026-12-11',
              description: 'Spoofed',
              amount_cents: 1_000,
              user_email: OWNER.email,
            },
          })
        ).status,
      ).toBe(403)
      expect(
        (
          await invoke(router, 'PATCH', `/api/time/expenses/${ownerExpId}`, {
            user: NATE,
            body: { description: 'Hijack' },
          })
        ).status,
      ).toBe(403)
      expect(
        (await invoke(router, 'DELETE', `/api/time/expenses/${ownerExpId}`, { user: NATE })).status,
      ).toBe(403)

      // Collaborator CAN edit and delete their own non-invoiced expense (tombstone mirrored safely!)
      wall += 5_000
      const nateEdit = await invoke(router, 'PATCH', `/api/time/expenses/${nateExpId}`, {
        user: NATE,
        body: { amount_cents: 5_000, status: 'approved' },
      })
      expect(nateEdit.status).toBe(200)
      expect(nateEdit.body.amount_cents).toBe(5_000)

      wall += 5_000
      const nateDel = await invoke(router, 'DELETE', `/api/time/expenses/${nateExpId}`, {
        user: NATE,
      })
      expect(nateDel.status).toBe(200)

      // After refresh/re-ingest, deleted expense stays deleted (tombstone-safe)
      const afterDel = await invoke(router, 'GET', '/api/time/projects/seeyousunday/expenses', {
        user: OWNER,
      })
      expect((afterDel.body.expenses as Array<Record<string, unknown>>).map((e) => e.id)).toEqual([
        ownerExpId,
      ])

      // Verify expense mirroring & peer ingestion via aico-collab-state (people/<id>/expenses/YYYY-MM.jsonl)
      expect(
        stateSync.readExpenses({ projectId: 'seeyousunday', personId: 'kasadis@example.com' }),
      ).toHaveLength(1)
      await stateSync.appendExpense(
        {
          id: 'peer-exp-1',
          project_id: 'seeyousunday',
          person_id: 'nate',
          user_email: 'nate@example.com',
          user_name: 'Nate Freeman',
          incurred_on: '2026-12-12',
          description: 'Test device cable',
          amount_cents: 1_900,
          billable: true,
          status: 'approved',
          updated_at: new Date(wall).toISOString(),
        },
        { personId: 'nate' },
      )
      const withPeerExp = await invoke(router, 'GET', '/api/time/projects/seeyousunday/expenses', {
        user: OWNER,
      })
      expect(
        (withPeerExp.body.expenses as Array<Record<string, unknown>>).map((e) => e.id),
      ).toContain('peer-exp-1')

      // GET /api/time/projects/:projectId/summary reports exact monthly retainer burn & overage!
      const summaryRes = await invoke(
        router,
        'GET',
        '/api/time/projects/seeyousunday/summary?month=2026-12',
        { user: OWNER },
      )
      expect(summaryRes.status).toBe(200)
      expect(summaryRes.body.role_title).toBe('Director of Engineering, Security, and Architecture')
      expect(summaryRes.body.rate_breakdown).toMatchObject({
        base_rate_cents: 17_500,
        effective_rate_cents: 12_500,
      })
      expect(summaryRes.body.retainer_burn).toMatchObject({
        month: '2026-12',
        included_minutes: 1440,
        used_minutes: 1650,
        overage_minutes: 210,
        overage_rate_cents: 12_500,
        overage_cents: 43_750,
      })

      await readyWork(router)
      // Preview with waived overage (billOverage: false) -> $3,000 retainer + $400 subs + $15 domain = $3,415.00
      const waivedPreview = await invoke(
        router,
        'POST',
        '/api/time/projects/seeyousunday/invoices/preview',
        {
          user: OWNER,
          body: {
            range_start: '2026-12-01',
            range_end: '2026-12-31',
            people: [OWNER.email],
            includeRetainer: true,
            retainerIncludesHours: true,
            billOverage: false,
            recurringExpenseIds: ['codex', 'gemini'],
            expenseIds: [ownerExpId],
          },
        },
      )
      expect(waivedPreview.status).toBe(200)
      expect(waivedPreview.body.ok).toBe(true)
      const waivedInv = waivedPreview.body.invoice as Record<string, unknown>
      expect(waivedInv).toMatchObject({
        role_title: 'Director of Engineering, Security, and Architecture',
        retainer_cents: 300_000,
        labor_cents: 0,
        expenses_cents: 41_500,
        subtotal_cents: 341_500,
        total_cents: 341_500,
      })
      expect(waivedInv.retainer_summary).toMatchObject({
        overage_minutes: 210,
        overage_waived: true,
        waived_overage_cents: 43_750,
        overage_cents: 0,
      })

      // Issue with billed overage (billOverage: true) -> $3,000 + $437.50 + $415 = $3,852.50, locks expense!
      const issuedRes = await invoke(router, 'POST', '/api/time/projects/seeyousunday/invoices', {
        user: OWNER,
        body: {
          range_start: '2026-12-01',
          range_end: '2026-12-31',
          people: [OWNER.email],
          includeRetainer: true,
          retainerIncludesHours: true,
          billOverage: true,
          recurringExpenseIds: ['codex', 'gemini'],
          expenseIds: [ownerExpId],
        },
      })
      expect(issuedRes.status).toBe(200)
      const issuedInv = issuedRes.body.invoice as Record<string, unknown>
      expect(issuedInv).toMatchObject({
        retainer_cents: 300_000,
        labor_cents: 43_750,
        expenses_cents: 41_500,
        subtotal_cents: 385_250,
        total_cents: 385_250,
      })

      // Included one-off expense is now locked as invoiced -> PATCH & DELETE return 409!
      expect(
        (
          await invoke(router, 'PATCH', `/api/time/expenses/${ownerExpId}`, {
            user: OWNER,
            body: { description: 'Tamper' },
          })
        ).status,
      ).toBe(409)
      expect(
        (await invoke(router, 'DELETE', `/api/time/expenses/${ownerExpId}`, { user: OWNER }))
          .status,
      ).toBe(409)

      // Reloading invoice from DB preserves role_title, rate_breakdown, retainer_summary, and expense_lines!
      const reloaded = await invoke(router, 'GET', `/api/time/invoices/${String(issuedInv.id)}`, {
        user: OWNER,
      })
      expect(reloaded.status).toBe(200)
      expect(reloaded.body.invoice).toMatchObject({
        role_title: 'Director of Engineering, Security, and Architecture',
        retainer_cents: 300_000,
        labor_cents: 43_750,
        expenses_cents: 41_500,
        total_cents: 385_250,
      })

      // Retainer + subscriptions invoice with ZERO time entries (includeTimeEntries: false) succeeds cleanly!
      const nextMonth = await invoke(router, 'POST', '/api/time/projects/seeyousunday/invoices', {
        user: OWNER,
        body: {
          range_start: '2027-01-01',
          range_end: '2027-01-31',
          includeTimeEntries: false,
          includeRetainer: true,
          recurringExpenseIds: ['codex', 'gemini'],
        },
      })
      expect(nextMonth.status).toBe(200)
      expect(nextMonth.body.invoice).toMatchObject({
        total_minutes: 0,
        retainer_cents: 300_000,
        labor_cents: 0,
        expenses_cents: 40_000,
        total_cents: 340_000,
      })
    } finally {
      store.close()
    }
  })

  it('keeps unowned historical agent sessions owner-only and shows collaborators only positively owned sessions (#9)', async () => {
    const nowMs = Date.parse('2026-12-08T18:00:00.000Z')
    const store = new WebStore(':memory:', { hostName: 'kasadis-gem', now: () => nowMs })
    try {
      store.upsertProjectSettings('seeyousunday', { billingEnabled: true })
      store.upsertProjectSettings('seeyousunday', {
        billingRetainerCents: 12500,
        billingRetainerIncludesHours: true,
        billingBaseRateCents: 12500,
      })
      // Only 'nate-session' has positive ownership for Nate; 'unowned-legacy' has NO owner record,
      // and 'owner-session' belongs to Owner.
      store.setSessionOwner('nate-session', NATE.email as string, NATE.name)
      store.setSessionOwner('owner-session', OWNER.email as string, OWNER.name)

      const tether = {
        history: async () => ({
          items: [
            {
              id: 'unowned-legacy',
              tool: 'codex',
              parentId: null,
              project: 'seeyousunday',
              cwd: '/srv/workspaces/projects/seeyousunday',
              model: 'gpt',
              startedAt: Date.parse('2026-12-08T01:00:00.000Z'),
              endedAt: Date.parse('2026-12-08T02:00:00.000Z'),
              outcome: 'done',
              tokens: { input: 10, cacheRead: 0, cacheWrite: 0, output: 10 },
              toolCalls: 1,
              filesWritten: 1,
            },
            {
              id: 'owner-session',
              tool: 'claude',
              parentId: null,
              project: 'seeyousunday',
              cwd: '/srv/workspaces/projects/seeyousunday',
              model: 'opus',
              startedAt: Date.parse('2026-12-08T03:00:00.000Z'),
              endedAt: Date.parse('2026-12-08T04:00:00.000Z'),
              outcome: 'done',
              tokens: { input: 10, cacheRead: 0, cacheWrite: 0, output: 10 },
              toolCalls: 1,
              filesWritten: 1,
            },
            {
              id: 'codex:example-conversation',
              sessionId: 'nate-session',
              tool: 'codex',
              parentId: null,
              project: 'seeyousunday',
              cwd: '/srv/workspaces/projects/seeyousunday',
              model: 'gpt',
              startedAt: Date.parse('2026-12-08T05:00:00.000Z'),
              endedAt: Date.parse('2026-12-08T05:45:00.000Z'),
              outcome: 'done',
              tokens: { input: 10, cacheRead: 0, cacheWrite: 0, output: 10 },
              toolCalls: 1,
              filesWritten: 1,
            },
          ],
          next: null,
        }),
      } as unknown as Pick<TetherClient, 'history'>

      const router = new Router()
      const users = makeUsers()
      registerTimeApi(router, {
        store,
        registry: makeRegistry(),
        hostName: 'kasadis-gem',
        tether,
        users: () => users,
        now: () => nowMs,
      })

      const asNate = await invoke(
        router,
        'GET',
        '/api/time/projects/seeyousunday?from=2026-12-07&to=2026-12-13',
        { user: NATE },
      )
      expect(asNate.status).toBe(200)
      const nateAgent = asNate.body.agent_hours as Array<Record<string, unknown>>
      expect(nateAgent).toHaveLength(1)
      expect(nateAgent[0]).toMatchObject({
        user_email: 'nate@example.com',
        unattended_minutes: 45,
        session_ids: ['codex:example-conversation'],
      })

      const asOwner = await invoke(
        router,
        'GET',
        '/api/time/projects/seeyousunday?from=2026-12-07&to=2026-12-13',
        { user: OWNER },
      )
      expect(asOwner.status).toBe(200)
      const ownerAgent = asOwner.body.agent_hours as Array<Record<string, unknown>>
      const ownerRow = ownerAgent.find((a) => a.user_email === OWNER.email)
      expect(ownerRow?.session_ids).toEqual(['owner-session', 'unowned-legacy'])
      expect(ownerRow?.projected).toEqual({
        remaining_minutes: 0,
        overage_minutes: 60,
        overage_cents: 12500,
      })
      expect(asOwner.body.entries).toEqual([])
      expect(nateAgent[0]).not.toHaveProperty('projected')
    } finally {
      store.close()
    }
  })

  it('prevents repeat billing on a second hub after Git-mirrored invoices, preserves source timestamps, and handles delayed edits/tombstones (#12, #19, #20)', async () => {
    const dir = makeTempDir('aico-two-hub-billing-')
    const bareRemote = join(dir, 'collab-state.git')
    execFileSync('git', ['init', '--bare', '-b', 'main', bareRemote])

    let clockA = Date.parse('2026-12-08T10:00:00.000Z')
    let clockB = Date.parse('2026-12-08T11:00:00.000Z') // Hub B ingests 1 hour later!
    const storeA = new WebStore(':memory:', { hostName: 'hub-a', now: () => clockA })
    const storeB = new WebStore(':memory:', { hostName: 'hub-b', now: () => clockB })
    try {
      for (const s of [storeA, storeB]) {
        s.upsertProjectSettings('seeyousunday', {
          billingEnabled: true,
          billingClient: 'Mara Events',
          billingRates: { default: 100 },
          billingRoundMin: 15,
          billingIdleMin: 5,
        })
      }

      const syncA = new CollabStateSync({
        dataDir: join(dir, 'hub-a'),
        configPath: join(dir, 'hub-a.json'),
        hostName: 'hub-a',
        allowLocalRepo: true,
        now: () => clockA,
      })
      syncA.updateConfig({ repoUrl: bareRemote, personId: 'kasadis' })

      const syncB = new CollabStateSync({
        dataDir: join(dir, 'hub-b'),
        configPath: join(dir, 'hub-b.json'),
        hostName: 'hub-b',
        allowLocalRepo: true,
        now: () => clockB,
      })
      syncB.updateConfig({ repoUrl: bareRemote, personId: 'kasadis' })

      const users = makeUsers()
      const routerA = new Router()
      registerTimeApi(routerA, {
        store: storeA,
        registry: makeRegistry(),
        hostName: 'hub-a',
        users: () => users,
        collabStateSync: syncA,
        now: () => clockA,
      })
      const routerB = new Router()
      registerTimeApi(routerB, {
        store: storeB,
        registry: makeRegistry(),
        hostName: 'hub-b',
        users: () => users,
        collabStateSync: syncB,
        now: () => clockB,
      })

      // 1. Hub A creates an entry + expense at 10:00 and a second entry that will be edited at 10:30.
      const e1Res = await invoke(routerA, 'POST', '/api/time/projects/seeyousunday/entries', {
        user: OWNER,
        body: {
          started_at: '2026-12-08T09:00:00.000Z',
          raw_minutes: 60,
          status: 'approved',
          note: 'Billable hour',
        },
      })
      const e1Id = String(e1Res.body.id)

      const e2Res = await invoke(routerA, 'POST', '/api/time/projects/seeyousunday/entries', {
        user: OWNER,
        body: {
          started_at: '2026-12-08T10:00:00.000Z',
          raw_minutes: 30,
          status: 'approved',
          note: 'Will be unapproved at 10:30',
        },
      })
      const e2Id = String(e2Res.body.id)

      const exp1Res = await invoke(routerA, 'POST', '/api/time/projects/seeyousunday/expenses', {
        user: OWNER,
        body: {
          incurred_on: '2026-12-08',
          description: 'Hosting',
          amount_cents: 2_000,
          status: 'approved',
        },
      })
      const exp1Id = String(exp1Res.body.id)

      // Hub B pulls & ingests at 11:00 -> must preserve 10:00 source updated_at (NOT overwrite with 11:00!).
      await syncB.syncNow()
      await invoke(
        routerB,
        'GET',
        '/api/time/projects/seeyousunday?from=2026-12-07&to=2026-12-13',
        { user: OWNER },
      )
      expect(storeB.getTimeEntry(e2Id)?.updated_at).toBe('2026-12-08T10:00:00.000Z')
      expect(storeB.getProjectExpense(exp1Id)?.updated_at).toBe('2026-12-08T10:00:00.000Z')

      // Hub A unapproves e2 at 10:30 (earlier than Hub B's 11:00 ingestion clock, newer than 10:00 source!).
      clockA = Date.parse('2026-12-08T10:30:00.000Z')
      await invoke(routerA, 'PATCH', `/api/time/entries/${e2Id}`, {
        user: OWNER,
        body: { status: 'draft', note: 'Reverted at 10:30' },
      })
      await syncB.syncNow()
      await invoke(
        routerB,
        'GET',
        '/api/time/projects/seeyousunday?from=2026-12-07&to=2026-12-13',
        { user: OWNER },
      )
      expect(storeB.getTimeEntry(e2Id)).toMatchObject({
        status: 'draft',
        note: '', // Private notes do not travel in the shared Git log.
        updated_at: '2026-12-08T10:30:00.000Z',
      })

      expect(storeA.getTimeEntry(e2Id)?.note).toBe('Reverted at 10:30')
      await readyWork(routerA, [e1Id])
      // 2. Hub A issues an invoice billing e1 ($100) and exp1 ($20), mirroring BOTH locked locks + snapshot.
      clockA = Date.parse('2026-12-08T12:00:00.000Z')
      const invA = await invoke(routerA, 'POST', '/api/time/projects/seeyousunday/invoices', {
        user: OWNER,
        body: {
          range_start: '2026-12-07',
          range_end: '2026-12-13',
          people: [OWNER.email],
          entry_ids: [e1Id],
          expenseIds: [exp1Id],
        },
      })
      expect(invA.status).toBe(200)

      // Hub B syncs -> e1 and exp1 MUST be permanently locked (cannot edit, delete, or re-bill!).
      clockB = Date.parse('2026-12-08T12:05:00.000Z')
      await syncB.syncNow()

      expect(
        (
          await invoke(routerB, 'PATCH', `/api/time/entries/${e1Id}`, {
            user: OWNER,
            body: { note: 'Tamper on Hub B' },
          })
        ).status,
      ).toBe(409)
      expect(
        (await invoke(routerB, 'DELETE', `/api/time/entries/${e1Id}`, { user: OWNER })).status,
      ).toBe(409)
      expect(
        (
          await invoke(routerB, 'PATCH', `/api/time/expenses/${exp1Id}`, {
            user: OWNER,
            body: { description: 'Tamper expense on Hub B' },
          })
        ).status,
      ).toBe(409)
      expect(
        (await invoke(routerB, 'DELETE', `/api/time/expenses/${exp1Id}`, { user: OWNER })).status,
      ).toBe(409)

      // Hub B attempting to re-bill e1 or exp1 MUST be refused with 409!
      const rebillEntry = await invoke(
        routerB,
        'POST',
        '/api/time/projects/seeyousunday/invoices',
        {
          user: OWNER,
          body: {
            range_start: '2026-12-07',
            range_end: '2026-12-13',
            people: [OWNER.email],
            entry_ids: [e1Id],
          },
        },
      )
      expect(rebillEntry.status).toBe(409)
      expect(rebillEntry.body.error).toBe('entries_already_invoiced')

      const rebillExp = await invoke(routerB, 'POST', '/api/time/projects/seeyousunday/invoices', {
        user: OWNER,
        body: {
          range_start: '2026-12-07',
          range_end: '2026-12-13',
          includeTimeEntries: false,
          expenseIds: [exp1Id],
        },
      })
      expect(rebillExp.status).toBe(409)
      expect(rebillExp.body.error).toBe('expenses_already_invoiced')

      // Auto-selection on Hub B without explicit IDs also excludes e1 cleanly (no_billable_entries).
      const autoRebill = await invoke(routerB, 'POST', '/api/time/projects/seeyousunday/invoices', {
        user: OWNER,
        body: {
          range_start: '2026-12-07',
          range_end: '2026-12-13',
          people: [OWNER.email],
        },
      })
      expect(autoRebill.status).toBe(422)
      expect(autoRebill.body.error).toBe('no_billable_entries')

      // 2b. Even if ONLY the mirrored invoice snapshot exists on Hub B (no locked JSONL rows yet),
      //     reconcileProjectInvoiceLocks locks local rows matching snapshot IDs against edit/delete/rebill (#12)!
      const snapOnlyEntry = storeB.createTimeEntry({
        id: 'snap-only-entry',
        projectId: 'seeyousunday',
        userEmail: OWNER.email as string,
        userName: OWNER.name,
        startedAt: '2026-12-09T10:00:00.000Z',
        endedAt: '2026-12-09T11:00:00.000Z',
        rawMinutes: 60,
        billableMinutes: 60,
        status: 'approved',
        source: 'manual',
        note: 'Snapshot-locked entry',
      })
      const snapOnlyExp = storeB.createProjectExpense({
        id: 'snap-only-exp',
        projectId: 'seeyousunday',
        userEmail: OWNER.email as string,
        userName: OWNER.name,
        incurredOn: '2026-12-09',
        description: 'Snapshot-locked expense',
        amountCents: 3_000,
        status: 'approved',
      })
      await syncA.writeInvoice('seeyousunday', 'HUB-A-2026-999', {
        id: 'HUB-A-2026-999',
        number: 'HUB-A-2026-999',
        project_id: 'seeyousunday',
        project_name: 'See You Sunday',
        issued_at: '2026-12-10T00:00:00.000Z',
        range_start: '2026-12-07T00:00:00.000Z',
        range_end: '2026-12-13T23:59:59.999Z',
        line_items: [{ entry_id: snapOnlyEntry.id, amount_cents: 10_000, minutes: 60 }],
        expense_lines: [
          { id: snapOnlyExp.id, kind: 'expense', expense_id: snapOnlyExp.id, amount_cents: 3_000 },
        ],
      })
      await syncB.syncNow()

      expect(
        (
          await invoke(routerB, 'PATCH', `/api/time/entries/${snapOnlyEntry.id}`, {
            user: OWNER,
            body: { note: 'Tamper snapshot locked' },
          })
        ).status,
      ).toBe(409)
      expect(
        (
          await invoke(routerB, 'DELETE', `/api/time/expenses/${snapOnlyExp.id}`, {
            user: OWNER,
          })
        ).status,
      ).toBe(409)
      const rebillSnap = await invoke(routerB, 'POST', '/api/time/projects/seeyousunday/invoices', {
        user: OWNER,
        body: {
          range_start: '2026-12-07',
          range_end: '2026-12-13',
          people: [OWNER.email],
          entry_ids: [snapOnlyEntry.id],
          expenseIds: [snapOnlyExp.id],
        },
      })
      expect(rebillSnap.status).toBe(409)

      // 3. Moving an expense date earlier and deleting it on Hub A never resurrects on Hub B (#19).
      clockA = Date.parse('2026-01-20T10:00:00.000Z')
      const movedExpRes = await invoke(
        routerA,
        'POST',
        '/api/time/projects/seeyousunday/expenses',
        {
          user: OWNER,
          body: {
            incurred_on: '2026-01-20',
            description: 'Moved then deleted',
            amount_cents: 1_200,
          },
        },
      )
      const movedId = String(movedExpRes.body.id)
      clockA = Date.parse('2026-01-20T10:05:00.000Z')
      await invoke(routerA, 'PATCH', `/api/time/expenses/${movedId}`, {
        user: OWNER,
        body: { incurred_on: '2026-01-10' },
      })
      clockA = Date.parse('2026-01-20T10:10:00.000Z')
      await invoke(routerA, 'DELETE', `/api/time/expenses/${movedId}`, { user: OWNER })

      await syncB.syncNow()
      const listB = await invoke(routerB, 'GET', '/api/time/projects/seeyousunday/expenses', {
        user: OWNER,
      })
      expect(
        (listB.body.expenses as Array<Record<string, unknown>>).map((e) => e.id),
      ).not.toContain(movedId)
    } finally {
      storeA.close()
      storeB.close()
    }
  })

  it('prevents repeat monthly retainer & recurring claims, bills multi-month ranges cleanly, skips add-on rollover, and supports clearing roleTitle (#14, #16, #26, #29)', async () => {
    const nowMs = Date.parse('2026-12-15T12:00:00.000Z')
    const storeA = new WebStore(':memory:', { hostName: 'origin-hub', now: () => nowMs })
    const storeB = new WebStore(':memory:', { hostName: 'replica-hub', now: () => nowMs })
    try {
      storeA.upsertProjectSettings('seeyousunday', {
        billingEnabled: true,
        billingClient: 'Mara Events',
        billingRole: 'Director of Engineering',
        billingRates: { default: 100 },
        billingRetainerCents: 100_000,
        billingRetainerLabel: 'Monthly retainer',
        billingRetainerIncludesHours: false, // Add-on retainer first!
        billingRetainerRollover: true,
        billingRecurringExpenses: [
          { id: 'codex', description: 'Codex Pro', amountCents: 20_000, active: true },
        ],
      })

      let projectDisplayName = 'Original Project Name'
      const reg = {
        list: () => [{ id: 'seeyousunday', name: projectDisplayName, root_path: null }],
        get: (id: string) =>
          id === 'seeyousunday'
            ? { id: 'seeyousunday', name: projectDisplayName, root_path: null }
            : null,
      } as unknown as Pick<Registry, 'list' | 'get'>

      const users = makeUsers()
      const routerA = new Router()
      registerTimeApi(routerA, {
        store: storeA,
        registry: reg,
        hostName: 'origin-hub',
        users: () => users,
        now: () => nowMs,
      })

      // 1. Add-on retainer for 2026-10 with explicit roleTitle: null (cleared!) + codex subscription.
      const octRes = await invoke(routerA, 'POST', '/api/time/projects/seeyousunday/invoices', {
        user: OWNER,
        body: {
          range_start: '2026-10-01',
          range_end: '2026-10-07',
          includeTimeEntries: false,
          includeRetainer: true,
          retainerIncludesHours: false,
          retainerRollover: true,
          recurringExpenseIds: ['codex'],
          roleTitle: null,
        },
      })
      expect(octRes.status).toBe(200)
      const octInv = octRes.body.invoice as Record<string, unknown>
      expect(octInv.role_title).toBeUndefined()
      expect(octInv.retainer_summary).toMatchObject({
        includes_hours: false,
        included_minutes: 0,
        remaining_minutes: 0,
        rollover: false,
      })

      // 2. Trying to bill the retainer OR codex AGAIN in week 2 of 2026-10 MUST return 409!
      const dupRetainer = await invoke(
        routerA,
        'POST',
        '/api/time/projects/seeyousunday/invoices',
        {
          user: OWNER,
          body: {
            range_start: '2026-10-08',
            range_end: '2026-10-14',
            includeTimeEntries: false,
            includeRetainer: true,
          },
        },
      )
      expect(dupRetainer.status).toBe(409)
      expect(dupRetainer.body.error).toBe('retainer_already_invoiced')

      const dupRecurring = await invoke(
        routerA,
        'POST',
        '/api/time/projects/seeyousunday/invoices',
        {
          user: OWNER,
          body: {
            range_start: '2026-10-08',
            range_end: '2026-10-14',
            includeTimeEntries: false,
            recurringExpenseIds: ['codex'],
          },
        },
      )
      expect(dupRecurring.status).toBe(409)
      expect(dupRecurring.body.error).toBe('recurring_expense_already_invoiced')

      // 3. Multi-month range 2026-11-01..2026-12-31 bills TWO months cleanly and inherits NO rollover from Oct add-on (#14, #16)!
      const multiRes = await invoke(routerA, 'POST', '/api/time/projects/seeyousunday/invoices', {
        user: OWNER,
        body: {
          range_start: '2026-11-01',
          range_end: '2026-12-31',
          includeTimeEntries: false,
          includeRetainer: true,
          retainerIncludesHours: true,
          retainerRollover: true,
          recurringExpenseIds: ['codex'],
          // roleTitle omitted -> inherits project default 'Director of Engineering'
        },
      })
      expect(multiRes.status).toBe(200)
      const multiInv = multiRes.body.invoice as Record<string, unknown>
      expect(multiInv.role_title).toBe('Director of Engineering')
      expect(multiInv.retainer_cents).toBe(200_000)
      expect(multiInv.expenses_cents).toBe(40_000)
      expect(multiInv.retainer_summary).toMatchObject({
        includes_hours: true,
        carryover_minutes: 0, // Zero unearned rollover from Oct add-on!
      })

      // 4. Replicate invoice to replica-hub and rename project -> reopened snapshot preserves origin-hub & Original Project Name (#26)!
      applyPage(storeB.syncHandle(), changesSince(storeA.syncHandle(), 0, 200).rows)
      projectDisplayName = 'Renamed Client Project'
      const routerB = new Router()
      registerTimeApi(routerB, {
        store: storeB,
        registry: reg,
        hostName: 'replica-hub',
        users: () => users,
        now: () => nowMs,
      })
      const reopened = await invoke(routerB, 'GET', `/api/time/invoices/${String(multiInv.id)}`, {
        user: OWNER,
      })
      expect(reopened.status).toBe(200)
      expect(reopened.body.invoice).toMatchObject({
        hub_id: 'origin-hub',
        project_name: 'Original Project Name',
      })
    } finally {
      storeA.close()
      storeB.close()
    }
  })

  it('prevents overlapping boundary duplicate blocks, materializes full invoice range commits without opening Time tab, and rejects future watermarks (#21, #23, #24)', async () => {
    const dir = makeTempDir('aico-materialize-boundary-')
    const projectRepo = join(dir, 'project-repo')
    const bareState = join(dir, 'collab-state.git')
    execFileSync('git', ['init', '-b', 'main', projectRepo])
    execFileSync('git', ['init', '--bare', '-b', 'main', bareState])

    // Create two git commits in two different weeks of Nov 2026.
    execFileSync('git', ['-C', projectRepo, 'config', 'user.name', 'Kasadis'])
    execFileSync('git', ['-C', projectRepo, 'config', 'user.email', 'kasadis@example.com'])
    writeFileSync(join(projectRepo, 'a.txt'), 'week 1\n')
    execFileSync('git', ['-C', projectRepo, 'add', 'a.txt'])
    execFileSync('git', ['-C', projectRepo, 'commit', '-m', 'week 1 work'], {
      env: {
        ...process.env,
        GIT_AUTHOR_DATE: '2026-11-03T10:00:00Z',
        GIT_COMMITTER_DATE: '2026-11-03T10:00:00Z',
      },
    })
    writeFileSync(join(projectRepo, 'b.txt'), 'week 4\n')
    execFileSync('git', ['-C', projectRepo, 'add', 'b.txt'])
    execFileSync('git', ['-C', projectRepo, 'commit', '-m', 'week 4 work'], {
      env: {
        ...process.env,
        GIT_AUTHOR_DATE: '2026-11-25T15:00:00Z',
        GIT_COMMITTER_DATE: '2026-11-25T15:00:00Z',
      },
    })

    const nowMs = Date.parse('2026-12-09T12:00:00.000Z')
    const store = new WebStore(':memory:', { hostName: 'kasadis-gem', now: () => nowMs })
    try {
      store.upsertProjectSettings('seeyousunday', {
        billingEnabled: true,
        billingClient: 'Mara Events',
        billingRates: { default: 100 },
        billingRoundMin: 15,
        billingIdleMin: 5,
      })

      const stateSync = new CollabStateSync({
        dataDir: join(dir, 'hub-a'),
        configPath: join(dir, 'hub-a.json'),
        hostName: 'kasadis-gem',
        allowLocalRepo: true,
        now: () => nowMs,
      })
      stateSync.updateConfig({ repoUrl: bareState, personId: 'kasadis' })

      const reg = {
        list: () => [{ id: 'seeyousunday', name: 'See You Sunday', root_path: projectRepo }],
        get: (id: string) =>
          id === 'seeyousunday'
            ? { id: 'seeyousunday', name: 'See You Sunday', root_path: projectRepo }
            : null,
      } as unknown as Pick<Registry, 'list' | 'get'>

      const router = new Router()
      const users = makeUsers()
      registerTimeApi(router, {
        store,
        registry: reg,
        hostName: 'kasadis-gem',
        users: () => users,
        collabStateSync: stateSync,
        now: () => nowMs,
      })

      // 1. Without EVER opening the Time tab, invoice preview & issuance MUST scan git commits
      //    for the FULL Nov 1..30 range. Only a Time refresh can persist and mirror drafts.
      const preview = await invoke(
        router,
        'POST',
        '/api/time/projects/seeyousunday/invoices/preview',
        {
          user: OWNER,
          body: {
            range_start: '2026-11-01',
            range_end: '2026-11-30',
            people: [OWNER.email],
            include_drafts: true,
          },
        },
      )
      expect(preview.status).toBe(200)
      expect(preview.body).toMatchObject({ ok: false, error: 'work_review' })
      expect(store.listTimeEntries()).toHaveLength(0)
      expect(store.listTimeActivity({ projectId: 'seeyousunday' })).toHaveLength(0)
      expect(
        stateSync.readTimeEntries({ projectId: 'seeyousunday', month: '2026-11' }),
      ).toHaveLength(0)
      const time = await invoke(router, 'GET', base + '?from=2026-11-01&to=2026-11-30', {
        user: OWNER,
      })
      expect(time.body.entries).toHaveLength(2)
      expect(time.body.totals).toMatchObject({ draft_minutes: 30 })
      expect(
        stateSync.readTimeEntries({ projectId: 'seeyousunday', month: '2026-11' }),
      ).toHaveLength(2)

      // 2. Continuous 20-minute session crossing UTC midnight (Dec 7 23:45 .. Dec 8 00:05) queried
      //    across Dec 8 then Dec 7 MUST produce ONE canonical 30m block (never two overlapping totaling 45m!) (#21).
      const startMs = Date.parse('2026-12-07T23:45:00.000Z')
      for (const offsetMin of [0, 3, 6, 9, 12, 15, 18, 20]) {
        store.recordTimeActivity({
          projectId: 'seeyousunday',
          userEmail: OWNER.email as string,
          kind: 'ws_input',
          at: startMs + offsetMin * 60_000,
        })
      }
      await invoke(router, 'GET', '/api/time/projects/seeyousunday?from=2026-12-08&to=2026-12-08', {
        user: OWNER,
      })
      await invoke(router, 'GET', '/api/time/projects/seeyousunday?from=2026-12-07&to=2026-12-07', {
        user: OWNER,
      })
      const decEntries = store.listTimeEntries({
        projectId: 'seeyousunday',
        from: '2026-12-07T00:00:00.000Z',
        to: '2026-12-08T23:59:59.999Z',
      })
      expect(decEntries).toHaveLength(1)
      expect(decEntries[0]).toMatchObject({
        started_at: '2026-12-07T23:45:00.000Z',
        ended_at: '2026-12-08T00:05:00.000Z',
        raw_minutes: 20,
        billable_minutes: 30,
      })

      // 3. Watermark endpoint rejects future timestamps (> now + 5m) with 422 (#24).
      const futureWm = await invoke(router, 'POST', '/api/time/watermark', {
        user: NATE,
        body: { synced_at: new Date(nowMs + 10 * 60_000).toISOString() },
      })
      expect(futureWm.status).toBe(422)
    } finally {
      store.close()
    }
  })
})

describe('grouped invoice descriptions', () => {
  it('saves client text without changing time, adjustments, approvals or retainer usage', async () => {
    const store = new WebStore(':memory:', { hostName: 'sample' })
    try {
      const router = new Router()
      const projectId = 'seeyousunday'
      store.upsertProjectSettings(projectId, {
        billingEnabled: true,
        billingBaseRateCents: 12500,
        billingRetainerCents: 300000,
        billingRetainerIncludesHours: true,
      })
      registerTimeApi(router, {
        store,
        registry: makeRegistry(),
        hostName: 'sample',
        users: makeUsers,
      })
      const start = Date.parse('2026-12-11T15:00:00Z')
      function event(m: number, kind: string, email = OWNER.email, sessionId = 'same') {
        store.recordTimeActivity({
          projectId,
          userEmail: email as string,
          kind,
          sessionId,
          at: start + m * 60000,
        })
      }
      for (const m of [0, 4, 10, 14, 20, 24]) event(m, 'ws_input')
      for (const m of [0, 4]) event(m, 'ws_input', NATE.email)
      event(1, 'git_commit', 'alias@example.com')
      event(40, 'ws_visible')
      event(45, 'chat_send')
      event(60, 'ask_answered')
      const post = (path: string, body: unknown, user = OWNER) =>
        invoke(router, 'POST', base + path, { user, body })
      const preview = () => post('/invoices/preview', { ...december, includeRetainer: true })
      const load = () =>
        invoke(router, 'GET', base + '?from=2026-12-01&to=2026-12-31', { user: OWNER })
      await load()
      const original = store.listTimeEntries({ projectId })
      expect(original.map((e) => e.billable_minutes)).toEqual(Array(7).fill(15))
      const ownerEntries = original.filter((e) => e.user_email === OWNER.email)
      store.updateTimeEntry(ownerEntries[0].id, { adjustmentMin: 15 })
      store.updateTimeEntry(ownerEntries[1].id, { status: 'approved' })
      const first = await preview()
      type DescriptionRow = { id: string; person?: string; revision: string; minutes: number }
      const entries = (first.body.pending as { entries: DescriptionRow[] }).entries
      expect(entries).toHaveLength(7)
      expect(JSON.stringify(entries)).not.toContain('estimate')
      const mine = entries.filter((e) => e.person === OWNER.name)
      expect(mine.map((e) => e.minutes)).toEqual([30, 15, 15, 15, 15])
      const before = store.listTimeEntries({ projectId })
      const usage = async () =>
        (
          await invoke(router, 'GET', base + '?from=2026-12-01&to=2026-12-31&refresh=0', {
            user: OWNER,
          })
        ).body.retainer_burn
      const retainer = await usage()
      expect(retainer).toMatchObject({ used_minutes: 120 })
      const selection = (rows: DescriptionRow[]) => ({
        from: december.range_start,
        to: december.range_end,
        action: 'describe',
        title: 'Service times',
        description: 'Reviewed Sunday service times.',
        entries: rows.map(({ id, revision }) => ({ id, revision })),
      })
      const request = selection(mine)
      expect((await post('/review-group', request, NATE)).status).toBe(403)
      expect((await post('/review-group', { ...request, action: 'approve' })).status).toBe(422)
      expect((await post('/review-group', { ...request, action: 'exclude' })).status).toBe(422)
      expect((await post('/review-group', selection([...mine, mine[0]]))).status).toBe(409)
      expect((await post('/review-group', selection(entries))).status).toBe(422)
      expect(
        (await post('/review-group', { ...request, title: 'Private server logs' })).status,
      ).toBe(422)
      const stale = selection(mine)
      stale.entries[1].revision = 'stale'
      expect((await post('/review-group', stale)).status).toBe(409)
      expect(store.invoiceReview(projectId, mine[0].id)).toBeNull()
      expect((await post('/review-group', request)).body).toEqual({ updated: 5 })
      expect((await post('/review-group', request)).status).toBe(409)
      expect(await usage()).toEqual(retainer)
      expect(store.listTimeEntries({ projectId })).toEqual(before)
      for (const row of mine)
        expect(JSON.parse(store.invoiceReview(projectId, row.id) ?? 'null')).toMatchObject({
          state: 'ready',
          description: request.description,
        })
      expect((await preview()).body.invoice).toMatchObject({
        total_minutes: 15,
        presentation: { deliverables: [{ title: request.title, minutes: 15 }] },
      })
      expect(store.listInvoices()).toHaveLength(0)
    } finally {
      store.close()
    }
  })
})

describe('Owner monthly billing', () => {
  it('keeps time and explicit review available when automatic billing is off', async () => {
    const dir = makeTempDir('billing-control-')
    const now = () => Date.parse('2026-12-16T16:00:00Z')
    const store = new WebStore(':memory:', { hostName: 'test', now })
    const router = new Router()
    const project = 'seeyousunday'
    const reviewer = vi.fn(draftWork)
    let tick!: (project: string, owner: string) => Promise<void>
    const post = (path: string, body: unknown) =>
      invoke(router, 'POST', base + path, { body, user: OWNER })
    const dates = { range_start: '2026-12-12', range_end: '2027-01-11', monthly: true }
    vi.stubEnv('AICO_DATA_DIR', dir)
    try {
      saveAutomaticAi(dir, { billing: false })
      store.upsertProjectSettings(project, {
        billingEnabled: true,
        billingRetainerCents: 300000,
        billingRoundMin: 15,
        billingClient: 'Client',
      })
      registerTimeApi(router, {
        store,
        registry: makeRegistry(),
        users: makeUsers,
        hostName: 'test',
        draftWork: reviewer,
        now,
        schedule: (run) => {
          tick = run
        },
      })
      expect((await post('/agreement', { first: dates.range_start, dueDays: 14 })).status).toBe(200)
      await post('/entries', {
        source: 'manual',
        started_at: '2026-12-13T13:00:00Z',
        raw_minutes: 12,
        note: 'Reviewed options for visitors.',
        use_note_for_review: true,
      })
      const before = store.listTimeEntries({ projectId: project })
      expect(before).toHaveLength(1)
      const list = await invoke(router, 'GET', base + '?cycle=0', { user: OWNER })
      expect(list.body.entries).toMatchObject([{ review: { autoEligible: false } }])
      const range = { from: dates.range_start, to: dates.range_end }
      await tick(project, OWNER.email!)
      expect((await post('/suggest-work', { ...range, automatic: true })).body).toEqual({
        updated: 0,
      })
      expect(reviewer).not.toHaveBeenCalled()
      expect((await post('/invoices/preview', dates)).body.workReview).toMatchObject({
        pendingMinutes: 15,
      })
      expect((await post('/suggest-work', range)).body).toEqual({ updated: 1 })
      expect(reviewer).toHaveBeenCalledTimes(1)
      expect((await post('/invoices/preview', dates)).body.workReview).toMatchObject({
        reviewedMinutes: 15,
      })
      expect(store.listTimeEntries({ projectId: project })).toEqual(before)
      expect(store.listInvoices()).toEqual([])
    } finally {
      vi.unstubAllEnvs()
      store.close()
    }
  })

  const draftWork = async (inputs: readonly string[][]) => ({
    items: inputs.map((_, index) => ({
      index,
      kind: 'outcome',
      title: 'Project support',
      description: 'Reviewed the project.',
    })),
  })
  it('keeps Time reads out of the automatic review queue and captures history only once per scheduled pass', async () => {
    const dir = makeTempDir('work-capture-')
    const now = () => Date.parse('2026-12-16T16:00:00Z')
    const store = new WebStore(':memory:', { hostName: 'test', now })
    const router = new Router()
    const reviewer = vi.fn(draftWork)
    const git = vi.fn(async () => '')
    const registry = makeRegistry()
    const id = 'seeyousunday'
    registry.list()[0].root_path = dir
    const historyEvents = vi.fn()
    const history = vi.fn(async () => ({
      items: [{ id: 'codex:test', sessionId: 'feedface', startedAt: now() - 7200000, project: id }],
    }))
    let tick!: (id: string, owner: string) => Promise<void>
    try {
      store.upsertProjectSettings(id, {
        billingEnabled: true,
        billingClient: 'Client',
        billingBaseRateCents: 10000,
        billingRetainerCents: 300000,
        billingRetainerHours: 24,
      })
      registerTimeApi(router, {
        store,
        registry,
        users: makeUsers,
        hostName: 'test',
        now,
        git,
        schedule: (fn) => {
          tick = fn
        },
        draftWork: reviewer,
        tether: { history, historyEvents } as unknown as TetherClient,
      })
      expect(
        (
          await invoke(router, 'POST', base + '/agreement', {
            body: { first: '2026-12-12', dueDays: 14 },
            user: OWNER,
          })
        ).status,
      ).toBe(200)
      store.recordTimeActivity({
        projectId: id,
        userEmail: OWNER.email!,
        sessionId: 'feedface',
        kind: 'ws_input',
        at: now() - 3600000,
        metaJson: JSON.stringify({ workNotes: ['Checked search results.'] }),
      })
      const view = await invoke(router, 'GET', base + '?cycle=0', { user: OWNER })
      expect(view.body.entries).toMatchObject([{ review: { autoEligible: false } }])
      expect(historyEvents).not.toHaveBeenCalled()
      expect(reviewer).not.toHaveBeenCalled()
      git.mockClear()
      await tick(id, OWNER.email!)
      expect(git).toHaveBeenCalledTimes(1)
      expect(reviewer).toHaveBeenCalledTimes(1)
      await tick(id, OWNER.email!)
      expect(reviewer).toHaveBeenCalledTimes(1)
    } finally {
      store.close()
    }
  })

  it('links a finished outcome to owner input once, without charging runtime or disclosing the source session', async () => {
    let wall = Date.parse('2026-12-13T16:00:00Z')
    const now = () => wall
    const store = new WebStore(':memory:', { hostName: 'test', now })
    const router = new Router()
    const projectId = 'seeyousunday'
    const recorder = new TimeActivityRecorder({ store, now, users: makeUsers })
    const reviewer = vi.fn(draftWork)
    const post = (path: string, body: unknown, user = OWNER) =>
      invoke(router, 'POST', base + path, { user, body })
    const session = 'deadbeef'
    const note = {
      session,
      ref: 'calendar',
      title: 'Directory',
      summary: 'Fixed the calendar for visitors.',
    }
    const input = (projectId: string, sessionId: string) =>
      recorder.record({ projectId, sessionId, kind: 'ws_input', userEmail: OWNER.email })
    const preview = () =>
      post('/invoices/preview', {
        range_start: '2026-12-12',
        range_end: '2027-01-11',
        monthly: true,
      })
    try {
      store.upsertProjectSettings(projectId, {
        billingEnabled: true,
        billingClient: 'Cameron',
        billingBaseRateCents: 12500,
        billingRetainerCents: 300000,
        billingRetainerHours: 24,
        billingIdleMin: 5,
        billingRoundMin: 15,
      })
      registerTimeApi(router, {
        store,
        registry: makeRegistry(),
        users: makeUsers,
        hostName: 'test',
        draftWork: reviewer,
        now,
        recorder,
      })
      expect((await post('/agreement', { first: '2026-12-12', dueDays: 14 })).status).toBe(200)
      wall += 1000
      expect((await post('/outcomes', note)).status).toBe(403)
      expect(input('aico', session)).toBe(false)
      expect((await post('/outcomes', note, NATE)).status).toBe(403)
      store.setSessionOwner(session, NATE.email!, 'Other user')
      expect((await post('/outcomes', note)).status).toBe(403)
      store.setSessionOwner(session, OWNER.email!, 'Owner')
      expect((await post('/outcomes', { ...note, minutes: 900 })).status).toBe(422)
      expect((await post('/outcomes', { ...note, summary: 'Updated Secret Client.' })).status).toBe(
        422,
      )
      wall += 60000
      input('aico', 'aaaaaaaa')
      wall += 3600000
      expect((await post('/outcomes', note)).body).toEqual({ saved: true, duplicate: false })
      expect((await post('/outcomes', note)).body).toEqual({ saved: true, duplicate: true })
      expect((await post('/outcomes', { ...note, summary: 'Different result.' })).status).toBe(409)
      expect(store.listTimeActivity({ projectId: 'aico' })).toEqual([])
      const activity = store.listTimeActivity({ projectId })
      expect(activity).toHaveLength(1)
      expect(activity[0].session_id).toBeNull()
      expect(JSON.stringify(activity)).not.toContain(session)
      const range = { from: '2026-12-12', to: '2027-01-11' }
      expect((await post('/suggest-work', range)).status).toBe(200)
      expect(reviewer).not.toHaveBeenCalled()
      expect(store.listTimeEntries({ projectId })).toMatchObject([
        { raw_minutes: 1, billable_minutes: 15 },
      ])
      const view = await preview()
      expect(view.body.workReview).toMatchObject({
        reviewedMinutes: 15,
        pendingMinutes: 0,
        flaggedMinutes: 0,
      })
      expect(JSON.stringify(view.body)).toContain(note.summary)
      expect(JSON.stringify(view.body)).not.toContain(session)
      const recorded = store.listTimeEntries({ projectId })[0]
      store.lockTimeEntryFromInvoice(recorded.id, 'issued')
      expect((await post('/outcomes', { ...note, ref: 'late-change' })).status).toBe(409)
      expect((await post('/outcomes', note)).body).toEqual({ saved: true, duplicate: true })
      expect(store.listTimeActivity({ projectId })).toEqual(activity)
      wall += 24 * 3600000
      input(projectId, 'cccccccc')
      const second = { ...note, ref: 'issue', session: 'cccccccc', uncertain: true }
      expect((await post('/outcomes', second)).status).toBe(200)
      wall += 360000
      expect((await preview()).body.workReview).toMatchObject({ flaggedMinutes: 15 })
      expect(reviewer).not.toHaveBeenCalled()
      expect(store.listInvoices()).toEqual([])
    } finally {
      store.close()
    }
  })

  it('moves a rounding increment only once on late cross-project attribution and protects settled time', async () => {
    let wall = Date.parse('2026-12-13T16:00:00Z')
    const now = () => wall
    const store = new WebStore(':memory:', { hostName: 'test', now })
    const router = new Router(),
      projectId = 'seeyousunday'
    const recorder = new TimeActivityRecorder({ store, now, users: makeUsers })
    const event = (
      projectId: string,
      sessionId: string,
      kind: 'ws_input' | 'attention' = 'ws_input',
    ) => recorder.record({ projectId, sessionId, kind, userEmail: OWNER.email })
    const materialize = async () => {
      expect((await invoke(router, 'GET', base + '?cycle=0', { user: OWNER })).status).toBe(200)
      return store.listTimeEntries({ projectId })
    }
    const submit = (session: string, summary = 'Checked search results.') =>
      invoke(router, 'POST', base + '/outcomes', {
        user: OWNER,
        body: { session, ref: 'search', title: 'Directory', summary },
      })
    try {
      store.upsertProjectSettings(projectId, {
        billingEnabled: true,
        billingIdleMin: 5,
        billingRoundMin: 15,
      })
      store.saveOwnerBilling('agreement:' + projectId, {
        first: '2026-12-12',
        trackingFrom: wall,
        priorAuthor: '',
        owner: OWNER.email,
        dueDays: 14,
      })
      registerTimeApi(router, {
        store,
        registry: makeRegistry(),
        users: makeUsers,
        hostName: 'test',
        draftWork,
        now,
        recorder,
      })
      event('aico', 'eeeeeeee')
      wall += 60000
      event('aico', 'aaaaaaaa')
      wall += 120000
      event('aico', 'bbbbbbbb')
      wall += 180000
      event(projectId, 'cccccccc')
      wall += 120000
      event('aico', 'dddddddd', 'attention')
      wall += 360000
      const [later] = await materialize()
      expect(later).toMatchObject({ raw_minutes: 2, billable_minutes: 15 })
      expect((await submit('aaaaaaaa', 'Confidential work for internal review.')).status).toBe(422)
      expect((await submit('aaaaaaaa')).status).toBe(200)
      const rows = await materialize()
      expect(rows).toMatchObject([
        { raw_minutes: 2, billable_minutes: 15 },
        { id: later.id, raw_minutes: 2, billable_minutes: 0 },
      ])
      expect(await materialize()).toEqual(rows)
      store.lockTimeEntryFromInvoice(later.id, 'issued')
      expect((await submit('eeeeeeee')).status).toBe(409)
      expect(store.listTimeActivity({ projectId })).toHaveLength(2)
    } finally {
      store.close()
    }
  })

  it('stops on a genuine switch to untracked work and accepts a fast return inside the keyboard throttle', async () => {
    let wall = Date.parse('2026-12-13T16:00:00Z')
    const now = () => wall
    const store = new WebStore(':memory:', { hostName: 'test', now })
    const router = new Router()
    const projectId = 'seeyousunday'
    const recorder = new TimeActivityRecorder({ store, now, users: makeUsers, throttleMs: 30000 })
    const event = (
      projectId: string,
      kind: 'ws_input' | 'ws_visible' | 'git_commit' = 'ws_input',
      userEmail = OWNER.email,
    ) => recorder.record({ projectId, kind, userEmail, sessionId: 'aabbccdd' })
    try {
      store.upsertProjectSettings(projectId, { billingEnabled: true, billingIdleMin: 5 })
      store.saveOwnerBilling('agreement:' + projectId, {
        first: '2026-12-12',
        trackingFrom: wall,
        dueDays: 14,
        priorAuthor: '',
        owner: OWNER.email,
      })
      registerTimeApi(router, {
        store,
        registry: makeRegistry(),
        users: makeUsers,
        hostName: 'test',
        draftWork,
        now,
        recorder,
      })
      expect(event(projectId)).toBe(true)
      wall += 5000
      event('aico', 'ws_visible')
      event('aico', 'git_commit')
      event('aico', 'ws_input', NATE.email)
      expect(store.listTimeActivity({ projectId: '' })).toEqual([])
      wall += 5000
      expect(event('aico')).toBe(false)
      expect(store.listTimeActivity({ projectId: '' })).toMatchObject([
        { at: wall, session_id: null, ref: null, meta_json: null },
      ])
      wall += 5000
      expect(event(projectId)).toBe(true)
      wall += 360000
      await invoke(router, 'GET', base + '?cycle=0', { user: OWNER })
      const rows = store.listTimeEntries({ projectId })
      expect(rows).toHaveLength(2)
      expect(Date.parse(rows[0].ended_at) - Date.parse(rows[0].started_at)).toBe(9999)
      expect(rows[1].raw_minutes).toBe(5)
      expect(rows.reduce((sum, row) => sum + row.billable_minutes, 0)).toBe(15)
    } finally {
      store.close()
    }
  })

  it('freezes included workspace use by active day and distinct session without billing it', async () => {
    const now = () => Date.parse('2027-01-18T16:00:00Z')
    const store = new WebStore(':memory:', { hostName: 'test', now })
    const router = new Router()
    const projectId = 'seeyousunday'
    const post = (path: string, body: Record<string, unknown>) =>
      invoke(router, 'POST', base + path, { body, user: OWNER })
    const first = { range_start: '2026-12-12', range_end: '2027-01-11', monthly: true }
    const second = { range_start: '2027-01-12', range_end: '2027-02-11', monthly: true }
    const terms = {
      first: first.range_start,
      mode: 'replenishing',
      includeEarlierWork: true,
      firstWorkDay: '2026-12-07',
      dueDays: 14,
      openingPaid: 300000,
      expenseLimit: 40000,
    }
    try {
      store.upsertProjectSettings(projectId, {
        billingEnabled: true,
        billingBaseRateCents: 12500,
        billingClient: 'Client',
        billingRetainerCents: 300000,
        billingRetainerHours: 24,
      })
      registerTimeApi(router, {
        store,
        registry: makeRegistry(),
        users: makeUsers,
        hostName: 'test',
        draftWork,
        now,
      })
      expect((await post('/agreement', terms)).status).toBe(200)
      await post('/entries', {
        source: 'manual',
        started_at: '2026-12-07T16:00:00Z',
        raw_minutes: 60,
      })
      await post('/suggest-work', { from: first.range_start, to: first.range_end })
      const record = (
        day: string,
        sessionId: string | null,
        kind = 'ws_input',
        project = projectId,
      ) =>
        store.recordTimeActivity({
          projectId: project,
          kind,
          at: Date.parse(day),
          sessionId,
          userEmail: 'participant@example.org',
        })
      record('2026-12-07T04:59:59Z', 'too-early')
      record('2026-12-07T05:00:00Z', 'workspace-a')
      record('2026-12-08T01:00:00Z', 'workspace-a')
      record('2026-12-08T02:00:00Z', 'workspace-b', 'chat_send')
      record('2026-12-09T15:00:00Z', 'passive', 'ws_visible')
      record('2026-12-10T15:00:00Z', 'commit', 'git_commit')
      record('2026-12-11T15:00:00Z', 'other', 'ws_input', 'aico')
      record('2026-12-12T15:00:00Z', null)
      record('2027-01-12T04:59:59Z', 'workspace-a')
      record('2027-01-12T05:00:00Z', 'workspace-c')
      record('2027-01-19T05:00:00Z', 'future')
      const original = (await post('/invoices/preview', first)).body
      expect(JSON.stringify(original)).not.toContain('includedWorkspace')
      expect((await post('/agreement', { ...terms, includeWorkspace: 'true' })).status).toBe(422)
      expect((await post('/agreement', { ...terms, includeWorkspace: true })).status).toBe(200)
      const draft = (await post('/invoices/preview', first)).body
      const includedWorkspace =
        '2 project sessions on 2 days. The team can test and share changes before they go live.'
      expect(draft).toMatchObject({
        invoice: {
          total_minutes: 60,
          total_cents: 0,
          presentation: { cycle: { includedWorkspace } },
        },
      })
      expect(JSON.stringify(draft.invoice)).not.toMatch(
        /workspace-a|participant@|workspaceEvidence/,
      )
      expect(draft.revision).not.toBe(original.revision)
      expect((await post('/invoices', { ...first, revision: draft.revision })).status).toBe(200)
      expect(JSON.parse(store.listInvoices(projectId)[0].meta_json!).workspaceEvidence).toEqual({
        '2026-12-07': ['workspace-a', 'workspace-b'],
        '2027-01-11': ['workspace-a'],
      })
      expect(JSON.stringify((await post('/invoices/preview', second)).body)).toContain(
        '1 project session on 1 day.',
      )
      expect((await post('/agreement', { ...terms, includeWorkspace: false })).status).toBe(200)
      expect(JSON.stringify((await post('/invoices/preview', second)).body)).not.toContain(
        'includedWorkspace',
      )
      const saved = (await invoke(router, 'GET', base + '/invoices', { user: OWNER })).body
      expect(saved).toMatchObject({
        invoices: [{ presentation: { cycle: { includedWorkspace } } }],
      })
      expect(JSON.stringify(saved)).not.toContain('workspace-a')
    } finally {
      store.close()
    }
  })

  it('keeps unissued and closed prepaid usage in sync without rebilling the block or subscriptions', async () => {
    const now = () => Date.parse('2027-01-18T16:00:00Z')
    const store = new WebStore(':memory:', { hostName: 'test', now })
    const router = new Router()
    const project = 'seeyousunday'
    const post = (path: string, body: Record<string, unknown>) =>
      invoke(router, 'POST', base + path, { body, user: OWNER })
    const get = async (path: string) => (await invoke(router, 'GET', path, { user: OWNER })).body
    const first = { range_start: '2026-12-12', range_end: '2027-01-11', monthly: true }
    const second = { range_start: '2027-01-12', range_end: '2027-02-11', monthly: true }
    try {
      store.upsertProjectSettings(project, {
        billingEnabled: true,
        billingClient: 'Client',
        billingBaseRateCents: 12500,
        billingRetainerCents: 300000,
        billingRetainerHours: 24,
        billingRoundMin: 15,
        billingRecurringExpenses: [
          { id: 'tools', description: 'Tools', amountCents: 40000, active: true },
        ],
      })
      registerTimeApi(router, {
        store,
        registry: makeRegistry(),
        users: makeUsers,
        hostName: 'test',
        draftWork,
        now,
      })
      expect(
        (
          await post('/agreement', {
            first: first.range_start,
            includeEarlierWork: true,
            mode: 'replenishing',
            dueDays: 14,
            openingPaid: 300000,
            expenseLimit: 40000,
          })
        ).status,
      ).toBe(200)
      for (const day of ['2026-12-07', '2027-01-08', '2027-01-14']) {
        const added = await post('/entries', {
          source: 'manual',
          started_at: day + 'T16:00:00Z',
          raw_minutes: 60,
        })
        expect(added.status).toBe(200)
      }
      const paidAt = Date.parse('2027-01-12T05:00:00Z')
      store.saveOwnerBilling('refresh-payment:' + project + ':test', {
        project,
        paidAt,
        cents: 300000,
        minutes: 1440,
      })
      await post('/expenses', {
        incurred_on: '2027-01-14',
        amount_cents: 3500,
        description: 'Hosting',
      })
      const burn = {
        used_minutes: 60,
        included_minutes: 1440,
        carryover_minutes: 1320,
        remaining_minutes: 2700,
        prepaid: {
          consumed_minutes: 180,
          purchased_minutes: 2880,
          paid_cents: 600000,
          received_cents: 300000,
        },
      }
      const verify = async () => {
        expect(await get(base + '?cycle=0')).toMatchObject({ retainer_burn: burn })
        expect(await get(base + '/summary')).toMatchObject({
          retainer_burn: burn,
          monthly_recurring_cents: 0,
          monthly_expenses_cents: 3500,
        })
        expect((await post('/invoices/preview', second)).body).toMatchObject({
          invoice: {
            total_minutes: 60,
            total_cents: 3500,
            retainer_summary: burn,
            retainer_line: null,
            presentation: {
              cycle: { mode: 'replenishing', refresh: { cents: 300000, minutes: 1440 } },
            },
          },
        })
      }
      await verify()
      await post('/suggest-work', { from: first.range_start, to: first.range_end })
      const draft = (await post('/invoices/preview', first)).body
      const gift = {
        range_start: first.range_start,
        minutes: 45,
        label: 'Holiday gift',
        revision: draft.revision,
      }
      expect((await post('/gift', { ...gift, minutes: 41 })).status).toBe(422)
      expect((await post('/gift', { ...gift, minutes: 135 })).status).toBe(422)
      expect((await post('/gift', { ...gift, label: 'owner@example.org' })).status).toBe(422)
      expect(
        (await invoke(router, 'POST', base + '/gift', { body: gift, user: NATE })).status,
      ).toBe(403)
      expect((await post('/gift', gift)).status).toBe(200)
      expect(await get(base + '?cycle=-1')).toMatchObject({
        cycle: { gift: { minutes: 45, label: 'Holiday gift' } },
      })
      expect((await post('/gift', gift)).status).toBe(409)
      const changed = (await post('/invoices/preview', first)).body
      expect(changed.invoice).toMatchObject({
        total_minutes: 120,
        total_cents: 0,
        retainer_summary: {
          gift: { label: 'Holiday gift', minutes: 45, value_cents: 9375 },
          remaining_minutes: 1365,
        },
        presentation: {
          update: { minutes: 120 },
          cycle: { payments: [{ opening: true, minutes: 1440, cents: 300000 }] },
        },
      })
      expect((await post('/invoices/preview', second)).body.invoice).toMatchObject({
        retainer_summary: { carryover_minutes: 1365, remaining_minutes: 2745 },
      })
      expect(await get(base + '?cycle=0')).toMatchObject({
        retainer_burn: { remaining_minutes: 2745 },
      })
      expect((await post('/invoices', { ...first, revision: draft.revision })).status).toBe(409)
      expect(
        (await post('/gift', { ...gift, revision: changed.revision, minutes: 0 })).status,
      ).toBe(200)
      expect(draft).toMatchObject({
        invoice: {
          total_minutes: 120,
          total_cents: 0,
          retainer_summary: { remaining_minutes: 1320 },
        },
      })
      const issue = () => post('/invoices', { ...first, revision: draft.revision })
      expect((await issue()).body).toMatchObject({ invoice: { total_cents: 0 } })
      expect(await get(base + '/invoices')).toMatchObject({
        invoices: [{ workBreakdown: [{ minutes: 60 }, { minutes: 60 }] }],
      })
      expect((await post('/gift', gift)).status).toBe(409)
      expect((await issue()).status).toBe(409)
      await verify()
      expect(await get('/api/billing?year=2026')).toMatchObject({
        totals: { received_cents: 300000 },
      })
      expect(await get('/api/billing?year=2027')).toMatchObject({
        totals: { received_cents: 300000 },
        invoices: [],
      })
    } finally {
      store.close()
    }
  })

  it('reserves earlier expense advances through each statement cutoff and carries only unspent funds', async () => {
    const now = () => Date.parse('2027-01-18T16:00:00Z')
    const store = new WebStore(':memory:', { hostName: 'test', now })
    const router = new Router()
    const project = 'seeyousunday'
    const post = (path: string, body: Record<string, unknown>) =>
      invoke(router, 'POST', base + path, { body, user: OWNER })
    const first = { range_start: '2026-12-12', range_end: '2027-01-11', monthly: true }
    const second = { range_start: '2027-01-12', range_end: '2027-02-11', monthly: true }
    try {
      store.upsertProjectSettings(project, {
        billingEnabled: true,
        billingClient: 'Client',
        billingBaseRateCents: 12500,
        billingRetainerCents: 300000,
        billingRetainerHours: 24,
        billingRoundMin: 15,
      })
      registerTimeApi(router, {
        store,
        registry: makeRegistry(),
        users: makeUsers,
        hostName: 'test',
        draftWork,
        now,
      })
      await post('/agreement', {
        first: first.range_start,
        mode: 'replenishing',
        dueDays: 14,
        openingPaid: 300000,
        expenseLimit: 40000,
      })
      for (const [day, cost, paid] of [
        ['2026-12-15', 39999, 40000],
        ['2027-01-14', 3500, 1000],
      ] as const) {
        await post('/expenses', { incurred_on: day, amount_cents: cost, description: 'Hosting' })
        store.saveOwnerBilling('expense-receipt:' + project + ':' + day, {
          id: day,
          project_id: project,
          amount_cents: paid,
          received_on: day,
        })
      }
      const verify = async () =>
        expect((await post('/invoices/preview', second)).body).toMatchObject({
          invoice: {
            expense_credit_cents: 1001,
            total_cents: 2499,
            presentation: {
              cycle: {
                expenseCreditBefore: 1,
                expensePayments: [{ date: '2027-01-14', cents: 1000 }],
              },
            },
          },
        })
      await verify()
      const draft = (await post('/invoices/preview', first)).body
      expect(draft).toMatchObject({
        invoice: {
          expense_credit_cents: 39999,
          total_cents: 0,
          presentation: { cycle: { expensePayments: [{ date: '2026-12-15', cents: 40000 }] } },
        },
      })
      expect((await post('/invoices', { ...first, revision: draft.revision })).status).toBe(200)
      await verify()
    } finally {
      store.close()
    }
  })

  it('books one total on the end date and preserves the actual span without clock conflicts', async () => {
    const now = () => Date.parse('2026-12-16T16:00:00Z')
    const store = new WebStore(':memory:', { hostName: 'test', now })
    const router = new Router()
    try {
      for (const project of ['seeyousunday', 'aico'])
        store.upsertProjectSettings(project, {
          billingEnabled: true,
          billingClient: 'Cameron',
          billingBaseRateCents: 12500,
          billingRetainerCents: 300000,
          billingRetainerHours: 24,
          billingRoundMin: 15,
        })
      const reviewer = vi.fn(draftWork)
      registerTimeApi(router, {
        store,
        registry: makeRegistry(),
        users: makeUsers,
        hostName: 'test',
        draftWork: reviewer,
        now,
      })
      const post = (path: string, body: unknown, user = OWNER) =>
        invoke(router, 'POST', base + path, { body, user })
      const period = { range_start: '2026-12-12', range_end: '2027-01-11', monthly: true }
      await post('/agreement', { first: period.range_start, dueDays: 14 })
      const work_range = { from: '2026-12-07', to: '2026-12-14' }
      const input = {
        source: 'manual',
        source_ref: 'manual:range',
        work_range,
        raw_minutes: 46,
        use_note_for_review: true,
        note: 'General consulting and communication',
      }
      const create = (changes = {}) => post('/entries', { ...input, ...changes })
      for (const suffix of ['', ' ', 'key/next', 'extra:field', 'two words', 'x\ny', 'x\n']) {
        expect((await create({ source_ref: 'manual:' + suffix })).status).toBe(422)
      }
      expect((await create({ work_range: { ...work_range, from: '2026-12-17' } })).status).toBe(422)
      expect((await create({ work_range: { ...work_range, from: '2026-11-31' } })).status).toBe(422)
      expect((await create({ started_at: '2026-12-14T07:00:00Z' })).status).toBe(422)
      expect((await create({ raw_minutes: 1440 * 8 + 1 })).status).toBe(422)
      expect((await post('/entries', input, NATE)).status).toBe(403)
      const first = await create()
      expect(first.body).toMatchObject({
        work_range,
        raw_minutes: 46,
        billable_minutes: 60,
        status: 'draft',
      })
      expect(first.body.started_at).toBe(first.body.ended_at)
      expect((await create()).body.id).toBe(first.body.id)
      expect((await create({ work_range: { ...work_range, from: '2026-12-08' } })).status).toBe(409)
      // The posting day can already contain work here and on other projects.
      for (const project of ['aico', 'seeyousunday']) {
        store.createTimeEntry({
          projectId: project,
          userEmail: OWNER.email as string,
          source: 'manual',
          startedAt: String(first.body.started_at),
          endedAt: new Date(Date.parse(String(first.body.started_at)) + 60000).toISOString(),
          rawMinutes: 1,
          billableMinutes: 15,
          billable: project === 'aico',
        })
      }
      const response = await invoke(router, 'GET', base + '?cycle=0', { user: OWNER })
      expect(response.body.entries).toContainEqual(
        expect.objectContaining({ id: first.body.id, work_range }),
      )
      await post('/suggest-work', { from: period.range_start, to: period.range_end })
      const preview = (await post('/invoices/preview', period)).body
      expect(preview.workReview).toMatchObject({ reviewedMinutes: 60, flaggedMinutes: 0 })
      expect(preview.invoice).toMatchObject({
        total_minutes: 60,
        line_items: [{ work_range, minutes: 60, date: work_range.to }],
        presentation: { deliverables: [{ minutes: 60, details: [{ work_range, minutes: 60 }] }] },
      })
      expect(JSON.stringify(preview.invoice)).not.toContain(input.note)
      const larger = await create({ source_ref: 'manual:large', raw_minutes: 1600 })
      expect(larger.body).toMatchObject({ raw_minutes: 1600, billable_minutes: 1605 })
      expect(store.listInvoices()).toHaveLength(0)
    } finally {
      store.close()
    }
  })
  it('keeps the full work span on a regular statement and rejects new billable posts only to the issued period', async () => {
    const now = () => Date.parse('2027-01-12T16:00:00Z')
    const store = new WebStore(':memory:', { hostName: 'test', now })
    const router = new Router()
    try {
      store.upsertProjectSettings('seeyousunday', {
        billingEnabled: true,
        billingClient: 'Cameron',
        billingBaseRateCents: 12500,
        billingRetainerCents: 300000,
        billingRetainerHours: 24,
        billingRoundMin: 15,
      })
      registerTimeApi(router, {
        store,
        registry: makeRegistry(),
        users: makeUsers,
        hostName: 'test',
        draftWork,
        now,
      })
      const post = (path: string, body: unknown) =>
        invoke(router, 'POST', base + path, { user: OWNER, body })
      const period = { range_start: '2026-12-12', range_end: '2027-01-11', monthly: true }
      await post('/agreement', { first: '2026-11-12', dueDays: 14 })
      const input = {
        source: 'manual',
        source_ref: 'manual:range',
        raw_minutes: 45,
        use_note_for_review: true,
        note: 'Client review',
        work_range: { from: '2026-12-10', to: '2026-12-14' },
      }
      const first = await post('/entries', input)
      expect(first.status).toBe(200)
      await post('/suggest-work', { from: period.range_start, to: period.range_end })
      const preview = (await post('/invoices/preview', period)).body
      expect(preview.invoice).toMatchObject({
        range_start: '2026-12-12T05:00:00.000Z',
        total_minutes: 45,
        presentation: {
          cycle: { from: period.range_start, to: period.range_end, workStart: '2026-12-10' },
        },
      })
      const issued = await post('/invoices', { ...period, revision: preview.revision })
      expect(issued.status).toBe(200)
      expect((await post('/entries', input)).body).toMatchObject({
        id: first.body.id,
        status: 'invoiced',
      })
      const late = await post('/entries', { ...input, source_ref: 'manual:new' })
      expect(late.status).toBe(409)
      expect(late.body.detail).toMatch(/issued.*nonbillable/)
      const clock = {
        ...input,
        work_range: undefined,
        source_ref: 'manual:clock',
        started_at: '2027-01-12T04:59:59Z',
      }
      expect((await post('/entries', clock)).status).toBe(409)
      expect(store.listTimeEntries()).toHaveLength(1)
      expect((await post('/entries', { ...clock, billable: false })).body).toMatchObject({
        billable: false,
      })
      // An overlapping display range neither freezes the previous cycle nor
      // prevents posting a new total whose billing date is in the next one.
      expect(
        (
          await post('/entries', {
            ...clock,
            source_ref: 'manual:before',
            started_at: '2026-12-10T12:00:00Z',
          })
        ).status,
      ).toBe(200)
      expect(
        (
          await post('/entries', {
            ...input,
            source_ref: 'manual:next',
            work_range: { from: '2027-01-10', to: '2027-01-12' },
          })
        ).status,
      ).toBe(200)
      expect(store.listInvoices()).toHaveLength(1)
    } finally {
      store.close()
    }
  })
  it('reviews only opted-in manual work, deduplicates submission retries and rechecks edited notes', async () => {
    const now = () => Date.parse('2026-12-16T16:00:00Z')
    const store = new WebStore(':memory:', { hostName: 'test', now })
    const router = new Router()
    try {
      for (const project of ['seeyousunday', 'aico'])
        store.upsertProjectSettings(project, {
          billingEnabled: true,
          billingClient: 'Cameron',
          billingBaseRateCents: 12500,
          billingRetainerCents: 300000,
          billingRetainerHours: 24,
          billingRoundMin: 15,
        })
      const reviewer = vi.fn(draftWork)
      registerTimeApi(router, {
        store,
        registry: makeRegistry(),
        users: makeUsers,
        hostName: 'test',
        draftWork: reviewer,
        now,
      })
      const post = (path: string, body: unknown, user = OWNER) =>
        invoke(router, 'POST', base + path, { body, user })
      const period = { range_start: '2026-12-12', range_end: '2027-01-11', monthly: true }
      await post('/agreement', { first: period.range_start, dueDays: 14 })
      const input = {
        source: 'manual',
        source_ref: 'manual:73e6640e-dc39-46cc-947e-1587f76ad934',
        started_at: '2026-12-13T13:30:00Z',
        raw_minutes: 16,
        use_note_for_review: true,
        note: 'Discussed pilot options. password: example-only',
      }
      const create = (changes = {}) => post('/entries', { ...input, ...changes })
      expect((await post('/entries', input, NATE)).status).toBe(403)
      expect((await create({ user_email: NATE.email })).status).toBe(403)
      expect((await create({ source: 'agent' })).status).toBe(422)
      const [first, retry] = await Promise.all([create(), create()])
      expect(first.body).toMatchObject({
        source: 'manual',
        status: 'draft',
        raw_minutes: 16,
        billable_minutes: 30,
        use_note_for_review: true,
      })
      expect(retry.body.id).toBe(first.body.id)
      expect((await create({ raw_minutes: 31 })).status).toBe(409)
      expect((await create({ note: 'Different work' })).status).toBe(409)
      const other = await invoke(router, 'POST', '/api/time/projects/aico/entries', {
        user: OWNER,
        body: { ...input, started_at: '2026-12-13T17:00:00Z' },
      })
      expect(other.status).toBe(200)
      expect(other.body.id).not.toBe(first.body.id)
      const off = await create({ source_ref: 'manual:other', note: '', billable: false })
      expect(off.body).toMatchObject({ note: '', billable: false, use_note_for_review: true })
      expect(off.body.id).not.toBe(first.body.id)
      const privateEntry = await post('/entries', {
        source: 'manual',
        started_at: '2026-12-14T13:30:00Z',
        raw_minutes: 12,
        note: 'Private personal reminder',
      })
      expect(privateEntry.body.use_note_for_review).toBeUndefined()
      const response = await invoke(router, 'GET', base + '?cycle=0', { user: OWNER })
      const entries = response.body.entries as { id: string; use_note_for_review?: true }[]
      expect(entries).toHaveLength(3)
      expect(
        entries
          .filter((e) => e.use_note_for_review)
          .map((e) => e.id)
          .sort(),
      ).toEqual([first.body.id, off.body.id].sort())
      const run = () => post('/suggest-work', { from: period.range_start, to: period.range_end })
      const preview = async () => (await post('/invoices/preview', period)).body
      await run()
      const sent = JSON.stringify(reviewer.mock.calls)
      expect(sent).toContain('Owner context: Discussed pilot options.')
      expect(sent).not.toMatch(/example-only|Private personal reminder/)
      const current = await preview()
      expect(current.workReview).toMatchObject({ reviewedMinutes: 45, flaggedMinutes: 0 })
      expect(JSON.stringify(current.invoice)).not.toMatch(
        /pilot options|example-only|Private personal reminder/,
      )
      reviewer.mockClear()
      const path = '/api/time/entries/' + first.body.id
      const note = 'Reviewed the launch plan with the client.'
      const edited = await invoke(router, 'PATCH', path, { user: OWNER, body: { note } })
      expect(edited.body).toMatchObject({ note, use_note_for_review: true })
      expect((await create()).body).toMatchObject({ id: first.body.id, note })
      expect((await preview()).workReview).toMatchObject({
        pendingMinutes: 30,
        reviewedMinutes: 15,
      })
      await run()
      expect(reviewer.mock.calls).toEqual([
        [[['Owner-confirmed project work', 'Owner context: ' + note]], expect.any(String)],
      ])
      expect((await preview()).workReview).toMatchObject({ reviewedMinutes: 45 })
      await invoke(router, 'DELETE', path, { user: OWNER })
      expect((await create()).status).toBe(409)
      expect(store.listInvoices()).toHaveLength(0)
    } finally {
      store.close()
    }
  })
  it('keeps owner choices private, reversible and bound to current monthly work', async () => {
    let wall = Date.parse('2026-12-16T16:00:00Z')
    const now = () => wall
    const store = new WebStore(':memory:', { hostName: 'test', now })
    const router = new Router()
    const projectId = 'seeyousunday'
    try {
      store.upsertProjectSettings(projectId, {
        billingEnabled: true,
        billingClient: 'Cameron',
        billingBaseRateCents: 12500,
        billingRetainerCents: 300000,
        billingRetainerHours: 24,
        billingRoundMin: 15,
      })
      const reviewer = vi.fn(async (inputs: readonly string[][]) => ({
        items: inputs.map((lines, index) =>
          lines.some((s) => s.includes('Owner-confirmed'))
            ? { index, kind: 'outcome', title: 'Consulting', description: 'Reviewed the project.' }
            : { index, kind: 'uncertain' },
        ),
      }))
      registerTimeApi(router, {
        store,
        registry: makeRegistry(),
        users: makeUsers,
        hostName: 'test',
        draftWork: reviewer,
        now,
      })
      const post = (path: string, body: Record<string, unknown>) =>
        invoke(router, 'POST', base + path, { body, user: OWNER })
      const period = { range_start: '2026-12-12', range_end: '2027-01-11', monthly: true }
      const preview = async () =>
        (await post('/invoices/preview', period)).body as {
          revision: string
          workReview: { flaggedMinutes: number; reconciled: unknown[] }
          invoice: { retainer_summary: { used_minutes: number } }
        }
      for (const route of ['/clean-note', '/reconcile']) {
        expect((await invoke(router, 'POST', base + route, { user: NATE, body: {} })).status).toBe(
          403,
        )
      }
      expect((await post('/clean-note', { note: '  ' })).status).toBe(422)

      await post('/agreement', { first: period.range_start, dueDays: 14 })
      const rows = [13, 14].map((d) =>
        store.createTimeEntry({
          projectId,
          userEmail: OWNER.email!,
          startedAt: new Date(Date.UTC(2026, 11, d, 13)).toISOString(),
          endedAt: new Date(Date.UTC(2026, 11, d, 13, 30)).toISOString(),
          rawMinutes: 30,
          billableMinutes: 30,
          source: 'manual',
        }),
      )
      const run = () => post('/suggest-work', { from: period.range_start, to: period.range_end })
      await run()
      const original = await preview()
      expect(original.workReview.flaggedMinutes).toBe(60)
      const resolve = (revision: string, entries: unknown[]) =>
        post('/reconcile', { ...period, revision, entries })
      const include = {
        action: 'include',
        minutes: 15,
        id: rows[0].id,
        reason: 'Research and private consulting',
      }
      const omit = { action: 'omit', id: rows[1].id }
      const before = store.listTimeEntries()
      for (const invalid of [
        { ...include, minutes: 16 },
        { ...include, minutes: 45 },
        { ...include, id: 'other' },
        omit,
      ]) {
        expect((await resolve(original.revision, [omit, invalid])).status).toBe(422)
      }
      expect((await preview()).workReview.flaggedMinutes).toBe(60)
      expect((await resolve(original.revision, [omit, include])).body).toEqual({ updated: 2 })
      expect((await resolve(original.revision, [include])).status).toBe(409)
      await run()
      const after = await preview()
      expect(after.workReview).toMatchObject({
        reviewedMinutes: 15,
        flaggedMinutes: 0,
        pendingMinutes: 0,
      })
      expect(after.invoice.retainer_summary.used_minutes).toBe(15)
      expect(JSON.stringify(after.invoice)).not.toContain('private consulting')
      expect(after.workReview.reconciled).toHaveLength(2)
      expect(
        (
          await resolve(
            after.revision,
            rows.map(({ id }) => ({ id, action: 'reopen' })),
          )
        ).body,
      ).toEqual({ updated: 2 })
      expect((await preview()).workReview.flaggedMinutes).toBe(60)
      expect(store.listTimeEntries()).toEqual(before)
      await resolve((await preview()).revision, [omit, include])
      await run()
      const activity = async (offset: number) =>
        (await invoke(router, 'GET', base + '?cycle=' + offset, { user: OWNER })).body
      expect(await activity(0)).toMatchObject({
        totals: { billable_minutes: 15 },
        retainer_burn: { used_minutes: 15 },
      })
      wall = Date.parse('2027-01-12T16:00:00Z')
      const invoice = await post('/invoices', { ...period, revision: (await preview()).revision })
      expect(invoice.body).toMatchObject({ invoice: { total_minutes: 15 } })
      expect(await activity(-1)).toMatchObject({
        totals: { billable_minutes: 15, invoiced_minutes: 15 },
        retainer_burn: { used_minutes: 15 },
      })
    } finally {
      store.close()
    }
  })

  it('can include early project work once without moving the retainer, billing early expenses or hiding real conflicts', async () => {
    let wall = Date.parse('2026-12-13T16:00:00Z')
    const store = new WebStore(':memory:', { hostName: 'test', now: () => wall })
    const router = new Router()
    const projectId = 'seeyousunday'
    try {
      store.upsertProjectSettings(projectId, {
        billingEnabled: true,
        billingClient: 'Cameron',
        billingRetainerCents: 300000,
        billingBaseRateCents: 12500,
        billingRetainerHours: 24,
        billingRecurringExpenses: [
          { id: 'tools', description: 'Tools', amountCents: 40000, active: true },
        ],
      })
      registerTimeApi(router, {
        store,
        registry: makeRegistry(),
        users: makeUsers,
        hostName: 'test',
        draftWork,
        now: () => wall,
      })
      const post = (path: string, body: Record<string, unknown>) =>
        invoke(router, 'POST', base + path, { body, user: OWNER })
      const period = { range_start: '2026-12-12', range_end: '2027-01-11', monthly: true }
      const setup = {
        first: period.range_start,
        openingPaid: 300000,
        expenseLimit: 40000,
        dueDays: 14,
      }
      const preview = async () => (await post('/invoices/preview', period)).body
      const activity = async (n: number) =>
        (await invoke(router, 'GET', base + '?cycle=' + n, { user: OWNER })).body
      await post('/agreement', setup)
      await post('/expenses', {
        incurred_on: '2026-12-11',
        description: 'Prior cost',
        amount_cents: 3000,
      })
      for (const [startedAt, minutes] of [
        ['2026-12-01T04:59:00.000Z', 15],
        ['2026-12-07T17:36:00.000Z', 15],
        ['2026-12-11T14:00:00.000Z', 375],
        ['2026-12-12T01:07:50.000Z', 15],
        ['2026-12-12T05:00:00.000Z', 870],
        ['2026-12-13T12:00:00.000Z', 15],
      ] as const) {
        const commit = startedAt.includes('01:07:50')
        const userEmail = OWNER.email!
        store.createTimeEntry({
          projectId,
          userEmail,
          startedAt,
          endedAt: new Date(Date.parse(startedAt) + minutes * 60000).toISOString(),
          rawMinutes: minutes,
          billableMinutes: minutes,
          source: commit ? 'auto' : 'manual',
        })
        if (commit)
          store.recordTimeActivity({
            projectId,
            userEmail,
            kind: 'git_commit',
            at: Date.parse(startedAt),
            ref: 'setup',
            metaJson: JSON.stringify({ subject: 'Manage SeeYouSunday Test in Aico' }),
          })
      }
      const saved = store.listTimeEntries({ projectId })
      const initial = await preview()
      expect(initial).toMatchObject({ ok: true, invoice: { total_minutes: 885 } })
      expect((await post('/agreement', { ...setup, includeEarlierWork: true })).status).toBe(200)
      expect((await preview()).workReview).toMatchObject({ pendingMinutes: 1290 })
      const suggest = () =>
        post('/suggest-work', { from: period.range_start, to: period.range_end })
      expect((await suggest()).body).toEqual({ updated: 5 })
      expect((await suggest()).body).toEqual({ updated: 0 })
      const current = await preview()
      expect(current.workReview).toMatchObject({ pendingMinutes: 0, reviewedMinutes: 1290 })
      expect(current).toMatchObject({
        ok: true,
        blockingCount: 0,
        invoice: {
          total_minutes: 1290,
          retainer_summary: { remaining_minutes: 150 },
          expenses_cents: 40000,
          total_cents: 340000,
          presentation: {
            cycle: {
              from: '2026-12-12',
              next: '2027-01-12',
              workStart: '2026-12-07',
            },
          },
        },
      })
      expect(current.invoice).toMatchObject({ range_start: '2026-12-07T05:00:00.000Z' })
      expect(JSON.stringify(current.invoice)).not.toMatch(/openingPaid|earlierWork/)
      expect(await activity(0)).toMatchObject({
        cycle: { openingPaid: 300000 },
        totals: { billable_minutes: 1290 },
        expenses: [],
      })
      expect(await activity(-1)).toMatchObject({
        totals: { billable_minutes: 15 },
        cycle: { to: '2026-12-11' },
        expenses: [{ incurred_on: '2026-12-11', amount_cents: 3000 }],
      })
      expect(store.listTimeEntries({ projectId })).toEqual(saved)
      wall = Date.parse('2027-01-12T05:01:00Z')
      expect((await post('/invoices', { ...period, revision: initial.revision })).status).toBe(409)
      expect(
        (await post('/invoices', { ...period, revision: current.revision })).body,
      ).toMatchObject({ invoice: { total_minutes: 1290 } })
      expect((await post('/agreement', { ...setup, includeEarlierWork: false })).status).toBe(409)
      expect(
        (
          await post('/entries', {
            source: 'manual',
            source_ref: 'manual:early-work',
            use_note_for_review: true,
            started_at: '2026-12-03T17:00:00Z',
            raw_minutes: 15,
          })
        ).status,
      ).toBe(409)
      expect(store.listTimeEntries({ projectId, status: 'invoiced' })).toHaveLength(5)
      const next = await post('/invoices/preview', {
        monthly: true,
        range_start: '2027-01-12',
        range_end: '2027-02-11',
      })
      expect(next.body).toMatchObject({
        invoice: {
          total_minutes: 0,
          presentation: { cycle: { from: '2027-01-12', workStart: '2027-01-12' } },
        },
      })
    } finally {
      store.close()
    }
  })

  it('does not pay for a review on each open-clock refresh, even when time advances during materialization', async () => {
    let wall = Date.parse('2026-12-13T16:00:00Z')
    const now = () => wall++
    const store = new WebStore(':memory:', { hostName: 'test', now })
    const router = new Router()
    const projectId = 'seeyousunday'
    const reviewer = vi.fn(draftWork)
    const run = () =>
      invoke(router, 'POST', base + '/suggest-work', {
        body: { from: '2026-12-12', to: '2027-01-11' },
        user: OWNER,
      })
    try {
      store.upsertProjectSettings(projectId, {
        billingEnabled: true,
        billingClient: 'Cameron',
        billingBaseRateCents: 12500,
        billingRetainerCents: 300000,
        billingRetainerHours: 24,
        billingIdleMin: 5,
        billingRoundMin: 15,
      })
      registerTimeApi(router, {
        store,
        registry: makeRegistry(),
        users: makeUsers,
        hostName: 'test',
        draftWork: reviewer,
        now,
      })
      await invoke(router, 'POST', base + '/agreement', {
        body: { first: '2026-12-12', dueDays: 14 },
        user: OWNER,
      })
      store.recordTimeActivity({
        projectId,
        userEmail: OWNER.email!,
        kind: 'ws_input',
        at: wall,
        sessionId: 'review',
        metaJson: JSON.stringify({ workNotes: ['Checked the directory.'] }),
      })
      wall += 60000
      expect((await run()).body).toEqual({ updated: 0 })
      expect(store.listTimeEntries({ projectId })[0].billable_minutes).toBe(15)
      wall += 60000
      await run()
      expect(reviewer).not.toHaveBeenCalled()
      wall += 300000
      expect((await run()).body).toEqual({ updated: 1 })
      await run()
      expect(reviewer).toHaveBeenCalledTimes(1)
    } finally {
      store.close()
    }
  })

  const mailReviewer = async () => ({
    model: 'reviewer',
    result: {
      subject: '',
      message: '',
      planning: 'scope' as const,
      basis: 'One design pass and mobile testing.',
      commitment: false,
      reply: 'Scope includes the pilot.',
      conflict: false,
      warnings: [],
      lowHours: 10,
      highHours: 20,
      futurePeriods: 2,
    },
  })
  it('keeps refresh approval separate from receipt, suppresses duplicate requests and carries hours to the next statement', async () => {
    let wall = Date.parse('2026-12-17T16:00:00Z')
    const now = () => wall
    const store = new WebStore(':memory:', { hostName: 'test', now })
    const router = new Router()
    const project = 'seeyousunday'
    const asks = {
      create: vi.fn(async (_input: { question: string; open: string | null }) => 'reminder'),
      close: vi.fn(async () => {}),
    }
    const send = vi.fn(async (_to: string, _content: { message: string }) => {})
    let tick!: (project: string, owner: string) => Promise<void>
    const post = (path: string, body: Record<string, unknown>, user = OWNER) =>
      invoke(router, 'POST', base + path, { body, user })
    const get = (path: string, user = OWNER) => invoke(router, 'GET', base + path, { user })
    const dates = { range_start: '2026-12-12', range_end: '2027-01-11', monthly: true }
    const preview = async () => (await post('/invoices/preview', dates)).body
    let previousVersion: unknown
    const submit = async (status: 'sent' | 'unconfirmed' = 'sent') => {
      const view = await preview()
      const args = { ...dates, revision: view.revision }
      const draft = (await post('/mail-draft', { ...args, kind: 'request', action: 'open' })).body
      expect(draft.message).toContain('$3,000.00')
      expect(draft.message).toContain('24h')
      const body = { ...args, approveSend: true, draftVersion: draft.version }
      if (previousVersion)
        expect((await post('/requests', { ...body, draftVersion: previousVersion })).status).toBe(
          409,
        )
      previousVersion = draft.version
      expect((await post('/requests', body)).body).toMatchObject({ status })
      expect((await post('/requests', body)).status).toBe(409)
      return send.mock.calls.at(-1)![1].message.split('id=')[1].split('\n')[0]
    }
    try {
      store.upsertProjectSettings(project, {
        billingEnabled: true,
        billingClient: 'Client',
        billingBaseRateCents: 12500,
        billingRetainerCents: 300000,
        billingRetainerHours: 24,
        billingRoundMin: 15,
        billingIdleMin: 5,
      })
      registerTimeApi(router, {
        store,
        registry: makeRegistry(),
        users: makeUsers,
        hostName: 'test',
        now,
        asks,
        publicHost: 'billing.example.com',
        draftWork,
        mailReviewer,
        mail: { sender: () => OWNER.email, send },
        schedule: (fn) => {
          tick = fn
        },
      })
      const terms = {
        first: dates.range_start,
        includeEarlierWork: true,
        firstWorkDay: '2026-12-07',
        dueDays: 14,
        openingPaid: 300000,
        mode: 'replenishing',
      }
      expect((await post('/agreement', terms)).body).toMatchObject({
        mode: 'replenishing',
        openingMinutes: 1440,
      })
      expect(
        (
          await post('/delivery', {
            to: 'client@example.org',
            approver: NATE.email,
            enabled: true,
            overage: { enabled: true, remainingMinutes: 240 },
          })
        ).status,
      ).toBe(200)
      for (const day of ['2026-12-06', '2026-12-09'])
        expect(
          (await post('/expenses', { incurred_on: day, amount_cents: 1500, description: 'Tools' }))
            .status,
        ).toBe(200)
      expect((await get('?cycle=0')).body.expenses).toHaveLength(1)
      const empty = await preview()
      expect(empty.invoice).toMatchObject({
        expenses_cents: 1500,
        presentation: { cycle: { workStart: '2026-12-07' } },
        retainer_summary: { remaining_minutes: 1440 },
      })
      expect(
        (
          await post('/mail-draft', {
            ...dates,
            revision: empty.revision,
            kind: 'request',
            action: 'open',
          })
        ).body,
      ).toMatchObject({ reviewed: true })
      await post('/entries', {
        source: 'manual',
        started_at: '2026-12-13T15:00:00Z',
        raw_minutes: 60,
      })
      await tick(project, OWNER.email!)
      expect(asks.create).not.toHaveBeenCalled()
      // A manual refresh is available even with 23 hours left.
      send.mockRejectedValueOnce(new Error('Delivery unknown'))
      const first = await submit('unconfirmed')
      const delivery = {
        ...dates,
        revision: (await preview()).revision,
        id: first,
        confirmed: true,
      }
      expect((await post('/refresh-delivery', delivery, NATE)).status).toBe(403)
      expect((await post('/refresh-delivery', { ...delivery, confirmed: false })).status).toBe(422)
      expect((await post('/refresh-delivery', { ...delivery, revision: 'stale' })).status).toBe(409)
      expect((await post('/refresh-delivery', delivery)).body).toMatchObject({
        id: first,
        status: 'requested',
        remainingMinutes: 1380,
      })
      expect((await post('/refresh-delivery', delivery)).status).toBe(409)
      expect(send).toHaveBeenCalledTimes(1)
      expect((await preview()).invoice).toMatchObject({
        presentation: { update: { since: '2026-12-17', minutes: 0, work: [] } },
      })
      expect(asks.create).toHaveBeenCalledWith(
        expect.objectContaining({ open: expect.stringContaining('#billing-refresh') }),
      )
      expect((await post('/requests/' + first, { cents: 12500 }, NATE)).status).toBe(422)
      expect((await post('/requests/' + first, { cents: 0 }, NATE)).status).toBe(200)
      expect((await post('/refresh-receipt', { id: first, received: true })).status).toBe(409)
      wall += 1000
      const id = await submit()
      const url = '/requests/' + id
      expect((await get(url, OWNER)).status).toBe(403)
      expect((await get(url, NATE)).body).not.toHaveProperty('coverage')
      expect((await get(url, NATE)).body).toMatchObject({
        requestedCents: 300000,
        refresh: { cents: 300000, minutes: 1440 },
      })
      expect((await get('/requests/' + first, NATE)).status).toBe(409)
      expect((await post(url, { cents: 300000 }, NATE)).status).toBe(200)
      expect((await post(url, { cents: 0 }, NATE)).status).toBe(409)
      expect((await preview()).invoice).toMatchObject({
        retainer_summary: { remaining_minutes: 1380 },
      })
      const receipt = { id, received: true, paidAtLocal: '2026-12-17T09:00' }
      expect((await post('/refresh-receipt', receipt, NATE)).status).toBe(403)
      expect((await post('/refresh-receipt', { id })).status).toBe(422)
      expect(
        (await post('/refresh-receipt', { ...receipt, paidAtLocal: '2026-02-30T09:00' })).status,
      ).toBe(422)
      expect(
        (await post('/refresh-receipt', { ...receipt, paidAtLocal: '2026-12-17T12:00' })).status,
      ).toBe(422)
      expect((await post('/refresh-receipt', receipt)).body).toMatchObject({
        status: 'received',
        paidAt: Date.parse('2026-12-17T14:00:00Z'),
      })
      expect(
        (await post('/refresh-receipt', { ...receipt, paidAtLocal: '2026-12-17T09:01' })).status,
      ).toBe(409)
      const paidAt = Date.parse('2026-12-17T14:00:00Z')
      wall += 60000
      expect((await post('/refresh-receipt', receipt)).body.paidAt).toBe(paidAt)
      expect((await preview()).invoice).toMatchObject({
        retainer_summary: { remaining_minutes: 2820, prepaid: { paid_cents: 600000 } },
        presentation: {
          cycle: {
            payments: [
              { opening: true, minutes: 1440, cents: 300000 },
              { date: '2026-12-17', minutes: 1440, cents: 300000 },
            ],
          },
        },
      })
      expect((await post('/agreement', { ...terms, mode: 'monthly' })).status).toBe(409)
      expect(send).toHaveBeenCalledTimes(2)
      wall = Date.parse('2027-01-13T15:00:00Z')
      await post('/entries', {
        source: 'manual',
        started_at: '2027-01-12T19:00:00Z',
        raw_minutes: 1320,
      })
      await post('/entries', {
        source: 'manual',
        started_at: '2027-01-13T18:00:00Z',
        raw_minutes: 1320,
      })
      await tick(project, OWNER.email!)
      await tick(project, OWNER.email!)
      expect(
        asks.create.mock.calls.filter(([a]) => a.question.includes('retainer refresh for')),
      ).toHaveLength(1)
      expect(send).toHaveBeenCalledTimes(2)
      // An outstanding refresh isn't an overage limit and doesn't expire on the 12th.
      dates.range_start = '2027-01-12'
      dates.range_end = '2027-02-11'
      const pending = await submit()
      wall = Date.parse('2027-02-12T16:00:00Z')
      await tick(project, OWNER.email!)
      expect(
        asks.create.mock.calls.filter(([a]) => a.question.includes('retainer refresh for')),
      ).toHaveLength(1)
      expect((await post('/requests/' + pending, { cents: 300000 }, NATE)).status).toBe(200)
      const later = { range_start: '2027-02-12', range_end: '2027-03-11', monthly: true }
      expect((await post('/invoices/preview', later)).body.invoice).toMatchObject({
        retainer_summary: { remaining_minutes: 180 },
      })
      expect((await post('/refresh-receipt', { id: pending, received: true })).status).toBe(200)
      expect((await post('/invoices/preview', later)).body.invoice).toMatchObject({
        retainer_summary: { remaining_minutes: 1620 },
      })
      Object.assign(dates, later)
      wall += 60000
      const early = await submit()
      expect((await post('/requests/' + early, { cents: 0 }, NATE)).status).toBe(200)
      wall = Date.parse('2027-02-15T16:00:00Z')
      await post('/entries', {
        source: 'manual',
        started_at: '2027-02-13T16:00:00Z',
        raw_minutes: 1380,
      })
      await tick(project, OWNER.email!)
      await tick(project, OWNER.email!)
      expect(
        asks.create.mock.calls.filter(([a]) => a.question.includes('retainer refresh for')),
      ).toHaveLength(2)
      expect(send).toHaveBeenCalledTimes(4)
    } finally {
      store.close()
    }
  })
  it('prepares a single private request at the configured balance and sends only an approved draft', async () => {
    let wall = Date.parse('2026-12-17T16:00:00Z')
    const now = () => wall
    const store = new WebStore(':memory:', { hostName: 'test', now })
    const router = new Router()
    let tick!: (project: string, owner: string) => Promise<void>
    const project = 'seeyousunday'
    const run = () => tick(project, OWNER.email!)
    const asks = { create: vi.fn(async () => 'draft-notice'), close: vi.fn(async () => {}) }
    const send = vi.fn(
      async (_to: string, _content: { pdf: Buffer; subject: string; message: string }) => {},
    )
    const post = (path: string, body: Record<string, unknown>, user = OWNER) =>
      invoke(router, 'POST', base + path, { body, user })
    const dates = { range_start: '2026-12-12', range_end: '2027-01-11', monthly: true }
    const preview = async () => (await post('/invoices/preview', dates)).body
    const mail = {
      to: 'first@example.com, SECOND@example.org\nfirst@example.com',
      enabled: false,
      overage: { enabled: true, requestMinutes: 240, remainingMinutes: 120 },
    }
    try {
      store.upsertProjectSettings(project, {
        billingEnabled: true,
        billingClient: 'Cameron',
        billingRetainerCents: 300000,
        billingBaseRateCents: 12500,
        billingRoundMin: 15,
        billingIdleMin: 5,
      })
      registerTimeApi(router, {
        store,
        registry: makeRegistry(),
        users: makeUsers,
        hostName: 'test',
        asks,
        publicHost: 'billing.example.com',
        draftWork,
        mailReviewer,
        now,
        mail: { sender: () => OWNER.email, send },
        schedule: (fn) => {
          tick = fn
        },
      })
      expect((await post('/agreement', { first: dates.range_start, dueDays: 14 })).status).toBe(200)
      expect((await post('/delivery', mail, NATE)).status).toBe(403)
      expect((await post('/delivery', { ...mail, to: 'bad' })).status).toBe(422)
      expect((await post('/delivery', { ...mail, to: '' })).status).toBe(422)
      expect(
        (await post('/delivery', { ...mail, overage: { enabled: true, remainingMinutes: 1440 } }))
          .status,
      ).toBe(422)
      expect((await post('/delivery', mail)).body).toMatchObject({
        recipient: 'first@example.com, second@example.org',
        enabled: false,
        overage: mail.overage,
      })
      const work = async (day: string, raw_minutes: number) => {
        expect(
          (
            await post('/entries', {
              source: 'manual',
              started_at: day + 'T06:00:00Z',
              raw_minutes,
            })
          ).status,
        ).toBeLessThan(300)
      }
      await work('2026-12-12', 720)
      await work('2026-12-13', 585)
      await run()
      expect(send).not.toHaveBeenCalled()
      const test = {
        ...dates,
        revision: (await preview()).revision,
        kind: 'request',
        to: 'stranger@example.org',
      }
      expect((await post('/document', test)).status).toBe(422)
      expect((await post('/document', { ...test, requestMinutes: 180, test: true })).status).toBe(
        200,
      )
      expect(send.mock.calls[0][0]).toBe(OWNER.email)
      expect(send.mock.calls[0][1].message).toContain('$375.00')
      const early = (await post('/mail-draft', { ...test, action: 'open' })).body
      expect(early.message).toContain('21h 45m')
      expect(
        (
          await post('/mail-draft', {
            ...test,
            action: 'test',
            draft: { ...early, message: 'My edited test copy', note: 'private discussion' },
          })
        ).status,
      ).toBe(200)
      expect(send.mock.calls[1][0]).toBe(OWNER.email)
      expect(send.mock.calls[1][1].message).toBe('My edited test copy')
      expect(send.mock.calls[1][1].subject).toContain('[TEST]')
      send.mockClear()
      await post('/mail-draft', {
        ...test,
        action: 'save',
        draft: {
          ...early,
          version: (await post('/mail-draft', { ...test, action: 'open' })).body.version,
        },
      })
      await work('2026-12-14', 15)
      await post('/delivery', { ...mail, overage: { ...mail.overage, startFrom: '2027-01-12' } })
      await run()
      expect(send).not.toHaveBeenCalled()
      await post('/delivery', mail)
      await Promise.all([run(), run()])
      await run()
      expect(send).not.toHaveBeenCalled()
      expect(asks.create).toHaveBeenCalledTimes(1)
      expect(asks.create).toHaveBeenCalledWith(
        expect.objectContaining({
          open: 'https://billing.example.com/projects?id=seeyousunday&tab=time&billingFrom=2026-12-12#billing-request',
        }),
      )
      const rev = (await preview()).revision
      const input = { ...dates, kind: 'request', revision: rev }
      expect((await post('/mail-draft', { ...input, action: 'open' }, NATE)).status).toBe(403)
      const draft = (await post('/mail-draft', { ...input, action: 'open' })).body
      expect(draft).toMatchObject({ reviewed: true, link: false })
      const discussion = (
        await post('/mail-draft', {
          ...input,
          action: 'discuss',
          question: 'What if we take two months?',
          estimate: true,
          draft: { ...draft, note: 'Internal scope' },
        })
      ).body
      expect(discussion.reviewed).toBe(false)
      expect(JSON.stringify(discussion.conversation)).toContain('8h to 18h extra')
      expect(JSON.stringify(discussion.conversation)).toContain('0h extra')
      expect(JSON.stringify(discussion.conversation)).toContain('$6,000.00')
      expect(
        (await post('/requests', { ...input, approveSend: true, draftVersion: discussion.version }))
          .status,
      ).toBe(409)
      const updated = (await post('/mail-draft', { ...input, action: 'review', draft: discussion }))
        .body
      expect(updated.reviewed).toBe(true)
      expect(
        (await post('/requests', { ...input, approveSend: true, draftVersion: draft.version }))
          .status,
      ).toBe(409)
      expect((await post('/requests', { ...input, draftVersion: updated.version })).status).toBe(
        409,
      )
      expect(
        (await post('/requests', { ...input, approveSend: true, draftVersion: updated.version }))
          .status,
      ).toBe(200)
      expect(asks.close).toHaveBeenCalledWith('draft-notice', 'done')
      expect(send).toHaveBeenCalledTimes(1)
      const [to, content] = send.mock.calls[0]
      expect(content.message).not.toMatch(/Internal scope|8h to 18h/)

      expect(to).toBe('first@example.com, second@example.org')
      expect(content.message).toContain('22h of the 24h')
      expect(content.message).toContain('How many extra hours')
      expect(content.message).toContain('Jan 11, 2027')
      expect(content.pdf.subarray(0, 5).toString()).toBe('%PDF-')
      expect(store.listInvoices(project)).toHaveLength(0)
      expect(store.listOwnerBilling('spending')).toHaveLength(0)
      expect(store.listOwnerBilling('sent')).toHaveLength(1)
      const proof = {
        from: dates.range_start,
        scope: 'monthly',
        extraCents: 100000,
        note: 'evidence stays private',
        attachment: { name: 'evidence.eml', base64: 'Zm9v' },
      }
      expect((await post('/spending', proof, NATE)).status).toBe(403)
      const saved = (await post('/spending', proof)).body
      expect(saved).toMatchObject({ extraMinutes: 480, extraCents: 100000 })
      const attachment = saved.attachment as { id: string }
      expect(
        (await invoke(router, 'GET', base + '/spending/' + attachment.id, { user: NATE })).status,
      ).toBe(403)
      expect(JSON.stringify(await preview())).not.toMatch(/evidence stays private|evidence.eml/)
      wall = Date.parse('2027-01-17T16:00:00Z')
      await work('2027-01-12', 720)
      await work('2027-01-13', 600)
      await run()
      expect(send).toHaveBeenCalledTimes(1)
      await post('/spending', { from: '2027-01-12', extraCents: 0, scope: 'monthly' })
      send.mockRejectedValueOnce(new Error('interrupted'))
      await run()
      await run()
      expect(send).toHaveBeenCalledTimes(1)
      const next = { range_start: '2027-01-12', range_end: '2027-02-11', monthly: true }
      const revision = (await post('/invoices/preview', next)).body.revision
      const nextDraft = (
        await post('/mail-draft', { ...next, revision, kind: 'request', action: 'open' })
      ).body
      const approved = { ...next, revision, draftVersion: nextDraft.version, approveSend: true }
      expect((await post('/requests', approved)).body).toMatchObject({ status: 'unconfirmed' })
      expect((await post('/requests', approved)).status).toBe(409)
      expect(send).toHaveBeenCalledTimes(2)
      expect(store.ownerBilling('sent:seeyousunday:request:2027-01-12')).toContain('unconfirmed')
    } finally {
      store.close()
    }
  })

  it('accepts only the designated project contact, latest request and explicit confirmation, keeping the proof private', async () => {
    let wall = Date.parse('2026-12-17T16:00:00Z')
    const now = () => wall
    const store = new WebStore(':memory:', { hostName: 'test', now })
    const router = new Router()
    const project = 'seeyousunday'
    const send = vi.fn(async (_to: string, _content: { message: string }) => {})
    const post = (path: string, body: Record<string, unknown>, user = OWNER) =>
      invoke(router, 'POST', base + path, { body, user })
    const read = (path: string, user = NATE) => invoke(router, 'GET', base + path, { user })
    const dates = { range_start: '2026-12-12', range_end: '2027-01-11', monthly: true }
    const preview = async () => (await post('/invoices/preview', dates)).body
    try {
      store.upsertProjectSettings(project, {
        billingEnabled: true,
        billingClient: 'Cameron',
        billingRetainerCents: 300000,
        billingBaseRateCents: 12500,
      })
      registerTimeApi(router, {
        store,
        registry: makeRegistry(),
        users: makeUsers,
        hostName: 'test',
        draftWork,
        now,
        mailReviewer,
        publicHost: 'billing.example.com',
        mail: { sender: () => OWNER.email, send },
      })
      await post('/agreement', { first: dates.range_start, dueDays: 14 })
      await post('/entries', {
        source: 'manual',
        started_at: '2026-12-13T15:00:00Z',
        raw_minutes: 60,
      })
      const targets = { to: 'first@example.com, bills@example.com', enabled: true }
      expect((await post('/delivery', { ...targets, approver: 'bills@example.com' })).status).toBe(
        422,
      )
      expect((await post('/delivery', { ...targets, approver: NATE.email })).body).toMatchObject({
        approver: NATE.email,
      })
      const notChecked = await preview()
      expect(
        (await post('/requests', { ...dates, revision: notChecked.revision, cents: 100_000 }))
          .status,
      ).toBe(409)
      expect(send).not.toHaveBeenCalled()
      await post('/suggest-work', { from: dates.range_start, to: dates.range_end })
      const view = await preview()
      const open = { ...dates, revision: view.revision, kind: 'request', action: 'open' }
      const draft = (await post('/mail-draft', open)).body
      const proposal = {
        ...dates,
        revision: view.revision,
        draftVersion: draft.version,
        approveSend: true,
      }
      expect((await post('/requests', proposal, NATE)).status).toBe(403)
      expect((await post('/requests', proposal)).body).toMatchObject({ status: 'sent' })
      expect((await post('/requests', proposal)).status).toBe(409)
      expect(send).toHaveBeenCalledTimes(1)
      expect(send.mock.calls[0][0]).toBe(targets.to)
      const email = send.mock.calls[0][1].message
      expect(email).toContain('choose a limit in hours or dollars')
      expect(email).toContain('https://billing.example.com/approve-hours?project=seeyousunday&id=')
      const id = email.split('id=')[1].split('\n')[0]
      const url = '/requests/' + id
      expect((await read(url, OWNER)).status).toBe(403)
      expect((await read(url, { ...NATE, email: 'first@example.com' })).status).toBe(403)
      expect((await read(url)).body).toMatchObject({ requestedCents: 0, openChoice: true })
      expect(store.listOwnerBilling('spending')).toHaveLength(0)
      expect((await post('/requests/test-100000', { cents: 50000 })).body).toMatchObject({
        test: true,
        decision: { cents: 50000 },
      })
      expect(store.listOwnerBilling('spending')).toHaveLength(0)
      const review = (
        await post('/mail-draft', {
          ...open,
          action: 'review',
          draft: { ...draft, requestMinutes: 360 },
        })
      ).body
      expect(
        (await post('/requests', { ...proposal, draftVersion: review.version, replace: id }))
          .status,
      ).toBe(200)
      expect((await post(url, { cents: 100000 }, NATE)).status).toBe(403)
      const active = '/requests/' + send.mock.calls[1][1].message.split('id=')[1].split('\n')[0]
      store.upsertProjectSettings(project, { billingRetainerHours: 40 })
      expect((await post(active, { cents: 50000 }, NATE)).status).toBe(409)
      store.upsertProjectSettings(project, { billingRetainerHours: 24 })
      expect((await post(active, { cents: 1.25 }, NATE)).status).toBe(422)
      expect((await post(active, { cents: 100000 }, NATE)).body).toMatchObject({
        decision: { cents: 100000 },
      })
      expect((await post(active, { cents: 100000 }, NATE)).status).toBe(200)
      expect((await post(active, { cents: 300000 }, NATE)).status).toBe(409)
      expect((await read('?cycle=0', OWNER)).body).toMatchObject({
        cycle: { approval: { scope: 'period', extraCents: 100000, extraMinutes: 480 } },
      })
      const revised = (await preview()).revision
      const repeat = (await post('/mail-draft', { ...open, revision: revised })).body
      expect(repeat.message).toContain('$1,000.00')
      const latest = active.slice('/requests/'.length)
      expect(
        (
          await post('/requests', {
            ...proposal,
            revision: revised,
            replace: latest,
            draftVersion: repeat.version,
          })
        ).status,
      ).toBe(200)
      const increase = '/requests/' + send.mock.calls[2][1].message.split('id=')[1].split('\n')[0]
      expect((await read(increase)).body).toMatchObject({ approvedCents: 100000 })
      expect((await post(increase, { cents: 50000 }, NATE)).status).toBe(422)
      expect((await post(increase, { cents: 0 }, NATE)).body).toMatchObject({
        decision: { cents: 0 },
      })
      expect((await read('?cycle=0', OWNER)).body).toMatchObject({
        cycle: { approval: { extraCents: 100000 } },
      })
      expect(JSON.stringify((await preview()).invoice)).not.toContain(NATE.email)
      expect(store.listInvoices(project)).toHaveLength(0)
      wall = Date.parse('2027-01-12T05:01:00Z')
      expect((await post(active, { cents: 100000 }, NATE)).status).toBe(403)
      expect((await read('?cycle=0', OWNER)).body).toMatchObject({
        cycle: { approval: { extraMinutes: 0 } },
      })
    } finally {
      store.close()
    }
  })

  it('keeps saved hours, charges one cycle, previews to self and emails only an explicitly issued invoice once', async () => {
    let wall = Date.parse('2026-12-13T16:00:00Z')
    const now = () => wall
    const store = new WebStore(':memory:', { hostName: 'test', now })
    const router = new Router()
    let tick!: (project: string, owner: string) => Promise<void>
    const reminder = vi.fn()
    const send = vi.fn(async (_to: string, _content: { pdf: Buffer; subject: string }) => {})
    try {
      store.upsertProjectSettings('seeyousunday', {
        billingEnabled: true,
        billingClient: 'Cameron',
        billingRetainerCents: 300000,
        billingBaseRateCents: 12500,
        billingRoundMin: 15,
        billingIdleMin: 5,
        billingRecurringExpenses: [
          { id: 'tools', description: 'Tools', amountCents: 40000, active: true },
        ],
      })
      registerTimeApi(router, {
        store,
        registry: makeRegistry(),
        users: makeUsers,
        hostName: 'test',
        draftWork,
        mailReviewer,
        now,
        mail: { sender: () => OWNER.email, send },
        schedule: (fn) => {
          tick = fn
        },
        reminder,
      })
      const post = (path: string, body: Record<string, unknown>, user = OWNER) =>
        invoke(router, 'POST', base + path, { body, user })
      const dates = { range_start: '2026-12-12', range_end: '2027-01-11', monthly: true }
      const setup = {
        first: dates.range_start,
        openingPaid: 300000,
        expenseLimit: 40000,
        dueDays: 14,
      }
      expect((await post('/agreement', setup, NATE)).status).toBe(403)
      expect((await post('/agreement', setup)).status).toBe(200)
      expect((await post('/delivery', { to: 'client@example.com' })).status).toBe(200)
      for (const [started_at, raw_minutes] of [
        ['2026-12-12T04:59:00Z', 30],
        ['2026-12-12T05:00:00Z', 720],
        ['2026-12-13T01:00:00Z', 720],
        ['2026-12-13T14:00:00Z', 15],
      ]) {
        expect(
          (
            await post('/entries', {
              source: 'manual',
              started_at,
              raw_minutes,
              note: 'Owner private project notes',
            })
          ).status,
        ).toBeLessThan(300)
      }
      const preview = async () => (await post('/invoices/preview', dates)).body
      const draft = await preview()
      expect(draft).toMatchObject({
        ok: true,
        invoice: {
          total_minutes: 1455,
          expenses_cents: 40000,
          retainer_cents: 300000,
          total_cents: 343125,
          presentation: {
            cycle: {
              from: dates.range_start,
              to: dates.range_end,
              next: '2027-01-12',
              due: '2027-01-26',
              workStart: dates.range_start,
            },
          },
        },
      })
      expect(
        JSON.stringify((draft.invoice as { presentation: unknown }).presentation),
      ).not.toContain('Owner private')
      expect((await post('/invoices', { ...dates, revision: draft.revision })).status).toBe(409)
      expect(
        (
          await post('/document', {
            ...dates,
            revision: draft.revision,
            kind: 'progress',
            test: true,
            to: 'elsewhere@example.com',
          })
        ).status,
      ).toBe(200)
      expect(send.mock.calls[0][0]).toBe(OWNER.email)
      expect(send.mock.calls[0][1].pdf.subarray(0, 5).toString()).toBe('%PDF-')
      expect(store.listInvoices('seeyousunday')).toHaveLength(0)
      wall = Date.parse('2027-01-12T05:01:00Z')
      await tick('seeyousunday', OWNER.email!)
      await tick('seeyousunday', OWNER.email!)
      expect(reminder).toHaveBeenCalledTimes(1)
      expect(reminder.mock.calls[0][2]).toContain('ready for review')
      expect(send).toHaveBeenCalledTimes(1)
      expect((await post('/invoices', { ...dates, revision: draft.revision })).status).toBe(409)
      await post('/spending', { from: dates.range_start, extraMinutes: 15 })
      expect((await post('/invoices', { ...dates, revision: draft.revision })).status).toBe(409)
      const revision = (await preview()).revision
      const opened = (
        await post('/mail-draft', { ...dates, revision, action: 'open', kind: 'invoice' })
      ).body
      expect(
        (await post('/invoices', { ...dates, revision, approveSend: true, draftVersion: 'stale' }))
          .status,
      ).toBe(409)
      const result = await post('/invoices', {
        ...dates,
        revision,
        approveSend: true,
        draftVersion: opened.version,
      })
      expect(result.body).toMatchObject({ invoice: { total_minutes: 1455, total_cents: 343125 } })
      expect(send.mock.calls[1][0]).toBe('client@example.com')
      expect((await post('/invoices', { ...dates, revision })).status).toBe(409)
      expect(send).toHaveBeenCalledTimes(2)
      expect(store.listInvoices('seeyousunday')).toHaveLength(1)
    } finally {
      store.close()
    }
  })
})

it('keeps personal Gmail optional and isolates consent, sending and disconnect from billing and other people', async () => {
  const router = new Router()
  const headers = { host: 'site.example.com' }
  const mail = registerMail(router, headers.host, { AICO_DATA_DIR: makeTempDir('personal-mail-') })
  const start = '/api/mail/google/start'
  const me = '/api/mail/google/me'
  const callback = '/api/mail/google/callback'
  const other = { ...NATE, email: 'other@example.com' }
  const google = vi.fn()
  const scope = 'https://www.googleapis.com/auth/gmail.send'
  const client = {
    client_id: 'test.apps.googleusercontent.com',
    client_secret: 'client-fixture',
    redirect_uris: ['https://' + headers.host + callback],
  }
  async function begin(user: RequestUser) {
    const responseHeaders: Record<string, string> = {}
    const body = user === OWNER ? { web: client, sender: user.email, project: 'orchard' } : {}
    const result = await invoke(router, 'POST', start, { user, body, headers, responseHeaders })
    const params = new URL(String(result.body.url)).searchParams
    expect(params.get('login_hint')).toBe(user.email)
    expect(params.get('scope')).toBe('openid email ' + scope)
    expect(params.get('client_id')).toBe(client.client_id)
    expect(params.has('client_secret')).toBe(false)
    const cookie = responseHeaders['set-cookie'].split(';')[0]
    const url = callback + '?code=test&state=' + params.get('state')
    return async (caller = user) => {
      const { status } = await invoke(router, 'GET', url, {
        user: caller,
        headers: { ...headers, cookie },
        responseHeaders,
      })
      return status === 303 ? responseHeaders.location : status
    }
  }
  const authorize = (user: RequestUser) =>
    google
      .mockResolvedValueOnce(
        Response.json({ access_token: 'fixture', refresh_token: user.name, scope }),
      )
      .mockResolvedValueOnce(Response.json({ email_verified: true, email: user.email }))
  const status = async (user = NATE) => (await invoke(router, 'GET', me, { user })).body
  const send = (user = NATE, sender = user.email) =>
    invoke(router, 'POST', me + '/send', {
      user,
      body: { sender, to: 'recipient@example.com', subject: 'Hello', message: 'Hello there' },
    })
  vi.stubGlobal('fetch', google)
  try {
    expect(await status()).toEqual({ available: false, connected: false })
    expect((await invoke(router, 'POST', start, { headers, user: NATE })).status).toBe(409)
    authorize(OWNER)
    await (await begin(OWNER))()
    expect(await status()).toEqual({ available: true, connected: false })
    expect((await send()).status).toBe(409)
    expect(
      (await invoke(router, 'POST', start, { headers, user: NATE, body: { web: client } })).status,
    ).toBe(403)
    const wrong = await begin(NATE)
    authorize(OWNER)
    expect(await wrong()).toBe('/#gmail-account')
    expect((await send()).status).toBe(409)
    const nate = await begin(NATE)
    const owner = await begin(OWNER)
    expect(await nate(other)).toBe(400)
    expect(await nate(OWNER)).toBe(403)
    authorize(NATE)
    expect(await nate()).toBe('/#gmail-connected')
    expect(await nate()).toBe(400)
    authorize(OWNER)
    expect(await owner()).toContain('#mail-connected')
    expect(await status()).toEqual({ available: true, connected: true })
    expect(await status(other)).toEqual({ available: true, connected: false })
    expect((await send(other)).status).toBe(409)
    expect((await send(NATE, OWNER.email)).status).toBe(403)
    for (const [email, verified, statusCode] of [
      [OWNER.email, true, 409],
      [NATE.email, false, 502],
    ] as const) {
      google
        .mockResolvedValueOnce(Response.json({ access_token: 'personal', scope }))
        .mockResolvedValueOnce(Response.json({ email, email_verified: verified }))
      expect((await send()).status).toBe(statusCode)
      expect(google.mock.calls.at(-1)?.[0]).toContain('userinfo')
    }
    google
      .mockResolvedValueOnce(Response.json({ access_token: 'personal', scope }))
      .mockResolvedValueOnce(Response.json({ email: NATE.email, email_verified: true }))
      .mockResolvedValueOnce(Response.json({}))
    expect((await send()).status).toBe(200)
    expect(google.mock.calls.at(-3)?.[1].body.get('refresh_token')).toBe(NATE.name)
    const raw = JSON.parse(google.mock.calls.at(-1)?.[1].body).raw
    expect(Buffer.from(raw, 'base64url').toString()).toContain(
      'From: ' + NATE.email + '\r\nTo: recipient@example.com',
    )
    const pending = await begin(NATE)
    expect((await invoke(router, 'DELETE', me, { user: other })).status).toBe(200)
    expect((await status()).connected).toBe(true)
    expect((await invoke(router, 'DELETE', me, { user: NATE })).status).toBe(200)
    expect(await pending()).toBe(400)
    expect((await send()).status).toBe(409)
    expect(mail.sender()).toBe(OWNER.email)
    expect(google).toHaveBeenCalledTimes(15)
  } finally {
    vi.unstubAllGlobals()
  }
})

it('binds Gmail consent to one owner, host and browser, checks Google identity and refuses replay', async () => {
  const router = new Router()
  const mail = registerMail(router, 'site.example.com', { AICO_DATA_DIR: makeTempDir('mail-') })
  const start = '/api/mail/google/start'
  const callback = '/api/mail/google/callback'
  const headers = { host: 'site.example.com' }
  const body = {
    sender: OWNER.email,
    project: 'orchard',
    web: {
      client_id: 'web.apps.googleusercontent.com',
      client_secret: 'fixture',
      redirect_uris: ['https://site.example.com' + callback],
    },
  }
  const begin = (user = OWNER, data = body, responseHeaders: Record<string, string> = {}) =>
    invoke(router, 'POST', start, { user, body: data, headers, responseHeaders })
  expect((await begin(NATE)).status).toBe(403)
  expect((await begin(OWNER, { ...body, sender: NATE.email })).status).toBe(403)
  expect((await begin(OWNER, { ...body, web: { ...body.web, redirect_uris: [] } })).status).toBe(
    422,
  )
  const response: Record<string, string> = {}
  const sendScope = 'https://www.googleapis.com/auth/gmail.send'
  const google = vi.fn()
  vi.stubGlobal('fetch', google)
  try {
    for (const scenario of ['missing', 'exchange', 'account', 'connected']) {
      const email = scenario === 'account' ? NATE.email : OWNER.email
      const result = await begin(OWNER, body, response)
      const oauth = new URL(String(result.body.url))
      expect(oauth.origin).toBe('https://accounts.google.com')
      const scopes = oauth.searchParams.get('scope')?.split(' ')
      expect(oauth.searchParams.get('code_challenge_method')).toBe('S256')
      expect(oauth.searchParams.has('client_secret')).toBe(false)
      const cookie = response['set-cookie'].split(';')[0]
      expect(response['set-cookie']).toContain('Secure; HttpOnly; SameSite=Lax')
      const url = callback + '?code=fixture&state=' + oauth.searchParams.get('state')
      const finish = (browser = cookie, user = OWNER) =>
        invoke(router, 'GET', url, {
          user,
          headers: { ...headers, cookie: browser },
          responseHeaders: response,
        })
      expect((await finish('')).status).toBe(400)
      expect((await finish(cookie, NATE)).status).toBe(403)
      expect(mail.sender()).toBeNull()
      if (scenario === 'exchange')
        google.mockResolvedValueOnce(
          Response.json(
            { error: 'invalid_grant', error_description: 'do not expose' },
            { status: 400 },
          ),
        )
      else {
        google.mockResolvedValueOnce(
          Response.json({
            access_token: 'fixture',
            refresh_token: 'fixture',
            scope:
              'openid https://www.googleapis.com/auth/userinfo.email' +
              (scenario === 'missing' ? '' : ' ' + sendScope),
          }),
        )
        if (scenario !== 'missing')
          google.mockResolvedValueOnce(Response.json({ email, email_verified: true }))
      }
      const returned = await finish()
      expect({ status: returned.status, body: returned.body }).toEqual({ status: 303, body: {} })
      expect(response.location).toBe('/projects?id=orchard&tab=time#mail-' + scenario)
      expect(scopes).toEqual(['openid', 'email', sendScope])
      expect((await finish()).status).toBe(400)
    }
    expect(mail.sender()).toBe(OWNER.email)

    google.mockResolvedValueOnce(
      Response.json({
        access_token: 'fixture',
        scope: sendScope + ' https://www.googleapis.com/auth/gmail.readonly',
      }),
    )
    await expect(
      mail.send(OWNER.email!, {
        filename: 'test.pdf',
        pdf: Buffer.from('test'),
        subject: 'test',
        message: 'test',
      }),
    ).rejects.toThrow('permissions')
    expect(google).toHaveBeenCalledTimes(7)
  } finally {
    vi.unstubAllGlobals()
  }
})

it('batches state-repo time entry and expense ingestion in WebStore.inTransaction while preserving invoice locks', async () => {
  const dir = makeTempDir('aico-time-batch-ingest-')
  const bareRemote = join(dir, 'collab-state.git')
  execFileSync('git', ['init', '--bare', '-b', 'main', bareRemote])
  const nowMs = Date.parse('2026-12-14T10:00:00.000Z')
  const store = new WebStore(':memory:', { hostName: 'kasadis-gem', now: () => nowMs })
  try {
    store.upsertProjectSettings('seeyousunday', {
      billingEnabled: true,
      billingClient: 'Mara Events',
      billingRates: { default: 150, 'nate@example.com': 120 },
      billingRoundMin: 15,
      billingIdleMin: 5,
    })
    // Pre-existing invoiced entry must remain locked even if a remote revision tries to edit it.
    store.createTimeEntry({
      id: 'locked-1',
      projectId: 'seeyousunday',
      userEmail: 'nate@example.com',
      userName: 'Nate Freeman',
      startedAt: '2026-12-08T10:00:00.000Z',
      endedAt: '2026-12-08T11:00:00.000Z',
      rawMinutes: 60,
      billableMinutes: 60,
      status: 'invoiced',
      invoiceId: 'INV-2026-001',
      source: 'manual',
      note: 'Frozen',
      createdAt: '2026-12-08T11:00:00.000Z',
      updatedAt: '2026-12-08T11:00:00.000Z',
    })

    const stateSync = new CollabStateSync({
      dataDir: join(dir, 'hub'),
      configPath: join(dir, 'hub.json'),
      hostName: 'kasadis-gem',
      store,
      allowLocalRepo: true,
      now: () => nowMs,
    })
    stateSync.updateConfig({ repoUrl: bareRemote, personId: 'kasadis' })

    for (let i = 0; i < 4; i += 1) {
      await stateSync.appendTimeEntry(
        {
          id: `batch-e-${i}`,
          project_id: 'seeyousunday',
          user_email: 'nate@example.com',
          user_name: 'Nate Freeman',
          started_at: `2026-12-09T1${i}:00:00.000Z`,
          ended_at: `2026-12-09T1${i}:30:00.000Z`,
          raw_minutes: 30,
          billable_minutes: 30,
          minutes: 30,
          status: 'approved',
          source: 'manual',
          note: `Batch entry ${i}`,
          updated_at: '2026-12-09T18:00:00.000Z',
        },
        { personId: 'nate@example.com' },
      )
      await stateSync.appendExpense(
        {
          id: `batch-x-${i}`,
          project_id: 'seeyousunday',
          user_email: 'nate@example.com',
          user_name: 'Nate Freeman',
          incurred_on: '2026-12-09',
          description: `Expense ${i}`,
          amount_cents: 1000 + i * 100,
          status: 'approved',
          updated_at: '2026-12-09T18:00:00.000Z',
        },
        { personId: 'nate@example.com' },
      )
    }
    // Attempt to mutate already-invoiced entry from remote mirror.
    await stateSync.appendTimeEntry(
      {
        id: 'locked-1',
        project_id: 'seeyousunday',
        user_email: 'nate@example.com',
        user_name: 'Nate Freeman',
        started_at: '2026-12-08T10:00:00.000Z',
        ended_at: '2026-12-08T11:00:00.000Z',
        raw_minutes: 15,
        billable_minutes: 15,
        minutes: 15,
        status: 'draft',
        source: 'manual',
        note: 'Should not overwrite',
        updated_at: '2026-12-10T00:00:00.000Z',
      },
      { personId: 'nate@example.com' },
    )

    const router = new Router()
    registerTimeApi(router, {
      store,
      registry: makeRegistry(),
      hostName: 'kasadis-gem',
      users: () => makeUsers(),
      collabStateSync: stateSync,
      now: () => nowMs,
    })

    const txSpy = vi.spyOn(store, 'inTransaction')
    const res = await invoke(
      router,
      'GET',
      '/api/time/projects/seeyousunday?from=2026-12-01&to=2026-12-31',
      { user: OWNER },
    )
    expect(res.status).toBe(200)
    // Outer batching wraps entries & expenses passes in inTransaction (savepoints nested cleanly inside).
    expect(txSpy).toHaveBeenCalled()
    expect(store.listTimeEntries({ projectId: 'seeyousunday' })).toHaveLength(5)
    expect(store.listProjectExpenses({ projectId: 'seeyousunday' })).toHaveLength(4)
    expect(store.getTimeEntry('locked-1')).toMatchObject({
      status: 'invoiced',
      invoice_id: 'INV-2026-001',
      note: 'Frozen',
    })
  } finally {
    store.close()
  }
})
