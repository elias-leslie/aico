import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, beforeEach, describe, expect, it } from 'vitest'
import { type LoginCaller, LoginStore } from './logins'

describe('Logins project, ownerEmail, and localOnly scoping', () => {
  let dir: string
  let env: NodeJS.ProcessEnv
  let store: LoginStore

  const owner: LoginCaller = { role: 'owner', machine: 'kasadis-gem', owner: true }
  const sysAgent: LoginCaller = {
    role: 'developer',
    machine: 'kasadis-gem',
    project: 'seeyousunday',
    userEmail: 'nate@gmail.com',
  }
  const otherProjectAgent: LoginCaller = {
    role: 'developer',
    machine: 'kasadis-gem',
    project: 'other-app',
    userEmail: 'nate@gmail.com',
  }

  beforeEach(() => {
    dir = mkdtempSync(join(tmpdir(), 'aico-logins-scope-'))
    env = { ...process.env, AICO_DATA_DIR: dir }
    store = new LoginStore(env, () => '2026-12-09T15:00:00.000Z', 'kasadis-gem')
  })

  afterEach(() => {
    rmSync(dir, { recursive: true, force: true })
  })

  it('enforces project scoping on reads and exposes forProject() safely', () => {
    store.set(
      'sys-github-pat',
      'ghp_seeyousunday_secret',
      { kind: 'API key', machines: ['kasadis-gem'], roles: ['*'] },
      owner,
    )
    store.setScope('sys-github-pat', owner, { projects: ['seeyousunday'] })

    expect(store.value('sys-github-pat', sysAgent, 'push').toString()).toBe(
      'ghp_seeyousunday_secret',
    )
    expect(() => store.value('sys-github-pat', otherProjectAgent, 'push')).toThrow(
      /project other-app is not allowed/,
    )
    expect(() =>
      store.value('sys-github-pat', { role: 'developer', machine: 'kasadis-gem' }, 'push'),
    ).toThrow(/project \(none\) is not allowed/)

    expect(store.forProject('seeyousunday', sysAgent).map((e) => e.name)).toEqual([
      'sys-github-pat',
    ])
    expect(store.forProject('other-app', otherProjectAgent)).toEqual([])
  })

  it('never replicates localOnly AI subscription logins even to full peer hubs', () => {
    store.set(
      'sys-dev-token',
      'shared-dev-secret',
      { kind: 'API key', machines: ['kasadis-gem', 'nate-mbp'], roles: ['*'] },
      owner,
    )
    store.setScope('sys-dev-token', owner, { projects: ['seeyousunday'] })

    store.set(
      'claude-personal-sub1',
      'sk-ant-private',
      { kind: 'tool login', machines: ['kasadis-gem'], roles: ['*'] },
      owner,
    )
    store.setScope('claude-personal-sub1', owner, {
      ownerEmail: 'owner@gmail.com',
      localOnly: true,
    })

    // Snapshot to a full peer hub includes the shared project secret, NEVER the localOnly AI login.
    const fullSnap = store.snapshot('nate-mbp', true)
    expect(fullSnap.entries.map((item) => item.entry.name)).toEqual(['sys-dev-token'])
    expect(fullSnap.entries[0]?.entry.projects).toEqual(['seeyousunday'])

    // Owner-scoped localOnly login blocks another user on the same machine.
    expect(() =>
      store.value(
        'claude-personal-sub1',
        { role: 'developer', machine: 'kasadis-gem', userEmail: 'nate@gmail.com' },
        'run claude',
      ),
    ).toThrow(/owned by owner@gmail.com/)

    expect(
      store
        .value(
          'claude-personal-sub1',
          { role: 'developer', machine: 'kasadis-gem', userEmail: 'owner@gmail.com' },
          'run claude',
        )
        .toString(),
    ).toBe('sk-ant-private')

    // Replicating the shared project secret into Nate's hub preserves projects scope cleanly.
    const peerDir = mkdtempSync(join(tmpdir(), 'aico-logins-peer-'))
    try {
      const peerStore = new LoginStore(
        { ...process.env, AICO_DATA_DIR: peerDir },
        () => '2026-12-09T15:01:00.000Z',
        'nate-mbp',
      )
      peerStore.mergeSnapshot(fullSnap, 'nate-mbp')
      expect(
        peerStore
          .value(
            'sys-dev-token',
            { role: 'developer', machine: 'nate-mbp', project: 'seeyousunday' },
            'dev',
          )
          .toString(),
      ).toBe('shared-dev-secret')
      expect(() =>
        peerStore.value(
          'sys-dev-token',
          { role: 'developer', machine: 'nate-mbp', project: 'other-app' },
          'dev',
        ),
      ).toThrow(/project other-app is not allowed/)
    } finally {
      rmSync(peerDir, { recursive: true, force: true })
    }
  })

  it('fails closed: unscoped personal logins (no projects list) grant zero projects to collaborators and project-scoped callers while preserving owner/personal-hub access', () => {
    store.set(
      'personal-bank-key',
      'sk-personal-only',
      { kind: 'API key', machines: ['kasadis-gem'], roles: ['*'] },
      owner,
    )
    store.set(
      'sys-shared-key',
      'sk-sys-shared',
      { kind: 'API key', machines: ['kasadis-gem'], roles: ['*'] },
      owner,
    )
    store.setScope('sys-shared-key', owner, { projects: ['seeyousunday'] })

    const collabInProject: LoginCaller = {
      role: 'developer',
      machine: 'kasadis-gem',
      project: 'seeyousunday',
      userEmail: 'nate@gmail.com',
      collaborator: true,
    }
    const collabNoProject: LoginCaller = {
      role: 'developer',
      machine: 'kasadis-gem',
      userEmail: 'nate@gmail.com',
      collaborator: true,
    }
    const personalLocalAgent: LoginCaller = {
      role: 'developer',
      machine: 'kasadis-gem',
    }

    // Owner and owner's own personal-hub local agent keep unrestricted access to unscoped personal logins.
    expect(store.value('personal-bank-key', owner, 'use').toString()).toBe('sk-personal-only')
    expect(store.value('personal-bank-key', personalLocalAgent, 'use').toString()).toBe(
      'sk-personal-only',
    )

    // Project-scoped caller AND collaborators are strictly refused on unscoped personal logins!
    expect(() => store.value('personal-bank-key', sysAgent, 'use')).toThrow(
      /not scoped to any project/,
    )
    expect(() => store.value('personal-bank-key', collabInProject, 'use')).toThrow(
      /not scoped to any project/,
    )
    expect(() => store.value('personal-bank-key', collabNoProject, 'use')).toThrow(
      /not scoped to any project/,
    )

    // list(), catalog(), and forProject() never leak unscoped personal logins to collaborators or project-scoped callers.
    expect(store.list(collabInProject).map((e) => e.name)).toEqual(['sys-shared-key'])
    expect(store.catalog(collabInProject).map((e) => e.name)).toEqual(['sys-shared-key'])
    expect(store.list(collabNoProject)).toEqual([])
    expect(store.catalog(collabNoProject)).toEqual([])
    expect(store.forProject('seeyousunday', collabInProject).map((e) => e.name)).toEqual([
      'sys-shared-key',
    ])
    expect(store.forProject('seeyousunday', owner).map((e) => e.name)).toEqual(['sys-shared-key'])

    // Clearing projects scope revokes project/collaborator access immediately and logs "projects none".
    store.setScope('sys-shared-key', owner, { projects: [] })
    expect(() => store.value('sys-shared-key', collabInProject, 'use')).toThrow(
      /not scoped to any project/,
    )
    expect(store.audit(owner).at(-1)?.detail).toContain('projects none')
    expect(store.audit(owner).at(-1)?.detail).not.toContain('projects all')
  })
})
