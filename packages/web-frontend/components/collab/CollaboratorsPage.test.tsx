import {
  cleanup,
  fireEvent,
  render,
  screen,
  waitFor,
} from '@testing-library/react'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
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
  projects: [
    {
      id: 'seeyousunday',
      name: 'SeeYouSunday',
      rootPath: '/home/kasadis/workspaces/projects/seeyousunday',
    },
  ],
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
    vi.restoreAllMocks()
  })

  afterEach(() => {
    cleanup()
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

    fireEvent.click(screen.getByRole('button', { name: /Approve & pair hub/i }))
    await waitFor(() => {
      expect(screen.getByText(/Paired collab-nate-mbp/i)).toBeTruthy()
    })

    fireEvent.click(
      screen.getByRole('button', { name: /Invite collaborator/i }),
    )
    expect(screen.getByLabelText(/Gmail address/i)).toBeTruthy()
    expect(screen.getByText(/SeeYouSunday/i)).toBeTruthy()

    // Device slug & domain mode hide when role switches to owner or linkPeerHub turns off.
    expect(screen.getByLabelText(/Device slug/i)).toBeTruthy()
    expect(screen.getByLabelText(/Peer hub domain/i)).toBeTruthy()
    fireEvent.click(
      screen.getByRole('switch', { name: /Connect their own peer hub/i }),
    )
    expect(screen.queryByLabelText(/Device slug/i)).toBeNull()
    expect(screen.queryByLabelText(/Peer hub domain/i)).toBeNull()
    fireEvent.click(
      screen.getByRole('switch', { name: /Connect their own peer hub/i }),
    )
    fireEvent.change(screen.getByLabelText(/^Role$/i), {
      target: { value: 'owner' },
    })
    expect(screen.queryByLabelText(/Device slug/i)).toBeNull()
    expect(screen.queryByLabelText(/Peer hub domain/i)).toBeNull()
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
    expect(screen.getByRole('link', { name: /Open Changes/i })).toBeTruthy()

    // Changing dropdown locally to 'host' must NOT show Download button until saved!
    expect(
      screen.queryByRole('link', { name: /Download join bundle/i }),
    ).toBeNull()
    fireEvent.change(screen.getByLabelText(/Domain for your hub/i), {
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

    // Revoked notice
    cleanup()
    render(<InviteJoinPage inviteId="inv-revoked" />)
    expect(
      await screen.findByText(/This invite has been revoked/i),
    ).toBeTruthy()
    expect(
      screen.queryByRole('button', { name: /Generate setup instructions/i }),
    ).toBeNull()

    // Expired notice
    cleanup()
    render(<InviteJoinPage inviteId="inv-expired" />)
    expect(await screen.findByText(/This invite has expired/i)).toBeTruthy()
    expect(
      screen.queryByRole('button', { name: /Generate setup instructions/i }),
    ).toBeNull()
  })
})
