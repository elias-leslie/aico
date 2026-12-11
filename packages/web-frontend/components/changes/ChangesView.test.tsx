import { fireEvent, render, screen, waitFor } from '@testing-library/react'
import { afterEach, describe, expect, it, vi } from 'vitest'
import { ChangesView } from './ChangesView'

describe('ChangesView', () => {
  afterEach(() => {
    vi.restoreAllMocks()
  })

  it('lists changes, expands inline diff, and toggles review status', async () => {
    const fetchMock = vi
      .spyOn(globalThis, 'fetch')
      .mockImplementation(async (input, init) => {
        const url = String(input)
        if (url.startsWith('/api/changes/diff')) {
          return new Response(
            JSON.stringify({
              project_id: 'seeyousunday',
              ref: 'wip',
              truncated: false,
              bytes: 28,
              diff: '+Added church map clusters\n',
            }),
            { status: 200 },
          )
        }
        if (url === '/api/changes/review' && init?.method === 'POST') {
          return new Response(
            JSON.stringify({
              change_key: 'seeyousunday:wip:kasadis-gem:main',
              project_id: 'seeyousunday',
              status: 'needs_review',
              note: '',
              updated_by_email: 'nate.freeman.npi@gmail.com',
              updated_by_name: 'Nate Freeman',
              updated_at: '2026-12-09T15:00:00Z',
            }),
            { status: 200 },
          )
        }
        return new Response(
          JSON.stringify({
            items: [
              {
                change_key: 'seeyousunday:wip:kasadis-gem:main',
                kind: 'wip',
                project_id: 'seeyousunday',
                project_name: 'SeeYouSunday',
                host: 'kasadis-gem',
                branch: 'main',
                worktree_path: '/srv/workspaces/projects/seeyousunday',
                sha: null,
                subject: '1 uncommitted change in map.tsx',
                author_name: 'Nate Freeman',
                author_email: 'nate.freeman.npi@gmail.com',
                at: new Date().toISOString(),
                files_changed: 1,
                insertions: 12,
                deletions: 2,
                files: ['web/src/map.tsx'],
                preview_url: 'https://sys-nate-map.summitflow.dev',
                review: null,
              },
            ],
            total: 1,
            filters: {
              projects: ['seeyousunday'],
              authors: ['nate.freeman.npi@gmail.com'],
              hosts: ['kasadis-gem'],
            },
          }),
          { status: 200 },
        )
      })

    render(<ChangesView />)

    expect(
      await screen.findByText('1 uncommitted change in map.tsx'),
    ).toBeVisible()
    expect(screen.getByRole('link', { name: /Preview/i })).toHaveAttribute(
      'href',
      'https://sys-nate-map.summitflow.dev',
    )

    fireEvent.click(screen.getByRole('button', { name: 'Diff' }))
    expect(await screen.findByText(/\+Added church map clusters/)).toBeVisible()

    fireEvent.click(screen.getByRole('button', { name: 'Request review' }))
    await waitFor(() => {
      expect(
        screen.getByRole('button', { name: 'Mark reviewed' }),
      ).toBeVisible()
    })
    expect(fetchMock).toHaveBeenCalled()
  })

  it('shows host filter when multiple hosts exist, passes host on diff, and triggers Fetch git', async () => {
    const requests: { url: string; method: string; body?: string }[] = []
    vi.spyOn(globalThis, 'fetch').mockImplementation(async (input, init) => {
      const url = String(input)
      const method = init?.method ?? 'GET'
      const body = typeof init?.body === 'string' ? init.body : undefined
      requests.push({ url, method, body })

      if (url === '/api/changes/fetch' && method === 'POST') {
        return new Response(
          JSON.stringify({ fetched: ['seeyousunday'], failed: [] }),
          { status: 200 },
        )
      }
      if (url.startsWith('/api/changes/diff')) {
        return new Response(
          JSON.stringify({
            project_id: 'seeyousunday',
            ref: 'wip',
            truncated: false,
            bytes: 20,
            diff: '+peer macbook diff\n',
          }),
          { status: 200 },
        )
      }
      return new Response(
        JSON.stringify({
          items: [
            {
              change_key: 'seeyousunday:wip:collab-nate-mbp:main',
              kind: 'wip',
              project_id: 'seeyousunday',
              project_name: 'SeeYouSunday',
              host: 'collab-nate-mbp',
              branch: 'main',
              worktree_path: '/Users/nate/seeyousunday',
              sha: null,
              subject: 'Uncommitted change in map.tsx',
              author_name: 'collab-nate-mbp',
              author_email: null,
              at: new Date().toISOString(),
              files_changed: 1,
              insertions: 4,
              deletions: 1,
              files: ['map.tsx'],
              preview_url: null,
              review: null,
            },
          ],
          total: 1,
          filters: {
            projects: ['seeyousunday'],
            authors: ['collab-nate-mbp'],
            hosts: ['collab-kasadis-gem', 'collab-nate-mbp'],
          },
        }),
        { status: 200 },
      )
    })

    render(<ChangesView />)

    expect(
      await screen.findByText('Uncommitted change in map.tsx'),
    ).toBeVisible()

    // Host selector appears when more than one host is present.
    const hostSelect = screen.getByLabelText('Host')
    expect(hostSelect).toBeVisible()
    fireEvent.change(hostSelect, { target: { value: 'collab-nate-mbp' } })

    await waitFor(() => {
      expect(
        requests.some(
          (r) =>
            r.method === 'GET' &&
            r.url.includes('/api/changes?') &&
            r.url.includes('host=collab-nate-mbp'),
        ),
      ).toBe(true)
    })

    // Expanding inline diff passes item.host to /api/changes/diff.
    fireEvent.click(screen.getByRole('button', { name: 'Diff' }))
    expect(await screen.findByText(/\+peer macbook diff/)).toBeVisible()
    expect(
      requests.some(
        (r) =>
          r.url.startsWith('/api/changes/diff?') &&
          r.url.includes('host=collab-nate-mbp'),
      ),
    ).toBe(true)

    // Clicking Fetch git posts to /api/changes/fetch and reloads changes.
    const countBefore = requests.filter((r) =>
      r.url.startsWith('/api/changes?'),
    ).length
    fireEvent.click(screen.getByRole('button', { name: 'Fetch git' }))
    await waitFor(() => {
      expect(
        requests.some(
          (r) => r.url === '/api/changes/fetch' && r.method === 'POST',
        ),
      ).toBe(true)
      expect(
        requests.filter((r) => r.url.startsWith('/api/changes?')).length,
      ).toBeGreaterThan(countBefore)
    })
  })

  it('scopes to session project/branch and offers an All changes link when docked', async () => {
    vi.spyOn(globalThis, 'fetch').mockResolvedValue(
      new Response(
        JSON.stringify({
          items: [
            {
              change_key: 'aico:wip:local:feat/dock',
              kind: 'wip',
              project_id: 'aico',
              project_name: 'Aico',
              host: 'davion-sidarli',
              branch: 'feat/dock',
              worktree_path: '/srv/workspaces/projects/aico',
              sha: null,
              subject: 'Dock changes',
              author_name: 'Kasadis',
              author_email: null,
              at: new Date().toISOString(),
              files_changed: 1,
              insertions: 10,
              deletions: 2,
              files: ['a.ts'],
              preview_url: null,
              review: null,
            },
            {
              change_key: 'aico:commit:local:other',
              kind: 'commit',
              project_id: 'aico',
              project_name: 'Aico',
              host: 'davion-sidarli',
              branch: 'other-branch',
              worktree_path: '/srv/workspaces/projects/aico',
              sha: 'abc1234',
              subject: 'Unrelated branch commit',
              author_name: 'Kasadis',
              author_email: null,
              at: new Date().toISOString(),
              files_changed: 1,
              insertions: 3,
              deletions: 1,
              files: ['b.ts'],
              preview_url: null,
              review: null,
            },
          ],
          total: 2,
          filters: { projects: ['aico'], authors: [], hosts: [] },
        }),
        { status: 200 },
      ),
    )

    const onOpenAllChanges = vi.fn()
    render(
      <ChangesView
        scopeProject="aico"
        scopeBranch="feat/dock"
        showAllChangesLink
        onOpenAllChanges={onOpenAllChanges}
      />,
    )

    expect(await screen.findByText('Dock changes')).toBeVisible()
    expect(screen.queryByText('Unrelated branch commit')).toBeNull()

    const allLink = screen.getByRole('link', { name: /All changes/ })
    expect(allLink).toHaveAttribute('href', '/changes?project=aico')
    fireEvent.click(allLink)
    expect(onOpenAllChanges).toHaveBeenCalledWith('/changes?project=aico')
  })
})
