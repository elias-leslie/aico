import { existsSync, mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, beforeEach, describe, expect, it } from 'vitest'
import { type LoginCaller, LoginStore, loginMachine } from './logins'
import { loginCaller, runLogins } from './logins-cli'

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

  it('preserves projects, ownerEmail, and localOnly scope fields across credential rotation (#5)', () => {
    store.set(
      'claude-sub',
      'sk-initial',
      { kind: 'tool login', machines: ['kasadis-gem', 'peer-full'], roles: ['*'] },
      owner,
    )
    store.setScope('claude-sub', owner, {
      projects: ['seeyousunday'],
      ownerEmail: 'owner@gmail.com',
      localOnly: true,
    })

    // Rotate the secret value without passing scope fields (and even if someone attempts to clear them in metadata).
    const rotated = store.set(
      'claude-sub',
      'sk-rotated-v2',
      { localOnly: false, projects: ['other-proj'], ownerEmail: 'attacker@example.com' },
      owner,
      true,
    )
    expect(rotated.projects).toEqual(['seeyousunday'])
    expect(rotated.ownerEmail).toBe('owner@gmail.com')
    expect(rotated.localOnly).toBe(true)

    // Still excluded from full replication snapshots after rotation!
    expect(store.snapshot('peer-full', true).entries).toEqual([])
    expect(store.value('claude-sub', owner, 'use').toString()).toBe('sk-rotated-v2')
  })

  it('revokes remote copies on full peers and workers when a login transitions to localOnly or narrows scope (#6)', () => {
    const fullPeerDir = mkdtempSync(join(tmpdir(), 'aico-logins-full-'))
    const workerDir = mkdtempSync(join(tmpdir(), 'aico-logins-worker-'))
    const collabDir = mkdtempSync(join(tmpdir(), 'aico-logins-collab-'))
    try {
      let tick = Date.parse('2026-12-09T15:00:00.000Z')
      const now = () => {
        tick += 1000
        return new Date(tick).toISOString()
      }
      const hub = new LoginStore(env, now, 'hub-primary')
      const fullPeer = new LoginStore(
        { ...process.env, AICO_DATA_DIR: fullPeerDir },
        now,
        'hub-standby',
      )
      const worker = new LoginStore({ ...process.env, AICO_DATA_DIR: workerDir }, now, 'worker-1')
      const collabPeer = new LoginStore(
        { ...process.env, AICO_DATA_DIR: collabDir },
        now,
        'collab-nate',
      )

      hub.set(
        'shared-secret',
        'val-1',
        {
          kind: 'API key',
          machines: ['hub-primary', 'hub-standby', 'worker-1', 'collab-nate'],
          roles: ['*'],
        },
        owner,
      )
      hub.setScope('shared-secret', owner, { projects: ['seeyousunday'] })

      // Initial replication: full peer, worker, and project-scoped collaborator snapshot all receive it.
      const initialFullSnap = hub.snapshot('hub-standby', true)
      fullPeer.mergeSnapshot(initialFullSnap, 'hub-standby')
      worker.mergeSnapshot(hub.snapshot('worker-1', false), 'worker-1')
      collabPeer.mergeSnapshot(
        hub.snapshot('collab-nate', true, {
          collaborator: true,
          allowedProjects: ['seeyousunday'],
        }),
        'collab-nate',
      )
      expect(fullPeer.list().map((e) => e.name)).toEqual(['shared-secret'])
      expect(worker.list().map((e) => e.name)).toEqual(['shared-secret'])
      expect(collabPeer.list().map((e) => e.name)).toEqual(['shared-secret'])

      // Also create an independent localOnly login on hub-standby with a different name and verify
      // same-name independent localOnly logins are not destroyed.
      fullPeer.set(
        'own-claude',
        'standby-private',
        { kind: 'tool login', machines: ['hub-standby'], roles: ['*'] },
        owner,
      )
      fullPeer.setScope('own-claude', owner, { localOnly: true, ownerEmail: 'standby@gmail.com' })
      hub.set(
        'own-claude',
        'primary-private',
        { kind: 'tool login', machines: ['hub-primary'], roles: ['*'] },
        owner,
      )
      hub.setScope('own-claude', owner, { localOnly: true, ownerEmail: 'primary@gmail.com' })

      // Narrow project scope away from seeyousunday -> collaborator snapshot revokes it!
      hub.setScope('shared-secret', owner, { projects: ['other-proj'] })
      const narrowedCollabSnap = hub.snapshot('collab-nate', true, {
        collaborator: true,
        allowedProjects: ['seeyousunday'],
      })
      expect(narrowedCollabSnap.full).toBe(false)
      expect(narrowedCollabSnap.entries).toEqual([])
      collabPeer.mergeSnapshot(narrowedCollabSnap, 'collab-nate')
      expect(collabPeer.list()).toEqual([])
      expect(existsSync(join(collabPeer.folder, 'shared-secret'))).toBe(false)

      // Transition shared-secret to localOnly: true -> BOTH full peer AND worker receive versioned revocations and delete it!
      hub.setScope('shared-secret', owner, { localOnly: true })
      const revokedFullSnap = hub.snapshot('hub-standby', true)
      const revokedWorkerSnap = hub.snapshot('worker-1', false)
      expect(revokedFullSnap.entries.map((e) => e.entry.name)).toEqual([])
      expect(Object.keys(revokedFullSnap.revocations ?? {}).length).toBeGreaterThan(0)

      fullPeer.mergeSnapshot(revokedFullSnap, 'hub-standby')
      worker.mergeSnapshot(revokedWorkerSnap, 'worker-1')
      expect(fullPeer.list().map((e) => e.name)).toEqual(['own-claude'])
      expect(existsSync(join(fullPeer.folder, 'shared-secret'))).toBe(false)
      expect(worker.list()).toEqual([])
      expect(existsSync(join(worker.folder, 'shared-secret'))).toBe(false)

      // Replaying the stale pre-localOnly snapshot cannot resurrect shared-secret!
      fullPeer.mergeSnapshot(initialFullSnap, 'hub-standby')
      expect(fullPeer.list().map((e) => e.name)).toEqual(['own-claude'])

      // Turning localOnly back off with a newer revision re-enables replication cleanly.
      hub.setScope('shared-secret', owner, { localOnly: false })
      fullPeer.mergeSnapshot(hub.snapshot('hub-standby', true), 'hub-standby')
      expect(
        fullPeer
          .list()
          .map((e) => e.name)
          .sort(),
      ).toEqual(['own-claude', 'shared-secret'])
    } finally {
      rmSync(fullPeerDir, { recursive: true, force: true })
      rmSync(workerDir, { recursive: true, force: true })
      rmSync(collabDir, { recursive: true, force: true })
    }
  })

  it('keeps a personal agent’s project without treating it as a collaborator or an owner', () => {
    const path = join(dir, 'users.json')
    const local = {
      AICO_USERS_CONFIG: path,
      AICO_HOST_NAME: 'davion-sidarli',
      AICO_SESSION_ID: 'deadbeef',
      ST_WORK_ROLE: 'developer',
      AICO_PROJECT_ID: 'aico',
    }
    const guest = { email: 'guest@example.org', role: 'collaborator' }
    const config = (permissions: object) =>
      writeFileSync(
        path,
        JSON.stringify({
          users: [
            { email: 'owner@example.org', role: 'owner' },
            { ...guest, permissions },
          ],
        }),
      )
    expect(loginCaller(local, () => null).collaborator).toBe(true)
    config({ hosts: ['collab-dev'] })
    const caller = loginCaller(local, () => null)
    const access = { machines: [caller.machine], roles: ['developer'] }
    store.set('proxmox', 'fixture', access, owner)
    expect(store.value('proxmox', caller).toString()).toBe('fixture')
    expect(caller).toMatchObject({ owner: false, project: 'aico', personalOwnerAgent: true })
    expect(store.forProject('aico', caller)).toEqual([])
    expect(store.list({ ...caller, role: 'other' })).toEqual([])
    expect(store.list({ ...caller, machine: 'other' })).toEqual([])
    expect(store.list({ ...caller, collaborator: true })).toEqual([])
    for (const blocked of [
      loginCaller({ ...local, AICO_COLLABORATOR: '1' }, () => null),
      loginCaller({ ...local, AICO_USER_EMAIL: guest.email }, () => null),
      loginCaller(local, () => ({ collaborator: true })),
      loginCaller({ ...local, AICO_HOST_NAME: 'collab-dev' }, () => null),
    ])
      expect(store.list(blocked)).toEqual([])
    for (const permissions of [
      { hosts: ['DAVION-SIDARLI'] },
      { executionHosts: ['davion-sidarli'] },
      { hosts: 'all' },
      { hosts: 42 },
    ]) {
      config(permissions)
      const unknown = loginCaller({ ...local, AICO_USER_EMAIL: 'owner@example.org' }, () => null)
      expect(unknown.collaborator).toBe(true)
      expect(store.list(unknown)).toEqual([])
      expect(store.list(loginCaller(local, () => ({ ownerEmail: guest.email })))).toEqual([])
    }
    store.setScope('proxmox', owner, { localOnly: true, ownerEmail: 'owner@example.org' })
    expect(store.list(caller)).toEqual([])
    expect(store.list({ ...caller, userEmail: 'owner@example.org' })).toHaveLength(1)
    expect(store.list({ ...caller, userEmail: 'other@example.org' })).toEqual([])
    store.setScope('proxmox', owner, { projects: ['seeyousunday'], localOnly: false })
    expect(store.list(caller)).toEqual([])
  })

  it('resolves caller identity, project, and collaborator status from trusted session/env metadata and fails closed on unresolved collaborator identity (#4)', async () => {
    const home = mkdtempSync(join(tmpdir(), 'aico-logins-caller-'))
    try {
      const usersPath = join(home, '.config', 'aico', 'users.json')
      mkdirSync(join(home, '.config', 'aico'), { recursive: true })
      writeFileSync(
        usersPath,
        JSON.stringify({
          users: [
            { email: 'owner@gmail.com', name: 'Owner', role: 'owner' },
            {
              email: 'nate@gmail.com',
              name: 'Nate',
              role: 'collaborator',
              permissions: { projects: ['seeyousunday'] },
            },
          ],
        }),
      )

      const machine = loginMachine()
      const cliEnv: NodeJS.ProcessEnv = {
        HOME: home,
        AICO_DATA_DIR: home,
        AICO_USERS_CONFIG: usersPath,
        AICO_WIDGET_ID: 'aico-widget-11223344',
        ST_WORK_ROLE: 'developer',
        AICO_USER_EMAIL: 'nate@gmail.com',
        AICO_PROJECT_ID: 'seeyousunday',
      }
      const resolved = loginCaller(cliEnv)
      expect(resolved).toMatchObject({
        machine,
        role: 'developer',
        session: '11223344',
        project: 'seeyousunday',
        userEmail: 'nate@gmail.com',
        collaborator: true,
        owner: false,
      })

      // Trusted session metadata overrides spoofed env values and users.json rejects ungranted projects!
      const spoofedResolved = loginCaller(
        {
          ...cliEnv,
          AICO_USER_EMAIL: 'owner@gmail.com',
          AICO_PROJECT_ID: 'private-proj',
        },
        () => ({ projectId: 'seeyousunday', ownerEmail: 'nate@gmail.com' }),
      )
      expect(spoofedResolved).toMatchObject({
        project: 'seeyousunday',
        userEmail: 'nate@gmail.com',
        collaborator: true,
        owner: false,
      })
      const ungrantedProjResolved = loginCaller({
        ...cliEnv,
        AICO_PROJECT_ID: 'private-proj',
      })
      expect(ungrantedProjResolved.collaborator).toBe(true)
      expect(ungrantedProjResolved.project).toBeUndefined()

      // Seed unscoped personal secret + project-scoped secret on this machine.
      const cliStore = new LoginStore(cliEnv)
      const localOwner: LoginCaller = { role: 'owner', machine, owner: true }
      cliStore.set(
        'personal-unscoped',
        'secret-personal',
        { kind: 'API key', machines: [machine], roles: ['*'] },
        localOwner,
      )
      cliStore.set(
        'sys-token',
        'secret-sys',
        { kind: 'API key', machines: [machine], roles: ['*'] },
        localOwner,
      )
      cliStore.setScope('sys-token', localOwner, { projects: ['seeyousunday'] })

      // Legitimate project-scoped collaborator agent succeeds on sys-token via runLogins, denied on personal-unscoped.
      const okOut: string[] = []
      const okCode = await runLogins(
        ['run', '--with', 'sys-token=SYS_TOK', '--', '/bin/true'],
        cliEnv,
        {
          out: (t) => okOut.push(t),
          err: () => {},
          execute: async (_cmd, childEnv) => (childEnv.SYS_TOK === 'secret-sys' ? 0 : 1),
        },
      )
      expect(okCode).toBe(0)

      const deniedPersonalErr: string[] = []
      const deniedPersonalCode = await runLogins(
        ['run', '--with', 'personal-unscoped=P', '--', '/bin/true'],
        cliEnv,
        {
          out: () => {},
          err: (t) => deniedPersonalErr.push(t),
          execute: async () => 0,
        },
      )
      expect(deniedPersonalCode).toBe(1)
      expect(deniedPersonalErr.join('')).toContain('not scoped to any project')

      // Unresolved collaborator identity (missing email on multi-user hub or AICO_COLLABORATOR=1 without email)
      // fails closed on BOTH unscoped AND project-scoped credentials!
      const unresolvedEnv: NodeJS.ProcessEnv = {
        HOME: home,
        AICO_DATA_DIR: home,
        AICO_USERS_CONFIG: usersPath,
        AICO_WIDGET_ID: 'deadbeef',
        AICO_PROJECT_ID: 'seeyousunday',
        ST_WORK_ROLE: 'developer',
      }
      const unresolvedCaller = loginCaller(unresolvedEnv)
      expect(unresolvedCaller.collaborator).toBe(true)
      expect(unresolvedCaller.userEmail).toBeUndefined()
      expect(() => cliStore.value('sys-token', unresolvedCaller, 'use')).toThrow(
        /collaborator identity is unresolved/,
      )
      expect(() => cliStore.value('personal-unscoped', unresolvedCaller, 'use')).toThrow(
        /not scoped to any project/,
      )
    } finally {
      rmSync(home, { recursive: true, force: true })
    }
  })
})
