import { mkdirSync, mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import {
  getSessionScope,
  insertWidget,
  reserveRootRequest,
  setSessionScope,
} from '@aico/session-engine/catalog'
import { resolvePaths, type TetherPaths } from '@aico/session-engine/paths'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { callSocket } from './client'
import { type RunningDaemon, startDaemon } from './daemon'

vi.mock('@aico/session-engine/engine', async (importOriginal) => ({
  ...(await importOriginal<typeof import('@aico/session-engine/engine')>()),
  lingerEnabled: () => false,
}))

const TEST_ENV = {
  AICO_TASKS_DB: '/nonexistent/aico/tasks.db',
  TETHER_RECONCILE: 'off',
  HOME: '/nonexistent',
}

let dir: string
let paths: TetherPaths
let daemon: RunningDaemon
let sysRoot: string
let aicoRoot: string

beforeEach(async () => {
  dir = mkdtempSync(join(tmpdir(), 'tether-scope-api-'))
  sysRoot = join(dir, 'seeyousunday')
  aicoRoot = join(dir, 'aico')
  mkdirSync(sysRoot)
  mkdirSync(aicoRoot)
  paths = resolvePaths({
    instance: 'test',
    env: {
      HOME: dir,
      TETHER_STATE_DIR: join(dir, 'state'),
      TETHER_RUNTIME_DIR: join(dir, 'run'),
      XDG_CONFIG_HOME: join(dir, 'config'),
    },
  })
  daemon = await startDaemon(paths, TEST_ENV)
  await daemon.ready
})

afterEach(async () => {
  await daemon.close()
  rmSync(dir, { recursive: true, force: true })
})

const call = (method: string, path: string, body?: unknown) =>
  callSocket(paths.socket, method, path, body)

describe('Tether session auth/visibility scope enforcement', () => {
  it('reports the stored work role and audience to local tools without disclosing the account', async () => {
    const id = 'c0000002'
    reserveRootRequest(
      {
        requestId: 'test-scope',
        widgetId: id,
        logicalSessionId: id,
        digest: 'test',
        origin: 'aico',
        role: 'agent',
        workRole: 'hunting',
        createdAt: 1000,
        leadRootReference: null,
        facetCapsuleRef: null,
      },
      'codex',
      'aico',
      aicoRoot,
    )
    expect(await call('GET', '/v1/sessions/' + id)).toMatchObject({
      status: 200,
      body: { workRole: 'hunting', visibility: 'owner', host: null },
    })
    setSessionScope(id, {
      visibility: 'collaborator',
      ownerEmail: 'member@example.org',
      accountId: null,
      allowedProjects: ['aico'],
    })
    const response = await call('GET', '/v1/sessions/' + id)
    expect(response).toMatchObject({
      status: 200,
      body: { workRole: 'hunting', visibility: 'collaborator' },
    })
    expect(JSON.stringify(response.body)).not.toContain('member@example.org')
    const path = '/v1/sessions/' + id + '/verify-project-agent'
    const claim = {
      generation: (response.body as { generation: string }).generation,
      ownerEmail: 'member@example.org',
      project: 'aico',
    }
    expect(await call('POST', path, claim)).toMatchObject({ status: 200, body: { verified: true } })
    for (const mismatch of [{ ownerEmail: 'other@example.org' }, { project: 'other' }])
      expect(await call('POST', path, { ...claim, ...mismatch })).toMatchObject({
        status: 200,
        body: { verified: false },
      })
    expect(await call('POST', path, { ...claim, generation: 'c'.repeat(64) })).toMatchObject({
      status: 409,
    })
    setSessionScope(id, {
      visibility: 'collaborator',
      ownerEmail: claim.ownerEmail,
      accountId: null,
      allowedProjects: [],
    })
    expect(await call('POST', path, claim)).toMatchObject({
      status: 200,
      body: { verified: false },
    })
  })
  it('validates scope fields and blocks collaborator creation outside allowedProjects', async () => {
    expect(
      await call('POST', '/v1/sessions', {
        origin: 'a-term',
        size: { cols: 80, rows: 24 },
        visibility: 'bogus',
      }),
    ).toMatchObject({ status: 400, body: { error: 'invalid_body', field: 'visibility' } })

    expect(
      await call('POST', '/v1/sessions', {
        origin: 'a-term',
        size: { cols: 80, rows: 24 },
        visibility: 'collaborator',
        ownerEmail: 'not-an-email',
      }),
    ).toMatchObject({ status: 400, body: { error: 'invalid_body', field: 'ownerEmail' } })

    // Collaborator restricted to seeyousunday is refused when requesting aico.
    expect(
      await call('POST', '/v1/sessions', {
        origin: 'a-term',
        size: { cols: 80, rows: 24 },
        projectId: 'aico',
        projectRoot: aicoRoot,
        visibility: 'collaborator',
        ownerEmail: 'nate@example.com',
        allowedProjects: ['seeyousunday'],
      }),
    ).toMatchObject({ status: 403, body: { error: 'project_not_allowed' } })

    // Collaborator requesting an allowed project passes scope check (stops at mocked linger_required).
    expect(
      await call('POST', '/v1/sessions', {
        origin: 'a-term',
        size: { cols: 80, rows: 24 },
        projectId: 'seeyousunday',
        projectRoot: sysRoot,
        visibility: 'collaborator',
        ownerEmail: 'nate@example.com',
        allowedProjects: ['seeyousunday'],
      }),
    ).toMatchObject({ status: 503, body: { error: 'linger_required' } })
  })

  it('refuses collaborator switch-project to disallowed projects or raw directories', async () => {
    insertWidget('c0000001', 'codex', 1_000, { origin: 'a-term' })
    setSessionScope('c0000001', {
      visibility: 'collaborator',
      ownerEmail: 'nate@example.com',
      accountId: null,
      allowedProjects: ['seeyousunday'],
    })
    expect(getSessionScope('c0000001')?.visibility).toBe('collaborator')

    const listed = (await call('GET', '/v1/sessions')).body as { items: { generation: string }[] }
    const generation = listed.items[0]?.generation

    expect(
      await call('POST', '/v1/sessions/c0000001/switch-project', {
        generation,
        projectId: 'aico',
      }),
    ).toMatchObject({ status: 403, body: { error: 'project_not_allowed' } })

    expect(
      await call('POST', '/v1/sessions/c0000001/switch-project', {
        generation,
        projectRoot: aicoRoot,
      }),
    ).toMatchObject({ status: 403, body: { error: 'project_not_allowed' } })
  })
})
