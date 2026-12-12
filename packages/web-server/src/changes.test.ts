import { execFileSync } from 'node:child_process'
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import {
  parseChangesPeers,
  parseGithubRepoSlug,
  parseNumstat,
  parseWorktrees,
  registerChangeRoutes,
  resolveGithubConfigDir,
  summarizeChecksFromRuns,
} from './changes'
import { CollabStateSync } from './collab-state-sync'
import { WebStore } from './db'
import { Router } from './http'
import { descriptor } from './testing'

function runGit(cwd: string, args: string[]) {
  execFileSync('git', ['-C', cwd, ...args], {
    env: {
      ...process.env,
      GIT_AUTHOR_NAME: 'Nate Freeman',
      GIT_AUTHOR_EMAIL: 'nate.freeman.npi@gmail.com',
      GIT_COMMITTER_NAME: 'Nate Freeman',
      GIT_COMMITTER_EMAIL: 'nate.freeman.npi@gmail.com',
    },
    stdio: 'pipe',
  })
}

describe('Universal Recent Changes feed, inline diffs, and async review (Milestone 5)', () => {
  let repoDir: string
  let store: WebStore
  let router: Router

  beforeEach(() => {
    repoDir = mkdtempSync(join(tmpdir(), 'aico-changes-repo-'))
    runGit(repoDir, ['init', '-b', 'main'])
    writeFileSync(join(repoDir, 'README.md'), '# SeeYouSunday\n')
    runGit(repoDir, ['add', 'README.md'])
    runGit(repoDir, ['commit', '-m', 'Initial church directory'])
    writeFileSync(join(repoDir, 'README.md'), '# SeeYouSunday\nUpdated map clusters\n')

    store = new WebStore(':memory:', { hostName: 'kasadis-gem' })
    store.upsertPreview({
      id: 'kasadis-gem:seeyousunday:main',
      projectId: 'seeyousunday',
      slug: 'main',
      host: 'kasadis-gem',
      port: 3100,
      url: 'https://sys-main.summitflow.dev',
      branch: 'main',
    })

    const projects = [
      {
        id: 'seeyousunday',
        name: 'SeeYouSunday',
        root_path: repoDir,
        retired_at: null,
        merge_mode: 'pr',
      },
    ]
    router = new Router()
    registerChangeRoutes(router, {
      registry: {
        list: () => projects as never,
        get: (id: string) => projects.find((p) => p.id === id) as never,
      },
      store,
      host: 'kasadis-gem',
    })
  })

  afterEach(() => {
    store.close()
    rmSync(repoDir, { recursive: true, force: true })
  })

  const invoke = async (
    method: string,
    path: string,
    body?: unknown,
    permsOverride?: Record<string, unknown>,
  ) => {
    const payload = body === undefined ? '' : JSON.stringify(body)
    let status = 200
    let text = ''
    const req = {
      method,
      on(event: string, cb: (...args: unknown[]) => void) {
        if (event === 'data' && payload) cb(Buffer.from(payload))
        if (event === 'end') cb()
        return this
      },
      destroy() {},
    }
    const res = {
      statusCode: 200,
      setHeader() {},
      end(chunk?: string) {
        status = this.statusCode
        text = chunk ?? ''
      },
    }
    await router.handle(req as never, res as never, new URL(`http://127.0.0.1${path}`), {
      email: 'nate.freeman.npi@gmail.com',
      name: 'Nate Freeman',
      role: 'collaborator',
      mode: 'cloudflare-access',
      multiUser: true,
      permissions: {
        projects: 'all',
        hosts: 'all',
        interactiveTerminals: true,
        managePreviews: true,
        linkPeerHub: true,
        viewChanges: true,
        reviewChanges: true,
        ...(permsOverride ?? {}),
      },
    })
    return { status, json: text ? JSON.parse(text) : {} }
  }

  it('parses worktrees and numstat cleanly', () => {
    expect(
      parseWorktrees(
        'worktree /repo\nHEAD abc\nbranch refs/heads/main\n\nworktree /repo-wt\nHEAD def\nbranch refs/heads/nate/map\n',
        '/repo',
      ),
    ).toEqual([
      { path: '/repo', branch: 'main' },
      { path: '/repo-wt', branch: 'nate/map' },
    ])
    expect(parseNumstat('10\t2\tsrc/app.ts\n-\t-\tlogo.png\n')).toEqual({
      files: ['src/app.ts', 'logo.png'],
      insertions: 10,
      deletions: 2,
    })
  })

  it('reads only the selected registered checkout, including a clean linked worktree', async () => {
    const linked = join(repoDir, 'second checkout')
    runGit(repoDir, ['worktree', 'add', '-b', 'other', linked])
    const get = (path: string) =>
      invoke(
        'GET',
        `/api/changes/checkout?project=seeyousunday&worktree=${encodeURIComponent(path)}`,
      )
    const previews = vi.spyOn(store, 'listPreviews')
    const reviews = vi.spyOn(store, 'listChangeReviews')
    expect(await get(repoDir)).toEqual({
      status: 200,
      json: {
        project_id: 'seeyousunday',
        host: 'kasadis-gem',
        worktree_path: repoDir,
        branch: 'main',
        insertions: 1,
        deletions: 0,
      },
    })
    expect((await get(`${linked}/`)).json).toMatchObject({
      worktree_path: linked,
      branch: 'other',
      insertions: 0,
      deletions: 0,
    })
    expect((await get('/etc')).json).toBeNull()
    expect((await get('')).status).toBe(422)
    expect(previews).not.toHaveBeenCalled()
    expect(reviews).not.toHaveBeenCalled()
  })

  it('checks access before lookup and contacts just the named peer without forwarding host', async () => {
    const summary = {
      project_id: 'seeyousunday',
      host: 'studio',
      worktree_path: '/work',
      branch: 'feature',
      insertions: 4,
      deletions: 2,
    }
    const fetchFn = vi.fn(async () => Response.json({ ...summary, files: ['private'] }))
    const lookup = vi.fn()
    router = new Router()
    registerChangeRoutes(router, {
      registry: { get: lookup, list: lookup },
      store,
      host: 'kasadis-gem',
      peers: [
        { host: 'studio', url: 'https://studio.example' },
        { host: 'other', url: 'https://other.example' },
      ],
      tether: { listSessions: lookup },
      git: lookup,
      gh: lookup,
      fetchFn,
    })
    const path = '/api/changes/checkout?project=seeyousunday&worktree=%2Fwork&host=studio'
    for (const denied of [{ viewChanges: undefined }, { projects: [] }, { hosts: ['other'] }]) {
      expect((await invoke('GET', path, undefined, denied)).status).toBe(403)
    }
    expect(fetchFn).not.toHaveBeenCalled()
    expect(await invoke('GET', path)).toEqual({ status: 200, json: summary })
    expect(fetchFn).toHaveBeenCalledExactlyOnceWith(
      'https://studio.example/api/changes/checkout?project=seeyousunday&worktree=%2Fwork',
      expect.anything(),
    )
    fetchFn.mockResolvedValueOnce(Response.json({ ...summary, project_id: 'other' }))
    expect((await invoke('GET', path)).json).toBeNull()
    fetchFn.mockRejectedValueOnce(new Error('offline'))
    expect((await invoke('GET', path)).json).toBeNull()
    expect(lookup).not.toHaveBeenCalled()
  })

  it('aggregates live WIP and committed history with preview URLs, diffs, and async review markers', async () => {
    const all = await invoke('GET', '/api/changes?project=seeyousunday')
    expect(all.status).toBe(200)
    expect(all.json.items.length).toBe(2)
    expect(all.json.localHost).toBe('kasadis-gem')
    expect(all.json.items[0].mergeMode).toBe('pr')
    expect(all.json.filters.authors).not.toContain('kasadis-gem')
    expect(all.json.items[0]).toMatchObject({
      kind: 'wip',
      project_id: 'seeyousunday',
      branch: 'main',
      files_changed: 1,
      insertions: 1,
      preview_url: 'https://sys-main.summitflow.dev',
    })
    expect(all.json.items[1]).toMatchObject({
      kind: 'commit',
      project_id: 'seeyousunday',
      subject: 'Initial church directory',
      author_name: 'Nate Freeman',
      author_email: 'nate.freeman.npi@gmail.com',
      preview_url: 'https://sys-main.summitflow.dev',
    })

    // Filter state=wip returns only live uncommitted changes.
    const wipOnly = await invoke('GET', '/api/changes?state=wip')
    expect(wipOnly.json.items.map((i: { kind: string }) => i.kind)).toEqual(['wip'])

    // Inline diff for WIP and commit SHA works; arbitrary worktree path is refused.
    const wipDiff = await invoke('GET', '/api/changes/diff?project=seeyousunday&ref=wip')
    expect(wipDiff.status).toBe(200)
    expect(wipDiff.json.diff).toContain('+Updated map clusters')

    const badWt = await invoke(
      'GET',
      '/api/changes/diff?project=seeyousunday&ref=wip&worktree=/etc',
    )
    expect(badWt.status).toBe(403)

    // Async review marker attaches and surfaces under state=review.
    const commitKey = all.json.items[1].change_key
    const marked = await invoke('POST', '/api/changes/review', {
      change_key: commitKey,
      project_id: 'seeyousunday',
      status: 'needs_review',
      note: 'Check county polygon boundary clipping',
    })
    expect(marked.status).toBe(200)
    expect(marked.json).toMatchObject({
      change_key: commitKey,
      status: 'needs_review',
      note: 'Check county polygon boundary clipping',
      updated_by_email: 'nate.freeman.npi@gmail.com',
      updated_by_name: 'Nate Freeman',
    })

    const reviewOnly = await invoke('GET', '/api/changes?state=review')
    expect(reviewOnly.json.items).toHaveLength(1)
    expect(reviewOnly.json.items[0].change_key).toBe(commitKey)
  })

  it('enforces explicit viewChanges and reviewChanges flags fail-closed for collaborators', async () => {
    // Collaborator without viewChanges is refused across read & fetch endpoints.
    const noView = { viewChanges: false, reviewChanges: false }
    expect((await invoke('GET', '/api/changes', undefined, noView)).status).toBe(403)
    expect(
      (await invoke('GET', '/api/changes/diff?project=seeyousunday&ref=wip', undefined, noView))
        .status,
    ).toBe(403)
    expect((await invoke('POST', '/api/changes/fetch', {}, noView)).status).toBe(403)

    // Omitted viewChanges/reviewChanges also fail closed.
    const omitted = { viewChanges: undefined, reviewChanges: undefined }
    expect((await invoke('GET', '/api/changes', undefined, omitted)).status).toBe(403)
    expect(
      (
        await invoke(
          'POST',
          '/api/changes/review',
          {
            change_key: 'seeyousunday:wip:kasadis-gem:main',
            project_id: 'seeyousunday',
            status: 'reviewed',
          },
          omitted,
        )
      ).status,
    ).toBe(403)

    // viewChanges: true with reviewChanges: false permits reading changes/diffs, refuses reviews.
    const readOnly = { viewChanges: true, reviewChanges: false }
    expect((await invoke('GET', '/api/changes', undefined, readOnly)).status).toBe(200)
    expect(
      (await invoke('GET', '/api/changes/diff?project=seeyousunday&ref=wip', undefined, readOnly))
        .status,
    ).toBe(200)
    expect(
      (
        await invoke(
          'POST',
          '/api/changes/review',
          {
            change_key: 'seeyousunday:wip:kasadis-gem:main',
            project_id: 'seeyousunday',
            status: 'reviewed',
          },
          readOnly,
        )
      ).status,
    ).toBe(403)
  })

  it('parses AICO_CHANGES_PEERS from JSON array and comma-separated host=url pairs', () => {
    expect(
      parseChangesPeers('[{"host":"collab-kasadis-gem","url":"http://10.20.0.111:3002/"}]'),
    ).toEqual([{ host: 'collab-kasadis-gem', url: 'http://10.20.0.111:3002' }])

    expect(
      parseChangesPeers(
        'collab-kasadis-gem=http://10.20.0.111:3002/, collab-nate-mbp=https://nate.example.com, bad=ftp://nope',
      ),
    ).toEqual([
      { host: 'collab-kasadis-gem', url: 'http://10.20.0.111:3002' },
      { host: 'collab-nate-mbp', url: 'https://nate.example.com' },
    ])

    expect(parseChangesPeers('')).toEqual([])
  })

  it('fans out to peers with localOnly=1, deduplicates SHAs, filters access, and tolerates offline peers', async () => {
    const localSha = execFileSync('git', ['-C', repoDir, 'rev-parse', 'HEAD'], {
      encoding: 'utf8',
    }).trim()

    const calledUrls: string[] = []
    const peerFetch: typeof fetch = vi.fn(async (input) => {
      const url = String(input)
      calledUrls.push(url)
      if (url.startsWith('http://10.20.0.112:3002')) {
        throw new Error('EHOSTUNREACH')
      }
      if (url.startsWith('http://10.20.0.111:3002/api/changes/diff')) {
        return new Response(
          JSON.stringify({
            project_id: 'seeyousunday',
            ref: 'wip',
            truncated: false,
            bytes: 18,
            diff: '+peer diff line\n',
          }),
          { status: 200, headers: { 'Content-Type': 'application/json' } },
        )
      }
      return new Response(
        JSON.stringify({
          items: [
            {
              change_key: `seeyousunday:${localSha}`,
              kind: 'commit',
              project_id: 'seeyousunday',
              project_name: 'SeeYouSunday',
              host: 'collab-kasadis-gem',
              branch: 'main',
              worktree_path: '/srv/peer/seeyousunday',
              sha: localSha,
              subject: 'Initial church directory',
              author_name: 'Nate Freeman',
              author_email: 'nate.freeman.npi@gmail.com',
              at: new Date().toISOString(),
              files_changed: 1,
              insertions: 1,
              deletions: 0,
              files: ['README.md'],
              preview_url: null,
              review: {
                change_key: `seeyousunday:${localSha}`,
                project_id: 'seeyousunday',
                status: 'needs_review',
                note: 'Peer review note',
                updated_by_email: 'nate.freeman.npi@gmail.com',
                updated_by_name: 'Nate Freeman',
                updated_at: '2026-12-09T20:00:00Z',
              },
            },
            {
              change_key: 'seeyousunday:wip:collab-kasadis-gem:feat/map',
              kind: 'wip',
              project_id: 'seeyousunday',
              project_name: 'SeeYouSunday',
              host: 'collab-kasadis-gem',
              branch: 'feat/map',
              worktree_path: '/srv/peer/seeyousunday-wt',
              sha: null,
              subject: 'Uncommitted change in map.tsx',
              author_name: 'collab-kasadis-gem',
              author_email: null,
              at: new Date().toISOString(),
              files_changed: 1,
              insertions: 5,
              deletions: 1,
              files: ['map.tsx'],
              preview_url: 'https://sys-map.summitflow.dev',
              review: null,
            },
            {
              change_key: 'secret-proj:wip:collab-kasadis-gem:main',
              kind: 'wip',
              project_id: 'secret-proj',
              project_name: 'Secret',
              host: 'collab-kasadis-gem',
              branch: 'main',
              worktree_path: '/srv/peer/secret',
              sha: null,
              subject: 'Should be hidden from restricted collaborator',
              author_name: 'collab-kasadis-gem',
              author_email: null,
              at: new Date().toISOString(),
              files_changed: 1,
              insertions: 1,
              deletions: 0,
              files: ['secret.txt'],
              preview_url: null,
              review: null,
            },
          ],
          total: 3,
          filters: {
            projects: ['seeyousunday', 'secret-proj'],
            authors: ['collab-kasadis-gem'],
            hosts: ['collab-kasadis-gem'],
          },
        }),
        { status: 200, headers: { 'Content-Type': 'application/json' } },
      )
    })

    const projects = [
      { id: 'seeyousunday', name: 'SeeYouSunday', root_path: repoDir, retired_at: null },
    ]
    const fedRouter = new Router()
    registerChangeRoutes(fedRouter, {
      registry: {
        list: () => projects as never,
        get: (id: string) => projects.find((p) => p.id === id) as never,
      },
      store,
      host: 'kasadis-gem',
      peers: [
        { host: 'collab-kasadis-gem', url: 'http://10.20.0.111:3002' },
        { host: 'collab-nate-mbp', url: 'http://10.20.0.112:3002' },
      ],
      fetchFn: peerFetch,
    })

    const invokeFed = async (
      method: string,
      path: string,
      perms: Record<string, unknown> = {
        projects: ['seeyousunday'],
        hosts: 'all',
        interactiveTerminals: true,
        managePreviews: true,
        linkPeerHub: true,
        viewChanges: true,
        reviewChanges: true,
      },
    ) => {
      let status = 200
      let text = ''
      const req = {
        method,
        on(event: string, cb: (...args: unknown[]) => void) {
          if (event === 'end') cb()
          return this
        },
        destroy() {},
      }
      const res = {
        statusCode: 200,
        setHeader() {},
        end(chunk?: string) {
          status = this.statusCode
          text = chunk ?? ''
        },
      }
      await fedRouter.handle(req as never, res as never, new URL(`http://127.0.0.1${path}`), {
        email: 'nate.freeman.npi@gmail.com',
        name: 'Nate Freeman',
        role: 'collaborator',
        mode: 'cloudflare-access',
        multiUser: true,
        permissions: perms as never,
      })
      return { status, json: text ? JSON.parse(text) : {} }
    }

    const res = await invokeFed('GET', '/api/changes')
    expect(res.status).toBe(200)
    // Both peers were queried with localOnly=1 so peers never recurse.
    expect(calledUrls.some((u) => u.includes('10.20.0.111:3002/api/changes?localOnly=1'))).toBe(
      true,
    )
    expect(calledUrls.some((u) => u.includes('10.20.0.112:3002/api/changes?localOnly=1'))).toBe(
      true,
    )
    // Offline peer is reported without failing the feed.
    expect(res.json.offlinePeers).toEqual(['collab-nate-mbp'])
    // Secret project was filtered out by canAccessProject.
    expect(res.json.filters.projects).toEqual(['seeyousunday'])
    expect(res.json.filters.hosts).toEqual(['collab-kasadis-gem', 'kasadis-gem'])
    // Duplicate commit SHA is deduplicated (1 commit + 2 distinct-host WIP = 3 items),
    // and keeps both the local preview_url and the peer's fresher review metadata.
    expect(res.json.items).toHaveLength(3)
    const dedupedCommit = res.json.items.find(
      (i: { change_key: string }) => i.change_key === `seeyousunday:${localSha}`,
    )
    expect(dedupedCommit.preview_url).toBe('https://sys-main.summitflow.dev')
    expect(dedupedCommit.review.note).toBe('Peer review note')

    // localOnly=1 prevents any peer fan-out.
    calledUrls.length = 0
    const localOnlyRes = await invokeFed('GET', '/api/changes?localOnly=1')
    expect(localOnlyRes.status).toBe(200)
    expect(calledUrls).toEqual([])
    expect(localOnlyRes.json.offlinePeers).toBeUndefined()

    // Collaborator host restriction filters items and peers by allowed hosts.
    calledUrls.length = 0
    const hostRestricted = await invokeFed('GET', '/api/changes', {
      projects: ['seeyousunday'],
      hosts: ['collab-kasadis-gem'],
      interactiveTerminals: true,
      managePreviews: true,
      linkPeerHub: true,
      viewChanges: true,
      reviewChanges: true,
    })
    expect(hostRestricted.status).toBe(200)
    expect(
      hostRestricted.json.items.every((i: { host: string }) => i.host === 'collab-kasadis-gem'),
    ).toBe(true)
    expect(calledUrls.every((u) => u.includes('10.20.0.111'))).toBe(true)

    // Peer diff proxying forwards to peer when host matches a configured peer.
    const peerDiff = await invokeFed(
      'GET',
      '/api/changes/diff?project=seeyousunday&ref=wip&host=collab-kasadis-gem&worktree=/srv/peer/seeyousunday-wt',
    )
    expect(peerDiff.status).toBe(200)
    expect(peerDiff.json.diff).toContain('+peer diff line')

    // Unauthorized project is refused before proxying.
    const deniedDiff = await invokeFed(
      'GET',
      '/api/changes/diff?project=secret-proj&ref=wip&host=collab-kasadis-gem',
    )
    expect(deniedDiff.status).toBe(403)

    // Offline peer diff returns 502.
    const offlineDiff = await invokeFed(
      'GET',
      '/api/changes/diff?project=seeyousunday&ref=wip&host=collab-nate-mbp',
    )
    expect(offlineDiff.status).toBe(502)
  })

  it('runs git fetch --all --prune via POST /api/changes/fetch for granted local repos with remotes', async () => {
    const bareDir = mkdtempSync(join(tmpdir(), 'aico-changes-bare-'))
    const secondClone = mkdtempSync(join(tmpdir(), 'aico-changes-clone-'))
    const noRemoteDir = mkdtempSync(join(tmpdir(), 'aico-changes-noremote-'))
    const brokenRemoteDir = mkdtempSync(join(tmpdir(), 'aico-changes-broken-'))
    try {
      runGit(bareDir, ['init', '--bare', '-b', 'main'])
      runGit(repoDir, ['remote', 'add', 'origin', bareDir])
      runGit(repoDir, ['push', '-u', 'origin', 'main'])

      runGit(secondClone, ['clone', '-b', 'main', bareDir, '.'])
      writeFileSync(join(secondClone, 'REMOTE.md'), 'from peer\n')
      runGit(secondClone, ['add', 'REMOTE.md'])
      runGit(secondClone, ['commit', '-m', 'Remote commit'])
      runGit(secondClone, ['push', 'origin', 'main'])

      runGit(noRemoteDir, ['init', '-b', 'main'])
      runGit(brokenRemoteDir, ['init', '-b', 'main'])
      runGit(brokenRemoteDir, ['remote', 'add', 'origin', '/nonexistent/aico-missing-remote.git'])

      const projects = [
        { id: 'seeyousunday', name: 'SeeYouSunday', root_path: repoDir, retired_at: null },
        { id: 'localonly', name: 'LocalOnly', root_path: noRemoteDir, retired_at: null },
        { id: 'broken', name: 'Broken', root_path: brokenRemoteDir, retired_at: null },
        { id: 'denied', name: 'Denied', root_path: repoDir, retired_at: null },
      ]
      const fetchRouter = new Router()
      registerChangeRoutes(fetchRouter, {
        registry: {
          list: () => projects as never,
          get: (id: string) => projects.find((p) => p.id === id) as never,
        },
        store,
        host: 'kasadis-gem',
      })

      const callFetch = async (body: unknown) => {
        const payload = JSON.stringify(body)
        let status = 200
        let text = ''
        const req = {
          method: 'POST',
          on(event: string, cb: (...args: unknown[]) => void) {
            if (event === 'data' && payload) cb(Buffer.from(payload))
            if (event === 'end') cb()
            return this
          },
          destroy() {},
        }
        const res = {
          statusCode: 200,
          setHeader() {},
          end(chunk?: string) {
            status = this.statusCode
            text = chunk ?? ''
          },
        }
        await fetchRouter.handle(
          req as never,
          res as never,
          new URL('http://127.0.0.1/api/changes/fetch'),
          {
            email: 'nate.freeman.npi@gmail.com',
            name: 'Nate Freeman',
            role: 'collaborator',
            mode: 'cloudflare-access',
            multiUser: true,
            permissions: {
              projects: ['seeyousunday', 'localonly', 'broken'],
              hosts: 'all',
              interactiveTerminals: true,
              managePreviews: true,
              linkPeerHub: true,
              viewChanges: true,
              reviewChanges: true,
            },
          },
        )
        return { status, json: text ? JSON.parse(text) : {} }
      }

      const allRes = await callFetch({})
      expect(allRes.status).toBe(200)
      expect(allRes.json.fetched).toEqual(['seeyousunday'])
      expect(allRes.json.failed).toHaveLength(1)
      expect(allRes.json.failed[0].project_id).toBe('broken')

      // Confirm remote tracking ref actually updated in repoDir.
      const remoteLog = execFileSync(
        'git',
        ['-C', repoDir, 'log', 'origin/main', '-n', '1', '--format=%s'],
        {
          encoding: 'utf8',
        },
      ).trim()
      expect(remoteLog).toBe('Remote commit')

      // Unauthorized project_id is refused with 403.
      const deniedRes = await callFetch({ project_id: 'denied' })
      expect(deniedRes.status).toBe(403)
    } finally {
      rmSync(bareDir, { recursive: true, force: true })
      rmSync(secondClone, { recursive: true, force: true })
      rmSync(noRemoteDir, { recursive: true, force: true })
      rmSync(brokenRemoteDir, { recursive: true, force: true })
    }
  })

  it('matches active session_id respecting collaborator visibility, resolves per-project GH_CONFIG_DIR PR badges with check-runs 403 fallback, and syncs aico-collab-state reviews', async () => {
    const tmpRoot = mkdtempSync(join(tmpdir(), 'aico-changes-p5b-'))
    const featureRepo = join(tmpRoot, 'seeyousunday')
    const bareStateRepo = join(tmpRoot, 'aico-collab-state.git')
    const accountsPath = join(tmpRoot, 'accounts.json')
    try {
      execFileSync('git', ['init', '-b', 'nate/checkout', featureRepo], { stdio: 'pipe' })
      runGit(featureRepo, ['remote', 'add', 'origin', 'git@github.com:summitflow/seeyousunday.git'])
      writeFileSync(join(featureRepo, 'checkout.ts'), 'export const stripe = true\n')
      runGit(featureRepo, ['add', 'checkout.ts'])
      runGit(featureRepo, ['commit', '-m', 'Add Stripe payment sheet'])
      const commitSha = execFileSync('git', ['-C', featureRepo, 'rev-parse', 'HEAD'], {
        encoding: 'utf8',
      }).trim()

      // Per-project GH_CONFIG_DIR configuration.
      writeFileSync(
        accountsPath,
        JSON.stringify({
          accounts: [
            {
              id: 'gh-sys',
              provider: 'github',
              label: 'SeeYouSunday GitHub',
              projects: ['seeyousunday'],
              configDir: join(tmpRoot, 'gh-sys-config'),
            },
          ],
        }),
      )
      expect(resolveGithubConfigDir('seeyousunday', accountsPath)).toBe(
        join(tmpRoot, 'gh-sys-config'),
      )
      expect(parseGithubRepoSlug('git@github.com:summitflow/seeyousunday.git')).toBe(
        'summitflow/seeyousunday',
      )
      expect(parseGithubRepoSlug('https://github.com/elias-leslie/aico.git')).toBe(
        'elias-leslie/aico',
      )
      expect(
        summarizeChecksFromRuns([
          { status: 'completed', conclusion: 'success' },
          { status: 'completed', conclusion: 'failure' },
        ]),
      ).toBe('fail')

      // Set up Option 2 aico-collab-state repo with a peer's synced review.
      execFileSync('git', ['init', '--bare', '-b', 'main', bareStateRepo], { stdio: 'pipe' })
      const peerSync = new CollabStateSync({
        dataDir: join(tmpRoot, 'peer-sync'),
        configPath: join(tmpRoot, 'peer-sync.json'),
        hostName: 'collab-nate-mbp',
        allowLocalRepo: true,
        secrets: { hasSecret: () => true, readSecret: () => null },
      })
      peerSync.updateConfig({ repoUrl: bareStateRepo, personId: 'nate' })
      await peerSync.writeReview({
        projectId: 'seeyousunday',
        sha: commitSha,
        status: 'reviewed',
        note: 'Looks great from Nate offline shift',
        updatedByEmail: 'nate.freeman.npi@gmail.com',
        updatedByName: 'Nate Freeman',
        updatedAt: '2026-12-11T15:00:00.000Z',
      })

      const localSync = new CollabStateSync({
        dataDir: join(tmpRoot, 'local-sync'),
        configPath: join(tmpRoot, 'local-sync.json'),
        hostName: 'kasadis-gem',
        allowLocalRepo: true,
        secrets: { hasSecret: () => true, readSecret: () => null },
      })
      localSync.updateConfig({ repoUrl: bareStateRepo, personId: 'kasadis' })
      await localSync.syncNow()

      // Active sessions: owner's session + Nate's session.
      const ownerSession = descriptor({
        id: 'sess-owner',
        projectId: 'seeyousunday',
        projectRoot: featureRepo,
        name: 'owner-checkout',
        state: 'working',
      })
      store.setSessionOwner('sess-owner', 'eliasleslie@gmail.com', 'Kasadis')

      // Mock gh runner: check-runs returns 403 -> falls back to Actions workflow_runs.
      const ghCalls: { args: string[]; ghConfigDir?: string }[] = []
      const ghMock = vi.fn(async (args: string[], options?: { env?: NodeJS.ProcessEnv }) => {
        ghCalls.push({ args, ghConfigDir: options?.env?.GH_CONFIG_DIR })
        if (args[0] === 'pr' && args[1] === 'list') {
          return JSON.stringify([
            {
              number: 14,
              url: 'https://github.com/summitflow/seeyousunday/pull/14',
              state: 'OPEN',
              headRefOid: commitSha,
            },
          ])
        }
        if (args[1]?.includes('/check-runs')) {
          const err = new Error('HTTP 403: Resource not accessible by personal access token')
          throw err
        }
        if (args[1]?.includes('/actions/runs')) {
          return JSON.stringify({
            workflow_runs: [{ status: 'completed', conclusion: 'success' }],
          })
        }
        return '{}'
      })

      const projects = [
        { id: 'seeyousunday', name: 'SeeYouSunday', root_path: featureRepo, retired_at: null },
      ]
      const p5bRouter = new Router()
      registerChangeRoutes(p5bRouter, {
        registry: {
          list: () => projects as never,
          get: (id: string) => projects.find((p) => p.id === id) as never,
        },
        store,
        host: 'kasadis-gem',
        tether: { listSessions: async () => [ownerSession] },
        collabStateSync: localSync,
        accountsPath,
        gh: ghMock,
        prCacheTtlMs: 60_000,
      })

      const call = async (
        method: string,
        path: string,
        user: { role: 'owner' | 'collaborator'; yourSessions?: 'hidden' | 'watch' | 'join' },
        body?: unknown,
      ) => {
        const payload = body === undefined ? '' : JSON.stringify(body)
        let status = 200
        let text = ''
        const req = {
          method,
          on(event: string, cb: (...args: unknown[]) => void) {
            if (event === 'data' && payload) cb(Buffer.from(payload))
            if (event === 'end') cb()
            return this
          },
          destroy() {},
        }
        const res = {
          statusCode: 200,
          setHeader() {},
          end(chunk?: string) {
            status = this.statusCode
            text = chunk ?? ''
          },
        }
        await p5bRouter.handle(req as never, res as never, new URL(`http://127.0.0.1${path}`), {
          email: user.role === 'owner' ? 'eliasleslie@gmail.com' : 'nate.freeman.npi@gmail.com',
          name: user.role === 'owner' ? 'Kasadis' : 'Nate Freeman',
          role: user.role,
          mode: 'cloudflare-access',
          multiUser: true,
          permissions: {
            projects: 'all',
            hosts: 'all',
            interactiveTerminals: false,
            managePreviews: true,
            linkPeerHub: true,
            viewChanges: true,
            reviewChanges: true,
            yourSessions: user.yourSessions ?? 'hidden',
          },
        })
        return { status, json: text ? JSON.parse(text) : {} }
      }

      // Owner sees session_id, PR #14 with checks='pass' via Actions fallback, and Nate's synced review!
      const ownerRes = await call('GET', '/api/changes?state=reviewed', { role: 'owner' })
      expect(ownerRes.status).toBe(200)
      expect(ownerRes.json.items).toHaveLength(1)
      expect(ownerRes.json.items[0]).toMatchObject({
        sha: commitSha,
        session_id: 'sess-owner',
        pr: {
          number: 14,
          url: 'https://github.com/summitflow/seeyousunday/pull/14',
          state: 'open',
          checks: 'pass',
        },
        review: {
          status: 'reviewed',
          note: 'Looks great from Nate offline shift',
        },
      })
      // Verified per-project GH_CONFIG_DIR was passed to gh!
      expect(ghCalls[0]?.ghConfigDir).toBe(join(tmpRoot, 'gh-sys-config'))
      const callsAfterFirst = ghCalls.length

      // Collaborator with yourSessions='hidden' does NOT see owner's session_id; PR result is cached!
      const collabHidden = await call('GET', '/api/changes', {
        role: 'collaborator',
        yourSessions: 'hidden',
      })
      expect(collabHidden.status).toBe(200)
      expect(collabHidden.json.items[0].session_id).toBeNull()
      expect(collabHidden.json.items[0].pr?.number).toBe(14)
      expect(ghCalls.length).toBe(callsAfterFirst)

      // Collaborator with yourSessions='watch' DOES see owner's session_id!
      const collabWatch = await call('GET', '/api/changes', {
        role: 'collaborator',
        yourSessions: 'watch',
      })
      expect(collabWatch.json.items[0].session_id).toBe('sess-owner')

      // Posting a review note mirrors to aico-collab-state and syncs back to peer!
      const postReview = await call(
        'POST',
        '/api/changes/review',
        { role: 'owner' },
        {
          change_key: `seeyousunday:${commitSha}`,
          project_id: 'seeyousunday',
          status: 'needs_review',
          note: 'Please test on phone 390px',
        },
      )
      expect(postReview.status).toBe(200)
      await peerSync.syncNow()
      expect(peerSync.readReviews().get(`seeyousunday:${commitSha}`)).toMatchObject({
        status: 'needs_review',
        note: 'Please test on phone 390px',
      })
    } finally {
      rmSync(tmpRoot, { recursive: true, force: true })
    }
  })
})
