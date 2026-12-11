import { execFileSync } from 'node:child_process'
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { parseChangesPeers, parseNumstat, parseWorktrees, registerChangeRoutes } from './changes'
import { WebStore } from './db'
import { Router } from './http'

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
      { id: 'seeyousunday', name: 'SeeYouSunday', root_path: repoDir, retired_at: null },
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

  it('aggregates live WIP and committed history with preview URLs, diffs, and async review markers', async () => {
    const all = await invoke('GET', '/api/changes?project=seeyousunday')
    expect(all.status).toBe(200)
    expect(all.json.items.length).toBe(2)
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
})
