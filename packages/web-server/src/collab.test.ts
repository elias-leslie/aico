import { createHash } from 'node:crypto'
import { once } from 'node:events'
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { openTasksDb, Registry } from '@aico/tasks'
import { controlSocketPath } from '@aico/tether-client/term'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { WebSocket } from 'ws'
import { buildApi } from './api'
import { Asks } from './asks'
import { registerChangeRoutes } from './changes'
import { reconcileCollaboratorPins, registerCollabRoutes, upsertFleetWanPeer } from './collab'
import { type CollabCloudflareClient, createCollabCloudflareClient } from './collab-cloudflare'
import { CollabStateSync } from './collab-state-sync'
import { WebStore } from './db'
import { Router } from './http'
import { registerPreviewRoutes } from './previews'
import { ProjectsService, registerProjectRoutes } from './projects'
import { createWebServer } from './server'
import { SessionControl } from './session-control'
import { Shows } from './shows'
import { createStaticSite } from './static'
import { TerminalHub } from './terminal'
import { descriptor, FakeTether } from './testing'
import { QUIET } from './testing-notices'
import { loadUsersConfig, resolvePermissions, saveUsersConfig, UserDirectory } from './users'

const TEST_PUBKEY = 'MCowBQYDK2VwAyEAHl8owOue5idM3OQjVTO5i2oEeGItliR4XjhXmzUOukA='
const NATE_PUBKEY = 'MCowBQYDK2VwAyEAxDaYEt1Qk6qh5G/pDsSdCtO0MCW3UOgC0NFkyiJ8PzI='

function makeFakeCloudflare() {
  const synced: { email: string; action: 'add' | 'remove' }[] = []
  const deletedTunnels: { tunnelId: string; hostnames?: string[] }[] = []
  const client: CollabCloudflareClient = {
    configured: true,
    domain: 'summitflow.dev',
    async syncPolicyEmail(email, action) {
      synced.push({ email, action })
      return { ok: true, detail: `${action} ${email}` }
    },
    async deletePeerTunnel(tunnelId, hostnames) {
      deletedTunnels.push({ tunnelId, hostnames })
      return { ok: true, detail: `deleted ${tunnelId}` }
    },
  }
  return { client, synced, deletedTunnels }
}

describe('Collab invites, permissions & peer onboarding', () => {
  let dir: string
  let store: WebStore
  let registry: Registry
  let usersFile: string
  let allowlistPath: string
  let fleetConfigPath: string
  let users: UserDirectory
  let cf: ReturnType<typeof makeFakeCloudflare>
  let userChangedCalls: string[]
  let baseUrl: string
  let closeServer: () => Promise<void>
  let verifiedEmail: string | null

  beforeEach(async () => {
    dir = mkdtempSync(join(tmpdir(), 'aico-collab-'))
    store = new WebStore(join(dir, 'web.db'), { hostName: 'collab-kasadis-gem' })
    registry = new Registry(openTasksDb(join(dir, 'tasks.db')))
    registry.register({
      id: 'seeyousunday',
      root: join(dir, 'seeyousunday'),
      name: 'SeeYouSunday',
    })
    registry.register({
      id: 'private-proj',
      root: join(dir, 'private-proj'),
      name: 'Private',
    })
    usersFile = join(dir, 'users.json')
    allowlistPath = join(dir, 'fleet-peers.json')
    fleetConfigPath = join(dir, 'fleet.json')
    saveUsersConfig(usersFile, {
      users: [{ email: 'owner@example.org', name: 'Elias', role: 'owner' }],
    })
    users = new UserDirectory(loadUsersConfig(usersFile))
    cf = makeFakeCloudflare()
    userChangedCalls = []
    verifiedEmail = 'owner@example.org'

    const router = new Router()
    registerCollabRoutes(router, {
      store,
      users,
      usersFile,
      registry,
      hostName: 'collab-kasadis-gem',
      publicHost: 'collab-kasadis-gem.summitflow.dev',
      accessTeamDomain: 'summitflow.cloudflareaccess.com',
      accessAudiences: { 'collab-kasadis-gem.summitflow.dev': 'a'.repeat(64) },
      cloudflare: cf.client,
      fleetAllowlistPath: allowlistPath,
      fleetConfigPath,
      readHubIdentity: () => ({
        name: 'collab-kasadis-gem',
        role: 'full',
        publicKey: TEST_PUBKEY,
        code: 'CA6B-5C78-D9A1',
      }),
      onUserChanged: (email) => userChangedCalls.push(email),
    })
    registerPreviewRoutes(router, {
      store,
      host: 'collab-kasadis-gem',
      defaultDomain: 'summitflow.dev',
      caddyFile: join(dir, 'previews.caddy'),
    })
    registerChangeRoutes(router, {
      registry,
      store,
      host: 'collab-kasadis-gem',
    })
    router.on('GET', '/api/personal-secret', () => ({ secret: 'owner-only' }))

    const fakeTerminals = {
      serve: vi.fn(),
      closeAll: vi.fn(),
    } as never
    const server = createWebServer(
      {
        host: '127.0.0.1',
        port: 0,
        publicHost: 'collab-kasadis-gem.summitflow.dev',
        allowedHostnames: ['localhost', '127.0.0.1', 'collab-kasadis-gem.summitflow.dev'],
        allowedOrigins: ['https://collab-kasadis-gem.summitflow.dev'],
        phoneHosts: [],
        access: null,
        usersFile,
      } as never,
      router,
      fakeTerminals,
      createStaticSite(join(dir, 'static')),
      {
        verify: async () => ({
          ok: true,
          identity: { email: verifiedEmail, viaCloudflare: true },
          expiresAt: Date.now() + 600_000,
        }),
      } as never,
      users,
    )
    await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve))
    const addr = server.address() as { port: number }
    baseUrl = `http://127.0.0.1:${addr.port}`
    closeServer = () => new Promise<void>((resolve) => server.close(() => resolve()))
  })

  afterEach(async () => {
    if (closeServer) await closeServer()
    store.close()
    rmSync(dir, { recursive: true, force: true })
  })

  const req = (path: string, init: RequestInit = {}) =>
    fetch(`${baseUrl}${path}`, {
      ...init,
      headers: {
        host: 'collab-kasadis-gem.summitflow.dev',
        origin: 'https://collab-kasadis-gem.summitflow.dev',
        'cf-ray': 'test-ray',
        'content-type': 'application/json',
        ...(init.headers ?? {}),
      },
    })

  it('prevents overlong Fleet names and keeps browser-only invites out of guest management', async () => {
    const invite = (deviceSlug: string) =>
      req('/api/collab/invites', {
        method: 'POST',
        body: JSON.stringify({ name: 'Guest', email: 'guest@example.test', deviceSlug }),
      })
    expect((await invite('a'.repeat(26))).status).toBe(422)
    expect(cf.synced).toHaveLength(0)
    const result = await invite('a'.repeat(25))
    expect(result.status).toBe(200)
    const {
      invite: { id },
    } = (await result.json()) as { invite: { id: string } }
    verifiedEmail = 'guest@example.test'
    const setup = await req(`/api/invites/${id}/setup`, {
      method: 'POST',
      body: JSON.stringify({ browserOnly: true }),
    })
    expect(setup.status).toBe(200)
    expect(store.getCollabInvite(id)?.enrolled_device).toBeNull()
  })

  it('runs the full invite -> immediate access -> setup -> bundle -> enroll -> approve -> revoke lifecycle', async () => {
    // 1. Owner invites Nate with selected project scope + peer linking.
    const createRes = await req('/api/collab/invites', {
      method: 'POST',
      body: JSON.stringify({
        email: 'teammate@example.org',
        name: 'Nate Freeman',
        role: 'collaborator',
        deviceSlug: 'nate-mbp',
        permissions: {
          hosts: ['collab-kasadis-gem'],
          projects: ['seeyousunday'],
          interactiveTerminals: true,
          managePreviews: true,
          linkPeerHub: true,
        },
      }),
    })
    expect(createRes.status).toBe(200)
    expect(userChangedCalls).toEqual([])
    const created = (await createRes.json()) as {
      invite: { id: string; peerHostname: string; inviteUrl: string; status: string }
      cloudflare: { policySynced: boolean; tunnelProvisioned: boolean }
    }
    expect(created.invite.status).toBe('pending')
    expect(created.invite.peerHostname).toBeNull()
    expect(created.cloudflare.policySynced).toBe(true)
    expect(created.cloudflare.tunnelProvisioned).toBe(false)
    expect(cf.synced).toContainEqual({ email: 'teammate@example.org', action: 'add' })

    // 2. Nate immediately gets scoped browser access without restart (Option 2A).
    verifiedEmail = 'teammate@example.org'
    const allowedPreview = await req('/api/previews', {
      method: 'POST',
      body: JSON.stringify({ project_id: 'seeyousunday', slug: 'map' }),
    })
    expect(allowedPreview.status).toBe(200)
    const deniedPreview = await req('/api/previews', {
      method: 'POST',
      body: JSON.stringify({ project_id: 'private-proj', slug: 'secret' }),
    })
    expect(deniedPreview.status).toBe(403)

    // Collaborator cannot access owner-only /api/collab management endpoint.
    const adminAttempt = await req('/api/collab')
    expect(adminAttempt.status).toBe(403)
    expect((await req('/api/collab/release')).status).toBe(403)

    // 3. Nate opens his invite and generates tailored macOS Lima agent instructions.
    const setupRes = await req(`/api/invites/${created.invite.id}/setup`, {
      method: 'POST',
      body: JSON.stringify({
        os: 'macos',
        vmMode: 'fresh_vm',
        deviceSlug: 'nate-mbp',
        domainMode: 'host',
      }),
    })
    expect(setupRes.status).toBe(200)
    const setup = (await setupRes.json()) as {
      agentPrompt: string
      bundleFilename: string
      invite: { status: string }
    }
    expect(setup.invite.status).toBe('setup')
    expect(setup.bundleFilename).toBe('aico-join-nate-mbp.json')
    expect(setup.agentPrompt).toContain('Lima')
    expect(setup.agentPrompt).toContain('on the Mac, outside the VM')
    expect(setup.agentPrompt).toContain('Setup Assist')
    expect(setup.agentPrompt).toContain('managed Fleet guest')
    expect(setup.agentPrompt).toContain('Fleet enrollment pending until the offer is ready')
    expect(setup.agentPrompt).toContain('Download Mac kit')
    expect(setup.agentPrompt).toContain('bash setup-assist-fleet.sh prepare')
    expect(setup.agentPrompt).toContain(
      'explicit approval before running bash setup-assist-fleet.sh finish',
    )
    expect(setup.agentPrompt).toContain('New session → Runs on → collab-nate-mbp')
    expect(setup.agentPrompt).toContain('SeeYouSunday')
    expect(setup.agentPrompt).not.toContain('collab-nate-mbp.summitflow.dev')

    // A historical invite can retain an existing Fleet endpoint, but its
    // browser route and tunnel credentials never return in a regenerated kit.
    store.updateCollabInvite(created.invite.id, {
      tunnel_id: 'tun-nate-mbp',
      peer_hostname: 'collab-nate-mbp.summitflow.dev',
      fleet_hostname: 'fleet-nate-mbp.summitflow.dev',
    })
    const repeated = await req(`/api/invites/${created.invite.id}/setup`, {
      method: 'POST',
      body: JSON.stringify({ domainMode: 'host', deviceSlug: 'nate-mbp' }),
    })
    expect(repeated.status).toBe(200)
    expect(await repeated.text()).not.toContain('collab-nate-mbp.summitflow.dev')
    const bundleRes = await req(`/api/invites/${created.invite.id}/bundle`)
    expect(bundleRes.status).toBe(200)
    expect(bundleRes.headers.get('cache-control')).toBe('no-store')
    const bundle = (await bundleRes.json()) as {
      cloudflare: { tunnelToken: string }
      peerName: string
      remoteHub: { publicKey: string }
      users: { users: { email: string; role: string; permissions?: Record<string, unknown> }[] }
    }
    expect(bundle.peerName).toBe('collab-nate-mbp')
    expect(bundle.cloudflare).toEqual({})
    expect(bundle.remoteHub).toEqual({ url: 'https://collab-kasadis-gem.summitflow.dev' })
    expect(bundle).toMatchObject({ fleetMode: 'managed', identity: { hosts: {} } })
    // Peer bundle writes explicit least-privilege collaborator permissions (never omitted/fail-open).
    const remoteOwnerEntry = bundle.users.users.find((u) => u.email === 'owner@example.org')
    expect(remoteOwnerEntry).toMatchObject({
      role: 'collaborator',
      permissions: {
        projects: ['seeyousunday'],
        hosts: ['collab-nate-mbp'],
        interactiveTerminals: false,
        managePreviews: false,
        linkPeerHub: false,
        viewChanges: true,
        reviewChanges: true,
        yourSessions: 'hidden',
        yourSessionsByProject: {},
      },
    })

    // 5. Nate's agent outputs aico-peer:... and Nate submits it to enroll.
    const pairingPayload = Buffer.from(
      JSON.stringify({
        name: 'collab-nate-mbp',
        publicKey: NATE_PUBKEY,
        code: 'ABCD-1234-EF56',
      }),
      'utf8',
    ).toString('base64url')
    const enrollRes = await req(`/api/invites/${created.invite.id}/enroll`, {
      method: 'POST',
      body: JSON.stringify({ pairingString: `aico-peer:${pairingPayload}` }),
    })
    expect(enrollRes.status).toBe(200)
    const enrolled = (await enrollRes.json()) as {
      invite: { status: string; enrolledPublicKey: string; enrolledCode: string }
    }
    expect(enrolled.invite.status).toBe('enrolled')
    expect(enrolled.invite.enrolledPublicKey).toBe(NATE_PUBKEY)
    expect(enrolled.invite.enrolledCode).toBe('ABCD-1234-EF56')

    // 6. Owner clicks Approve & Pair -> pins key + adds WAN peerHub.
    verifiedEmail = 'owner@example.org'
    const approveRes = await req(`/api/collab/invites/${created.invite.id}/approve`, {
      method: 'POST',
      body: '{}',
    })
    expect(approveRes.status).toBe(200)
    const approved = (await approveRes.json()) as {
      invite: { status: string }
      peerName: string
      pin: { pinned: boolean }
      fleet: {
        updated: boolean
        localPort: number
        tunnelHostname: string
        forwarder: { unitName: string; localPort: number; command: string; systemdUnit: string }
      }
      forwarder: { unitName: string; localPort: number; command: string; systemdUnit: string }
    }
    expect(approved.invite.status).toBe('paired')
    expect(approved.pin.pinned).toBe(true)
    expect(approved.fleet.updated).toBe(true)
    expect(approved.fleet.localPort).toBe(17449)
    expect(approved.fleet.tunnelHostname).toBe('fleet-nate-mbp.summitflow.dev')
    expect(approved.forwarder.command).toBe(
      'cloudflared access tcp --hostname fleet-nate-mbp.summitflow.dev --url 127.0.0.1:17449',
    )
    expect(approved.forwarder.systemdUnit).toContain(
      'ExecStart=/usr/bin/cloudflared access tcp --hostname fleet-nate-mbp.summitflow.dev --url 127.0.0.1:17449',
    )
    expect(JSON.parse(readFileSync(allowlistPath, 'utf8')).usedAskIds).toEqual([])
    const pinsDoc = JSON.parse(readFileSync(allowlistPath, 'utf8')) as {
      pins: { name: string; publicKey: string }[]
    }
    expect(pinsDoc.pins).toContainEqual({
      name: 'collab-nate-mbp',
      publicKey: NATE_PUBKEY,
      role: 'collaborator',
    })
    const fleetDoc = JSON.parse(readFileSync(fleetConfigPath, 'utf8')) as {
      peers: {
        name: string
        endpoint: { address: string; port: number }
        wan: boolean
        peerHub: boolean
        tunnelHostname: string
      }[]
    }
    expect(fleetDoc.peers[0]).toMatchObject({
      name: 'collab-nate-mbp',
      endpoint: { address: '127.0.0.1', port: 17449 },
      wan: true,
      peerHub: true,
      tunnelHostname: 'fleet-nate-mbp.summitflow.dev',
    })
    expect(fleetDoc.peers[0]).not.toHaveProperty('dial')

    // 7. Owner updates Nate's permissions live to disable managePreviews.
    const patchRes = await req(`/api/collab/users/${encodeURIComponent('teammate@example.org')}`, {
      method: 'PATCH',
      body: JSON.stringify({
        permissions: {
          projects: ['seeyousunday'],
          interactiveTerminals: false,
          managePreviews: false,
          linkPeerHub: true,
        },
      }),
    })
    expect(patchRes.status).toBe(200)
    verifiedEmail = 'teammate@example.org'
    const blockedPreview = await req('/api/previews', {
      method: 'POST',
      body: JSON.stringify({ project_id: 'seeyousunday', slug: 'blocked' }),
    })
    expect(blockedPreview.status).toBe(403)

    // 8. Owner revokes Nate -> removed from users.json, CF policy, fleet pins, WAN peer, and tunnel.
    verifiedEmail = 'owner@example.org'
    const revokeRes = await req(`/api/collab/users/${encodeURIComponent('teammate@example.org')}`, {
      method: 'DELETE',
    })
    expect(revokeRes.status).toBe(200)
    expect(cf.synced).toContainEqual({ email: 'teammate@example.org', action: 'remove' })
    expect(cf.deletedTunnels).toHaveLength(1)
    expect(cf.deletedTunnels[0]?.tunnelId).toBe('tun-nate-mbp')
    expect(userChangedCalls).toContain('teammate@example.org')
    const pinsAfter = JSON.parse(readFileSync(allowlistPath, 'utf8')) as { pins: unknown[] }
    expect(pinsAfter.pins).toHaveLength(0)
    const fleetAfter = JSON.parse(readFileSync(fleetConfigPath, 'utf8')) as { peers: unknown[] }
    expect(fleetAfter.peers).toHaveLength(0)

    // Last owner cannot be revoked.
    const selfRevoke = await req(`/api/collab/users/${encodeURIComponent('owner@example.org')}`, {
      method: 'DELETE',
    })
    expect(selfRevoke.status).toBe(409)
  })

  it('supports bring-your-own-domain (Option 3A) and Windows/Linux setup prompts', async () => {
    const createRes = await req('/api/collab/invites', {
      method: 'POST',
      body: JSON.stringify({
        email: 'alex@example.com',
        name: 'Alex',
        domainMode: 'custom',
      }),
    })
    const { invite } = (await createRes.json()) as { invite: { id: string } }
    verifiedEmail = 'alex@example.com'

    const setupRes = await req(`/api/invites/${invite.id}/setup`, {
      method: 'POST',
      body: JSON.stringify({
        os: 'windows',
        vmMode: 'fresh_vm',
        deviceSlug: 'alex-win',
        domainMode: 'custom',
        customDomain: 'alexdev.org',
      }),
    })
    expect(setupRes.status).toBe(200)
    const setup = (await setupRes.json()) as {
      agentPrompt: string
      invite: { peerHostname: string; domainMode: string }
    }
    expect(setup.invite.domainMode).toBe('custom')
    expect(setup.invite.peerHostname).toBe('collab-alex-win.alexdev.org')
    expect(setup.agentPrompt).toContain('WSL2')
    expect(setup.agentPrompt).toContain('alexdev.org')
    expect(setup.agentPrompt).toContain('collab-join.sh')
    const bundle = await req(`/api/invites/${invite.id}/bundle`)
    expect(bundle.status).toBe(200)
    expect(await bundle.json()).toMatchObject({ fleetMode: 'peer' })
  })

  it('enforces default-deny on unmarked /api/* routes, preview port bounds, and review change_key prefix', async () => {
    await req('/api/collab/invites', {
      method: 'POST',
      body: JSON.stringify({
        email: 'scoped@example.com',
        name: 'Scoped',
        role: 'collaborator',
        permissions: {
          projects: ['seeyousunday'],
          hosts: ['collab-kasadis-gem'],
          interactiveTerminals: true,
          managePreviews: true,
          linkPeerHub: false,
          viewChanges: true,
          reviewChanges: true,
        },
      }),
    })

    // Owner reaches unmarked /api/personal-secret, collaborator gets 403 owner_required.
    expect((await req('/api/personal-secret')).status).toBe(200)
    verifiedEmail = 'scoped@example.com'
    const deniedPersonal = await req('/api/personal-secret')
    expect(deniedPersonal.status).toBe(403)
    expect(await deniedPersonal.json()).toMatchObject({ error: 'owner_required' })

    // Preview port outside 3100..3199 is refused for collaborators, inside is allowed.
    const badPort = await req('/api/previews', {
      method: 'POST',
      body: JSON.stringify({ project_id: 'seeyousunday', slug: 'badport', port: 3002 }),
    })
    expect(badPort.status).toBe(403)

    const goodPort = await req('/api/previews', {
      method: 'POST',
      body: JSON.stringify({ project_id: 'seeyousunday', slug: 'okport', port: 3105 }),
    })
    expect(goodPort.status).toBe(200)

    // Review change_key must match project_id prefix.
    const mismatchReview = await req('/api/changes/review', {
      method: 'POST',
      body: JSON.stringify({
        project_id: 'seeyousunday',
        change_key: 'private-proj:deadbeef',
        status: 'reviewed',
      }),
    })
    expect(mismatchReview.status).toBe(422)
  })

  it('keeps VM reservations across user edits, revocation and peer enrollment', async () => {
    const dedicatedHosts = {
      'collab-hosted': 'assigned@example.com',
      'collab-kasadis-gem': 'assigned@example.com',
    }
    users.replace({ users: users.list(), dedicatedHosts })
    const invite = (email: string, deviceSlug: string, hosts: string[] | 'all') =>
      req('/api/collab/invites', {
        method: 'POST',
        body: JSON.stringify({
          email,
          name: 'Test',
          deviceSlug,
          permissions: { hosts, projects: 'all', managePreviews: true, linkPeerHub: true },
        }),
      })
    expect((await invite('other@example.com', 'other', ['collab-hosted'])).status).toBe(409)
    expect((await invite('assigned@example.com', 'hosted', ['collab-hosted'])).status).toBe(409)
    expect((await invite('assigned@example.com', 'mac', ['collab-hosted'])).status).toBe(200)
    const created = await invite('other@example.com', 'other', 'all')
    expect(created.status).toBe(200)
    const {
      invite: { id },
    } = (await created.json()) as { invite: { id: string } }
    const patch = await req('/api/collab/users/other%40example.com', {
      method: 'PATCH',
      body: JSON.stringify({ permissions: { hosts: ['collab-hosted'] } }),
    })
    expect(patch.status).toBe(409)
    const preview = await req('/api/previews', {
      method: 'POST',
      body: JSON.stringify({ project_id: 'seeyousunday', slug: 'project-test' }),
    })
    expect(preview.status).toBe(200)
    const previewId = ((await preview.json()) as { id: string }).id
    verifiedEmail = 'other@example.com'
    expect(await (await req('/api/previews')).json()).toMatchObject({ total: 0 })
    expect(
      (await req(`/api/previews/${encodeURIComponent(previewId)}`, { method: 'DELETE' })).status,
    ).toBe(403)
    expect(
      (
        await req('/api/previews', {
          method: 'POST',
          body: JSON.stringify({ project_id: 'seeyousunday', slug: 'other' }),
        })
      ).status,
    ).toBe(403)
    for (const action of ['setup', 'enroll']) {
      const response = await req(`/api/invites/${id}/${action}`, {
        method: 'POST',
        body: JSON.stringify({ deviceSlug: 'Collab-HOSTED', publicKey: NATE_PUBKEY }),
      })
      expect(response.status).toBe(409)
    }
    verifiedEmail = 'owner@example.org'
    expect(
      (await req('/api/collab/users/assigned%40example.com', { method: 'DELETE' })).status,
    ).toBe(200)
    expect(await (await req('/api/collab')).json()).toMatchObject({ dedicatedHosts })
    expect(loadUsersConfig(usersFile)?.dedicatedHosts).toEqual(dedicatedHosts)
  })

  it('accepts a one-way peer without requiring a reverse TCP forwarder on the inviting hub', async () => {
    const response = await req('/api/collab/invites', {
      method: 'POST',
      body: JSON.stringify({ email: 'guest@example.com', name: 'Guest', deviceSlug: 'mobile' }),
    })
    const { invite } = (await response.json()) as { invite: { id: string } }
    verifiedEmail = 'guest@example.com'
    const pairing = JSON.stringify({ name: 'collab-mobile', publicKey: NATE_PUBKEY, dial: true })
    const enrolled = await req(`/api/invites/${invite.id}/enroll`, {
      method: 'POST',
      body: JSON.stringify({
        pairingString: `aico-peer:${Buffer.from(pairing).toString('base64url')}`,
      }),
    })
    expect(enrolled.status).toBe(200)
    expect(store.collabPeerDials(invite.id)).toBe(true)
    verifiedEmail = 'owner@example.org'
    // The privileged Fleet CLI has already installed the exact approved pin.
    // Aico web has read access only and must not try to replace the file.
    const pin = { name: 'collab-mobile', publicKey: NATE_PUBKEY, role: 'collaborator' }
    const existing = JSON.stringify({ pins: [pin], usedAskIds: ['used'] })
    writeFileSync(allowlistPath, existing)
    const approved = await req(`/api/collab/invites/${invite.id}/approve`, { method: 'POST' })
    expect(approved.status).toBe(200)
    expect(readFileSync(allowlistPath, 'utf8')).toBe(existing)
    expect(await approved.json()).not.toHaveProperty('forwarder')
    expect(JSON.parse(readFileSync(fleetConfigPath, 'utf8')).peers).toMatchObject([
      { name: 'collab-mobile', wan: true, peerHub: true, dial: false, databases: ['web'] },
    ])
  })

  it('never converts a manager pin or a control-only route to web sync on approval', async () => {
    const created = await req('/api/collab/invites', {
      method: 'POST',
      body: JSON.stringify({ email: 'guest@example.com', name: 'Guest', deviceSlug: 'mobile' }),
    })
    const { invite } = (await created.json()) as { invite: { id: string } }
    verifiedEmail = 'guest@example.com'
    const enrollment = await req(`/api/invites/${invite.id}/enroll`, {
      method: 'POST',
      body: JSON.stringify({ deviceSlug: 'mobile', publicKey: NATE_PUBKEY }),
    })
    expect(enrollment.status).toBe(200)
    verifiedEmail = 'owner@example.org'
    const name = 'collab-mobile'
    const pin = {
      name,
      publicKey: NATE_PUBKEY,
      role: 'collaborator',
      manage: { guest: 'collab-kasadis-gem', expiresAt: null },
    }
    const peer = {
      name,
      peerHub: true,
      wan: true,
      dial: true,
      personal: false,
      databases: [],
      tools: [],
      endpoint: { address: '127.0.0.1', port: 17449 },
    }
    for (const pinned of [true, false]) {
      const pins = JSON.stringify({ pins: pinned ? [pin] : [], usedAskIds: ['used'] })
      const fleet = JSON.stringify({ peers: pinned ? [] : [peer] })
      writeFileSync(allowlistPath, pins)
      writeFileSync(fleetConfigPath, fleet)
      const approval = await req(`/api/collab/invites/${invite.id}/approve`, { method: 'POST' })
      expect(approval.ok).toBe(false)
      expect(readFileSync(allowlistPath, 'utf8')).toBe(pins)
      expect(readFileSync(fleetConfigPath, 'utf8')).toBe(fleet)
    }
    expect(upsertFleetWanPeer(fleetConfigPath, name, 'fleet.example.com').updated).toBe(false)
    expect(JSON.parse(readFileSync(fleetConfigPath, 'utf8')).peers).toEqual([peer])
  })

  it('refuses hub-name slug hijack, locks provisioned deviceSlug on /setup, and rejects re-enroll after paired', async () => {
    const created = (await (
      await req('/api/collab/invites', {
        method: 'POST',
        body: JSON.stringify({
          email: 'nate@example.com',
          name: 'Nate',
          deviceSlug: 'nate-box',
          domainMode: 'host',
        }),
      })
    ).json()) as { invite: { id: string } }

    verifiedEmail = 'nate@example.com'
    // Collaborator attempting hub's own slug is rejected with 409.
    const hubHijack = await req(`/api/invites/${created.invite.id}/setup`, {
      method: 'POST',
      body: JSON.stringify({ deviceSlug: 'kasadis-gem', domainMode: 'host' }),
    })
    expect(hubHijack.status).toBe(409)

    // Reject a different VM instead of silently returning a bundle for the first one.
    for (const [action, fields] of [
      ['setup', { domainMode: 'host' }],
      ['setup', { domainMode: 'custom', customDomain: 'nate.example.com' }],
      ['enroll', { publicKey: NATE_PUBKEY, dial: true }],
    ] as const) {
      const mismatch = await req(`/api/invites/${created.invite.id}/${action}`, {
        method: 'POST',
        body: JSON.stringify({ deviceSlug: 'other-box', ...fields }),
      })
      expect(mismatch.status).toBe(409)
      expect(await mismatch.text()).toContain('collab-nate-box')
    }
    const setupRes = await req(`/api/invites/${created.invite.id}/setup`, {
      method: 'POST',
      body: JSON.stringify({ os: 'macos', vmMode: 'existing_vm', domainMode: 'host' }),
    })
    expect(setupRes.status).toBe(200)
    const command =
      './scripts/collab-join.sh --existing-vm collab-nate-box --bundle ~/Downloads/aico-join-nate-box.json'
    for (const response of [setupRes, await req(`/api/invites/${created.invite.id}`)]) {
      const setup = (await response.json()) as { agentPrompt: string }
      expect(setup).toMatchObject({
        invite: { deviceSlug: 'nate-box' },
        manualCommand: command,
        agentPrompt: expect.stringContaining(command),
      })
      expect(setup.agentPrompt).toContain('already healthy in this VM, go straight to enrollment')
      expect(setup.agentPrompt).toContain('bash setup-assist-fleet.sh prepare')
    }

    // Enroll + approve, then attempting to re-enroll after paired returns 409.
    const enroll1 = await req(`/api/invites/${created.invite.id}/enroll`, {
      method: 'POST',
      body: JSON.stringify({ publicKey: NATE_PUBKEY, deviceSlug: 'nate-box', dial: true }),
    })
    expect(enroll1.status).toBe(200)

    verifiedEmail = 'owner@example.org'
    expect(
      (await req(`/api/collab/invites/${created.invite.id}/approve`, { method: 'POST' })).status,
    ).toBe(200)

    verifiedEmail = 'nate@example.com'
    const reEnroll = await req(`/api/invites/${created.invite.id}/enroll`, {
      method: 'POST',
      body: JSON.stringify({ publicKey: TEST_PUBKEY, deviceSlug: 'nate-box' }),
    })
    expect(reEnroll.status).toBe(409)
  })

  it('merges partial PATCH permissions, syncs live permissions onto invites, and fails approve when pin fails', async () => {
    const created = (await (
      await req('/api/collab/invites', {
        method: 'POST',
        body: JSON.stringify({
          email: 'live@example.com',
          name: 'Live User',
          deviceSlug: 'live-dev',
          permissions: {
            projects: ['seeyousunday'],
            interactiveTerminals: false,
            managePreviews: true,
            linkPeerHub: true,
          },
        }),
      })
    ).json()) as { invite: { id: string } }

    // Partial PATCH only turns off linkPeerHub: projects & interactiveTerminals stay intact!
    const patched = await req(`/api/collab/users/${encodeURIComponent('live@example.com')}`, {
      method: 'PATCH',
      body: JSON.stringify({ permissions: { linkPeerHub: false } }),
    })
    expect(patched.status).toBe(200)
    const patchedJson = (await patched.json()) as {
      user: {
        permissions: {
          projects: string[]
          hosts: 'all' | string[]
          interactiveTerminals: boolean
          managePreviews: boolean
          linkPeerHub: boolean
          viewChanges: boolean
          reviewChanges: boolean
          yourSessions: string
          yourSessionsByProject: Record<string, string>
        }
      }
    }
    expect(patchedJson.user.permissions).toEqual({
      projects: ['seeyousunday'],
      hosts: [],
      interactiveTerminals: false,
      managePreviews: true,
      linkPeerHub: false,
      viewChanges: false,
      reviewChanges: false,
      yourSessions: 'hidden',
      yourSessionsByProject: {},
    })

    // Partial PATCH updates yourSessions, yourSessionsByProject, viewChanges, reviewChanges cleanly.
    const visPatched = await req(`/api/collab/users/${encodeURIComponent('live@example.com')}`, {
      method: 'PATCH',
      body: JSON.stringify({
        permissions: {
          viewChanges: true,
          reviewChanges: true,
          yourSessions: 'watch',
          yourSessionsByProject: { seeyousunday: 'join' },
        },
      }),
    })
    expect(visPatched.status).toBe(200)
    const visPatchedBody = (await visPatched.json()) as {
      user: { permissions: Record<string, unknown> }
    }
    expect(visPatchedBody.user.permissions).toMatchObject({
      projects: ['seeyousunday'],
      viewChanges: true,
      reviewChanges: true,
      yourSessions: 'watch',
      yourSessionsByProject: { seeyousunday: 'join' },
    })

    // Live permissions immediately apply to /api/invites/:id and block /bundle and /enroll.
    verifiedEmail = 'live@example.com'
    const invDetail = (await (await req(`/api/invites/${created.invite.id}`)).json()) as {
      invite: { permissions: { linkPeerHub: boolean; interactiveTerminals: boolean } }
    }
    expect(invDetail.invite.permissions.linkPeerHub).toBe(false)
    expect(invDetail.invite.permissions.interactiveTerminals).toBe(false)
    expect((await req(`/api/invites/${created.invite.id}/bundle`)).status).toBe(403)
    expect(
      (
        await req(`/api/invites/${created.invite.id}/enroll`, {
          method: 'POST',
          body: JSON.stringify({ publicKey: NATE_PUBKEY, deviceSlug: 'live-dev', dial: true }),
        })
      ).status,
    ).toBe(403)

    // Re-enable linkPeerHub, enroll, then make allowlistPath unwritable (a directory) -> approve returns 500, stays enrolled!
    verifiedEmail = 'owner@example.org'
    await req(`/api/collab/users/${encodeURIComponent('live@example.com')}`, {
      method: 'PATCH',
      body: JSON.stringify({ permissions: { linkPeerHub: true } }),
    })
    verifiedEmail = 'live@example.com'
    expect(
      (
        await req(`/api/invites/${created.invite.id}/enroll`, {
          method: 'POST',
          body: JSON.stringify({ publicKey: NATE_PUBKEY, deviceSlug: 'live-dev', dial: true }),
        })
      ).status,
    ).toBe(200)

    mkdirSync(allowlistPath, { recursive: true })
    verifiedEmail = 'owner@example.org'
    const badApprove = await req(`/api/collab/invites/${created.invite.id}/approve`, {
      method: 'POST',
    })
    expect(badApprove.status).toBe(500)
    expect(store.getCollabInvite(created.invite.id)?.status).toBe('enrolled')
  })

  it('persists permissions.hosts on invite + partial PATCH and exposes filtered availableHosts on GET /api/collab', async () => {
    writeFileSync(
      fleetConfigPath,
      JSON.stringify({
        machine: 'davion-sidarli',
        peers: [
          { name: 'davion-sidarli', endpoint: { address: '192.168.86.10', port: 7449 } },
          { name: 'aico', endpoint: { address: '192.168.86.59', port: 7449 } },
          { name: 'agent-work', endpoint: { address: '192.168.86.60', port: 7449 } },
          { name: 'collab-shared-vm', endpoint: { address: '192.168.86.99', port: 7449 } },
          {
            name: 'partner-box',
            endpoint: { address: '127.0.0.1', port: 17449 },
            wan: true,
            peerHub: true,
          },
        ],
      }),
    )

    const createRes = await req('/api/collab/invites', {
      method: 'POST',
      body: JSON.stringify({
        email: 'pinned@example.com',
        name: 'Pinned User',
        deviceSlug: 'pinned-box',
        permissions: {
          projects: ['seeyousunday'],
          hosts: ['collab-kasadis-gem', 'collab-extra'],
          interactiveTerminals: true,
          managePreviews: true,
          linkPeerHub: false,
        },
      }),
    })
    expect(createRes.status).toBe(200)
    const created = (await createRes.json()) as {
      invite: { permissions: { hosts: string[] } }
    }
    expect(created.invite.permissions.hosts).toEqual(['collab-kasadis-gem', 'collab-extra'])

    // Partial PATCH preserves permissions.hosts while updating managePreviews.
    const patchRes = await req(`/api/collab/users/${encodeURIComponent('pinned@example.com')}`, {
      method: 'PATCH',
      body: JSON.stringify({ permissions: { managePreviews: false } }),
    })
    expect(patchRes.status).toBe(200)
    const patched = (await patchRes.json()) as {
      user: { permissions: { hosts: string[]; managePreviews: boolean } }
    }
    expect(patched.user.permissions.hosts).toEqual(['collab-kasadis-gem', 'collab-extra'])
    expect(patched.user.permissions.managePreviews).toBe(false)

    // GET /api/collab returns availableHosts with collab/peerHub hosts and excludes davion-sidarli/aico/agent-work.
    const overviewRes = await req('/api/collab')
    expect(overviewRes.status).toBe(200)
    const overview = (await overviewRes.json()) as {
      availableHosts: string[]
      hub: {
        personalHost: boolean
        interactiveCollabAllowed: boolean
        browserSignInConfigured: boolean
      }
    }
    expect(overview.hub.personalHost).toBe(false)
    expect(overview.hub.interactiveCollabAllowed).toBe(true)
    expect(overview.hub.browserSignInConfigured).toBe(true)
    expect(overview.availableHosts).toEqual([
      'collab-extra',
      'collab-kasadis-gem',
      'collab-shared-vm',
      'partner-box',
    ])
    expect(overview.availableHosts).not.toContain('davion-sidarli')
    expect(overview.availableHosts).not.toContain('aico')
    expect(overview.availableHosts).not.toContain('agent-work')
  })

  it('gives omitted-permissions invites explicit least-privilege defaults while failing closed on corrupt stored permissions', async () => {
    const createRes = await req('/api/collab/invites', {
      method: 'POST',
      body: JSON.stringify({
        email: 'defaults@example.com',
        name: 'Defaults User',
      }),
    })
    expect(createRes.status).toBe(200)
    const created = (await createRes.json()) as {
      invite: { id: string; permissions: Record<string, unknown> }
    }
    expect(created.invite.permissions).toEqual({
      projects: [],
      hosts: [],
      interactiveTerminals: false,
      managePreviews: false,
      linkPeerHub: true,
      viewChanges: true,
      reviewChanges: true,
      yourSessions: 'hidden',
      yourSessionsByProject: {},
    })

    // Corrupt stored invite permissions_json (for a user not in live users.json) fails closed.
    store.createCollabInvite({
      id: 'corrupt-invite-id',
      email: 'corrupt@example.com',
      name: 'Corrupt',
      role: 'collaborator',
      permissionsJson: '{not valid json',
      deviceSlug: 'corrupt-dev',
      domainMode: 'host',
      peerHostname: null,
      fleetHostname: null,
      previewHostname: null,
      tunnelId: null,
      accessAppId: null,
      accessAud: null,
      createdByEmail: 'owner@example.org',
      expiresAt: new Date(Date.now() + 86_400_000).toISOString(),
    })
    const overviewRes = await req('/api/collab')
    const overview = (await overviewRes.json()) as {
      invites: { id: string; permissions: Record<string, unknown> }[]
    }
    const corrupt = overview.invites.find((inv) => inv.id === 'corrupt-invite-id')
    expect(corrupt?.permissions).toEqual({
      projects: [],
      hosts: [],
      interactiveTerminals: false,
      managePreviews: false,
      linkPeerHub: false,
      viewChanges: false,
      reviewChanges: false,
      yourSessions: 'hidden',
      yourSessionsByProject: {},
    })
  })

  it('allocates deterministic local forwarder ports (17449+) with tunnelHostname in upsertFleetWanPeer', () => {
    const first = upsertFleetWanPeer(
      fleetConfigPath,
      'collab-nate-mbp',
      'fleet-nate-mbp.summitflow.dev',
    )
    expect(first.updated).toBe(true)
    expect(first.localPort).toBe(17449)
    expect(first.tunnelHostname).toBe('fleet-nate-mbp.summitflow.dev')
    expect(first.forwarder?.command).toBe(
      'cloudflared access tcp --hostname fleet-nate-mbp.summitflow.dev --url 127.0.0.1:17449',
    )
    expect(first.forwarder?.unitName).toBe('cloudflared-fleet-collab-nate-mbp.service')

    const second = upsertFleetWanPeer(
      fleetConfigPath,
      'collab-alex-vm',
      'fleet-alex-vm.summitflow.dev',
    )
    expect(second.updated).toBe(true)
    expect(second.localPort).toBe(17450)
    expect(second.forwarder?.command).toBe(
      'cloudflared access tcp --hostname fleet-alex-vm.summitflow.dev --url 127.0.0.1:17450',
    )

    // Re-upserting the first peer keeps its existing allocated port deterministically.
    const repeat = upsertFleetWanPeer(
      fleetConfigPath,
      'collab-nate-mbp',
      'fleet-nate-mbp.summitflow.dev',
    )
    expect(repeat.updated).toBe(true)
    expect(repeat.localPort).toBe(17449)

    const doc = JSON.parse(readFileSync(fleetConfigPath, 'utf8')) as {
      peers: {
        name: string
        endpoint: { address: string; port: number }
        wan: boolean
        peerHub: boolean
        tunnelHostname: string
      }[]
    }
    expect(doc.peers).toEqual([
      {
        name: 'collab-nate-mbp',
        endpoint: { address: '127.0.0.1', port: 17449 },
        wan: true,
        peerHub: true,
        databases: ['web'],
        tunnelHostname: 'fleet-nate-mbp.summitflow.dev',
      },
      {
        name: 'collab-alex-vm',
        endpoint: { address: '127.0.0.1', port: 17450 },
        wan: true,
        peerHub: true,
        databases: ['web'],
        tunnelHostname: 'fleet-alex-vm.summitflow.dev',
      },
    ])
  })
})

it('keeps Cloudflare invite automation limited to policy sync and legacy cleanup', () => {
  const client = createCollabCloudflareClient({
    accountId: 'account',
    zoneId: 'zone',
    domain: 'example.org',
    accessPolicyId: 'policy',
    tokenFile: 'unused',
  })
  expect(client).not.toHaveProperty('ensurePeerTunnel')
  expect(client).not.toHaveProperty('getTunnelToken')
  expect(client.deletePeerTunnel).toBeTypeOf('function')
})

describe('ensureOwnerSeeded localhost refusal and workbench/terminal project scope enforcement', () => {
  it('refuses invite creation from localhost when users.json is empty and user has no email', async () => {
    const dir = mkdtempSync(join(tmpdir(), 'aico-seed-'))
    const store = new WebStore(join(dir, 'web.db'), { hostName: 'collab-local' })
    const registry = new Registry(openTasksDb(join(dir, 'tasks.db')))
    const users = new UserDirectory(null)
    const router = new Router()
    registerCollabRoutes(router, {
      store,
      users,
      usersFile: join(dir, 'users.json'),
      registry,
      hostName: 'collab-local',
      publicHost: null,
      accessTeamDomain: null,
      cloudflare: makeFakeCloudflare().client,
    })

    const server = createWebServer(
      {
        allowedHostnames: ['127.0.0.1', 'localhost'],
        allowedOrigins: ['http://127.0.0.1'],
        phoneHosts: [],
        access: null,
      },
      router,
      { serve: vi.fn(), stop: vi.fn() } as never,
      undefined,
      {
        verify: async () => ({
          ok: true,
          identity: { viaCloudflare: false, email: null },
          expiresAt: null,
        }),
      } as never,
      users,
    )
    await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve))
    const { port } = server.address() as { port: number }
    try {
      const res = await fetch(`http://127.0.0.1:${port}/api/collab/invites`, {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({ email: 'nate@example.com', name: 'Nate' }),
      })
      expect(res.status).toBe(400)
      expect(await res.json()).toMatchObject({
        detail: expect.stringContaining('Configure at least one owner email'),
      })
    } finally {
      await new Promise<void>((resolve) => server.close(() => resolve()))
      store.close()
      rmSync(dir, { recursive: true, force: true })
    }
  })

  async function scopedHub(now = Date.now, standby = false, localHostName = 'collab-gem') {
    const dir = mkdtempSync(join(tmpdir(), 'aico-scope-'))
    const store = new WebStore(join(dir, 'web.db'), { hostName: localHostName })
    const registry = new Registry(openTasksDb(join(dir, 'tasks.db')))
    registry.register({ id: 'seeyousunday', root: dir, name: 'SeeYouSunday' })
    registry.register({ id: 'private-proj', root: dir, name: 'Private' })

    const tether = new FakeTether()
    const readRoster = tether.hostRoster.bind(tether)
    vi.spyOn(tether, 'hostRoster').mockImplementation(async () => ({
      ...(await readRoster()),
      machineFingerprint: 'a'.repeat(64),
    }))
    tether.projectList = [
      { id: 'seeyousunday', name: 'SeeYouSunday', root: dir },
      { id: 'private-proj', name: 'Private', root: dir },
    ]
    tether.sessions.set(
      'aaaa1111',
      descriptor({ id: 'aaaa1111', projectId: 'seeyousunday', label: 'sys', tool: 'shell' }),
    )
    tether.sessions.set(
      'bbbb2222',
      descriptor({ id: 'bbbb2222', projectId: 'private-proj', label: 'priv', tool: 'shell' }),
    )
    tether.sessions.set(
      'cccc3333',
      descriptor({ id: 'cccc3333', projectId: null, label: 'adhoc', tool: 'shell' }),
    )
    const pAllowed = store.createPane({
      projectId: 'seeyousunday',
      name: 'SYS',
      activeMode: 'shell',
    })
    store.link('aaaa1111', pAllowed.id, 'shell')
    const pDenied = store.createPane({
      projectId: 'private-proj',
      name: 'PRIV',
      activeMode: 'shell',
    })
    store.link('bbbb2222', pDenied.id, 'shell')
    const pAdhoc = store.createPane({ projectId: null, name: 'ADHOC', activeMode: 'shell' })
    store.link('cccc3333', pAdhoc.id, 'shell')

    const asks = new Asks({ tether: tether.client, publicHost: null, notices: QUIET })
    const shows = new Shows({ tether: tether.client })
    const sessionControl = new SessionControl({ localHostName })
    const api = buildApi({
      sessionControl,
      tether: tether.client,
      store,
      asks,
      shows,
      localHostName,
      uploads: { dir, remoteDir: '~/uploads', maxBytes: 1024, maxAgeMs: 60_000 },
    })
    registerProjectRoutes(
      api,
      new ProjectsService({
        registry,
        status: { read: () => ({ rows: [], updatedAt: 0 }) } as never,
        tether: tether.client,
        asks,
        places: { view: () => ({}) } as never,
        activityMs: 60_000,
      }),
    )

    const typed: string[] = []
    const terminals = new TerminalHub({
      sessionControl,
      sessionOwner: (id) => store.sessionOwner(id),
      sessionLinked: (id) => !!store.getLink(id),
      openLink: () => ({
        pid: 123,
        cols: 0,
        rows: 0,
        closed: false,
        refusedByHost: false,
        ready: Promise.resolve(),
        write: (text) => typed.push(text),
        paste() {},
        reseed() {},
        repaint() {},
        setHistoryLines() {},
        resize() {},
        async settleSize() {},
        async windowState() {
          return null
        },
        kill() {},
        onData: () => () => {},
        onExit: () => () => {},
        delivered() {},
      }),
      tether: tether.client,
      historyLines: 100,
      touched: () => {},
      localHostName,
    })

    let currentEmail = 'scoped@example.com'
    const users = new UserDirectory({
      users: [
        { email: 'owner@example.com', name: 'Owner', role: 'owner' },
        {
          email: 'guest@example.com',
          name: 'Guest',
          role: 'collaborator',
          permissions: {
            projects: ['seeyousunday'],
            hosts: [localHostName],
            interactiveTerminals: false,
            managePreviews: false,
            linkPeerHub: false,
            yourSessions: 'hidden',
          },
        },
        {
          email: 'scoped@example.com',
          name: 'Scoped',
          role: 'collaborator',
          permissions: {
            projects: ['seeyousunday'],
            hosts: [localHostName],
            interactiveTerminals: true,
            managePreviews: true,
            linkPeerHub: false,
            yourSessions: 'join',
          },
        },
        {
          email: 'watcher@example.com',
          name: 'Watcher',
          role: 'collaborator',
          permissions: {
            projects: ['seeyousunday'],
            hosts: [localHostName],
            interactiveTerminals: false,
            managePreviews: false,
            linkPeerHub: false,
            yourSessions: 'watch',
          },
        },
      ],
    })

    const onUserChanged = vi.fn((email: string) => terminals.disconnectUser(email))
    registerCollabRoutes(api, {
      sessionControl,
      onSessionControlChanged: (email, id) => terminals.disconnectUser(email, id),
      onMachineSharingChanged: (email, host, project) =>
        terminals.disconnectMachine(email, host, project),
      now,
      standby,
      tether: tether.client,
      store,
      registry,
      users,
      usersFile: join(dir, 'users.json'),
      fleetAllowlistPath: join(dir, 'fleet-peers.json'),
      fleetConfigPath: join(dir, 'fleet.json'),
      hostName: localHostName,
      publicHost: 'collab.example',
      accessTeamDomain: 'summitflow.cloudflareaccess.com',
      accessAudiences: { 'other.example': 'b'.repeat(64) },
      cloudflare: makeFakeCloudflare().client,
      onUserChanged,
    })

    const server = createWebServer(
      {
        allowedHostnames: ['127.0.0.1', 'collab.example'],
        allowedOrigins: ['https://collab.example'],
        phoneHosts: [],
        access: null,
      },
      api,
      terminals,
      undefined,
      {
        verify: async () => ({
          ok: true,
          identity: { viaCloudflare: true, email: currentEmail },
          expiresAt: Date.now() + 600_000,
        }),
      } as never,
      users,
    )
    await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve))
    const { port } = server.address() as { port: number }
    const call = (path: string, init: RequestInit = {}) =>
      fetch(`http://127.0.0.1:${port}${path}`, {
        ...init,
        headers: {
          host: 'collab.example',
          origin: 'https://collab.example',
          'content-type': 'application/json',
          ...(init.headers ?? {}),
        },
      })

    const signIn = (email: string) => {
      currentEmail = email
    }
    const sockets: WebSocket[] = []
    const connect = (id = 'aaaa1111') => {
      const ws = new WebSocket(`ws://127.0.0.1:${port}/ws/${id}`, {
        headers: { host: 'collab.example', origin: 'https://collab.example' },
      })
      sockets.push(ws)
      return ws
    }
    const control = '/api/collab/users/guest%40example.com/session-control'
    const share = (grant: boolean, id = 'aaaa1111', generation = 'g1') =>
      call(control, { method: 'POST', body: JSON.stringify({ id, generation, grant }) })
    const close = async () => {
      sessionControl.stop()
      for (const ws of sockets) ws.terminate()
      await new Promise<void>((resolve) => server.close(() => resolve()))
      store.close()
      rmSync(dir, { recursive: true, force: true })
    }
    return {
      dir,
      call,
      connect,
      signIn,
      pDenied,
      terminals,
      sessionControl,
      users,
      onUserChanged,
      close,
      tether,
      store,
      typed,
      control,
      share,
    }
  }

  it('enforces project scope and interactiveTerminals across panes, sessions, projects, and WebSockets', async () => {
    const { dir, call, connect, signIn, pDenied, terminals, onUserChanged, close } =
      await scopedHub()
    try {
      const desktop = await call('/api/files/open-in-app', {
        method: 'POST',
        body: JSON.stringify({ host: 'collab-gem', path: join(dir, 'example.pdf') }),
      })
      expect(desktop.status).toBe(403)
      expect(await desktop.json()).toMatchObject({ error: 'owner_required' })
      // Filtered lists show only seeyousunday (no private-proj, no adhoc).
      const panes = (await (await call('/api/panes')).json()) as { items: { project_id: string }[] }
      expect(panes.items.map((p) => p.project_id)).toEqual(['seeyousunday'])

      const sessions = (await (await call('/api/sessions')).json()) as { items: { id: string }[] }
      expect(sessions.items.map((s) => s.id)).toEqual(['aaaa1111'])

      const projects = (await (await call('/api/projects')).json()) as { id: string }[]
      expect(projects.map((p) => p.id)).toEqual(['seeyousunday'])

      const overview = (await (await call('/api/projects/overview')).json()) as { id: string }[]
      expect(overview.map((p) => p.id)).toEqual(['seeyousunday'])

      // Direct project/session/pane/power access checks.
      expect((await call('/api/projects/private-proj')).status).toBe(403)
      expect((await call('/api/projects/seeyousunday')).status).toBe(200)
      expect(
        (
          await call('/api/projects/seeyousunday/places/0/power', {
            method: 'POST',
            body: JSON.stringify({ action: 'restart' }),
          })
        ).status,
      ).toBe(403)
      expect((await call('/api/sessions/bbbb2222')).status).toBe(403)
      expect((await call('/api/sessions/cccc3333')).status).toBe(403)
      expect((await call(`/api/panes/${pDenied.id}`)).status).toBe(403)
      expect(
        (
          await call('/api/panes', {
            method: 'POST',
            body: JSON.stringify({ pane_type: 'adhoc', pane_name: 'Shell' }),
          })
        ).status,
      ).toBe(403)
      expect(
        (
          await call('/api/panes', {
            method: 'POST',
            body: JSON.stringify({
              pane_type: 'project',
              project_id: 'private-proj',
              pane_name: 'Private',
            }),
          })
        ).status,
      ).toBe(403)
      // Owner-only reset-all is blocked for collaborators.
      expect((await call('/api/reset-all', { method: 'POST' })).status).toBe(403)

      // WebSocket to ungranted project closes with 4003.
      expect((await once(connect('bbbb2222'), 'close'))[0]).toBe(4003)

      // Replacing a grant must disconnect only the affected user's open views.
      const liveWs = connect()
      await once(liveWs, 'open')
      signIn('watcher@example.com')
      const watcher = connect()
      try {
        await once(watcher, 'open')
        signIn('owner@example.com')
        const disconnected = once(liveWs, 'close')
        const replaced = await call('/api/collab/invites', {
          method: 'POST',
          body: JSON.stringify({
            email: 'Scoped@example.com',
            name: 'Scoped',
            permissions: {
              projects: ['seeyousunday'],
              hosts: ['collab-gem'],
              interactiveTerminals: false,
              yourSessions: 'watch',
            },
          }),
        })
        expect(replaced.status).toBe(200)
        expect(onUserChanged).toHaveBeenCalledExactlyOnceWith('scoped@example.com')
        expect((await disconnected)[0]).toBe(4003)
        expect(terminals.disconnectUser('scoped@example.com')).toBe(0)
        expect(watcher.readyState).toBe(WebSocket.OPEN)
        signIn('scoped@example.com')
        expect((await call('/api/sessions/aaaa1111/reset', { method: 'POST' })).status).toBe(403)
      } finally {
        liveWs.terminate()
        watcher.terminate()
      }

      // Watch-only collaborator (interactiveTerminals: false) cannot mutate panes/sessions.
      signIn('watcher@example.com')
      expect(
        (
          await call('/api/panes', {
            method: 'POST',
            body: JSON.stringify({
              pane_type: 'project',
              project_id: 'seeyousunday',
              pane_name: 'Blocked',
            }),
          })
        ).status,
      ).toBe(403)
      expect((await call('/api/sessions/aaaa1111/reset', { method: 'POST' })).status).toBe(403)
    } finally {
      await close()
    }
  })

  it('allows Join on another collaborator’s dedicated VM only for the selected run', async () => {
    const { call, signIn, close, tether, store, users, share, connect, typed } = await scopedHub()
    const host = 'collab-other'
    const id = 'remote01'
    const email = 'watcher@example.com'
    const path = '/api/sessions/' + id
    try {
      users.replace({ users: users.list(), dedicatedHosts: { [host]: email } })
      for (const run of [id, 'remote02']) {
        tether.sessions.set(
          run,
          descriptor({ id: run, host, projectId: 'seeyousunday', tool: 'codex' }),
        )
        store.setSessionOwner(run, email, 'Watcher')
      }
      signIn('guest@example.com')
      expect((await call(path)).status).toBe(403)
      signIn('owner@example.com')
      expect((await share(true, id)).status).toBe(200)
      signIn('guest@example.com')
      expect(await (await call('/api/sessions')).json()).toMatchObject({
        items: [{ id, temporary_join: true, input_access: 'join' }],
      })
      expect(await (await call(path)).json()).toMatchObject({
        can_end: false,
        can_respawn: false,
        can_rename: false,
      })
      expect((await call('/api/sessions/remote02')).status).toBe(403)
      expect((await call(path + '/reset', { method: 'POST' })).status).toBe(403)
      const socket = connect(id)
      expect(await nextControl(socket)).toMatchObject({ access_mode: 'watch', can_join: true })
      const joined = nextControl(socket)
      socket.send(JSON.stringify({ __ctrl: true, interactive: true }))
      expect(await joined).toMatchObject({ access_mode: 'interactive' })
      const pong = nextControl(socket, 'pong')
      socket.send('joined run')
      socket.send(JSON.stringify({ __ctrl: true, probe: true }))
      await pong
      expect(typed).toEqual(['joined run'])
      const revoked = once(socket, 'close')
      signIn('owner@example.com')
      expect((await share(false, id)).status).toBe(200)
      expect((await revoked)[0]).toBe(4003)
      signIn('guest@example.com')
      expect((await call(path)).status).toBe(403)
    } finally {
      await close()
    }
  })

  it('lets only the owner offer a specific live run across hosts within the assigned project', async () => {
    const { call, signIn, close, tether, store, control, share } = await scopedHub()
    try {
      signIn('guest@example.com')
      expect((await call(control)).status).toBe(403)
      expect((await share(true)).status).toBe(403)
      signIn('owner@example.com')
      expect(await (await call('/api/collab')).json()).toMatchObject({
        hub: { browserSignInConfigured: false },
      })
      const projectId = 'seeyousunday'
      for (const [id, host] of [
        ['personal', 'aico'],
        ['other', 'collab-other'],
        ['theirs', null],
      ] as const) {
        tether.sessions.set(id, descriptor({ id, host, projectId }))
        store.link(id, store.createPane({ projectId, name: id, activeMode: 'shell' }).id, 'shell')
      }
      store.setSessionOwner('theirs', 'watcher@example.com', 'Watcher')
      tether.sessions.set('unlinked', descriptor({ id: 'unlinked', projectId }))
      const choice = { id: 'aaaa1111', generation: 'g1', host: 'collab-gem', project: projectId }
      expect(await (await call(control)).json()).toMatchObject({
        sessions: [
          { ...choice, granted: false },
          { ...choice, id: 'personal', host: 'aico', granted: false },
          { ...choice, id: 'other', host: 'collab-other', granted: false },
          { ...choice, id: 'theirs', granted: false },
          { ...choice, id: 'unlinked', granted: false },
        ],
      })
      expect(await (await call(control.replace('guest', 'scoped'))).json()).toMatchObject({
        sessions: [{ id: 'personal' }, { id: 'other' }],
      })
      for (const id of ['bbbb2222', 'cccc3333']) {
        expect((await share(true, id)).status).toBe(409)
      }
      expect((await share(true, 'aaaa1111', 'old')).status).toBe(409)
      expect(
        (
          await call(control, {
            method: 'POST',
            body: JSON.stringify({ ...choice, grant: 'false' }),
          })
        ).status,
      ).toBe(422)
    } finally {
      await close()
    }
  })

  function nextControl(ws: WebSocket, key: 'access_mode' | 'pong' = 'access_mode') {
    return new Promise<Record<string, unknown>>((resolve, reject) => {
      const closed = (code: number) => reject(new Error(`Closed before ${key} frame: ${code}`))
      const read = (data: Buffer) => {
        if (data[0] !== 0x02) return
        const frame = JSON.parse(data.subarray(1).toString())
        if (!frame[key]) return
        ws.off('message', read)
        ws.off('close', closed)
        resolve(frame)
      }
      ws.on('message', read)
      ws.once('close', closed)
    })
  }

  const machinePath = '/api/collab/machine-sharing'
  const machineGrant = {
    host: 'collab-gem',
    project: 'seeyousunday',
    email: 'guest@example.com',
    minutes: null,
  }
  const put = (value: unknown) => ({ method: 'PUT', body: JSON.stringify(value) })

  const workPane = {
    pane_type: 'project',
    pane_name: 'Agent',
    agent_tool_slug: 'claude',
    host: machineGrant.host,
    project_id: machineGrant.project,
    first_message: 'Check the docs',
  }
  const startWork = (changes = {}) => ({
    method: 'POST',
    body: JSON.stringify({ ...workPane, ...changes }),
  })
  const workChoice = async (
    hub: Awaited<ReturnType<typeof scopedHub>>,
    host = machineGrant.host,
    email = machineGrant.email,
  ) => {
    const options = (await (await hub.call(machinePath)).json()) as {
      choices: { host: string; email: string; project: string; choiceId: string }[]
    }
    const choice = options.choices.find(
      (c) => c.host === host && c.email === email && c.project === machineGrant.project,
    )
    if (!choice?.choiceId) throw new Error('Expected a verified VM for this collaborator')
    return { ...machineGrant, host, email, scope: 'work', choiceId: choice.choiceId }
  }

  it.each([
    ['alice@example.com', 'bob@example.com', 'collab-gem', 15],
    ['bob@example.com', 'alice@example.com', 'collab-away', null],
  ] as const)(
    'lets %s grant %s scoped work on %s under the recipient’s own identity',
    async (owner, email, host, minutes) => {
      let now = Date.now()
      const hub = await scopedHub(() => now)
      const { call, close, connect, users, tether, signIn, store, typed } = hub
      const project = machineGrant.project
      const remote = host !== machineGrant.host
      try {
        const guest = users.list().find((u) => u.email === machineGrant.email)
        if (!guest?.permissions) throw new Error('Missing guest')
        users.replace({
          users: [
            { email: owner, name: 'Owner', role: 'owner' },
            {
              ...guest,
              email,
              permissions: { ...guest.permissions, projects: 'all', hosts: 'all' },
            },
          ],
        })
        tether.hostname = machineGrant.host
        const otherHost = 'collab-away'
        vi.stubEnv('HOME', hub.dir)
        const settingsDir = join(hub.dir, '.config/aico')
        mkdirSync(settingsDir, { recursive: true })
        const shortcut = { host: otherHost, project, origin: 'https://collab-away.example.com' }
        const accounts = [createHash('sha256').update(email).digest('hex')]
        writeFileSync(
          join(settingsDir, 'browser-hubs.json'),
          JSON.stringify([
            { ...shortcut, accounts },
            { ...shortcut, accounts, project: 'private-proj' },
          ]),
          { mode: 0o600 },
        )
        const peer = {
          name: otherHost,
          hostname: otherHost,
          state: 'connected',
          ssh: otherHost,
          sessions: 0,
          machineFingerprint: 'b'.repeat(64),
        }
        tether.hostRows = [peer]
        tether.hostProjects[otherHost] = tether.projectList
        store.setSessionOwner('aaaa1111', owner, 'Owner')
        if (remote) tether.add({ id: 'aaaa1111', projectId: project, host })
        signIn(owner)
        const work = { ...(await workChoice(hub, host, email)), minutes }
        expect((await call(machinePath, put(work))).status).toBe(200)
        const [grant] = store.machineShares()
        expect(grant).toMatchObject({ scope: 'work', grantor: owner, email, host, project })
        signIn(email)
        expect(await (await call('/api/auth/session')).json()).toMatchObject({
          email,
          permissions: { interactiveTerminals: false },
          workProjects: [project],
        })
        const roster = await (await call('/api/session-hosts?placement=1')).json()
        expect(roster).toMatchObject({
          hostname: remote ? null : host,
          items: remote ? [{ name: host }] : [],
          work: [{ host, project, expiresAt: grant.expiresAt }],
        })
        expect(roster).not.toHaveProperty('browserHubs')
        const placementPath = `/v1/projects?placement=1${remote ? `&host=${host}` : ''}`
        tether.hostAnswers.set(`GET ${placementPath}`, {
          status: 200,
          body: {
            projects: [{ id: project }, { id: 'other' }],
            capacity: { cpu: 2, memory: 1024 ** 3 },
          },
        })
        const compare = await call('/api/session-hosts', put({ order: [], bestAvailable: true }))
        expect(await compare.json()).toMatchObject({
          ranked: [{ host, projects: [project], measured: true }],
        })
        expect(
          tether.callsOf('request').filter(([, path]) => String(path).includes('placement=1')),
        ).toEqual([['GET', placementPath, undefined]])
        for (const changes of [
          { host: remote ? machineGrant.host : otherHost },
          { host: undefined },
          { host, project_id: 'private-proj' },
          { host, pane_type: 'adhoc', project_id: undefined },
          { host, resume_id: '12345678' },
          { host, continue_from: 'aaaa1111' },
          { host, working_dir: '/other' },
        ])
          expect((await call('/api/panes', startWork(changes))).status).toBe(403)

        const response = await call(
          '/api/panes',
          startWork({ host, ownerEmail: owner, visibility: 'owner', allowedProjects: null }),
        )
        expect(response.status).toBe(200)
        const { sessions } = (await response.json()) as { sessions: { id: string; mode: string }[] }
        expect(sessions).toHaveLength(2)
        for (const session of sessions) expect(session).toMatchObject({ input_access: 'type' })
        const creates = tether
          .callsOf('request')
          .filter(([method, path]) => method === 'POST' && path === '/v1/sessions')
          .map(([, , body]) => body)
        expect(creates).toHaveLength(2)
        for (const input of creates) {
          expect(input).toMatchObject({
            ownerEmail: email,
            visibility: 'collaborator',
            allowedProjects: [project],
            projectId: project,
            ...(remote && { host }),
          })
          expect(input).not.toHaveProperty('accountId')
        }
        expect(creates[1]).toMatchObject({ initialPrompt: workPane.first_message })
        const agent = sessions.find((s) => s.mode === 'claude')
        if (!agent) throw new Error('Missing new agent')
        expect(agent).toMatchObject({
          owner_email: email,
          temporary_join: true,
          can_end: false,
          asks: [],
        })
        expect((await call('/api/sessions/aaaa1111/reset', { method: 'POST' })).status).toBe(403)
        const shared = connect()
        expect(await nextControl(shared)).toMatchObject({ access_mode: 'watch', can_join: true })
        expect(await (await call('/api/sessions/aaaa1111')).json()).toMatchObject({
          input_access: 'join',
        })
        const ws = connect(agent.id)
        expect(await nextControl(ws)).toMatchObject({
          access_mode: 'interactive',
          can_join: true,
          session_owner: { email },
        })
        const input = nextControl(ws, 'pong')
        ws.send('next task')
        ws.send(JSON.stringify({ __ctrl: true, probe: true }))
        await input
        expect(typed).toEqual(['next task'])
        const disconnected = [once(ws, 'close'), once(shared, 'close')]
        signIn(owner)
        if (minutes) {
          now += minutes * 60_000
          await call(machinePath)
        } else {
          expect((await call(machinePath, put({ revoke: grant.id }))).status).toBe(200)
        }
        for (const closed of disconnected) expect((await closed)[0]).toBe(4003)
        expect(tether.sessions.has(agent.id)).toBe(true)
        signIn(email)
        expect((await call('/api/panes', startWork({ host }))).status).toBe(403)
        expect((await call('/api/session-hosts')).status).toBe(403)
        expect((await call('/api/sessions/' + agent.id)).status).toBe(403)
        expect((await once(connect(agent.id), 'close'))[0]).toBe(4003)
        expect(await (await call('/api/panes')).json()).toMatchObject({
          workAccess: { email, projects: [] },
        })
      } finally {
        vi.unstubAllEnvs()
        await close()
      }
    },
  )

  it('shares one roster read across simultaneous launches but rejects stale results', async () => {
    const hub = await scopedHub()
    const { tether, signIn, call, close, sessionControl, users, store } = hub
    const { email, host, project } = machineGrant
    try {
      tether.hostname = host
      signIn('owner@example.com')
      expect((await call(machinePath, put(await workChoice(hub)))).status).toBe(200)
      const guest = users.resolve({ viaCloudflare: true, email })
      if (!guest.ok) throw new Error('Expected a guest account')
      const launch = () => sessionControl.authorizeLaunch(guest.user, project, host)()
      const roster = vi.mocked(tether.hostRoster).mockClear()
      await Promise.all([launch(), launch(), sessionControl.refreshMachines()])
      expect(roster).toHaveBeenCalledTimes(1)

      const stale = launch()
      sessionControl.machineState(host, 'disconnected')
      await expect(stale).rejects.toThrow('Sharing changed')
      expect(sessionControl.work(guest.user)).toEqual([])
      sessionControl.machineState(host, 'connected')
      await sessionControl.refreshMachines()
      expect(roster).toHaveBeenCalledTimes(3)

      const pending = launch()
      sessionControl.machineState(host, 'identity_changed')
      await expect(pending).rejects.toThrow('Sharing changed')
      expect(store.machineShares()).toEqual([])
    } finally {
      await close()
    }
  })

  it('checks the approved VM and the work grant again between shell and agent launch', async () => {
    const hub = await scopedHub()
    const { tether, signIn, call, close, sessionControl } = hub
    try {
      tether.hostname = machineGrant.host
      signIn('owner@example.com')
      const work = await workChoice(hub)
      expect((await call(machinePath, put({ ...work, scope: 'other' }))).status).toBe(422)
      expect((await call(machinePath, put({ ...work, choiceId: 'stale' }))).status).toBe(409)
      expect((await call(machinePath, put(work))).status).toBe(200)
      const request = tether.request.bind(tether)
      vi.spyOn(tether, 'request').mockImplementation(async (method, path, body) => {
        const result = await request(method, path, body)
        if (method === 'POST' && path === '/v1/sessions')
          sessionControl.machineState(machineGrant.host, 'identity_changed')
        return result
      })
      signIn(machineGrant.email)
      expect((await call('/api/panes', startWork())).status).toBe(403)
      expect(tether.callsOf('request').filter(([method]) => method === 'POST')).toHaveLength(1)
      expect(tether.sessions.size).toBe(3)
    } finally {
      await close()
    }
  })

  it('downgrades to Join immediately, preserving the owner’s shared terminal only', async () => {
    const hub = await scopedHub()
    const { tether, call, close, connect, signIn, store } = hub
    try {
      tether.hostname = machineGrant.host
      const owner = 'owner@example.com'
      store.setSessionOwner('aaaa1111', owner, 'Owner')
      signIn(owner)
      const work = await workChoice(hub)
      expect((await call(machinePath, put(work))).status).toBe(200)
      signIn(machineGrant.email)
      const created = await call('/api/panes', startWork())
      const { sessions } = (await created.json()) as { sessions: { id: string }[] }
      const joined = connect()
      expect(await nextControl(joined)).toMatchObject({ can_join: true })
      const ws = connect(sessions[0].id)
      expect(await nextControl(ws)).toMatchObject({ access_mode: 'interactive' })
      const closed = once(ws, 'close')
      signIn(owner)
      expect((await call(machinePath, put({ ...work, scope: 'join' }))).status).toBe(200)
      expect((await closed)[0]).toBe(4003)
      expect(joined.readyState).toBe(WebSocket.OPEN)
      signIn(machineGrant.email)
      expect((await call('/api/panes', startWork())).status).toBe(403)
      expect((await call('/api/sessions/' + sessions[0].id)).status).toBe(403)
      expect((await call('/api/sessions/aaaa1111')).status).toBe(200)
    } finally {
      await close()
    }
  })

  it('keeps machine grants local to their owning hub on the standby', async () => {
    const { signIn, call, close, store } = await scopedHub(Date.now, true)
    try {
      signIn('owner@example.com')
      expect(await (await call(machinePath)).json()).toEqual({
        choices: [],
        grants: [],
        standby: true,
      })
      expect((await call(machinePath, put(machineGrant))).status).toBe(405)
      signIn('scoped@example.com')
      expect(await (await call('/api/collab/my-releases')).json()).toEqual({
        hosts: [],
        standby: true,
      })
      expect(store.machineShares()).toEqual([])
    } finally {
      await close()
    }
  })

  it('does not transfer standing access to a same-named replacement VM after restart', async () => {
    const { call, signIn, close, tether, users, store, sessionControl } = await scopedHub()
    const { host, project } = machineGrant
    const restored = new SessionControl({ localHostName: host })
    try {
      tether.hostname = host
      signIn('owner@example.com')
      expect((await call(machinePath, put(machineGrant))).status).toBe(200)
      expect(store.machineShares()).toHaveLength(1)
      sessionControl.stop()
      restored.registerMachines(new Router(), {
        users,
        store,
        now: Date.now,
        projects: () => [project],
        roster: async () => ({ hostname: host, machineFingerprint: 'b'.repeat(64), items: [] }),
        disconnect: vi.fn(),
      })
      await restored.refreshMachines()
      expect(store.machineShares()).toEqual([])
    } finally {
      restored.stop()
      await close()
    }
  })

  it('restores a grant only after verifying the guest and revokes at expiry with no browser open', async () => {
    const { close, tether, store, users, call, signIn, sessionControl } = await scopedHub()
    const { email, host, project } = machineGrant
    const grantor = 'owner@example.com'
    const restored = new SessionControl({ localHostName: host })
    try {
      tether.hostname = host
      signIn(grantor)
      expect((await call(machinePath, put({ ...machineGrant, minutes: 60 }))).status).toBe(200)
      sessionControl.stop()
      const [grant] = store.machineShares()
      vi.useFakeTimers()
      vi.setSystemTime(grant.grantedAt)
      const disconnect = vi.fn()
      const roster = vi.spyOn(tether, 'hostRoster')
      restored.registerMachines(new Router(), {
        users,
        store,
        disconnect,
        projects: () => [project],
        now: Date.now,
        roster: () => tether.hostRoster(),
      })
      const helper = users.resolve({ viaCloudflare: true, email })
      if (!helper.ok) throw new Error('Expected a guest account')
      const allowed = () =>
        restored.allows(helper.user, {
          id: 'aaaa1111',
          project_id: project,
          host: null,
          owner_email: grantor,
          generation: 'g1',
          is_root: false,
          is_alive: true,
          is_external: false,
          status: 'running',
        })
      expect(allowed()).toBe(false)
      await restored.refreshMachines()
      expect(allowed()).toBe(true)
      roster.mockRejectedValueOnce(new Error('Tether offline'))
      await restored.refreshMachines()
      expect(allowed()).toBe(false)
      expect(store.machineShares()).toHaveLength(1)
      await restored.refreshMachines()
      expect(allowed()).toBe(true)
      disconnect.mockClear()
      vi.advanceTimersByTime(3_600_000)
      expect(allowed()).toBe(false)
      expect(disconnect).toHaveBeenCalledWith(email, host, project)
      expect(store.machineShares()).toEqual([])
    } finally {
      restored.stop()
      vi.useRealTimers()
      await close()
    }
  })

  it('shares only the granting owner’s current and future VM terminals and stops while offline', async () => {
    const { call, signIn, close, tether, store, connect, typed } = await scopedHub()
    try {
      tether.hostname = 'lima-collab-gem.internal'
      const projectId = machineGrant.project
      const owner = 'owner@example.com'
      const add = (id: string, email: string | null, linked = true) => {
        tether.add({ id, projectId, label: id, tool: 'shell' })
        if (email) store.setSessionOwner(id, email, 'Test')
        if (linked)
          store.link(id, store.createPane({ projectId, name: id, activeMode: 'shell' }).id, 'shell')
      }
      store.setSessionOwner('aaaa1111', owner, 'Owner')
      add('unknown', null)
      add('other', 'watcher@example.com')
      add('external', owner, false)
      signIn(machineGrant.email)
      expect((await call(machinePath)).status).toBe(403)
      expect((await call(machinePath, put(machineGrant))).status).toBe(403)
      signIn(owner)
      const created = await call(machinePath, put(machineGrant))
      expect(created.status).toBe(200)
      const [grant] = store.machineShares()
      const data = await created.json()
      expect(grant.machineFingerprint).toBe('a'.repeat(64))
      expect(JSON.stringify(data)).not.toContain(grant.machineFingerprint)
      expect(data).toMatchObject({
        grants: [{ id: grant.id, grantor: owner, email: machineGrant.email, expiresAt: null }],
      })
      add('future', owner)
      signIn(machineGrant.email)
      const list = (await (await call('/api/sessions')).json()) as {
        items: { id: string; temporary_join: boolean }[]
      }
      expect(list.items.map((s) => s.id).sort()).toEqual(['aaaa1111', 'future'])
      expect(list.items.every((s) => s.temporary_join)).toBe(true)
      expect((await call('/api/sessions/aaaa1111/reset', { method: 'POST' })).status).toBe(403)
      expect((await call('/api/panes', { method: 'POST' })).status).toBe(403)
      expect((await once(connect('other'), 'close'))[0]).toBe(4003)
      const ws = connect('future')
      expect(await nextControl(ws)).toMatchObject({ access_mode: 'watch', can_join: true })
      const joined = nextControl(ws)
      ws.send(JSON.stringify({ __ctrl: true, interactive: true }))
      expect(await joined).toMatchObject({ access_mode: 'interactive' })
      const input = nextControl(ws, 'pong')
      ws.send('permitted')
      ws.send(JSON.stringify({ __ctrl: true, probe: true }))
      await input
      expect(typed).toEqual(['permitted'])
      signIn(owner)
      vi.spyOn(tether, 'hostRoster').mockRejectedValue(new Error('Offline'))
      const revoked = once(ws, 'close')
      expect((await call(machinePath, put({ revoke: grant.id }))).status).toBe(200)
      expect((await revoked)[0]).toBe(4003)
      expect(store.machineShares()).toEqual([])
      signIn(machineGrant.email)
      expect((await call('/api/sessions/future')).status).toBe(403)
    } finally {
      await close()
    }
  })

  it('expires a renewed grant on the server and disconnects active viewers', async () => {
    let clock = Date.now()
    const { call, signIn, close, tether, store, connect } = await scopedHub(() => clock)
    try {
      tether.hostname = machineGrant.host
      store.setSessionOwner('aaaa1111', 'owner@example.com', 'Owner')
      signIn('owner@example.com')
      for (const minutes of [-1, 0, 0.5, 'permanent', undefined]) {
        expect((await call(machinePath, put({ ...machineGrant, minutes }))).status).toBe(422)
      }
      expect((await call(machinePath, put(machineGrant))).status).toBe(200)
      const [old] = store.machineShares()
      expect((await call(machinePath, put({ ...machineGrant, minutes: 15 }))).status).toBe(200)
      expect((await call(machinePath, put({ revoke: old.id }))).status).toBe(409)
      expect(store.machineShares()).toMatchObject([{ expiresAt: clock + 900_000 }])
      signIn(machineGrant.email)
      const guest = connect()
      expect(await nextControl(guest)).toMatchObject({ can_join: true })
      const closed = once(guest, 'close')
      clock += 900_000
      expect((await call('/api/sessions/aaaa1111')).status).toBe(403)
      signIn('owner@example.com')
      expect(await (await call(machinePath)).json()).toMatchObject({ grants: [] })
      expect((await closed)[0]).toBe(4003)
    } finally {
      await close()
    }
  })

  it('rejects unauthorized projects, reserved hosts, personal aliases and untrusted replacements', async () => {
    const { call, signIn, close, tether, store, users, sessionControl } = await scopedHub()
    try {
      signIn('owner@example.com')
      const host = 'collab-test'
      const grant = { ...machineGrant, host }
      const write = (overrides = {}) => call(machinePath, put({ ...grant, ...overrides }))
      const peer = {
        name: host,
        hostname: host,
        machineFingerprint: 'b'.repeat(64),
        state: 'connected',
        ssh: host,
        sessions: 0,
      }
      tether.hostname = 'davion-sidarli'
      tether.hostRows = [peer]
      expect((await write()).status).toBe(403)
      const records = users.list()
      const guest = records.find((u) => u.email === machineGrant.email)
      if (!guest?.permissions) throw new Error('Missing guest')
      guest.permissions.hosts = 'all'
      users.replace({ users: records, dedicatedHosts: { [host]: 'watcher@example.com' } })
      expect((await write()).status).toBe(403)
      users.replace({ users: records })
      expect((await write({ project: 'private-proj' })).status).toBe(403)
      expect((await write({ host: machineGrant.host })).status).toBe(403)
      tether.hostRows = [{ ...peer, hostname: 'aico' }]
      expect((await write()).status).toBe(403)
      tether.hostRows = [{ ...peer, state: 'identity_changed' }]
      expect((await write()).status).toBe(403)
      tether.hostRows = [{ name: host, hostname: host, state: 'connected', ssh: host, sessions: 0 }]
      expect((await write()).status).toBe(403)
      tether.hostRows = [peer]
      expect((await write()).status).toBe(200)
      peer.machineFingerprint = 'c'.repeat(64)
      await sessionControl.refreshMachines()
      expect(store.machineShares()).toEqual([])
      expect((await write()).status).toBe(200)
      sessionControl.machineState(host, 'identity_changed')
      expect(store.machineShares()).toEqual([])
      expect((await write()).status).toBe(200)
      tether.hostRows = []
      await sessionControl.refreshMachines()
      expect(store.machineShares()).toEqual([])
      tether.hostRows = [peer]
      expect((await write()).status).toBe(200)
      sessionControl.clearUser('owner@example.com')
      expect(store.machineShares()).toEqual([])
    } finally {
      await close()
    }
  })

  it('checks unlinked, privileged and ad hoc runs independently of machine sharing', async () => {
    const { call, signIn, close, tether, share, users, control } = await scopedHub(
      Date.now,
      false,
      'davion-sidarli',
    )
    try {
      const projectId = 'seeyousunday'
      signIn('owner@example.com')
      tether.sessions.set('root', descriptor({ id: 'root', rootRequestId: 'approved', projectId }))
      tether.sessions.set('offline', descriptor({ id: 'offline', available: false, projectId }))
      expect((await share(true, 'offline')).status).toBe(409)
      expect((await share(true, 'root')).status).toBe(200)
      expect((await share(true, 'cccc3333')).status).toBe(409)
      expect((await call('/api/sessions/offline/session-control')).status).toBe(409)
      users.replace({
        users: users.list().map((u) =>
          u.email !== 'guest@example.com'
            ? u
            : {
                ...u,
                permissions: { ...u.permissions!, projects: 'all' },
              },
        ),
      })
      expect((await share(true, 'cccc3333')).status).toBe(200)
      expect(await (await call(control)).json()).toMatchObject({
        sessions: expect.arrayContaining([
          expect.objectContaining({ id: 'cccc3333', project: '', granted: true }),
        ]),
      })
      signIn('guest@example.com')
      expect(await (await call('/api/sessions/root')).json()).toMatchObject({
        temporary_join: true,
        can_end: false,
      })
      expect(await (await call('/api/sessions/cccc3333')).json()).toMatchObject({
        temporary_join: true,
      })
      expect((await call('/api/sessions/aaaa1111')).status).toBe(403)
    } finally {
      await close()
    }
  })

  it('offers workstation Codex Join to one named watcher, then restores Watch without ending the run', async () => {
    let now = Date.now()
    const { call, signIn, close, connect, tether, store, typed, control, share, users } =
      await scopedHub(() => now, false, 'workstation')
    const id = 'aaaa1111'
    const email = 'watcher@example.com'
    const path = '/api/sessions/' + id
    const picker = path + '/session-control'
    const allow = (grant: boolean, minutes: number | null = null) =>
      call(control.replace('guest', 'watcher'), {
        method: 'POST',
        body: JSON.stringify({ id, generation: 'g1', grant, minutes }),
      })
    try {
      const projectId = 'seeyousunday'
      // An interactive-VM user with only a Watch exception for this project.
      users.replace({
        users: users.list().map((u) =>
          u.email !== email
            ? u
            : {
                ...u,
                permissions: {
                  ...u.permissions!,
                  interactiveTerminals: true,
                  yourSessions: 'hidden',
                  yourSessionsByProject: { [projectId]: 'watch' },
                },
              },
        ),
      })
      tether.sessions.set(id, descriptor({ id, projectId, tool: 'codex' }))
      tether.sessions.set('another', descriptor({ id: 'another', projectId, tool: 'shell' }))
      store.setSessionOwner(id, 'owner@example.com', 'Owner')
      signIn(email)
      expect((await call(picker)).status).toBe(403)
      expect((await allow(true)).status).toBe(403)
      const watching = connect()
      expect(await nextControl(watching)).toMatchObject({ access_mode: 'watch', can_join: false })
      expect(await (await call(path)).json()).toMatchObject({ input_access: 'watch' })
      signIn('owner@example.com')
      expect(await (await call(path)).json()).toMatchObject({ input_access: 'type' })
      expect(await (await call(picker)).json()).toMatchObject({
        generation: 'g1',
        collaborators: expect.arrayContaining([
          expect.objectContaining({ email, name: 'Watcher', granted: false }),
        ]),
      })
      expect((await allow(true, -5)).status).toBe(422)
      const refresh = once(watching, 'close')
      expect((await allow(true, 15)).status).toBe(200)
      expect((await refresh)[0]).toBe(4003)
      expect((await share(true)).status).toBe(200)
      expect((await share(true)).status).toBe(409)
      expect((await share(false)).status).toBe(200)
      expect((await share(false)).status).toBe(409)
      expect(await (await call(picker)).json()).toMatchObject({
        collaborators: expect.arrayContaining([
          expect.objectContaining({ email, granted: true, expiresAt: now + 900_000 }),
        ]),
      })
      signIn(email)
      expect(await (await call('/api/sessions')).json()).toMatchObject({
        items: expect.arrayContaining([
          expect.objectContaining({ id, input_access: 'join' }),
          expect.objectContaining({ id: 'another', input_access: 'watch' }),
        ]),
      })
      expect(await (await call(path)).json()).toMatchObject({
        temporary_join: true,
        input_access: 'join',
        can_end: false,
        can_respawn: false,
        can_rename: false,
      })
      expect((await call(path + '/reset', { method: 'POST' })).status).toBe(403)
      const sibling = connect('another')
      expect(await nextControl(sibling)).toMatchObject({ can_join: false })
      const joined = connect()
      expect(await nextControl(joined)).toMatchObject({ access_mode: 'watch', can_join: true })
      const accepted = nextControl(joined)
      joined.send('too early')
      joined.send(JSON.stringify({ __ctrl: true, interactive: true }))
      expect(await accepted).toMatchObject({ access_mode: 'interactive' })
      const pong = nextControl(joined, 'pong')
      joined.send('message to Codex')
      joined.send(JSON.stringify({ __ctrl: true, probe: true }))
      await pong
      expect(typed).toEqual(['message to Codex'])
      signIn('owner@example.com')
      const revoked = once(joined, 'close')
      expect((await allow(false)).status).toBe(200)
      expect((await revoked)[0]).toBe(4003)
      expect(sibling.readyState).toBe(WebSocket.OPEN)
      signIn(email)
      expect(await nextControl(connect())).toMatchObject({ access_mode: 'watch', can_join: false })
      expect(await (await call(path)).json()).toMatchObject({ input_access: 'watch' })
      signIn('owner@example.com')
      expect((await allow(true, 15)).status).toBe(200)
      signIn(email)
      const timed = connect()
      expect(await nextControl(timed)).toMatchObject({ can_join: true })
      now += 900_000
      expect(await nextControl(connect())).toMatchObject({ access_mode: 'watch', can_join: false })
      expect(await (await call(path)).json()).toMatchObject({
        generation: 'g1',
        is_alive: true,
        input_access: 'watch',
      })
      expect(typed).toEqual(['message to Codex'])
    } finally {
      await close()
    }
  })

  it('offers Join for only the chosen session and revokes that terminal immediately', async () => {
    const { call, signIn, close, connect, tether, terminals, store, typed, control, share } =
      await scopedHub()
    try {
      const projectId = 'seeyousunday'
      tether.sessions.set('other', descriptor({ id: 'other', projectId }))
      store.link(
        'other',
        store.createPane({ projectId, name: 'Other', activeMode: 'shell' }).id,
        'shell',
      )
      store.setSessionOwner('aaaa1111', 'owner@example.com', 'Owner')
      signIn('guest@example.com')
      expect((await call('/api/sessions/aaaa1111')).status).toBe(403)
      expect((await once(connect(), 'close'))[0]).toBe(4003)
      signIn('owner@example.com')
      expect(await (await share(true)).json()).toEqual({ updated: true })
      expect(await (await call(control)).json()).toMatchObject({
        sessions: expect.arrayContaining([
          expect.objectContaining({ id: 'aaaa1111', granted: true }),
        ]),
      })
      signIn('guest@example.com')
      const guestSession = {
        id: 'aaaa1111',
        temporary_join: true,
        can_end: false,
        can_respawn: false,
        can_rename: false,
      }
      expect(await (await call('/api/sessions')).json()).toMatchObject({ items: [guestSession] })
      expect(await (await call('/api/sessions/aaaa1111')).json()).toMatchObject(guestSession)
      expect((await call('/api/sessions/other')).status).toBe(403)
      expect((await call('/api/sessions/aaaa1111/reset', { method: 'POST' })).status).toBe(403)
      expect(
        (
          await call('/api/panes', {
            method: 'POST',
            body: JSON.stringify({
              pane_type: 'project',
              project_id: projectId,
              pane_name: 'Another',
            }),
          })
        ).status,
      ).toBe(403)
      const shared = connect()
      expect(await nextControl(shared)).toMatchObject({ access_mode: 'watch', can_join: true })
      const joined = nextControl(shared)
      shared.send('before join')
      shared.send(JSON.stringify({ __ctrl: true, interactive: true }))
      expect(await joined).toMatchObject({ access_mode: 'interactive' })
      const received = nextControl(shared, 'pong')
      shared.send('after join')
      shared.send(JSON.stringify({ __ctrl: true, probe: true }))
      await received
      expect(typed).toEqual(['after join'])

      signIn('watcher@example.com')
      const watcher = connect()
      expect(await nextControl(watcher)).toMatchObject({ access_mode: 'watch', can_join: false })
      signIn('owner@example.com')
      expect((await share(true, 'other')).status).toBe(200)
      signIn('guest@example.com')
      const other = connect('other')
      expect(await nextControl(other)).toMatchObject({ can_join: true })
      const otherJoined = nextControl(other)
      other.send(JSON.stringify({ __ctrl: true, interactive: true }))
      expect(await otherJoined).toMatchObject({ access_mode: 'interactive' })
      signIn('owner@example.com')
      const revoked = once(shared, 'close')
      expect((await share(false)).status).toBe(200)
      expect((await revoked)[0]).toBe(4003)
      expect(watcher.readyState).toBe(WebSocket.OPEN)
      expect(other.readyState).toBe(WebSocket.OPEN)
      const replaced = once(other, 'close')
      const session = descriptor({ id: 'other', projectId, generation: 'g2' })
      tether.sessions.set('other', session)
      terminals.event({ type: 'session.updated', data: { session }, seq: 1, bootId: 'test', at: 1 })
      expect((await replaced)[0]).toBe(4003)
      signIn('guest@example.com')
      expect((await call('/api/sessions/aaaa1111')).status).toBe(403)
      expect((await once(connect(), 'close'))[0]).toBe(4003)
    } finally {
      await close()
    }
  })

  it('keeps Stop sharing available if the Tether listing fails', async () => {
    const { call, signIn, close, tether, control, share } = await scopedHub()
    try {
      signIn('owner@example.com')
      expect((await share(true)).status).toBe(200)
      vi.spyOn(tether, 'listSessions').mockRejectedValue(new Error('Disconnected'))
      expect(await (await call(control)).json()).toMatchObject({
        unavailable: true,
        sessions: [{ id: 'aaaa1111', granted: true }],
      })
      expect((await share(false)).status).toBe(200)
      expect(await (await call(control)).json()).toEqual({ unavailable: true, sessions: [] })
    } finally {
      await close()
    }
  })

  it('does not resurrect sharing after an edit during Allow', async () => {
    const { call, signIn, close, tether, share } = await scopedHub()
    try {
      signIn('owner@example.com')
      vi.spyOn(tether, 'listSessions').mockImplementationOnce(async () => {
        const edited = await call('/api/collab/users/guest%40example.com', {
          method: 'PATCH',
          body: JSON.stringify({ permissions: { interactiveTerminals: false } }),
        })
        expect(edited.status).toBe(200)
        return [...tether.sessions.values()]
      })
      expect((await share(true)).status).toBe(409)
      signIn('guest@example.com')
      expect((await call('/api/sessions/aaaa1111')).status).toBe(403)
    } finally {
      await close()
    }
  })

  it('keeps an approved Join through a hub restart and exact maintenance resume with its original deadline', async () => {
    let time = 10000
    const now = () => time
    const { call, signIn, close, tether, users, store, sessionControl, control } =
      await scopedHub(now)
    const restored = new SessionControl({ localHostName: 'collab-gem' })
    const id = 'aaaa1111'
    try {
      signIn('owner@example.com')
      expect(
        (
          await call(control, {
            method: 'POST',
            body: JSON.stringify({ id, generation: 'g1', grant: true, minutes: 1 }),
          })
        ).status,
      ).toBe(200)
      sessionControl.stop()
      time += 20000
      restored.register(new Router(), {
        users,
        store,
        tether: tether.client,
        disconnect: vi.fn(),
        now,
      })
      const resolved = users.resolve({ email: 'guest@example.com', viaCloudflare: true })
      if (!resolved.ok) throw new Error('fixture')
      const initial = {
        id,
        generation: 'g1',
        project_id: 'seeyousunday',
        host: null,
        owner_email: null,
        is_alive: true,
        status: 'running' as const,
      }
      expect(restored.allows(resolved.user, initial)).toBe(true)
      restored.observe({ id, generation: 'g2', continuityPending: true })
      const resumed = { ...initial, generation: 'g2', continuityGeneration: 'g1' }
      expect(restored.allows(resolved.user, { ...resumed, continuityPending: true })).toBe(false)
      restored.observe({ id, generation: 'g2', continuityGeneration: 'g1' })
      expect(restored.allows(resolved.user, resumed)).toBe(true)
      expect(restored.allows(resolved.user, { ...resumed, host: 'other' })).toBe(false)
      expect(restored.allows(resolved.user, { ...resumed, owner_email: 'wrong@example.com' })).toBe(
        false,
      )
      time += 40000
      expect(restored.allows(resolved.user, resumed)).toBe(false)
      restored.end(id)
      expect(store.meta('session_join')).toBe('[]')
    } finally {
      restored.stop()
      await close()
    }
  })

  it('never transfers a temporary Join across a new run, session end, or permission change', async () => {
    const { call, signIn, close, tether, terminals, share, connect, typed, control } =
      await scopedHub()
    const id = 'aaaa1111'
    const path = `/api/sessions/${id}`
    try {
      signIn('owner@example.com')
      expect((await share(true)).status).toBe(200)
      signIn('guest@example.com')
      const ws = connect()
      expect(await nextControl(ws)).toMatchObject({ can_join: true })
      // Tether now sees a different run between the web permission check and attach.
      tether.sessions.set(id, descriptor({ id, projectId: 'seeyousunday', generation: 'g2' }))
      const closed = once(ws, 'close')
      ws.send(JSON.stringify({ __ctrl: true, interactive: true }))
      ws.send('never deliver')
      expect((await closed)[0]).toBe(4003)
      expect(typed).toEqual([])
      expect((await call(path)).status).toBe(403)
      signIn('owner@example.com')
      expect(await (await call(control)).json()).toMatchObject({
        sessions: [{ id, generation: 'g2', granted: false }],
      })
      expect((await share(true, id, 'g2')).status).toBe(200)
      expect((await share(false, id, 'g1')).status).toBe(409)
      terminals.event({ type: 'session.ended', data: { id }, seq: 1, bootId: 'test', at: 1 })
      signIn('guest@example.com')
      expect((await call(path)).status).toBe(403)
      signIn('owner@example.com')
      expect((await share(true, id, 'g2')).status).toBe(200)
      const change = await call('/api/collab/users/guest%40example.com', {
        method: 'PATCH',
        body: JSON.stringify({ permissions: { managePreviews: true } }),
      })
      expect(change.status).toBe(200)
      signIn('guest@example.com')
      expect((await call(path)).status).toBe(403)
    } finally {
      await close()
    }
  })

  it('exposes owner-only collabStateSync status/config endpoints and never accepts or exposes PAT secret values', async () => {
    const syncDir = mkdtempSync(join(tmpdir(), 'aico-collab-sync-api-'))
    const localStore = new WebStore(join(syncDir, 'web.db'), { hostName: 'collab-kasadis-gem' })
    const localReg = new Registry(openTasksDb(join(syncDir, 'tasks.db')))
    const localUsersFile = join(syncDir, 'users.json')
    saveUsersConfig(localUsersFile, {
      users: [
        { email: 'owner@example.org', name: 'Elias', role: 'owner' },
        {
          email: 'nate@example.com',
          name: 'Nate',
          role: 'collaborator',
          permissions: {
            projects: ['seeyousunday'],
            hosts: ['collab-kasadis-gem'],
            interactiveTerminals: false,
            managePreviews: false,
            linkPeerHub: false,
            viewChanges: true,
            reviewChanges: true,
            yourSessions: 'hidden',
          },
        },
      ],
    })
    const localUsers = new UserDirectory(loadUsersConfig(localUsersFile))
    const secretPat = 'github_pat_never_leak_this_secret_value'
    const stateSync = new CollabStateSync({
      dataDir: syncDir,
      configPath: join(syncDir, 'collab-state-sync.json'),
      hostName: 'collab-kasadis-gem',
      store: localStore,
      secrets: {
        hasSecret: (name) => name === 'aico-collab-state-pat',
        readSecret: (name) => (name === 'aico-collab-state-pat' ? secretPat : null),
      },
    })

    const router = new Router()
    registerCollabRoutes(router, {
      store: localStore,
      users: localUsers,
      usersFile: localUsersFile,
      registry: localReg,
      hostName: 'collab-kasadis-gem',
      publicHost: 'collab-kasadis-gem.summitflow.dev',
      accessTeamDomain: null,
      cloudflare: makeFakeCloudflare().client,
      collabStateSync: stateSync,
    })

    let actorEmail = 'owner@example.org'
    const server = createWebServer(
      {
        host: '127.0.0.1',
        port: 0,
        publicHost: 'collab-kasadis-gem.summitflow.dev',
        allowedHostnames: ['localhost', '127.0.0.1', 'collab-kasadis-gem.summitflow.dev'],
        allowedOrigins: ['https://collab-kasadis-gem.summitflow.dev'],
        phoneHosts: [],
        access: null,
        usersFile: localUsersFile,
      } as never,
      router,
      { serve: vi.fn(), closeAll: vi.fn() } as never,
      createStaticSite(join(syncDir, 'static')),
      {
        verify: async () => ({
          ok: true,
          identity: { email: actorEmail, viaCloudflare: true },
          expiresAt: Date.now() + 600_000,
        }),
      } as never,
      localUsers,
    )
    await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve))
    const port = (server.address() as { port: number }).port
    const call = (path: string, init?: RequestInit) =>
      fetch(`http://127.0.0.1:${port}${path}`, {
        ...init,
        headers: {
          host: 'collab-kasadis-gem.summitflow.dev',
          origin: 'https://collab-kasadis-gem.summitflow.dev',
          'content-type': 'application/json',
          ...(init?.headers ?? {}),
        },
      })

    try {
      const overviewRes = await call('/api/collab')
      expect(overviewRes.status).toBe(200)
      const overviewText = await overviewRes.text()
      expect(overviewText).not.toContain(secretPat)
      const overview = JSON.parse(overviewText)
      expect(overview.collabStateSync).toMatchObject({
        state: 'unconfigured',
        configured: false,
        patConfigured: true,
        patLoginName: 'aico-collab-state-pat',
      })

      // Reject raw secret fields and embedded credentials in repoUrl.
      const rejectSecret = await call('/api/collab/state-sync', {
        method: 'PUT',
        body: JSON.stringify({ pat: secretPat }),
      })
      expect(rejectSecret.status).toBe(422)

      const rejectCredUrl = await call('/api/collab/state-sync', {
        method: 'PUT',
        body: JSON.stringify({ repoUrl: `https://${secretPat}@github.com/org/state.git` }),
      })
      expect(rejectCredUrl.status).toBe(422)

      // Valid owner config update succeeds without exposing PAT.
      const updated = await call('/api/collab/state-sync', {
        method: 'PUT',
        body: JSON.stringify({
          repoUrl: 'https://github.com/elias-leslie/aico-collab-state.git',
          branch: 'main',
          personId: 'kasadis',
        }),
      })
      expect(updated.status).toBe(200)
      const updatedText = await updated.text()
      expect(updatedText).not.toContain(secretPat)
      expect(JSON.parse(updatedText).status).toMatchObject({
        configured: true,
        repoUrl: 'https://github.com/elias-leslie/aico-collab-state.git',
        branch: 'main',
        personId: 'kasadis',
        patConfigured: true,
      })

      // Collaborator is refused on all state-sync endpoints.
      actorEmail = 'nate@example.com'
      expect((await call('/api/collab/state-sync')).status).toBe(403)
      expect(
        (
          await call('/api/collab/state-sync', {
            method: 'PUT',
            body: JSON.stringify({ repoUrl: null }),
          })
        ).status,
      ).toBe(403)
      expect((await call('/api/collab/state-sync/run', { method: 'POST' })).status).toBe(403)
    } finally {
      await new Promise<void>((resolve) => server.close(() => resolve()))
      localStore.close()
      localReg.db.close()
      rmSync(syncDir, { recursive: true, force: true })
    }
  })

  it('migrates legacy collaborator pins saved as full down to collaborator without touching personal full peers (#1)', () => {
    const migDir = mkdtempSync(join(tmpdir(), 'aico-pin-migrate-'))
    const migStore = new WebStore(join(migDir, 'web.db'), { hostName: 'davion-sidarli' })
    try {
      const pinsPath = join(migDir, 'fleet-peers.json')
      const fleetPath = join(migDir, 'fleet.json')
      migStore.createCollabInvite({
        id: 'inv-legacy',
        email: 'nate@example.com',
        name: 'Nate',
        role: 'collaborator',
        permissionsJson: JSON.stringify({ projects: ['seeyousunday'] }),
        deviceSlug: 'nate-mbp',
        domainMode: 'host',
        expiresAt: '2027-01-01T00:00:00.000Z',
      })
      migStore.updateCollabInvite('inv-legacy', { enrolled_device: 'nate-mbp', status: 'paired' })
      writeFileSync(
        pinsPath,
        JSON.stringify({
          pins: [
            { name: 'davion-sidarli', publicKey: TEST_PUBKEY, role: 'full' },
            { name: 'aico', publicKey: TEST_PUBKEY, role: 'full' },
            { name: 'collab-nate-mbp', publicKey: NATE_PUBKEY, role: 'full' },
            { name: 'partner-wan-box', publicKey: NATE_PUBKEY, role: 'full' },
          ],
          usedAskIds: ['ask-1'],
        }),
      )
      writeFileSync(
        fleetPath,
        JSON.stringify({
          peers: [
            { name: 'aico', endpoint: { address: '192.168.86.59', port: 7449 }, personal: true },
            {
              name: 'partner-wan-box',
              endpoint: { address: '127.0.0.1', port: 17450 },
              wan: true,
              peerHub: true,
            },
          ],
        }),
      )

      const res = reconcileCollaboratorPins(pinsPath, fleetPath, migStore, 'davion-sidarli')
      expect(res.downgraded.sort()).toEqual(['collab-nate-mbp', 'partner-wan-box'])
      const after = JSON.parse(readFileSync(pinsPath, 'utf8')) as {
        pins: { name: string; role: string }[]
        usedAskIds: string[]
      }
      expect(after.usedAskIds).toEqual(['ask-1'])
      expect(after.pins.find((p) => p.name === 'davion-sidarli')?.role).toBe('full')
      expect(after.pins.find((p) => p.name === 'aico')?.role).toBe('full')
      expect(after.pins.find((p) => p.name === 'collab-nate-mbp')?.role).toBe('collaborator')
      expect(after.pins.find((p) => p.name === 'partner-wan-box')?.role).toBe('collaborator')
    } finally {
      migStore.close()
      rmSync(migDir, { recursive: true, force: true })
    }
  })

  it('serves owner-only release mode, detached op dispatch, and peer release/update endpoints with strict boundaries', async () => {
    const relDir = mkdtempSync(join(tmpdir(), 'aico-rel-api-'))
    const relStore = new WebStore(join(relDir, 'web.db'), { hostName: 'davion-sidarli' })
    const relReg = new Registry(openTasksDb(join(relDir, 'tasks.db')))
    const relUsersFile = join(relDir, 'users.json')
    const relFleet = join(relDir, 'fleet.json')
    const relPins = join(relDir, 'fleet-peers.json')
    const relHosts = join(relDir, 'hosts.json')
    const updaterPath = join(relDir, 'updater.py')
    const peerScript = join(relDir, 'peer-release.sh')
    const stateDir = join(relDir, '.local/state/aico/collab-release')
    const configDir = join(relDir, '.config/aico')
    mkdirSync(stateDir, { recursive: true })
    mkdirSync(configDir, { recursive: true })
    writeFileSync(updaterPath, '#!/usr/bin/env python3\n')
    writeFileSync(peerScript, '#!/bin/sh\n', { mode: 0o755 })
    const source = JSON.stringify({ keys: [TEST_PUBKEY], directory: '/tmp/ch' })
    writeFileSync(join(configDir, 'collab-release.json'), source)
    writeFileSync(
      join(stateDir, 'active.json'),
      JSON.stringify({
        current: { id: '2-bbbbbbbbbbbb', commit: 'b'.repeat(40), sequence: 2 },
        previous: { id: '1-aaaaaaaaaaaa', commit: 'a'.repeat(40), sequence: 1 },
      }),
    )
    writeFileSync(
      join(stateDir, 'status.json'),
      JSON.stringify({
        installed: '2-bbbbbbbbbbbb',
        sourceDigest: createHash('sha256').update(source).digest('hex'),
        state: 'Ready to update',
        available: '3-cccccccccccc',
        availableCommit: 'c'.repeat(40),
      }),
    )
    writeFileSync(
      relFleet,
      JSON.stringify({
        peers: [
          { name: 'aico', endpoint: { address: '192.168.86.59', port: 7449 }, personal: true },
          { name: 'collab-kasadis-gem', endpoint: { address: '192.168.86.60', port: 7449 } },
          {
            name: 'collab-nate-mbp',
            endpoint: { address: '127.0.0.1', port: 17449 },
            wan: true,
            peerHub: true,
          },
        ],
      }),
    )
    writeFileSync(
      relPins,
      JSON.stringify({
        pins: [
          { name: 'aico', publicKey: TEST_PUBKEY, role: 'full' },
          { name: 'collab-kasadis-gem', publicKey: TEST_PUBKEY, role: 'worker' },
          { name: 'collab-nate-mbp', publicKey: NATE_PUBKEY, role: 'collaborator' },
        ],
      }),
    )
    writeFileSync(
      relHosts,
      JSON.stringify([
        { name: 'aico', ssh: 'aico-gem' },
        { name: 'collab-kasadis-gem', ssh: 'collab-kasadis-gem' },
        { name: 'collab-nate-mbp', ssh: 'collab-nate-mbp', peerHub: true },
      ]),
    )
    saveUsersConfig(relUsersFile, {
      users: [
        { email: 'owner@example.org', name: 'Elias', role: 'owner' },
        {
          email: 'nate@example.com',
          name: 'Nate',
          role: 'collaborator',
          permissions: resolvePermissions('collaborator', { projects: ['seeyousunday'] }),
        },
      ],
    })
    const relUsers = new UserDirectory(loadUsersConfig(relUsersFile))
    const systemdCalls: { cmd: string; argv: readonly string[] }[] = []
    let failSystemd = false
    let peerActive = true
    let busyCount = 0
    let actor = 'owner@example.org'
    const relRouter = new Router()
    let hostedState = 'Disabled'
    let checkedAt = new Date().toISOString()
    const guestSnapshot = vi.fn(async (host: string) => ({
      commit: host === 'collab-kasadis-gem' ? 'b'.repeat(40) : 'd'.repeat(40),
      mode: host === 'collab-kasadis-gem' ? 'disabled' : 'manual',
      sequence: host === 'collab-kasadis-gem' ? null : 14,
      state: host === 'collab-kasadis-gem' ? hostedState : 'Current',
      checkedAt,
      pinReason: 'private',
    }))
    const guests = ['collab-kasadis-gem', 'collab-nate-mbp'].map((name, i) => ({
      name,
      hostname: name,
      peerHub: i === 1,
      control: controlSocketPath(name),
      state: 'connected',
      machineFingerprint: String(i).repeat(64),
    }))
    registerCollabRoutes(relRouter, {
      readGuestSnapshot: guestSnapshot,
      isUnitActive: async (unit) => unit.startsWith('aico-collab-peer-op-') && peerActive,
      store: relStore,
      users: relUsers,
      usersFile: relUsersFile,
      registry: relReg,
      hostName: 'davion-sidarli',
      publicHost: 'aico.summitflow.dev',
      accessTeamDomain: 'summitflow.cloudflareaccess.com',
      cloudflare: createCollabCloudflareClient(null),
      homeDir: relDir,
      dataDir: join(relDir, '.local/state/aico'),
      fleetConfigPath: relFleet,
      fleetAllowlistPath: relPins,
      hostsFile: relHosts,
      updaterPath,
      peerReleaseScriptPath: peerScript,
      tether: {
        hostRoster: async () => ({ machineFingerprint: 'a'.repeat(64), items: guests }),
        listSessions: async () =>
          Array.from({ length: busyCount }, (_, i) => ({
            host: null,
            status: 'running',
            id: `s${i}`,
          })),
        hosts: async () => [
          { name: 'aico', hostname: 'aico-gem', ssh: 'aico-gem', state: 'offline' },
          { name: 'collab-kasadis-gem', hostname: 'collab-kasadis-gem', state: 'connected' },
          {
            name: 'collab-nate-mbp',
            hostname: 'collab-nate-mbp',
            state: 'connected',
            peerHub: true,
          },
        ],
      },
      syncLoop: {
        status: () => [
          { name: 'collab-nate-mbp', host: 'collab-nate-mbp', state: 'ok', lastSyncAt: Date.now() },
          {
            name: 'collab-kasadis-gem',
            host: 'collab-kasadis-gem',
            state: 'ok',
            lastSyncAt: Date.now(),
            releaseObservedAt: Date.now(),
            release: {
              state: 'Disabled',
              mode: 'disabled',
              commit: 'b'.repeat(40),
              sequence: null,
              teamVersion: null,
            },
          },
        ],
      },
      runSystemd: async (cmd, argv) => {
        if (failSystemd) throw new Error('systemd down')
        systemdCalls.push({ cmd, argv })
      },
    })
    const server = createWebServer(
      {
        host: '127.0.0.1',
        port: 0,
        publicHost: 'aico.summitflow.dev',
        allowedHostnames: ['localhost', '127.0.0.1', 'aico.summitflow.dev'],
        allowedOrigins: ['https://aico.summitflow.dev'],
        phoneHosts: [],
        access: null,
        usersFile: relUsersFile,
      } as never,
      relRouter,
      { serve: vi.fn(), closeAll: vi.fn() } as never,
      createStaticSite(join(relDir, 'static')),
      {
        verify: async () => ({
          ok: true,
          identity: { email: actor, viaCloudflare: true },
          expiresAt: Date.now() + 600_000,
        }),
      } as never,
      relUsers,
    )
    await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve))
    const addr = server.address() as { port: number }
    const call = (path: string, init: RequestInit = {}) =>
      fetch(`http://127.0.0.1:${addr.port}${path}`, {
        ...init,
        headers: {
          host: 'aico.summitflow.dev',
          origin: 'https://aico.summitflow.dev',
          'cf-ray': 'ray',
          'content-type': 'application/json',
          ...(init.headers ?? {}),
        },
      })
    try {
      // Collaborator is refused (403) on every release endpoint.
      actor = 'nate@example.com'
      for (const [method, path] of [
        ['GET', '/api/collab/release'],
        ['POST', '/api/collab/release/mode'],
        ['POST', '/api/collab/release/check'],
        ['POST', '/api/collab/release/update'],
        ['POST', '/api/collab/release/install-when-idle'],
        ['POST', '/api/collab/release/cancel-install'],
        ['POST', '/api/collab/release/rollback'],
        ['GET', '/api/collab/releases/peers'],
        ['POST', '/api/collab/releases/peers/collab-kasadis-gem/update'],
      ]) {
        expect(
          (await call(path, { method, body: method === 'POST' ? '{}' : undefined })).status,
        ).toBe(403)
      }

      // Owner switches mode to pinned, tries update/rollback -> 409, then switches to manual.
      actor = 'owner@example.org'
      const pinRes = await call('/api/collab/release/mode', {
        method: 'POST',
        body: JSON.stringify({ mode: 'pinned', reason: 'Keep stable' }),
      })
      expect(pinRes.status).toBe(200)
      expect(await pinRes.json()).toMatchObject({
        mode: 'pinned',
        state: 'Pinned',
        pinReason: 'Keep stable',
      })
      expect((await call('/api/collab/release/update', { method: 'POST' })).status).toBe(409)
      expect((await call('/api/collab/release/rollback', { method: 'POST' })).status).toBe(409)

      const manualRes = await call('/api/collab/release/mode', {
        method: 'POST',
        body: JSON.stringify({ mode: 'manual' }),
      })
      expect(manualRes.status).toBe(200)
      expect(await manualRes.json()).toMatchObject({
        mode: 'manual',
        state: 'Ready to update',
        pinReason: null,
      })

      // A live session doesn't override the digest check or prevent an update.
      busyCount = 1
      expect(
        (
          await call('/api/collab/release/install-when-idle', {
            method: 'POST',
            body: JSON.stringify({ digest: 'a'.repeat(64) }),
          })
        ).status,
      ).toBe(409)
      expect(
        (
          await call('/api/collab/release/cancel-install', {
            method: 'POST',
            body: JSON.stringify({ digest: 'a'.repeat(64) }),
          })
        ).status,
      ).toBe(409)
      const updRes = await call('/api/collab/release/update', { method: 'POST' })
      busyCount = 0
      expect(updRes.status).toBe(202)
      expect(await updRes.json()).toMatchObject({ op: { action: 'update', status: 'running' } })
      expect(systemdCalls.at(-1)?.argv).toContain('--service-type=exec')
      expect(systemdCalls.at(-1)?.argv).not.toContain('--wait')

      // Systemd failure returns 503 with no fallback.
      writeFileSync(
        join(stateDir, 'op.json'),
        JSON.stringify({
          id: 'old',
          action: 'update',
          startedAt: '2026-12-16T00:00:00Z',
          status: 'done',
        }),
      )
      failSystemd = true
      expect((await call('/api/collab/release/check', { method: 'POST' })).status).toBe(503)
      failSystemd = false

      // Linked peers list & remote update gates: 403 collaborator VM, 409 offline standby, 202 hosted guest with --collab-build!
      expect(guestSnapshot).not.toHaveBeenCalled()
      const peersRes = await call('/api/collab/releases/peers')
      expect(peersRes.status).toBe(200)
      const peersBody = (await peersRes.json()) as {
        peers: { name: string; drift: string; canRemoteUpdate: boolean }[]
      }
      expect(peersBody.peers.find((p) => p.name === 'collab-nate-mbp')).toMatchObject({
        drift: 'current',
        installedSequence: 14,
        installedCommit: 'd'.repeat(40),
        pinReason: null,
        canRemoteUpdate: false,
      })
      expect(peersBody.peers.find((p) => p.name === 'collab-kasadis-gem')).toMatchObject({
        drift: 'current',
        installedCommit: 'b'.repeat(40),
      })
      expect(guestSnapshot).toHaveBeenCalledTimes(2)
      guests[0]!.state = 'identity_changed'
      guests[1]!.machineFingerprint = 'a'.repeat(64)
      const changed = await (await call('/api/collab/releases/peers')).json()
      expect(guestSnapshot).toHaveBeenCalledTimes(2)
      expect(JSON.stringify(changed)).not.toContain('d'.repeat(40))
      guests[0]!.state = 'connected'
      guests[1]!.machineFingerprint = '1'.repeat(64)
      checkedAt = '2025-01-01T00:00:00Z'
      const old = (await (await call('/api/collab/releases/peers')).json()) as typeof peersBody
      expect(old.peers.find((p) => p.name === 'collab-nate-mbp')).toMatchObject({
        drift: 'stale',
        checkedAt: '2025-01-01T00:00:00.000Z',
        installedSequence: 14,
      })
      expect(
        (await call('/api/collab/releases/peers/collab-nate-mbp/update', { method: 'POST' }))
          .status,
      ).toBe(403)
      expect(
        (await call('/api/collab/releases/peers/aico/update', { method: 'POST' })).status,
      ).toBe(409)
      guestSnapshot.mockClear()
      const launches = systemdCalls.length
      hostedState = 'Deferred'
      const updateHost = '/api/collab/releases/peers/collab-kasadis-gem/update'
      expect((await call(updateHost, { method: 'POST' })).status).toBe(409)
      expect(guestSnapshot.mock.calls).toEqual([['collab-kasadis-gem']])
      guestSnapshot.mockRejectedValueOnce(new Error('unavailable'))
      expect((await call(updateHost, { method: 'POST' })).status).toBe(409)
      expect(systemdCalls).toHaveLength(launches)
      hostedState = 'Disabled'
      const guestUpd = await call(updateHost, {
        method: 'POST',
      })
      expect(guestUpd.status).toBe(202)
      expect(await guestUpd.json()).toMatchObject({ host: 'collab-kasadis-gem', status: 'running' })
      expect(systemdCalls.at(-1)?.argv).toContain('--collab-build')
      expect(systemdCalls.at(-1)?.argv).toContain('collab-kasadis-gem')
      const hosted = async () => {
        const response = await call('/api/collab/releases/peers')
        const data = (await response.json()) as typeof peersBody
        return data.peers.find((p) => p.name === 'collab-kasadis-gem')
      }
      expect(await hosted()).toMatchObject({
        activeOp: { status: 'running' },
        canRemoteUpdate: false,
      })
      peerActive = false
      expect(await hosted()).toMatchObject({
        activeOp: { status: 'failed' },
        canRemoteUpdate: true,
      })
    } finally {
      await new Promise<void>((resolve) => server.close(() => resolve()))
      relStore.close()
      relReg.db.close()
      rmSync(relDir, { recursive: true, force: true })
    }
  })
})
