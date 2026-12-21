import {
  cleanup,
  fireEvent,
  render,
  screen,
  waitFor,
  within,
} from '@testing-library/react'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { resetAicoReleaseForTest } from '@/lib/hooks/use-aico-release'
import { CollaboratorsPage } from './CollaboratorsPage'
import { InviteJoinPage } from './InviteJoinPage'

const overviewMock = {
  multiUserEnabled: true,
  hub: {
    name: 'collab-kasadis-gem',
    url: 'https://collab-kasadis-gem.summitflow.dev',
    publicHost: 'collab-kasadis-gem.summitflow.dev',
    domain: 'summitflow.dev',
    fleetHostname: 'fleet-kasadis-gem.summitflow.dev',
    identity: {
      name: 'collab-kasadis-gem',
      role: 'full',
      publicKey: 'MCowBQYDK2VwAyEAHl8owOue5idM3OQjVTO5i2oEeGItliR4XjhXmzUOukA=',
      code: 'CA6B-5C78-D9A1',
    },
  },
  cloudflare: { configured: true, domain: 'summitflow.dev' },
  collabStateSync: {
    state: 'unconfigured' as const,
    configured: false,
    repoUrl: null,
    branch: 'main',
    personId: 'kasadis',
    patLoginName: 'aico-collab-state-pat',
    patConfigured: false,
    ageKeyLoginName: 'aico-collab-age-key',
    ageKeyConfigured: false,
    ageRecipientsCount: 0,
    intervalSeconds: 120,
    lastSyncAt: null,
    lastPullAt: null,
    lastPushAt: null,
    pendingPush: false,
    detail: 'Not configured · local only',
    watermarks: {},
  },
  projects: [
    {
      id: 'seeyousunday',
      name: 'SeeYouSunday',
      rootPath: '/home/kasadis/workspaces/projects/seeyousunday',
    },
  ],
  availableHosts: ['collab-kasadis-gem', 'davion-sidarli'],
  users: [
    {
      email: 'eliasleslie@gmail.com',
      name: 'Elias',
      role: 'owner' as const,
      permissions: {
        projects: 'all' as const,
        interactiveTerminals: true,
        managePreviews: true,
        linkPeerHub: true,
      },
    },
  ],
  invites: [
    {
      id: 'inv-1',
      email: 'nate.freeman.npi@gmail.com',
      name: 'Nate Freeman',
      role: 'collaborator' as const,
      permissions: {
        projects: ['seeyousunday'],
        viewChanges: true,
        interactiveTerminals: true,
        managePreviews: true,
        linkPeerHub: true,
      },
      deviceSlug: 'nate-mbp',
      domainMode: 'host' as const,
      customDomain: null,
      peerHostname: 'collab-nate-mbp.summitflow.dev',
      fleetHostname: 'fleet-nate-mbp.summitflow.dev',
      previewHostname: 'sys-nate.summitflow.dev',
      tunnelProvisioned: true,
      accessAud: 'a'.repeat(64),
      status: 'enrolled' as const,
      expired: false,
      enrolledOs: 'macos',
      enrolledVmMode: 'fresh_vm',
      enrolledDevice: 'nate-mbp',
      enrolledPublicKey:
        'MCowBQYDK2VwAyEAxDaYEt1Qk6qh5G/pDsSdCtO0MCW3UOgC0NFkyiJ8PzI=',
      enrolledCode: 'ABCD-1234-EF56',
      inviteUrl: 'https://collab-kasadis-gem.summitflow.dev/invite?id=inv-1',
      createdByEmail: 'eliasleslie@gmail.com',
      createdAt: '2026-12-09T20:00:00.000Z',
      expiresAt: '2026-12-23T20:00:00.000Z',
      updatedAt: '2026-12-09T20:05:00.000Z',
    },
  ],
}

describe('CollaboratorsPage and InviteJoinPage', () => {
  beforeEach(() => {
    resetAicoReleaseForTest()
    vi.restoreAllMocks()
  })

  afterEach(() => {
    cleanup()
    vi.unstubAllGlobals()
    resetAicoReleaseForTest()
  })

  it('shows a load failure without inventing empty invitations or counts and retries', async () => {
    const fetchMock = vi
      .fn()
      .mockResolvedValueOnce(new Response('', { status: 503 }))
      .mockResolvedValueOnce(Response.json(overviewMock))
    vi.stubGlobal('fetch', fetchMock)
    render(<CollaboratorsPage />)
    expect(await screen.findByText(/Couldn’t load collaborators/)).toBeVisible()
    expect(
      screen.queryByText(/Loading collaborators|No invites sent/),
    ).toBeNull()
    fireEvent.click(screen.getByRole('button', { name: 'Retry' }))
    expect(await screen.findByText('Elias')).toBeVisible()
  })

  it('distinguishes ongoing shell access from visibility and edits only the chosen email and permission', async () => {
    const helper = {
      name: 'Helper',
      email: 'helper@example.org',
      role: 'collaborator',
      permissions: {
        projects: ['seeyousunday'],
        hosts: [overviewMock.hub.name],
        interactiveTerminals: true,
        yourSessions: 'hidden',
        managePreviews: false,
        linkPeerHub: false,
      },
    }
    const observer = {
      ...helper,
      email: 'observer@example.org',
      permissions: {
        ...helper.permissions,
        interactiveTerminals: false,
        yourSessions: 'join',
      },
    }
    const updates: unknown[] = []
    const sessionRequests: string[] = []
    vi.stubGlobal('fetch', async (url: string, init?: RequestInit) => {
      if (url === '/api/collab') {
        return Response.json({
          ...overviewMock,
          users: [helper, observer],
          invites: [],
        })
      }
      if (init?.method === 'PATCH') {
        const body = JSON.parse(String(init.body))
        updates.push([url, body])
        const permissions = { ...helper.permissions, ...body.permissions }
        return Response.json({ user: { ...helper, permissions } })
      }
      if (url.endsWith('/session-control')) {
        sessionRequests.push(url)
        return Response.json({ sessions: [] })
      }
      return new Response('', { status: 404 })
    })
    render(<CollaboratorsPage />)
    const row = await screen.findByRole('button', { name: /helper@example/ })
    expect(row).toHaveTextContent('Ongoing shell and agent access on')
    expect(row).toHaveTextContent('Others’ sessions hidden')
    const observerRow = screen.getByRole('button', { name: /observer@example/ })
    expect(observerRow).toHaveTextContent('Ongoing shell and agent access off')
    expect(observerRow).toHaveTextContent(
      'Can watch others’ sessions by default',
    )
    expect(screen.queryByText(/Remote sign-in/)).toBeNull()
    expect(sessionRequests).toEqual([])
    fireEvent.click(row)
    expect(sessionRequests).toEqual([
      '/api/collab/users/helper%40example.org/session-control',
    ])
    const controls = within(
      screen.getByRole('group', { name: /helper@example/ }),
    )
    expect(controls.getByText(/shared VM account/)).toHaveTextContent(
      /permissions.*files and signed-in tools/,
    )
    expect(controls.getByText(/disconnects/)).toHaveTextContent(
      /jobs keep running/,
    )
    const access = controls.getByRole('switch', {
      name: 'Allow new sessions until turned off',
    })
    expect(access).toBeChecked()
    const sessionPicker = screen.getByText('Join one session')
    fireEvent.click(access)
    expect(sessionPicker).toBeVisible()
    expect(
      screen.getByRole('button', { name: /Refresh sessions/ }),
    ).toBeDisabled()
    await waitFor(() => expect(access).not.toBeChecked())
    expect(updates).toEqual([
      [
        '/api/collab/users/helper%40example.org',
        { permissions: { interactiveTerminals: false } },
      ],
    ])
    expect(row).toHaveTextContent('Ongoing shell and agent access off')
    expect(row).toHaveTextContent('Others’ sessions hidden')
    expect(screen.getByLabelText('SeeYouSunday')).toBeChecked()
    await waitFor(() => expect(sessionRequests).toHaveLength(2))
  })

  it.each([true, false])(
    'shows guest sign-in configuration (%s) and locks stale access controls',
    async (configured) => {
      const guest = {
        ...overviewMock.invites[0],
        permissions: {
          ...overviewMock.invites[0].permissions,
          hosts: [overviewMock.hub.name],
        },
      }
      const overview = {
        ...overviewMock,
        hub: { ...overviewMock.hub, browserSignInConfigured: configured },
        users: [guest],
        invites: [],
      }
      let available = true
      vi.stubGlobal('fetch', async (url: string) => {
        if (url.endsWith('/session-control'))
          return Response.json({ sessions: [] })
        if (available && url === '/api/collab') return Response.json(overview)
        return new Response('', { status: 503 })
      })
      render(<CollaboratorsPage />)
      expect(
        await screen.findByText(
          configured
            ? 'Remote sign-in is configured. Test the connection from another device.'
            : 'Remote sign-in is not configured for this hub.',
        ),
      ).toBeVisible()
      fireEvent.click(screen.getByText(guest.name))
      const access = screen.getByRole('switch', {
        name: 'Allow new sessions until turned off',
      })
      expect(access).toBeEnabled()
      expect(await screen.findByText('Join one session')).toBeVisible()
      available = false
      fireEvent.click(screen.getByRole('button', { name: 'Refresh' }))
      expect(access).toBeDisabled()
      expect(
        await screen.findByText(/Couldn’t load collaborators/),
      ).toBeVisible()
      expect(screen.queryByText(/Remote sign-in/)).toBeNull()
      expect(screen.queryByText('Join one session')).toBeNull()
      expect(access).toBeDisabled()
      expect(
        screen.getByRole('button', { name: 'Revoke access' }),
      ).toBeDisabled()
      expect(screen.getByLabelText('SeeYouSunday')).toBeDisabled()
      available = true
      fireEvent.click(screen.getByRole('button', { name: 'Retry' }))
      await waitFor(() => expect(access).toBeEnabled())
    },
  )

  it('allows one session while keeping ongoing workstation input locked', async () => {
    const guest = {
      ...overviewMock.invites[0],
      permissions: {
        ...overviewMock.invites[0].permissions,
        hosts: ['workstation'],
      },
    }
    const overview = {
      ...overviewMock,
      hub: { ...overviewMock.hub, name: 'workstation', personalHost: true },
      users: [guest],
      invites: [],
    }
    const requests: string[] = []
    vi.stubGlobal('fetch', async (url: string) => {
      if (url === '/api/collab') return Response.json(overview)
      if (url.endsWith('/session-control')) {
        requests.push(url)
        return Response.json({ sessions: [] })
      }
      return new Response('', { status: 404 })
    })
    render(<CollaboratorsPage />)
    fireEvent.click(await screen.findByText(guest.name))
    expect(
      screen.getByText(/Ongoing shell and agent access locked/),
    ).toBeVisible()
    const access = screen.getByRole('switch', {
      name: 'Allow new sessions until turned off',
    })
    expect(access).not.toBeChecked()
    expect(access).toBeDisabled()
    expect(screen.getByText(/will enable new sessions/)).toBeVisible()
    for (const join of screen.getAllByRole('radio', { name: 'Join' })) {
      expect(join).toBeDisabled()
    }
    expect(await screen.findByText('Join one session')).toBeVisible()
    expect(requests).toEqual([
      `/api/collab/users/${encodeURIComponent(guest.email)}/session-control`,
    ])
  })

  it.each([
    { hosts: [] },
    { projects: [] },
    { yourSessions: 'join' },
    { yourSessionsByProject: { seeyousunday: 'join' } },
  ])(
    'offers Join across hosts for an eligible project (%j)',
    async (permissions) => {
      const guest = {
        ...overviewMock.invites[0],
        permissions: {
          ...overviewMock.invites[0].permissions,
          hosts: [overviewMock.hub.name],
          ...permissions,
        },
      }
      const overview = { ...overviewMock, users: [guest], invites: [] }
      vi.stubGlobal('fetch', async (url: string) =>
        url === '/api/collab'
          ? Response.json(overview)
          : new Response('', { status: 404 }),
      )
      render(<CollaboratorsPage />)
      fireEvent.click(await screen.findByText(guest.name))
      expect(screen.getByText('Shell and agent sessions')).toBeVisible()
      if ('projects' in permissions)
        expect(screen.queryByText('Join one session')).toBeNull()
      else expect(screen.getByText('Join one session')).toBeVisible()
    },
  )

  it('opens only the provisioned guest sign-in and hides it after a failed refresh', async () => {
    const invite = { ...overviewMock.invites[0], status: 'setup' }
    let available = true
    vi.stubGlobal('fetch', async (input: RequestInfo | URL) =>
      available && String(input) === '/api/collab'
        ? Response.json({ ...overviewMock, invites: [invite] })
        : new Response('', { status: 503 }),
    )
    render(<CollaboratorsPage />)
    fireEvent.click(await screen.findByText(/separate sign-in/))
    expect(screen.getByText(/don’t give you remote control/)).toBeVisible()
    expect(
      screen.getByText(/Sign in through Cloudflare Access/),
    ).toHaveTextContent(
      'The guest owner decides which sessions you can see or run.',
    )
    const link = screen.getByRole('link', { name: 'Open guest Aico' })
    expect(link).toHaveAttribute(
      'href',
      'https://collab-nate-mbp.summitflow.dev/',
    )
    expect(link).toHaveAttribute('target', '_blank')
    expect(link).toHaveAttribute('rel', 'noopener noreferrer')
    available = false
    fireEvent.click(screen.getByRole('button', { name: 'Refresh' }))
    expect(await screen.findByText(/Couldn’t load collaborators/)).toBeVisible()
    expect(screen.queryByRole('link', { name: 'Open guest Aico' })).toBeNull()
  })

  it.each([
    { tunnelProvisioned: false },
    { accessAud: null },
    { domainMode: 'custom' },
    { enrolledDevice: 'other' },
    { peerHostname: 'collab-nate-mbp.summitflow.dev@other.example' },
    { peerHostname: 'javascript:alert(1)' },
    { status: 'revoked' },
  ])('never links an unverified guest address with %j', async (change) => {
    const invite = { ...overviewMock.invites[0], status: 'paired', ...change }
    vi.stubGlobal('fetch', async (input: RequestInfo | URL) =>
      String(input) === '/api/collab'
        ? Response.json({ ...overviewMock, invites: [invite] })
        : new Response('', { status: 404 }),
    )
    render(<CollaboratorsPage />)
    fireEvent.click(await screen.findByText(/^Nate Freeman \(/))
    expect(screen.getByText(/Setup link ·/)).toBeVisible()
    expect(screen.queryByRole('link', { name: 'Open guest Aico' })).toBeNull()
    if (invite.status === 'paired') {
      expect(screen.getByText('No verified guest link')).toBeVisible()
    }
    if (change.peerHostname) {
      expect(
        screen.queryByText(change.peerHostname, { exact: false }),
      ).toBeNull()
    }
  })

  it('renders pending peer approvals, approves a peer, and opens the invite form', async () => {
    const fetchMock = vi.fn(
      async (input: RequestInfo | URL, init?: RequestInit) => {
        const url = String(input)
        if (url === '/api/collab') {
          return new Response(JSON.stringify(overviewMock), { status: 200 })
        }
        if (
          url === '/api/collab/invites/inv-1/approve' &&
          init?.method === 'POST'
        ) {
          return new Response(
            JSON.stringify({
              invite: { ...overviewMock.invites[0], status: 'paired' },
              peerName: 'collab-nate-mbp',
              pin: { pinned: true, note: 'Pinned collab-nate-mbp' },
              fleet: { updated: true, note: 'Added WAN peerHub' },
            }),
            { status: 200 },
          )
        }
        return new Response('{}', { status: 404 })
      },
    )
    vi.stubGlobal('fetch', fetchMock)

    render(<CollaboratorsPage />)

    expect(await screen.findByText(/Waiting for peer approval/i)).toBeTruthy()
    expect(screen.getByText(/ABCD-1234-EF56/i)).toBeTruthy()

    fireEvent.click(
      screen.getByRole('button', { name: /Approve Nate Freeman’s computer/i }),
    )
    await waitFor(() => {
      expect(screen.getByText(/Paired collab-nate-mbp/i)).toBeTruthy()
    })

    fireEvent.click(
      screen.getByRole('button', { name: /Invite collaborator/i }),
    )
    expect(screen.getByLabelText(/Gmail address/i)).toBeTruthy()
    expect(screen.getByText(/SeeYouSunday/i)).toBeTruthy()

    expect(screen.getByLabelText('SeeYouSunday')).not.toBeChecked()
    fireEvent.click(screen.getByText('Select all current'))
    expect(screen.getByLabelText('SeeYouSunday')).toBeChecked()
    expect(screen.queryByLabelText(/Computer name/i)).toBeNull()
    fireEvent.click(
      screen.getByRole('switch', { name: /Connect their own computer/i }),
    )
    fireEvent.change(screen.getByLabelText(/Gmail address/), {
      target: { value: overviewMock.users[0].email.toUpperCase() },
    })
    expect(screen.getByText(/replaces all existing permissions/)).toBeVisible()
    expect(
      screen.getByRole('button', { name: 'Update access & create link' }),
    ).toBeDisabled()
    // Computer name & domain mode hide when role switches to owner or linkPeerHub turns off.
    expect(screen.getByLabelText(/Computer name/i)).toBeTruthy()
    expect(screen.getByLabelText(/Address for their Aico/i)).toBeTruthy()
    fireEvent.click(
      screen.getByRole('switch', { name: /Connect their own computer/i }),
    )
    expect(screen.queryByLabelText(/Computer name/i)).toBeNull()
    expect(screen.queryByLabelText(/Address for their Aico/i)).toBeNull()
    fireEvent.click(
      screen.getByRole('switch', { name: /Connect their own computer/i }),
    )
    fireEvent.change(screen.getByLabelText(/^Role$/i), {
      target: { value: 'owner' },
    })
    expect(screen.queryByLabelText(/Computer name/i)).toBeNull()
    expect(screen.queryByLabelText(/Address for their Aico/i)).toBeNull()
  })

  it('edits per-project checkboxes on an existing collaborator and clears lastCreatedUrl on non-invite actions', async () => {
    const patchBodies: unknown[] = []
    const withCollab = {
      ...overviewMock,
      projects: [
        ...overviewMock.projects,
        { id: 'aico', name: 'Aico', rootPath: '/srv/workspaces/projects/aico' },
      ],
      users: [
        ...overviewMock.users,
        {
          email: 'nate.freeman.npi@gmail.com',
          name: 'Nate Freeman',
          role: 'collaborator' as const,
          permissions: {
            projects: ['seeyousunday'],
            interactiveTerminals: true,
            managePreviews: true,
            linkPeerHub: true,
          },
        },
      ],
    }
    const fetchMock = vi.fn(
      async (input: RequestInfo | URL, init?: RequestInit) => {
        const url = String(input)
        if (url === '/api/collab') {
          return new Response(JSON.stringify(withCollab), { status: 200 })
        }
        if (url.endsWith('/session-control'))
          return Response.json({ sessions: [] })
        if (url.startsWith('/api/collab/users/') && init?.method === 'PATCH') {
          patchBodies.push(JSON.parse(String(init.body)))
          return new Response(JSON.stringify({ user: withCollab.users[1] }), {
            status: 200,
          })
        }
        return new Response('{}', { status: 404 })
      },
    )
    vi.stubGlobal('fetch', fetchMock)

    render(<CollaboratorsPage />)
    const nateSummary = await screen.findByText('Nate Freeman')
    fireEvent.click(nateSummary)

    const aicoCheckbox = await screen.findByLabelText('Aico')
    expect((aicoCheckbox as HTMLInputElement).checked).toBe(false)
    fireEvent.click(aicoCheckbox)

    await waitFor(() => {
      expect(patchBodies).toHaveLength(1)
    })
    expect(patchBodies[0]).toMatchObject({
      permissions: { projects: ['seeyousunday', 'aico'] },
    })
  })

  it('can share a workstation with a browser-only watcher without enabling pairing or input', async () => {
    const bodies: unknown[] = []
    const overview = {
      ...overviewMock,
      availableHosts: [],
      hub: {
        ...overviewMock.hub,
        name: 'workstation',
        personalHost: false,
        interactiveCollabAllowed: false,
      },
    }
    vi.stubGlobal(
      'fetch',
      async (input: RequestInfo | URL, init?: RequestInit) => {
        if (String(input) === '/api/collab') return Response.json(overview)
        if (init?.method === 'POST') {
          bodies.push(JSON.parse(String(init.body)))
          return Response.json({
            invite: overview.invites[0],
            inviteUrl: overview.invites[0].inviteUrl,
            cloudflare: { detail: 'Manual' },
          })
        }
        return new Response('{}', { status: 404 })
      },
    )
    render(<CollaboratorsPage />)
    await screen.findByText('Elias')
    fireEvent.click(screen.getByRole('button', { name: 'Invite collaborator' }))
    fireEvent.change(screen.getByLabelText('Name'), {
      target: { value: 'Viewer' },
    })
    fireEvent.change(screen.getByLabelText('Gmail address'), {
      target: { value: 'viewer@example.org' },
    })
    fireEvent.click(screen.getByLabelText('SeeYouSunday'))
    fireEvent.click(screen.getByRole('radio', { name: 'Watch' }))
    expect(screen.getByRole('radio', { name: 'Join' })).toBeDisabled()
    const submit = screen.getByRole('button', {
      name: 'Grant access & create link',
    })
    expect(submit).toBeDisabled()
    fireEvent.click(screen.getByLabelText('workstation (watch only)'))
    fireEvent.click(submit)
    await waitFor(() => expect(bodies).toHaveLength(1))
    expect(bodies[0]).toMatchObject({
      permissions: {
        projects: ['seeyousunday'],
        hosts: ['workstation'],
        yourSessions: 'watch',
        linkPeerHub: false,
        interactiveTerminals: false,
      },
    })
  })

  it('allows standing Join on an assigned VM via invites and project controls while the workstation stays watch-only', async () => {
    const posts: unknown[] = []
    const email = 'guest@example.org'
    const machine = 'collab-guest'
    const guest = {
      email,
      name: 'Guest',
      role: 'collaborator',
      permissions: {
        projects: ['seeyousunday'],
        hosts: ['workstation', machine],
        interactiveTerminals: true,
        managePreviews: false,
        linkPeerHub: false,
      },
    }
    const overview = {
      ...overviewMock,
      hub: {
        ...overviewMock.hub,
        name: 'workstation',
        interactiveCollabAllowed: false,
      },
      availableHosts: [machine, 'collab-other'],
      dedicatedHosts: { [machine]: email, 'collab-other': 'other@example.org' },
      users: [...overviewMock.users, guest],
    }
    vi.stubGlobal('fetch', async (url: string, init?: RequestInit) => {
      if (url === '/api/collab') return Response.json(overview)
      if (url.endsWith('/session-control'))
        return Response.json({ sessions: [] })
      const body = JSON.parse(String(init?.body))
      posts.push(body)
      guest.permissions = { ...guest.permissions, ...body.permissions }
      return Response.json(
        init?.method === 'PATCH'
          ? { user: guest }
          : {
              invite: overview.invites[0],
              inviteUrl: overview.invites[0].inviteUrl,
            },
      )
    })
    render(<CollaboratorsPage />)
    await screen.findByText('Elias')
    fireEvent.click(screen.getByRole('button', { name: 'Invite collaborator' }))
    fireEvent.change(screen.getByLabelText('Name'), {
      target: { value: 'Guest' },
    })
    fireEvent.change(screen.getByLabelText('Gmail address'), {
      target: { value: email },
    })
    fireEvent.click(screen.getByLabelText('SeeYouSunday'))
    fireEvent.click(screen.getByLabelText('workstation (watch only)'))
    const input = screen.getByRole('switch', {
      name: 'Allow new sessions until turned off',
    })
    expect(input).not.toBeChecked()
    expect(screen.getByText(/shared VM account/)).toHaveTextContent(email)
    expect(input).toBeDisabled()
    expect(screen.queryByLabelText('collab-other')).toBeNull()
    fireEvent.click(screen.getByLabelText(machine))
    expect(input).toBeEnabled()
    const inviteJoin = screen.getByRole('radio', { name: 'Join' })
    expect(inviteJoin).toBeDisabled()
    fireEvent.click(input)
    expect(screen.getByRole('radio', { name: 'Hidden' })).toBeChecked()
    expect(inviteJoin).toBeEnabled()
    expect(screen.getByText(/only on assigned VMs/)).toBeVisible()
    fireEvent.click(inviteJoin)
    expect(inviteJoin).toBeChecked()
    fireEvent.click(
      screen.getByRole('button', { name: 'Update access & create link' }),
    )
    await waitFor(() =>
      expect(posts[0]).toMatchObject({
        permissions: {
          hosts: ['workstation', machine],
          interactiveTerminals: true,
          yourSessions: 'join',
        },
      }),
    )
    fireEvent.click(screen.getByText('Guest'))
    const enabled = screen.getByRole('switch', {
      name: 'Allow new sessions until turned off',
    })
    expect(enabled).toBeChecked()
    expect(screen.getByText(/workstation stays watch-only/)).toBeVisible()
    expect(screen.getByText('Join one session')).toBeVisible()
    expect(screen.queryByLabelText('collab-other')).toBeNull()
    const defaults = within(
      screen.getByRole('radiogroup', {
        name: /Your sessions visibility for Guest/,
      }),
    )
    const defaultJoin = defaults.getByRole('radio', { name: 'Join' })
    expect(defaultJoin).toBeChecked()
    fireEvent.click(defaults.getByRole('radio', { name: 'Watch' }))
    await waitFor(() => expect(defaultJoin).not.toBeChecked())
    expect(screen.getByText('Join one session')).toBeVisible()
    expect(posts[1]).toEqual({ permissions: { yourSessions: 'watch' } })
    fireEvent.click(screen.getByText(/Project exceptions \(0\)/))
    const projectJoin = within(
      screen.getByRole('radiogroup', {
        name: /Your sessions for SeeYouSunday/,
      }),
    ).getByRole('radio', { name: 'Join' })
    expect(projectJoin).toBeEnabled()
    fireEvent.click(projectJoin)
    await waitFor(() => expect(projectJoin).toBeChecked())
    expect(posts[2]).toEqual({
      permissions: { yourSessionsByProject: { seeyousunday: 'join' } },
    })
    expect(screen.getByText('Join one session')).toBeVisible()
    fireEvent.click(defaultJoin)
    await waitFor(() => expect(defaultJoin).toBeChecked())
    expect(posts[3]).toEqual({ permissions: { yourSessions: 'join' } })
    fireEvent.click(enabled)
    await waitFor(() => expect(enabled).not.toBeChecked())
    expect(posts[4]).toEqual({ permissions: { interactiveTerminals: false } })
    expect(defaultJoin).toBeDisabled()
    expect(projectJoin).toBeDisabled()
    expect(screen.getByText('Join one session')).toBeVisible()
  })

  it('defaults allowed execution hosts to collab-* plus custom deviceSlug in the invite form and edits per-host checkboxes on collaborators', async () => {
    const inviteBodies: unknown[] = []
    const patchBodies: unknown[] = []
    const withCollab = {
      ...overviewMock,
      availableHosts: [
        'collab-kasadis-gem',
        'collab-nate-mbp',
        'davion-sidarli',
      ],
      users: [
        ...overviewMock.users,
        {
          email: 'nate.freeman.npi@gmail.com',
          name: 'Nate Freeman',
          role: 'collaborator' as const,
          permissions: {
            projects: ['seeyousunday'],
            hosts: ['collab-kasadis-gem'],
            interactiveTerminals: true,
            managePreviews: true,
            linkPeerHub: true,
          },
        },
      ],
    }

    const fetchMock = vi.fn(
      async (input: RequestInfo | URL, init?: RequestInit) => {
        const url = String(input)
        if (url === '/api/collab') {
          return new Response(JSON.stringify(withCollab), { status: 200 })
        }
        if (url === '/api/collab/invites' && init?.method === 'POST') {
          inviteBodies.push(JSON.parse(String(init.body)))
          return new Response(
            JSON.stringify({
              invite: overviewMock.invites[0],
              inviteUrl: overviewMock.invites[0].inviteUrl,
              cloudflare: {
                policySynced: true,
                tunnelProvisioned: true,
                detail: 'Cloudflare synced',
              },
            }),
            { status: 200 },
          )
        }
        if (url.endsWith('/session-control'))
          return Response.json({ sessions: [] })
        if (url.startsWith('/api/collab/users/') && init?.method === 'PATCH') {
          patchBodies.push(JSON.parse(String(init.body)))
          return new Response(JSON.stringify({ user: withCollab.users[1] }), {
            status: 200,
          })
        }
        return new Response('{}', { status: 404 })
      },
    )
    vi.stubGlobal('fetch', fetchMock)

    render(<CollaboratorsPage />)

    // Summary row includes allowed hosts.
    expect(
      await screen.findByText(/hosts: collab-kasadis-gem/i),
    ).toBeInTheDocument()

    // Open invite form and verify default collab-* hosts + custom slug host.
    fireEvent.click(
      screen.getByRole('button', { name: /Invite collaborator/i }),
    )
    fireEvent.click(
      screen.getByRole('switch', { name: /Connect their own computer/i }),
    )
    expect(
      screen.getByText(/unless you allow Join for one session/i),
    ).toBeVisible()

    const gemBox = screen.getByLabelText(
      'collab-kasadis-gem',
    ) as HTMLInputElement
    const nateBox = screen.getByLabelText('collab-nate-mbp') as HTMLInputElement
    const workstationBox = screen.getByLabelText(
      'davion-sidarli',
    ) as HTMLInputElement
    expect(gemBox.checked).toBe(true)
    expect(nateBox.checked).toBe(true)
    expect(workstationBox.checked).toBe(false)

    fireEvent.change(screen.getByLabelText(/^Name$/i), {
      target: { value: 'Alex Dev' },
    })
    fireEvent.change(screen.getByLabelText(/Gmail address/i), {
      target: { value: 'alex@gmail.com' },
    })
    fireEvent.change(screen.getByLabelText(/Computer name/i), {
      target: { value: 'alex-air' },
    })
    const customBox = screen.getByLabelText(
      'collab-alex-air',
    ) as HTMLInputElement
    expect(customBox.checked).toBe(true)

    fireEvent.click(
      screen.getByRole('button', { name: /Grant access & create link/i }),
    )
    await waitFor(() => {
      expect(inviteBodies).toHaveLength(1)
    })
    expect(inviteBodies[0]).toMatchObject({
      permissions: {
        hosts: ['collab-kasadis-gem', 'collab-nate-mbp', 'collab-alex-air'],
      },
    })

    // Expand existing collaborator edit drawer and toggle a host checkbox.
    fireEvent.click(screen.getByText('Nate Freeman'))
    const editNateBox = await screen.findByLabelText('collab-nate-mbp')
    expect((editNateBox as HTMLInputElement).checked).toBe(false)
    fireEvent.click(editNateBox)

    await waitFor(() => {
      expect(patchBodies).toHaveLength(1)
    })
    expect(patchBodies[0]).toMatchObject({
      permissions: {
        hosts: ['collab-kasadis-gem', 'collab-nate-mbp'],
      },
    })
  })

  it('shows immediate browser access, gates download bundle on saved domainMode, and displays revoked/expired notices on InviteJoinPage', async () => {
    const fetchMock = vi.fn(
      async (input: RequestInfo | URL, init?: RequestInit) => {
        const url = String(input)
        if (url === '/api/invites/inv-1') {
          return new Response(
            JSON.stringify({
              invite: {
                ...overviewMock.invites[0],
                status: 'setup',
                domainMode: 'custom',
                customDomain: 'nate.dev',
              },
              hub: {
                name: 'collab-kasadis-gem',
                url: 'https://collab-kasadis-gem.summitflow.dev',
                domain: 'summitflow.dev',
                fleetHostname: 'fleet-kasadis-gem.summitflow.dev',
                publicKey: overviewMock.hub.identity.publicKey,
                code: 'CA6B-5C78-D9A1',
              },
              projects: [{ id: 'seeyousunday', name: 'SeeYouSunday' }],
              bundleFilename: 'aico-join-nate-mbp.json',
              bundleUrl: '/api/invites/inv-1/bundle',
              agentPrompt: 'Existing custom domain prompt',
              manualCommand:
                './scripts/collab-join.sh --bundle ~/Downloads/aico-join-nate-mbp.json',
            }),
            { status: 200 },
          )
        }
        if (url === '/api/invites/inv-1/setup' && init?.method === 'POST') {
          return new Response(
            JSON.stringify({
              invite: {
                ...overviewMock.invites[0],
                status: 'setup',
                domainMode: 'host',
              },
              bundleFilename: 'aico-join-nate-mbp.json',
              bundleUrl: '/api/invites/inv-1/bundle',
              agentPrompt:
                'Set up my independent Collab Aico peer hub ("collab-nate-mbp") using Lima.',
              manualCommand:
                './scripts/collab-join.sh --bundle ~/Downloads/aico-join-nate-mbp.json',
            }),
            { status: 200 },
          )
        }
        if (url === '/api/invites/inv-revoked') {
          return new Response(
            JSON.stringify({
              invite: { ...overviewMock.invites[0], status: 'revoked' },
              hub: overviewMock.hub,
              projects: [],
              bundleFilename: 'aico-join-nate-mbp.json',
              bundleUrl: '/api/invites/inv-revoked/bundle',
              agentPrompt: null,
              manualCommand: '',
            }),
            { status: 200 },
          )
        }
        if (url === '/api/invites/inv-expired') {
          return new Response(
            JSON.stringify({
              invite: {
                ...overviewMock.invites[0],
                status: 'pending',
                expired: true,
              },
              hub: overviewMock.hub,
              projects: [{ id: 'seeyousunday', name: 'SeeYouSunday' }],
              bundleFilename: 'aico-join-nate-mbp.json',
              bundleUrl: '/api/invites/inv-expired/bundle',
              agentPrompt: null,
              manualCommand: '',
            }),
            { status: 200 },
          )
        }
        return new Response('{}', { status: 404 })
      },
    )
    vi.stubGlobal('fetch', fetchMock)

    render(<InviteJoinPage inviteId="inv-1" />)

    expect(await screen.findByText(/Welcome, Nate Freeman/i)).toBeTruthy()
    expect(screen.getByText(/is your shared workspace/i)).toBeTruthy()
    expect(
      screen.getByText(/start in an Aico checkout on the Mac/i),
    ).toBeTruthy()
    expect(screen.getByRole('link', { name: /Open Changes/i })).toBeTruthy()

    expect(screen.getByText(/No sessions shared with you yet/)).toBeVisible()
    fireEvent.click(screen.getByText('Connect my computer'))
    expect(screen.getByText(/keeps session access separate/)).toBeVisible()
    expect(screen.getByLabelText('Device name')).toHaveValue('collab-nate-mbp')
    expect(screen.getByLabelText('Device name')).toHaveAttribute('readonly')
    // Changing dropdown locally to 'host' must NOT show Download button until saved!
    expect(
      screen.queryByRole('link', { name: /Download join bundle/i }),
    ).toBeNull()
    fireEvent.change(screen.getByLabelText(/Where to open Aico/i), {
      target: { value: 'host' },
    })
    expect(
      screen.queryByRole('link', { name: /Download join bundle/i }),
    ).toBeNull()

    fireEvent.click(
      screen.getByRole('button', { name: /Generate setup instructions/i }),
    )
    expect(await screen.findByText(/using Lima/i)).toBeTruthy()
    expect(
      screen.getByRole('link', { name: /Download join bundle/i }),
    ).toBeTruthy()

    expect(
      screen.getByText(/Use Setup Assist to connect your VM/i),
    ).toBeVisible()
    expect(screen.queryByText(/until the tunnel is configured/i)).toBeNull()
    fireEvent.change(screen.getByLabelText('VM / environment setup'), {
      target: { value: 'existing_vm' },
    })
    expect(screen.queryByText(/Copy setup command/i)).toBeNull()
    expect(screen.queryByText(/using Lima/i)).toBeNull()

    // Revoked notice
    cleanup()
    render(<InviteJoinPage inviteId="inv-revoked" />)
    expect(
      await screen.findByText(/This setup link was canceled/i),
    ).toBeTruthy()
    expect(
      screen.queryByRole('button', { name: /Generate setup instructions/i }),
    ).toBeNull()

    // Expired notice
    cleanup()
    render(<InviteJoinPage inviteId="inv-expired" />)
    expect(await screen.findByText(/This link has expired/i)).toBeTruthy()
    expect(
      screen.queryByRole('button', { name: /Generate setup instructions/i }),
    ).toBeNull()
  })

  it('exposes directionality note, yourSessions + per-project visibility, viewChanges/reviewChanges, personal-host join lock on davion-sidarli, and aico-collab-state sync card', async () => {
    const patchBodies: unknown[] = []
    const syncPuts: unknown[] = []
    let syncRunCount = 0

    const personalOverview = {
      ...overviewMock,
      hub: {
        ...overviewMock.hub,
        name: 'davion-sidarli',
        personalHost: true,
        browserSignInConfigured: true,
        interactiveCollabAllowed: false,
      },
      users: [
        ...overviewMock.users,
        {
          email: 'nate.freeman.npi@gmail.com',
          name: 'Nate Freeman',
          role: 'collaborator' as const,
          permissions: {
            projects: ['seeyousunday'],
            hosts: ['collab-kasadis-gem'],
            interactiveTerminals: false,
            managePreviews: false,
            linkPeerHub: true,
            viewChanges: true,
            reviewChanges: false,
            yourSessions: 'hidden' as const,
            yourSessionsByProject: {},
          },
        },
      ],
    }

    let permissions = personalOverview.users[1].permissions
    const fetchMock = vi.fn(
      async (input: RequestInfo | URL, init?: RequestInit) => {
        const url = String(input)
        if (url === '/api/collab') {
          return new Response(JSON.stringify(personalOverview), { status: 200 })
        }
        if (url.endsWith('/session-control'))
          return Response.json({ sessions: [] })
        if (url.startsWith('/api/collab/users/') && init?.method === 'PATCH') {
          const body = JSON.parse(String(init.body))
          patchBodies.push(body)
          permissions = { ...permissions, ...body.permissions }
          return Response.json({
            user: { ...personalOverview.users[1], permissions },
          })
        }
        if (url === '/api/collab/state-sync' && init?.method === 'PUT') {
          const body = JSON.parse(String(init.body)) as { repoUrl: string }
          syncPuts.push(body)
          return new Response(
            JSON.stringify({
              status: {
                ...overviewMock.collabStateSync,
                state: 'off',
                configured: true,
                repoUrl: body.repoUrl,
                patConfigured: true,
                detail: 'Configured · waiting for next sync',
              },
            }),
            { status: 200 },
          )
        }
        if (url === '/api/collab/state-sync/run' && init?.method === 'POST') {
          syncRunCount += 1
          return new Response(
            JSON.stringify({
              status: {
                ...overviewMock.collabStateSync,
                state: 'synced',
                configured: true,
                repoUrl:
                  'https://github.com/elias-leslie/aico-collab-state.git',
                patConfigured: true,
                lastSyncAt: new Date().toISOString(),
                detail: 'Synced',
              },
            }),
            { status: 200 },
          )
        }
        return new Response('{}', { status: 404 })
      },
    )
    vi.stubGlobal('fetch', fetchMock)

    render(<CollaboratorsPage />)

    // Explicit per-hub directionality note is visible.
    expect(
      await screen.findByText(
        /Controls what collaborators can do on this hub/i,
      ),
    ).toBeVisible()

    // Expand Nate Freeman's permission controls.
    expect(screen.queryByText(/Remote sign-in/)).toBeNull()
    fireEvent.click(screen.getByText('Nate Freeman'))

    // On personal workstation davion-sidarli, Join is locked/disabled with explanation tooltip.
    const defaultGroup = screen.getByRole('radiogroup', {
      name: /Your sessions visibility for Nate Freeman/i,
    })
    fireEvent.click(screen.getByText(/Project exceptions \(0\)/))
    const joinButtons = screen.getAllByRole('radio', { name: /Join/i })
    expect(joinButtons.length).toBeGreaterThanOrEqual(2)
    for (const btn of joinButtons) {
      expect(btn).toBeDisabled()
      expect(btn.getAttribute('title')).toMatch(/davion-sidarli/i)
    }

    // Switching default yourSessions to Watch sends PATCH.
    const defaultWatch = defaultGroup.querySelectorAll(
      '[role="radio"]',
    )[1] as HTMLElement
    fireEvent.click(defaultWatch)
    await waitFor(() => {
      expect(patchBodies.length).toBeGreaterThanOrEqual(1)
    })
    expect(patchBodies[0]).toEqual({
      permissions: { yourSessions: 'watch' },
    })

    // Per-project visibility override sends yourSessionsByProject.
    const projGroup = screen.getByRole('radiogroup', {
      name: /Your sessions for SeeYouSunday/i,
    })
    const projWatch = projGroup.querySelectorAll(
      '[role="radio"]',
    )[1] as HTMLElement
    fireEvent.click(projWatch)
    await waitFor(() => {
      expect(patchBodies.length).toBeGreaterThanOrEqual(2)
    })
    expect(patchBodies[1]).toMatchObject({
      permissions: { yourSessionsByProject: { seeyousunday: 'watch' } },
    })

    // Review changes toggle sends reviewChanges: true.
    fireEvent.click(screen.getByRole('switch', { name: /Review changes/i }))
    await waitFor(() => {
      expect(patchBodies.length).toBeGreaterThanOrEqual(3)
    })
    expect(patchBodies[2]).toMatchObject({
      permissions: { reviewChanges: true },
    })

    fireEvent.click(await screen.findByText('Use default (Watch)'))
    await waitFor(() =>
      expect(patchBodies[3]).toMatchObject({
        permissions: { yourSessionsByProject: {} },
      }),
    )
    expect(await screen.findByText('Saved')).toBeTruthy()
    // Configure aico-collab-state sync card and trigger Sync now.
    fireEvent.click(screen.getByRole('button', { name: /Configure/i }))
    fireEvent.change(screen.getByLabelText(/Private state repository URL/i), {
      target: {
        value: 'https://github.com/elias-leslie/aico-collab-state.git',
      },
    })
    fireEvent.click(screen.getByRole('button', { name: /Save sync settings/i }))
    await waitFor(() => {
      expect(syncPuts).toHaveLength(1)
    })
    expect(syncPuts[0]).toMatchObject({
      repoUrl: 'https://github.com/elias-leslie/aico-collab-state.git',
    })

    const syncNowBtn = await screen.findByRole('button', { name: /Sync now/i })
    fireEvent.click(syncNowBtn)
    await waitFor(() => {
      expect(syncRunCount).toBe(1)
    })
  })

  it('shows linked hub drift chips with owner-only Update on hosted guests and calm read-only status on collaborator VMs', async () => {
    const remoteUpdates: string[] = []
    const pairedOverview = {
      ...overviewMock,
      invites: [
        {
          ...overviewMock.invites[0]!,
          status: 'paired' as const,
        },
      ],
    }

    vi.stubGlobal(
      'fetch',
      vi.fn(async (input: RequestInfo | URL, init?: RequestInit) => {
        const url = String(input)
        if (url === '/api/collab') {
          return Response.json(pairedOverview)
        }
        if (url === '/api/collab/releases/peers') {
          return Response.json({
            local: {
              name: 'davion-sidarli',
              commit: 'abcd1234ef567890',
              sequence: 3,
              teamVersion: 2,
              mode: 'disabled',
            },
            peers: [
              {
                name: 'collab-kasadis-gem',
                hostname: 'collab-kasadis-gem.summitflow.dev',
                kind: 'hosted-guest',
                online: true,
                hostState: 'connected',
                managedByOwner: true,
                canRemoteUpdate: true,
                drift: 'behind',
                installedCommit: '1111222233334444',
                installedSequence: 2,
                teamVersion: 1,
                mode: 'auto',
                pinReason: null,
                available: '3-abcd1234',
                observedAt: '2026-12-16T12:00:00Z',
                detail: 'Update available.',
                activeOp: null,
              },
              {
                name: 'collab-nate-mbp',
                hostname: 'collab-nate-mbp.summitflow.dev',
                kind: 'collaborator-vm',
                online: true,
                hostState: 'connected',
                managedByOwner: false,
                canRemoteUpdate: false,
                drift: 'unknown',
                installedCommit: null,
                installedSequence: null,
                teamVersion: null,
                mode: null,
                pinReason: null,
                available: null,
                observedAt: null,
                detail: '',
                activeOp: null,
              },
            ],
          })
        }
        if (
          url === '/api/collab/releases/peers/collab-kasadis-gem/update' &&
          init?.method === 'POST'
        ) {
          remoteUpdates.push(url)
          return Response.json(
            {
              id: 'rem-gem',
              host: 'collab-kasadis-gem',
              status: 'running',
              detail: 'Updating hosted guest…',
            },
            { status: 202 },
          )
        }
        return Response.json({}, { status: 404 })
      }),
    )

    render(<CollaboratorsPage />)
    expect(
      await screen.findByTestId('collab-invite-release-collab-nate-mbp'),
    ).toHaveTextContent('Aico unknown')

    const hostedMeta = await screen.findByTestId(
      'collab-peer-release-collab-kasadis-gem',
    )
    expect(hostedMeta).toHaveTextContent('Hosted guest · Installed · Aico 2')
    fireEvent.click(hostedMeta)
    fireEvent.click(
      await screen.findByTestId('collab-peer-update-collab-kasadis-gem'),
    )
    await waitFor(() =>
      expect(remoteUpdates).toEqual([
        '/api/collab/releases/peers/collab-kasadis-gem/update',
      ]),
    )

    expect(await screen.findByText('Installing update…')).toBeVisible()
    const nateMeta = screen.getByTestId('collab-peer-release-collab-nate-mbp')
    expect(nateMeta).toHaveTextContent('Collaborator VM · Version unknown')
    fireEvent.click(nateMeta)
    expect(
      await screen.findByTestId('collab-peer-note-collab-nate-mbp'),
    ).toHaveTextContent('Updated on collaborator’s Mac.')
    expect(
      screen.queryByTestId('collab-peer-update-collab-nate-mbp'),
    ).toBeNull()
  })
})
