import { fireEvent, render, screen, waitFor } from '@testing-library/react'
import { afterEach, describe, expect, it, vi } from 'vitest'
import { resetAuthSessionForTest } from '@/lib/hooks/use-auth-session'
import { ChangesView } from './ChangesView'

const SAMPLE_UNIFIED_DIFF = [
  'diff --git a/web/src/map.tsx b/web/src/map.tsx',
  '--- a/web/src/map.tsx',
  '+++ b/web/src/map.tsx',
  '@@ -1,3 +1,4 @@',
  ' export function ChurchMap() {',
  '-  return <div />',
  '+  return <ClusterLayer />',
  ' }',
].join('\n')

describe('ChangesView', () => {
  afterEach(() => {
    vi.restoreAllMocks()
    resetAuthSessionForTest()
  })

  it.each([true, false])(
    'only offers permitted Changes actions with viewChanges=%s',
    async (viewChanges) => {
      vi.spyOn(globalThis, 'fetch').mockImplementation(async (input) =>
        String(input) === '/api/auth/session'
          ? Response.json({
              role: 'collaborator',
              permissions: { viewChanges, reviewChanges: !viewChanges },
            })
          : Response.json({
              items: [
                {
                  change_key: 'key',
                  project_name: 'Library',
                  project_id: 'library',
                  kind: 'commit',
                  subject: 'Book list',
                  host: 'studio',
                  at: new Date().toISOString(),
                  mergeMode: 'pr',
                },
              ],
              filters: { projects: [], hosts: [], authors: [] },
            }),
      )
      render(<ChangesView />)
      if (viewChanges) {
        expect(await screen.findByText(/You can view changes/)).toBeVisible()
        expect(await screen.findByText('Book list')).toBeVisible()
        expect(screen.getByText(/No open GitHub pull request/)).toBeVisible()
      } else {
        expect(
          await screen.findByText(/Ask the owner for View changes/),
        ).toBeVisible()
        expect(screen.queryByText('Book list')).toBeNull()
      }
      expect(
        screen.queryByRole('button', { name: 'Ask for review' }),
      ).toBeNull()
    },
  )

  it.each(['wip', 'commit'])(
    'refreshes only mutable edits for %s',
    async (kind) => {
      let reads = 0
      let lists = 0
      vi.spyOn(globalThis, 'fetch').mockImplementation(async (input) => {
        if (String(input) === '/api/auth/session')
          return Response.json({ enabled: false })
        if (String(input).includes('changes/diff'))
          return Response.json({
            diff: SAMPLE_UNIFIED_DIFF.replace(
              'ClusterLayer',
              `Version${++reads}`,
            ),
          })
        return Response.json({
          items: [
            {
              change_key: 'stable',
              project_id: 'books',
              project_name: 'Books',
              kind,
              subject: `List ${++lists}`,
              host: 'studio',
              sha: kind === 'commit' ? 'abc1234' : null,
              at: new Date().toISOString(),
            },
          ],
          filters: { projects: [], hosts: [], authors: [] },
        })
      })
      render(<ChangesView />)
      fireEvent.click(await screen.findByRole('button', { name: 'View edits' }))
      expect(await screen.findByText(/Version1/)).toBeVisible()
      fireEvent.click(screen.getByRole('button', { name: 'Refresh list' }))
      expect(await screen.findByText('List 2')).toBeVisible()
      expect(
        await screen.findByText(kind === 'wip' ? /Version2/ : /Version1/),
      ).toBeVisible()
      expect(reads).toBe(kind === 'wip' ? 2 : 1)
    },
  )

  it('lists changes with PR badge, Open session, collapsible file-grouped diff, and inline review note flow', async () => {
    const postedReviews: unknown[] = []
    vi.spyOn(globalThis, 'fetch').mockImplementation(async (input, init) => {
      const url = String(input)
      if (url === '/api/auth/session') return Response.json({ enabled: false })
      if (url.startsWith('/api/changes/diff')) {
        return new Response(
          JSON.stringify({
            project_id: 'seeyousunday',
            ref: 'wip',
            truncated: false,
            bytes: SAMPLE_UNIFIED_DIFF.length,
            diff: SAMPLE_UNIFIED_DIFF,
          }),
          { status: 200 },
        )
      }
      if (url === '/api/changes/review' && init?.method === 'POST') {
        const body = JSON.parse(String(init.body)) as {
          change_key: string
          project_id: string
          status: string
          note?: string
        }
        postedReviews.push(body)
        return new Response(
          JSON.stringify({
            change_key: body.change_key,
            project_id: body.project_id,
            status: body.status,
            note: body.note ?? '',
            updated_by_email: 'nate.freeman.npi@gmail.com',
            updated_by_name: 'Nate Freeman',
            updated_at: '2026-12-11T15:00:00Z',
          }),
          { status: 200 },
        )
      }
      return new Response(
        JSON.stringify({
          items: [
            {
              change_key: 'seeyousunday:wip:kasadis-gem:nate/map',
              kind: 'wip',
              project_id: 'seeyousunday',
              project_name: 'SeeYouSunday',
              host: 'kasadis-gem',
              branch: 'nate/map',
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
              session_id: 'sess-map-1',
              session_name: 'map-clusters',
              mergeMode: 'pr',
              pr: {
                number: 14,
                url: 'https://github.com/summitflow/seeyousunday/pull/14',
                state: 'open',
                checks: 'pass',
              },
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
    expect(screen.getByRole('link', { name: /Open session/i })).toHaveAttribute(
      'href',
      '/?session=sess-map-1',
    )
    expect(screen.getByRole('link', { name: /PR #14/i })).toHaveAttribute(
      'href',
      'https://github.com/summitflow/seeyousunday/pull/14',
    )

    expect(
      screen.getByRole('link', { name: /Open pull request/ }),
    ).toHaveAttribute(
      'href',
      'https://github.com/summitflow/seeyousunday/pull/14',
    )
    // Expand file-grouped diff and collapse/re-expand the file section.
    fireEvent.click(screen.getByRole('button', { name: 'View edits' }))
    expect(await screen.findByText(/return <ClusterLayer \/>/)).toBeVisible()
    const fileToggle = screen.getByRole('button', {
      name: /web\/src\/map\.tsx/,
    })
    expect(fileToggle).toHaveAttribute('aria-expanded', 'true')
    fireEvent.click(fileToggle)
    expect(fileToggle).toHaveAttribute('aria-expanded', 'false')
    expect(screen.queryByText(/return <ClusterLayer \/>/)).toBeNull()

    // Request review with an inline note, then mark reviewed with a follow-up note.
    fireEvent.click(screen.getByRole('button', { name: 'Ask for review' }))
    const noteInput = screen.getByLabelText('Review note')
    fireEvent.change(noteInput, {
      target: { value: 'Check county polygon clipping' },
    })
    fireEvent.click(
      screen.getByRole('button', { name: 'Mark as needing review' }),
    )

    await waitFor(() => {
      expect(screen.getByRole('button', { name: 'Save review' })).toBeVisible()
    })
    expect(screen.getByText(/Check county polygon clipping/)).toBeVisible()
    expect(postedReviews[0]).toMatchObject({
      status: 'needs_review',
      note: 'Check county polygon clipping',
    })

    fireEvent.click(screen.getByRole('button', { name: 'Save review' }))
    fireEvent.change(screen.getByLabelText('Review note'), {
      target: { value: 'Verified on 390px viewport' },
    })
    fireEvent.click(screen.getByRole('button', { name: 'Save review' }))

    await waitFor(() => {
      expect(screen.getByText(/Verified on 390px viewport/)).toBeVisible()
    })
    expect(screen.getByText(/Reviewed earlier/)).toBeVisible()
    expect(screen.getByText('Saved on this hub')).toBeVisible()
    expect(postedReviews[1]).toMatchObject({
      status: 'reviewed',
      note: 'Verified on 390px viewport',
    })
  })

  it('filters by Author and Host, renders calm offline-peer banner, passes host on diff, and triggers Fetch', async () => {
    const requests: { url: string; method: string; body?: string }[] = []
    vi.spyOn(globalThis, 'fetch').mockImplementation(async (input, init) => {
      const url = String(input)
      if (url === '/api/auth/session') return Response.json({ enabled: false })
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
              change_key: 'seeyousunday:wip:collab-kasadis-gem:main',
              kind: 'wip',
              project_id: 'seeyousunday',
              project_name: 'SeeYouSunday',
              host: 'collab-kasadis-gem',
              branch: 'main',
              worktree_path: '/Users/nate/seeyousunday',
              sha: null,
              subject: 'Uncommitted change in map.tsx',
              author_name: 'Nate Freeman',
              author_email: 'nate.freeman.npi@gmail.com',
              at: new Date().toISOString(),
              files_changed: 1,
              insertions: 4,
              deletions: 1,
              files: ['map.tsx'],
              preview_url: null,
              session_id: null,
              pr: null,
              review: null,
            },
          ],
          total: 1,
          filters: {
            projects: ['seeyousunday'],
            authors: ['eliasleslie@gmail.com', 'nate.freeman.npi@gmail.com'],
            hosts: ['collab-kasadis-gem'],
          },
          offlinePeers: ['collab-nate-mbp'],
        }),
        { status: 200 },
      )
    })

    render(<ChangesView />)

    expect(
      await screen.findByText('Uncommitted change in map.tsx'),
    ).toBeVisible()

    // Calm offline-peer banner renders with status role (never alert).
    const statusBanner = screen.getByRole('status')
    expect(statusBanner).toHaveTextContent(/reach collab-nate-mbp/i)

    fireEvent.click(screen.getByRole('button', { name: 'Filters (0)' }))
    // Author filter sends ?author=... to backend.
    const authorSelect = screen.getByLabelText('Author')
    fireEvent.change(authorSelect, {
      target: { value: 'nate.freeman.npi@gmail.com' },
    })
    await waitFor(() => {
      expect(
        requests.some(
          (r) =>
            r.method === 'GET' &&
            r.url.includes('/api/changes?') &&
            r.url.includes('author=nate.freeman.npi%40gmail.com'),
        ),
      ).toBe(true)
    })

    // Host selector includes both online & offline peers.
    const hostSelect = screen.getByLabelText('Machine')
    fireEvent.change(hostSelect, { target: { value: 'collab-kasadis-gem' } })
    await waitFor(() => {
      expect(
        requests.some(
          (r) =>
            r.method === 'GET' &&
            r.url.includes('/api/changes?') &&
            r.url.includes('host=collab-kasadis-gem'),
        ),
      ).toBe(true)
    })

    // Expanding inline diff passes item.host to /api/changes/diff.
    fireEvent.click(screen.getByRole('button', { name: 'View edits' }))
    expect(await screen.findByText(/peer macbook diff/)).toBeVisible()
    expect(
      requests.some(
        (r) =>
          r.url.startsWith('/api/changes/diff?') &&
          r.url.includes('host=collab-kasadis-gem'),
      ),
    ).toBe(true)

    // Clicking Fetch posts to /api/changes/fetch and reloads changes.
    const countBefore = requests.filter((r) =>
      r.url.startsWith('/api/changes?'),
    ).length
    fireEvent.click(screen.getByRole('button', { name: 'Fetch all projects' }))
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
    vi.spyOn(globalThis, 'fetch')
      .mockResolvedValueOnce(Response.json({ enabled: false }))
      .mockResolvedValue(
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
                session_id: null,
                pr: null,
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
                session_id: null,
                pr: null,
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
