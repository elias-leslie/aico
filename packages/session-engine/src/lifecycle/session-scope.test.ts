import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { contextDbPath, setDeliveryTool } from '@aico/context'
import { DELIVERY_FIXTURE, fixtureDb } from '@aico/context/delivery-fixture'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { DEFAULT_INSTANCE, resolvePaths } from '../paths'
import { Store } from '../store'
import {
  bindCatalog,
  getSessionScope,
  insertWidget,
  removeWidget,
  setSessionScope,
  setWidgetName,
  setWidgetProject,
} from './catalog'
import { managedEnvironment, withContextDelivery } from './engine-env'
import { configureEngine } from './engine-runtime'
import { setLifecycleInstance } from './ownership'
import type { TuiAdapter } from './tui/adapters/contract'
import { adapterOf, bindToolSource, toolSpec } from './tui/registry'

describe('persisted Tether session auth/visibility scoping', () => {
  let root: string
  let store: Store

  beforeEach(() => {
    root = mkdtempSync(join(tmpdir(), 'tether-session-scope-'))
    const dataDir = join(root, 'data')
    const accountsPath = join(root, 'accounts.json')
    mkdirSync(dataDir, { recursive: true })
    const db = fixtureDb(contextDbPath(dataDir))
    setDeliveryTool(db, 'codex', true)
    db.prepare('INSERT OR IGNORE INTO project_permissions (project_id) VALUES (?), (?)').run(
      'seeyousunday',
      'aico',
    )
    db.prepare(
      `INSERT INTO prompts (slug, name, content, kind, is_global, context_policy, updated_at)
       VALUES ('owner-private', 'Owner Private', 'Owner secret workflow.', 'rule', 1, '{"scope":"global","visibility":"private"}', ?),
              ('shared-team', 'Shared Team', 'Shared team workflow.', 'rule', 1, '{"scope":"global","visibility":"shared"}', ?),
              ('sys-rules', 'SYS Rules', 'SeeYouSunday rules.', 'rule', 0, '{"scope":"project","targets":["seeyousunday"]}', ?),
              ('aico-rules', 'Aico Rules', 'Aico owner rules.', 'rule', 0, '{"scope":"project","targets":["aico"]}', ?)`,
    ).run(DELIVERY_FIXTURE.now, DELIVERY_FIXTURE.now, DELIVERY_FIXTURE.now, DELIVERY_FIXTURE.now)
    db.prepare(
      `INSERT INTO memories (id, scope, scope_id, tier, summary, content, tags, triggers, applicability, created_at, updated_at)
       VALUES ('a1111111-0000-0000-0000-000000000000', 'global', '', 'mandate', 'Owner secret mem', 'Owner-only memory.', '["owner-only"]', '[]', '{}', ?, ?),
              ('b2222222-0000-0000-0000-000000000000', 'global', '', 'mandate', 'Shared mem', 'Team memory.', '["team"]', '[]', '{}', ?, ?)`,
    ).run(DELIVERY_FIXTURE.now, DELIVERY_FIXTURE.now, DELIVERY_FIXTURE.now, DELIVERY_FIXTURE.now)
    db.close()

    writeFileSync(
      accountsPath,
      JSON.stringify({
        accounts: [
          {
            id: 'codex-owner',
            provider: 'codex',
            label: 'Owner Codex',
            ownerEmail: 'owner@example.com',
            configDir: '~/.codex-owner',
            isDefault: true,
          },
          {
            id: 'codex-collab',
            provider: 'codex',
            label: 'Collab Codex',
            ownerEmail: 'nate@example.com',
            configDir: '~/.codex-nate',
          },
          {
            id: 'gh-sys',
            provider: 'github',
            label: 'SYS GitHub',
            projects: ['seeyousunday'],
            configDir: '~/.config/gh-sys',
          },
          {
            id: 'gh-aico',
            provider: 'github',
            label: 'Aico GitHub',
            projects: ['aico'],
            configDir: '~/.config/gh-aico',
          },
        ],
      }),
    )

    vi.stubEnv('AICO_DATA_DIR', dataDir)
    vi.stubEnv('AICO_ACCOUNTS_CONFIG', accountsPath)
    vi.stubEnv('HOME', root)

    store = new Store(':memory:')
    bindCatalog(store.db)
    bindToolSource(store)
    setLifecycleInstance('scopetest')
    configureEngine({
      paths: resolvePaths({
        instance: 'scopetest',
        env: {
          HOME: root,
          TETHER_STATE_DIR: join(root, 'state'),
          TETHER_RUNTIME_DIR: join(root, 'run'),
        },
      }),
      events: null,
      env: { HOME: root, PATH: '/usr/bin:/bin', AICO_DATA_DIR: dataDir },
      projectRoot: () => root,
      registeredProject: (p) => p === 'seeyousunday' || p === 'aico',
    })
  })

  afterEach(() => {
    vi.unstubAllEnvs()
    setLifecycleInstance(DEFAULT_INSTANCE)
    bindToolSource(null)
    store.close()
    rmSync(root, { recursive: true, force: true })
  })

  const codexSpec = () =>
    toolSpec({
      ...(adapterOf('codex') as TuiAdapter).seed,
      id: 'codex',
      command: '',
      createdAt: 0,
      updatedAt: 0,
    })

  it('persists session scopes, cascades on delete, isolates collaborator context/activity/accounts, and preserves owner delivery', async () => {
    const now = Date.now()
    // Unannotated hub-owner session in seeyousunday.
    insertWidget('a0000001', 'codex', now - 10_000)
    setWidgetProject('a0000001', 'seeyousunday', root)
    setWidgetName('a0000001', 'Owner private debug')

    // Collaborator Nate's other session in seeyousunday.
    insertWidget('a0000002', 'codex', now - 5_000)
    setWidgetProject('a0000002', 'seeyousunday', root)
    setWidgetName('a0000002', 'Nate earlier work')
    setSessionScope('a0000002', {
      visibility: 'collaborator',
      ownerEmail: 'nate@example.com',
      accountId: null,
      allowedProjects: ['seeyousunday'],
    })

    // Another collaborator's session in seeyousunday (must stay hidden from Nate).
    insertWidget('a0000003', 'codex', now - 3_000)
    setWidgetProject('a0000003', 'seeyousunday', root)
    setWidgetName('a0000003', 'Alice separate work')
    setSessionScope('a0000003', {
      visibility: 'collaborator',
      ownerEmail: 'alice@example.com',
      accountId: null,
      allowedProjects: ['seeyousunday'],
    })

    // Collaborator Nate's new session being launched.
    insertWidget('a0000004', 'codex', now)
    setWidgetProject('a0000004', 'seeyousunday', root)
    setSessionScope('a0000004', {
      visibility: 'collaborator',
      ownerEmail: 'nate@example.com',
      accountId: null,
      allowedProjects: ['seeyousunday'],
    })

    expect(getSessionScope('a0000004')).toEqual({
      visibility: 'collaborator',
      ownerEmail: 'nate@example.com',
      accountId: null,
      allowedProjects: ['seeyousunday'],
    })

    // 1. Collaborator delivery: gets shared + allowed project + own activity; zero private owner prompts/memories/activity.
    const collabSpec = await withContextDelivery(codexSpec(), 'a0000004')
    expect(collabSpec.deliveredContext).toBeDefined()
    const collabDelivered = readFileSync(
      join(root, 'data', 'deliveries', 'a0000004', 'config.toml'),
      'utf8',
    )
    expect(collabDelivered).toContain('Shared team workflow.')
    expect(collabDelivered).toContain('SeeYouSunday rules.')
    expect(collabDelivered).toContain('Team memory.')
    expect(collabDelivered).toContain('Nate earlier work')
    expect(collabDelivered).not.toContain('Owner secret workflow.')
    expect(collabDelivered).not.toContain('Owner-only memory.')
    expect(collabDelivered).not.toContain('Owner private debug')
    expect(collabDelivered).not.toContain('Alice separate work')

    // Collaborator managedEnvironment picks Nate's account + allowed project tooling, never owner's personal account.
    const collabEnv = managedEnvironment('a0000004', 'codex')
    expect(collabEnv.AICO_ACCOUNT_ID).toBe('codex-collab')
    expect(collabEnv.GH_CONFIG_DIR).toBe(join(root, '.config/gh-sys'))
    // Disallowed project passed as override still gets NO GitHub creds for 'aico'.
    const disallowedEnv = managedEnvironment('a0000004', 'codex', 'aico')
    expect(disallowedEnv.GH_CONFIG_DIR).toBeUndefined()

    // 2. Owner session (no scope row): full owner delivery and owner account preserved.
    await withContextDelivery(codexSpec(), 'a0000001')
    const ownerDelivered = readFileSync(
      join(root, 'data', 'deliveries', 'a0000001', 'config.toml'),
      'utf8',
    )
    expect(ownerDelivered).toContain('Owner secret workflow.')
    expect(ownerDelivered).toContain('Owner-only memory.')
    expect(ownerDelivered).toContain('Shared team workflow.')
    expect(ownerDelivered).toContain('Nate earlier work')
    expect(managedEnvironment('a0000001', 'codex').AICO_ACCOUNT_ID).toBe('codex-owner')

    // 3. Removing widget cascades session_scopes cleanup.
    removeWidget('a0000004')
    expect(getSessionScope('a0000004')).toBeNull()
  })
})
