import {
  act,
  fireEvent,
  render,
  screen,
  waitFor,
  within,
} from '@testing-library/react'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { resetAicoReleaseForTest } from '@/lib/hooks/use-aico-release'
import { resetProviderUpdatesForTest } from '@/lib/hooks/use-provider-updates'
import { ProviderSignInPanel } from './ProviderSignIn'

const hostFixtures = vi.hoisted(() => ({
  hostname: 'davion-sidarli' as string | undefined,
  hosts: [] as Array<{
    name: string
    hostname?: string
    state: string
    sessions?: number
    peerHub?: boolean
    canWake?: boolean
    wake?: {
      state: 'starting' | 'failed'
      step?: string
      error?: string
    } | null
  }>,
  refetch: vi.fn(async () => {}),
}))

vi.mock('@/lib/hooks/use-hosts', () => ({
  useHosts: () => ({
    hostname: hostFixtures.hostname,
    hosts: hostFixtures.hosts,
    isLoading: false,
    isError: false,
    refetch: hostFixtures.refetch,
  }),
  isStarting: (h: { wake?: { state?: string } | null }) =>
    h.wake?.state === 'starting',
  WAKE_STEP_LABELS: {
    powering_on: 'powering on',
    connecting: 'connecting',
    checking_services: 'checking services',
  },
}))

type Json = Record<string, unknown>

const localLogins: Json = {
  host: 'local',
  hostname: 'davion-sidarli',
  checkedAt: 1,
  tools: [
    {
      tool: 'agy',
      state: 'signed_in',
      source: 'host:~/.gemini/antigravity-cli/antigravity-oauth-token',
      account: 'owner@example.com',
      detail: 'Google OAuth',
      credentials: [],
    },
    {
      tool: 'claude-code',
      state: 'needs_sign_in',
      source: 'host:~/.claude/.credentials.json',
      credentials: [],
      profiles: [
        {
          id: 'claude-work',
          provider: 'claude',
          label: 'Claude Work',
          ownerEmail: 'work@example.com',
          isDefault: true,
        },
      ],
    },
    {
      tool: 'codex',
      state: 'not_installed',
      source: 'not installed on davion-sidarli',
      credentials: [],
    },
    {
      tool: 'pi',
      state: 'signed_in',
      source: 'host:~/.pi/agent/auth.json',
      credentials: [
        {
          name: 'openai',
          label: 'OpenAI (ChatGPT)',
          rotates: true,
          state: 'signed_in',
          source: 'host:~/.pi/agent/auth.json',
          kind: 'oauth',
          detail: 'OAuth',
        },
        {
          name: 'anthropic',
          label: 'Anthropic (Claude)',
          rotates: true,
          state: 'expired',
          source: 'host:~/.pi/agent/auth.json',
          kind: 'oauth',
          detail: 'OAuth · token expired',
        },
      ],
    },
  ],
  actions: {
    agy: { signIn: true, signOut: 'command' },
    'claude-code': { signIn: true, signOut: 'command' },
    codex: { signIn: true, signOut: 'command' },
    pi: { signIn: true, signOut: 'session' },
  },
}

const remoteLogins: Json = {
  host: 'collab-kasadis-gem',
  checkedAt: 2,
  tools: [
    {
      tool: 'agy',
      state: 'needs_sign_in',
      source: 'host:~/.gemini/antigravity-cli/antigravity-oauth-token',
      credentials: [],
    },
    {
      tool: 'codex',
      state: 'needs_sign_in',
      source: 'host:~/.codex/auth.json',
      credentials: [],
    },
    {
      tool: 'pi',
      state: 'signed_in',
      source: 'host:~/.pi/agent/auth.json',
      credentials: [
        {
          name: 'google-ai-ultra',
          label: 'Google AI Ultra',
          rotates: true,
          state: 'signed_in',
          source: 'host:~/.pi/agent/auth.json',
          kind: 'oauth',
          detail: 'Google AI Ultra 3rd-party harness pilot',
        },
      ],
    },
  ],
  actions: {
    agy: { signIn: true, signOut: 'command' },
    codex: { signIn: true, signOut: 'command' },
    pi: { signIn: true, signOut: 'session' },
  },
}

describe('ProviderSignInPanel', () => {
  beforeEach(() => {
    hostFixtures.hostname = 'davion-sidarli'
    hostFixtures.hosts = [
      { name: 'collab-kasadis-gem', state: 'connected', sessions: 1 },
      { name: 'agent-work', state: 'powered_off', sessions: 0, canWake: true },
    ]
    hostFixtures.refetch.mockClear()
    resetAicoReleaseForTest()
    resetProviderUpdatesForTest()
  })

  afterEach(() => {
    vi.unstubAllGlobals()
    resetAicoReleaseForTest()
    resetProviderUpdatesForTest()
  })

  it('renders local workstation providers, named Pi credentials, profiles, and honest badges with zero banned copy', async () => {
    vi.stubGlobal(
      'fetch',
      vi.fn(async (url: string) => {
        if (url === '/api/hosts/local/logins') return Response.json(localLogins)
        return Response.json({}, { status: 404 })
      }),
    )

    const { container } = render(<ProviderSignInPanel standalone />)

    expect(await screen.findByTestId('provider-card-agy')).toBeInTheDocument()
    expect(screen.getByTestId('provider-status-agy')).toHaveTextContent(
      'Signed in',
    )
    expect(screen.getByTestId('provider-card-agy')).toHaveTextContent(
      'owner@example.com · Google OAuth',
    )

    expect(screen.getByTestId('provider-status-claude-code')).toHaveTextContent(
      'Needs sign-in',
    )
    expect(screen.getByTestId('provider-card-claude-code')).toHaveTextContent(
      'Claude Work',
    )

    expect(screen.getByTestId('provider-status-codex')).toHaveTextContent(
      'Not installed',
    )
    expect(
      screen.queryByRole('button', {
        name: 'Sign in to Codex on davion-sidarli',
      }),
    ).toBeNull()

    // Pi lists named providers rather than an opaque count, and offers Connect Google AI Ultra.
    const piCard = screen.getByTestId('provider-card-pi')
    expect(screen.getByTestId('provider-status-pi')).toHaveTextContent(
      'Partial',
    )
    expect(piCard).toHaveTextContent('Signed in: OpenAI (ChatGPT)')
    expect(screen.getByTestId('pi-provider-openai')).toHaveTextContent(
      'OpenAI (ChatGPT)',
    )
    expect(screen.getByTestId('pi-provider-anthropic')).toHaveTextContent(
      'Anthropic (Claude)',
    )
    expect(
      within(piCard).getByRole('button', {
        name: 'Connect Google AI Ultra in Pi on davion-sidarli',
      }),
    ).toBeInTheDocument()

    // ui-spec.json copy guard: never mention terminal, tmux, pane, websocket, or A-Term.
    expect(container.textContent).not.toMatch(
      /\b(terminal|tmux|websockets?|panes?|A[- ]?Term)\b/i,
    )
  })

  it('keeps peer hubs and stale account actions out of provider controls and respects wake support', async () => {
    hostFixtures.hosts.push(
      { name: 'other-owner', state: 'connected', peerHub: true },
      { name: 'no-wake', state: 'offline', canWake: false },
    )
    vi.stubGlobal(
      'fetch',
      vi.fn(async (url: string) =>
        url === '/api/hosts/local/logins'
          ? Response.json(localLogins)
          : Response.json({}, { status: 403 }),
      ),
    )
    render(<ProviderSignInPanel standalone />)
    await screen.findByTestId('provider-card-agy')
    expect(screen.queryByTestId('host-tab-other-owner')).toBeNull()
    fireEvent.click(screen.getByTestId('host-tab-collab-kasadis-gem'))
    expect(
      await screen.findByText(/Couldn’t check providers on collab-kasadis-gem/),
    ).toBeVisible()
    expect(screen.queryByTestId('provider-card-agy')).toBeNull()
    fireEvent.click(screen.getByTestId('host-tab-no-wake'))
    expect(screen.queryByRole('button', { name: 'Power on' })).toBeNull()
  })

  it('switches hosts, powers on a powered-off host, and runs inline remote OAuth + callback paste', async () => {
    const posts: Array<{ url: string; body: Json }> = []
    let linkChecks = 0
    vi.stubGlobal(
      'fetch',
      vi.fn(async (input: string, init?: RequestInit) => {
        const url = String(input)
        if (init?.method === 'POST') {
          const body = JSON.parse(String(init.body)) as Json
          posts.push({ url, body })
          if (url === '/api/hosts/collab-kasadis-gem/logins/agy') {
            return Response.json({
              host: 'collab-kasadis-gem',
              session: { id: 'deadbeef' },
            })
          }
          if (url === '/api/sessions/deadbeef/sign-in-input') {
            return Response.json({ delivered: true })
          }
          if (url === '/api/hosts/agent-work/power') {
            return Response.json({ host: 'agent-work', state: 'starting' })
          }
          return Response.json({})
        }
        if (url === '/api/hosts/local/logins') return Response.json(localLogins)
        if (url === '/api/hosts/collab-kasadis-gem/logins')
          return Response.json(remoteLogins)
        if (url === '/api/sessions/deadbeef/sign-in-link') {
          linkChecks += 1
          return Response.json({
            tool: 'agy',
            url: 'https://accounts.google.com/o/oauth2/v2/auth?state=remote1',
            deviceCode: null,
            acceptsCallback: true,
            alive: linkChecks < 3,
          })
        }
        return Response.json({}, { status: 404 })
      }),
    )

    render(<ProviderSignInPanel />)
    await screen.findByTestId('provider-card-agy')

    // Switch to connected remote VM
    fireEvent.click(screen.getByTestId('host-tab-collab-kasadis-gem'))
    expect(screen.getByText(/Keep personal sign-ins/)).toBeVisible()
    expect(
      await screen.findByTestId('pi-provider-google-ai-ultra'),
    ).toHaveTextContent('Google AI Ultra')

    // Start remote Antigravity sign-in
    fireEvent.click(
      screen.getByRole('button', {
        name: 'Sign in to Antigravity on collab-kasadis-gem',
      }),
    )

    const flow = await screen.findByTestId('active-signin-flow')
    const link = await within(flow).findByRole('link', {
      name: 'Open sign-in page',
    })
    expect(link).toHaveAttribute(
      'href',
      'https://accounts.google.com/o/oauth2/v2/auth?state=remote1',
    )
    expect(link).toHaveAttribute('target', '_blank')

    // Paste redirect callback URL and submit
    const input = within(flow).getByPlaceholderText(/oauth2callback/i)
    fireEvent.change(input, {
      target: {
        value: 'http://127.0.0.1:41234/oauth2callback?code=ok&state=remote1',
      },
    })
    await act(async () => {
      fireEvent.click(
        within(flow).getByRole('button', { name: 'Finish sign-in' }),
      )
    })

    expect(posts).toContainEqual({
      url: '/api/sessions/deadbeef/sign-in-input',
      body: {
        text: 'http://127.0.0.1:41234/oauth2callback?code=ok&state=remote1',
      },
    })

    // Switch to powered-off VM and power it on
    fireEvent.click(screen.getByTestId('host-tab-agent-work'))
    expect(
      await screen.findByText(/agent-work is powered off/i),
    ).toBeInTheDocument()
    fireEvent.click(screen.getByRole('button', { name: 'Power on' }))
    await waitFor(() =>
      expect(posts).toContainEqual({
        url: '/api/hosts/agent-work/power',
        body: { action: 'on' },
      }),
    )
  })

  it('connects Pi Google AI Ultra directly and displays one-time device codes for Codex', async () => {
    const posts: Array<{ url: string; body: Json }> = []
    vi.stubGlobal(
      'fetch',
      vi.fn(async (input: string, init?: RequestInit) => {
        const url = String(input)
        if (init?.method === 'POST') {
          const body = JSON.parse(String(init.body)) as Json
          posts.push({ url, body })
          if (url.endsWith('/logins/pi')) {
            return Response.json({ host: 'local', session: { id: '11112222' } })
          }
          if (url.endsWith('/logins/codex')) {
            return Response.json({
              host: 'collab-kasadis-gem',
              session: { id: '33334444' },
            })
          }
          return Response.json({})
        }
        if (url === '/api/hosts/local/logins') return Response.json(localLogins)
        if (url === '/api/hosts/collab-kasadis-gem/logins')
          return Response.json(remoteLogins)
        if (url === '/api/sessions/11112222/sign-in-link') {
          return Response.json({
            tool: 'pi',
            url: 'https://accounts.google.com/o/oauth2/v2/auth?state=ultra',
            deviceCode: null,
            acceptsCallback: true,
            alive: true,
          })
        }
        if (url === '/api/sessions/33334444/sign-in-link') {
          return Response.json({
            tool: 'codex',
            url: 'https://auth.openai.com/codex/device',
            deviceCode: 'WXYZ-98765',
            acceptsCallback: false,
            alive: true,
          })
        }
        return Response.json({}, { status: 404 })
      }),
    )

    render(<ProviderSignInPanel standalone />)
    fireEvent.click(
      await screen.findByRole('button', {
        name: 'Connect Google AI Ultra in Pi on davion-sidarli',
      }),
    )
    expect(posts[0]).toEqual({
      url: '/api/hosts/local/logins/pi',
      body: { action: 'sign_in', provider: 'google-ai-ultra' },
    })

    // Switch to remote host and verify Codex device code display
    fireEvent.click(screen.getByTestId('host-tab-collab-kasadis-gem'))
    fireEvent.click(
      await screen.findByRole('button', {
        name: 'Sign in to Codex on collab-kasadis-gem',
      }),
    )
    expect(await screen.findByTestId('signin-device-code')).toHaveTextContent(
      'WXYZ-98765',
    )
  })

  it('opens the release summary with no tool updates and refreshes it separately', async () => {
    const release = {
      state: 'Ready to update',
      enabled: true,
      platform: 'linux-x64',
      detail: 'Ready for this hub.',
      installed: '0.2.10',
      available: '0.2.11',
      checkedAt: '2026-12-01T18:00:00Z',
    }
    const fetchRelease = vi.fn(() => Response.json(release))
    vi.stubGlobal('fetch', async (url: string, init?: RequestInit) => {
      if (url === '/api/hosts/local/logins') return Response.json(localLogins)
      if (url === '/api/collab/release') return fetchRelease()
      if (url === '/api/collab/release/check' && init?.method === 'POST') {
        release.state = 'Offline'
        return Response.json({
          op: { id: '1', action: 'check', status: 'done' },
        })
      }
      if (url.startsWith('/api/provider-updates'))
        return Response.json({ hosts: [], behindCount: 0, checking: false })
      return Response.json({}, { status: 404 })
    })
    render(<ProviderSignInPanel standalone />)
    await screen.findByTestId('provider-card-agy')
    expect(fetchRelease).not.toHaveBeenCalled()
    fireEvent.click(screen.getByRole('button', { name: 'Updates' }))
    const summary = await screen.findByRole('region', { name: 'Aico release' })
    expect(summary).toHaveTextContent('Ready to update')
    expect(summary).toHaveTextContent(
      'Version 0.2.10 installed Version 0.2.11 available',
    )
    expect(summary).toHaveTextContent(/Checked Dec/)
    expect(screen.queryByTestId('update-confirm-run')).toBeNull()
    fireEvent.click(screen.getByTestId('update-check-now'))
    expect(await screen.findByText('Source offline')).toBeVisible()
  })

  it('shows installed versions, models + new badges, and per-tool Update button opening the confirm sheet', async () => {
    vi.stubGlobal(
      'fetch',
      vi.fn(async (input: string) => {
        const url = String(input)
        if (url === '/api/hosts/local/logins') return Response.json(localLogins)
        if (url === '/api/provider-updates') {
          return Response.json({
            checkedAt: 1000,
            checking: false,
            behindCount: 1,
            hosts: [
              {
                host: 'local',
                hostname: 'davion-sidarli',
                owned: true,
                online: true,
                state: 'connected',
                rawState: 'connected',
                liveSessions: 2,
                tools: [
                  {
                    host: 'local',
                    hostname: 'davion-sidarli',
                    tool: 'claude-code',
                    name: 'Claude Code',
                    installedVersion: '2.1.345',
                    latestVersion: '2.1.350',
                    behind: true,
                    liveSessions: 2,
                    installPath: '/home/k/.local/bin/claude',
                    updateCommand: ['claude', 'update'],
                    inPlaceNpm: false,
                    warnInPlaceNpm: false,
                    latestPackage: '@anthropic-ai/claude-code',
                    configSource: 'discovered',
                    canUpdate: true,
                    hostOnline: true,
                    hostState: 'connected',
                  },
                ],
              },
            ],
            activeRun: null,
            lastRun: null,
            models: {
              total: 2,
              discoveredCount: 1,
              newCount: 1,
              byProvider: {},
            },
          })
        }
        if (url === '/api/models') {
          return Response.json({
            updatedAt: '2026-12-11T00:00:00.000Z',
            models: [
              {
                id: 'claude-sonnet-5-5',
                name: 'Claude Sonnet 5.5',
                provider: 'claude',
                family: 'claude-sonnet',
                aliases: ['sonnet'],
                isNew: false,
              },
              {
                id: 'claude-preview-6',
                name: 'Claude Preview 6',
                provider: 'claude',
                family: 'claude-preview',
                aliases: [],
                discovered: true,
                firstSeenAt: '2026-12-10T00:00:00.000Z',
                discoveredBy: 'claude-code',
                isNew: true,
              },
            ],
          })
        }
        return Response.json({}, { status: 404 })
      }),
    )

    render(<ProviderSignInPanel standalone />)
    expect(
      await screen.findByTestId('provider-version-claude-code'),
    ).toHaveTextContent('2.1.345 → 2.1.350')
    expect(screen.getByTestId('provider-models-claude-code')).toHaveTextContent(
      '2 models',
    )
    expect(
      screen.getByTestId('provider-models-new-claude-code'),
    ).toHaveTextContent('+1 new')

    fireEvent.click(screen.getByTestId('provider-update-claude-code'))
    expect(await screen.findByTestId('update-confirm-sheet')).toBeVisible()
  })
})
