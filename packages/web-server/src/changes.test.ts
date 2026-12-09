import { execFileSync } from 'node:child_process'
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, beforeEach, describe, expect, it } from 'vitest'
import { parseNumstat, parseWorktrees, registerChangeRoutes } from './changes'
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

  const invoke = async (method: string, path: string, body?: unknown) => {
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
        interactiveTerminals: true,
        managePreviews: true,
        linkPeerHub: true,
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
})
