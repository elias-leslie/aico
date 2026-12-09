import { mkdtempSync, readFileSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, beforeEach, describe, expect, it } from 'vitest'
import { SCHEMA_VERSION, WebStore } from './db'
import { Router } from './http'
import {
  allocatePreviewPort,
  baseDomainFromHost,
  buildPreviewHostname,
  normalizeSlug,
  registerPreviewRoutes,
  renderPreviewCaddy,
} from './previews'

describe('Multi-test-server preview registry (Milestone 4)', () => {
  let store: WebStore
  let tmpDir: string

  beforeEach(() => {
    store = new WebStore(':memory:', { hostName: 'kasadis-gem' })
    tmpDir = mkdtempSync(join(tmpdir(), 'aico-previews-'))
  })

  afterEach(() => {
    store.close()
    rmSync(tmpDir, { recursive: true, force: true })
  })

  it('builds collision-safe 3rd-level hostnames for free Cloudflare Universal SSL', () => {
    expect(store.meta('schema_version')).toBe(String(SCHEMA_VERSION))
    expect(baseDomainFromHost('collab-kasadis-gem.summitflow.dev')).toBe('summitflow.dev')
    expect(normalizeSlug('Nate / Map Audit #1!')).toBe('nate-map-audit-1')

    const taken = new Set<string>()
    const first = buildPreviewHostname({
      projectId: 'seeyousunday',
      prefix: 'sys',
      slug: 'nate/map-audit',
      domain: 'summitflow.dev',
      takenUrls: taken,
    })
    expect(first).toEqual({
      hostname: 'sys-nate-map-audit.summitflow.dev',
      slug: 'nate-map-audit',
    })
    taken.add(`https://${first.hostname}`)

    // Colliding slug appends -2 automatically.
    const second = buildPreviewHostname({
      projectId: 'seeyousunday',
      prefix: 'sys',
      slug: 'nate/map-audit',
      domain: 'summitflow.dev',
      takenUrls: taken,
    })
    expect(second).toEqual({
      hostname: 'sys-nate-map-audit-2.summitflow.dev',
      slug: 'nate-map-audit-2',
    })

    // Dedicated project domain supports {{slug}}.{{domain}} directly.
    const dedicated = buildPreviewHostname({
      projectId: 'seeyousunday',
      slug: 'claim-flow',
      domain: 'seeyousunday.org',
      template: '{{slug}}.{{domain}}',
    })
    expect(dedicated.hostname).toBe('claim-flow.seeyousunday.org')
  })

  it('allocates ports in 3100-3199 per host and renders loopback Caddy snippets', () => {
    const p1 = store.upsertPreview({
      id: 'kasadis-gem:seeyousunday:audit',
      projectId: 'seeyousunday',
      slug: 'audit',
      host: 'kasadis-gem',
      port: 3100,
      url: 'https://sys-audit.summitflow.dev',
      branch: 'kasadis/audit',
    })
    store.upsertPreview({
      id: 'nate-mbp:seeyousunday:map',
      projectId: 'seeyousunday',
      slug: 'map',
      host: 'nate-mbp',
      port: 3100,
      url: 'https://sys-nate-map.summitflow.dev',
      branch: 'nate/map',
    })

    expect(allocatePreviewPort(store.listPreviews(), 'kasadis-gem')).toBe(3101)
    expect(allocatePreviewPort(store.listPreviews(), 'other-host')).toBe(3100)

    const caddy = renderPreviewCaddy(store.listPreviews(), 'kasadis-gem', 8080)
    expect(caddy).toContain('http://sys-audit.summitflow.dev:8080')
    expect(caddy).toContain('reverse_proxy 127.0.0.1:3100')
    expect(caddy).not.toContain('sys-nate-map.summitflow.dev')
    expect(p1.port).toBe(3100)
  })

  it('serves GET/POST/DELETE /api/previews and writes the local Caddy snippet atomically', async () => {
    const caddyFile = join(tmpDir, 'previews.caddy')
    let reloads = 0
    const router = new Router()
    registerPreviewRoutes(router, {
      store,
      host: 'kasadis-gem',
      defaultDomain: 'summitflow.dev',
      caddyFile,
      onCaddyUpdated: () => {
        reloads += 1
      },
    })

    const invoke = async (method: string, path: string, body?: unknown) => {
      const payload = body === undefined ? '' : JSON.stringify(body)
      let status = 200
      let responseText = ''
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
          responseText = chunk ?? ''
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
      return { status, json: responseText ? JSON.parse(responseText) : {} }
    }

    const created = await invoke('POST', '/api/previews', {
      project_id: 'seeyousunday',
      prefix: 'sys',
      slug: 'nate-map',
      branch: 'nate/map-clusters',
      title: 'Map clustering test',
    })
    expect(created.status).toBe(200)
    expect(created.json).toMatchObject({
      project_id: 'seeyousunday',
      port: 3100,
      url: 'https://sys-nate-map.summitflow.dev',
      owner_email: 'nate.freeman.npi@gmail.com',
      owner_name: 'Nate Freeman',
    })
    expect(reloads).toBe(1)
    expect(readFileSync(caddyFile, 'utf8')).toContain('sys-nate-map.summitflow.dev')

    const listed = await invoke(
      'GET',
      '/api/previews?project=seeyousunday&owner=nate.freeman.npi@gmail.com',
    )
    expect(listed.json.total).toBe(1)

    const removed = await invoke('DELETE', `/api/previews/${encodeURIComponent(created.json.id)}`)
    expect(removed.status).toBe(200)
    expect(reloads).toBe(2)
    expect(readFileSync(caddyFile, 'utf8')).toContain('no active local previews')
  })
})
