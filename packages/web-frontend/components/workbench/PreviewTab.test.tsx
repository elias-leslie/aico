import { fireEvent, render, screen, waitFor } from '@testing-library/react'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import type { PreviewItem } from '@/lib/api/previews'
import { resetAuthSessionForTest } from '@/lib/hooks/use-auth-session'
import { PreviewTab } from './PreviewTab'

const makePreview = (overrides: Partial<PreviewItem> = {}): PreviewItem => ({
  id: 'kasadis-gem:seeyousunday:hero',
  project_id: 'seeyousunday',
  slug: 'hero',
  host: 'kasadis-gem',
  port: 3100,
  url: 'https://seeyousunday-hero.summitflow.dev',
  branch: 'nate/hero',
  owner_email: 'nate@example.com',
  owner_name: 'Nate Freeman',
  title: 'Hero layout',
  created_at: '2026-11-08T10:00:00Z',
  updated_at: '2026-11-08T10:10:00Z',
  ...overrides,
})

const json = (body: unknown, status = 200) =>
  new Response(JSON.stringify(body), { status })

beforeEach(() => {
  resetAuthSessionForTest()
})

afterEach(() => {
  vi.restoreAllMocks()
  vi.unstubAllGlobals()
  resetAuthSessionForTest()
})

describe('PreviewTab', () => {
  it('lists active previews with owner/host/branch badges, switches previews, reloads, and steps viewport presets + rotate', async () => {
    const mine = makePreview({
      id: 'davion-sidarli:seeyousunday:checkout',
      host: 'davion-sidarli',
      slug: 'checkout',
      branch: 'kasadis/checkout',
      title: 'Checkout sheet',
      url: 'https://seeyousunday-checkout.summitflow.dev',
      owner_email: 'kasadis@example.com',
      owner_name: 'Kasadis',
      updated_at: '2026-11-08T10:20:00Z',
    })
    const nates = makePreview()

    vi.stubGlobal(
      'fetch',
      vi.fn(async (input: RequestInfo | URL) => {
        const url = String(input)
        if (url === '/api/auth/session') {
          return json({
            enabled: true,
            role: 'owner',
            name: 'Kasadis',
            email: 'kasadis@example.com',
          })
        }
        if (url.startsWith('/api/previews')) {
          return json({
            items: [mine, nates],
            total: 2,
            agentBrowserUrl: 'https://browser.summitflow.dev',
          })
        }
        return json({}, 404)
      }),
    )

    render(
      <PreviewTab
        projectId="seeyousunday"
        preferredHost="davion-sidarli"
        isPhone={false}
      />,
    )

    const iframe = (await screen.findByTestId(
      'preview-iframe',
    )) as HTMLIFrameElement
    expect(iframe.src).toBe('https://seeyousunday-checkout.summitflow.dev/')
    expect(iframe.getAttribute('sandbox')).toContain('allow-scripts')
    expect(iframe.getAttribute('sandbox')).not.toContain('allow-top-navigation')

    // Shows owner badges ("you" vs collaborator name), host, and branch.
    const mineChip = screen.getByTestId(`preview-item-${mine.id}`)
    expect(mineChip).toHaveTextContent('you')
    expect(mineChip).toHaveTextContent('davion-sidarli · kasadis/checkout')
    const nateChip = screen.getByTestId(`preview-item-${nates.id}`)
    expect(nateChip).toHaveTextContent('Nate Freeman')
    expect(nateChip).toHaveTextContent('kasadis-gem · nate/hero')

    // Personal agent browser VM link is a new-tab anchor for owners, never embedded in an iframe.
    const agentLink = screen.getByTestId('preview-agent-browser-link')
    expect(agentLink).toHaveAttribute('href', 'https://browser.summitflow.dev')
    expect(agentLink).toHaveAttribute('target', '_blank')
    expect(agentLink).toHaveAttribute('rel', 'noopener noreferrer')
    expect(document.querySelectorAll('iframe')).toHaveLength(1)

    // Switch preview and use Back to return to previous preview.
    fireEvent.click(nateChip)
    expect(
      (screen.getByTestId('preview-iframe') as HTMLIFrameElement).src,
    ).toBe('https://seeyousunday-hero.summitflow.dev/')
    expect(screen.getByTestId('preview-url')).toHaveTextContent(
      'seeyousunday-hero.summitflow.dev',
    )
    expect(screen.getByTestId('preview-open-tab')).toHaveAttribute(
      'href',
      'https://seeyousunday-hero.summitflow.dev',
    )

    fireEvent.click(screen.getByTestId('preview-back'))
    expect(
      (screen.getByTestId('preview-iframe') as HTMLIFrameElement).src,
    ).toBe('https://seeyousunday-checkout.summitflow.dev/')

    // Reload remounts the iframe cleanly.
    const beforeReload = screen.getByTestId('preview-iframe')
    fireEvent.click(screen.getByTestId('preview-reload'))
    expect(screen.getByTestId('preview-iframe')).not.toBe(beforeReload)

    // Viewport presets and rotate on desktop.
    const shell = screen.getByTestId('preview-frame-shell')
    const rotate = screen.getByTestId('preview-rotate')
    expect(shell).toHaveAttribute('data-viewport-preset', 'fill')
    expect(rotate).toBeDisabled()

    fireEvent.click(screen.getByTestId('preview-preset-phone'))
    expect(shell).toHaveAttribute('data-viewport-width', '390')
    expect(shell).toHaveAttribute('data-viewport-height', '844')
    expect(rotate).not.toBeDisabled()

    fireEvent.click(rotate)
    expect(shell).toHaveAttribute('data-viewport-width', '844')
    expect(shell).toHaveAttribute('data-viewport-height', '390')

    fireEvent.click(screen.getByTestId('preview-preset-tablet'))
    expect(shell).toHaveAttribute('data-viewport-width', '1180')
    expect(shell).toHaveAttribute('data-viewport-height', '820')

    fireEvent.click(rotate)
    expect(shell).toHaveAttribute('data-viewport-width', '820')
    expect(shell).toHaveAttribute('data-viewport-height', '1180')

    fireEvent.click(screen.getByTestId('preview-preset-fill'))
    expect(shell).toHaveAttribute('data-viewport-width', 'fill')
    expect(rotate).toBeDisabled()
  })

  it('hides viewport presets on phone and never shows the personal agent browser link to collaborators', async () => {
    vi.stubGlobal(
      'fetch',
      vi.fn(async (input: RequestInfo | URL) => {
        const url = String(input)
        if (url === '/api/auth/session') {
          return json({
            enabled: true,
            role: 'collaborator',
            name: 'Nate Freeman',
            email: 'nate@example.com',
          })
        }
        if (url.startsWith('/api/previews')) {
          return json({
            items: [makePreview()],
            total: 1,
            // Even if a misconfigured proxy returned this, frontend still hides it for collaborators.
            agentBrowserUrl: 'https://browser.summitflow.dev',
          })
        }
        return json({}, 404)
      }),
    )

    render(<PreviewTab projectId="seeyousunday" isPhone={true} />)

    await screen.findByTestId('preview-iframe')
    expect(screen.queryByTestId('preview-viewport-controls')).toBeNull()
    expect(screen.getByTestId('preview-frame-shell')).toHaveAttribute(
      'data-viewport-preset',
      'fill',
    )
    await waitFor(() => {
      expect(screen.queryByTestId('preview-agent-browser-link')).toBeNull()
    })
  })

  it('keeps failed and empty states distinct and retries cleanly', async () => {
    let calls = 0
    vi.stubGlobal(
      'fetch',
      vi.fn(async (input: RequestInfo | URL) => {
        const url = String(input)
        if (url === '/api/auth/session') {
          return json({ enabled: false, role: 'owner' })
        }
        if (url.startsWith('/api/previews')) {
          calls += 1
          if (calls === 1) return json({ detail: 'Server restarting' }, 503)
          return json({
            items: [],
            total: 0,
            agentBrowserUrl: 'https://browser.summitflow.dev',
          })
        }
        return json({}, 404)
      }),
    )

    render(<PreviewTab projectId="aico" isPhone={false} />)

    expect(await screen.findByRole('alert')).toHaveTextContent(
      'Server restarting',
    )
    expect(screen.queryByTestId('preview-empty')).toBeNull()

    fireEvent.click(screen.getByRole('button', { name: 'Try again' }))
    expect(await screen.findByTestId('preview-empty')).toHaveTextContent(
      'No live preview for aico. Ask the agent to start and register one, then refresh.',
    )
    // Agent browser link remains reachable for owners even with zero live previews.
    expect(screen.getByTestId('preview-agent-browser-link')).toHaveAttribute(
      'href',
      'https://browser.summitflow.dev',
    )
  })
})
