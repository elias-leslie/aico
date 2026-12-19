// Independent multi-test-server preview registry (Milestone 4).
//
// Each hub manages its own local dev/test server ports (default 3100-3199) and
// writes a loopback Caddy reverse-proxy snippet for its Cloudflare Tunnel,
// while syncing active preview metadata across symmetric peer hubs via web.db.
//
// Default hostnames stay 3rd-level (`<project>-<slug>.<domain>`, e.g.
// `sys-nate-map.summitflow.dev`) so free Cloudflare Universal SSL works with
// zero cert mismatches; projects with their own domain can use `<slug>.<domain>`.

import { existsSync, mkdirSync, readFileSync, renameSync, writeFileSync } from 'node:fs'
import { dirname, join } from 'node:path'
import { parsePreviewHostnameTemplate } from '@aico/tasks'
import type { PreviewRow, WebStore } from './db'
import { objectBody, optionalInt, optionalString, type Router, requiredString } from './http'
import { HttpError } from './tether'
import { canAccessHost, canAccessProject, isPersonalWorkstationHost } from './users'

const PREVIEW_PORT_MIN = 3100
const PREVIEW_PORT_MAX = 3199

const PROJECT_ID = /^[a-z0-9][a-z0-9._-]{0,79}$/
const DOMAIN = /^[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?(?:\.[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?)+$/

export interface PreviewRouteOptions {
  store: WebStore
  host: string
  /** Default base domain (e.g. `summitflow.dev`, derived from publicHost when omitted). */
  defaultDomain?: string | null
  projectTemplate?: (projectId: string) => string | null | undefined
  /** Optional local Caddy snippet file written atomically when local previews change. */
  caddyFile?: string | null
  /** Optional port Caddy listens on for loopback tunnel targets (default 8080). */
  caddyListenPort?: number
  /** Optional callback after writing caddyFile (e.g. `caddy reload`). */
  onCaddyUpdated?: (file: string) => void | Promise<void>
  /** Optional personal-hub agent browser watch-view URL (exposed to owners only, never collaborators). */
  agentBrowserUrl?: string | null
}

/** Validate an http(s) agent browser watch-view URL, returning null for empty, "off", or unsafe values. */
export function normalizeAgentBrowserUrl(raw: string | null | undefined): string | null {
  const trimmed = raw?.trim()
  if (!trimmed || trimmed.toLowerCase() === 'off') return null
  try {
    const parsed = new URL(trimmed)
    if (parsed.protocol !== 'http:' && parsed.protocol !== 'https:') return null
    return parsed.toString().replace(/\/+$/, '')
  } catch {
    return null
  }
}

/**
 * Resolve the personal agent browser VM watch-view URL from env (`AICO_AGENT_BROWSER_URL`)
 * or, on personal workstation hubs only, from the registered `browser-automation` repo's
 * `project.identity.json` hosts metadata. Never runs auto-discovery on collab hubs.
 */
export function resolvePersonalAgentBrowserUrl(
  env: NodeJS.ProcessEnv,
  options: {
    hostName?: string | null
    publicHost?: string | null
    browserProjectRoot?: string | null
  } = {},
): string | null {
  if (env.AICO_AGENT_BROWSER_URL !== undefined && env.AICO_AGENT_BROWSER_URL.trim() !== '') {
    return normalizeAgentBrowserUrl(env.AICO_AGENT_BROWSER_URL)
  }
  if (!options.browserProjectRoot || !isPersonalWorkstationHost(options.hostName)) return null
  try {
    const raw = readFileSync(join(options.browserProjectRoot, 'project.identity.json'), 'utf8')
    const identity = JSON.parse(raw) as {
      hosts?: { production_frontend?: unknown; local_frontend?: unknown }
    }
    const prod = identity.hosts?.production_frontend
    if (options.publicHost && typeof prod === 'string' && DOMAIN.test(prod.trim().toLowerCase())) {
      return `https://${prod.trim().toLowerCase()}`
    }
    const local = identity.hosts?.local_frontend
    if (typeof local === 'string') return normalizeAgentBrowserUrl(local)
  } catch {
    // Missing or unreadable identity file: leave agent browser link hidden.
  }
  return null
}

/** Normalize an arbitrary descriptive label or branch name into a DNS-safe slug. */
export function normalizeSlug(raw: string, maxLength = 36): string {
  const cleaned = raw
    .trim()
    .toLowerCase()
    .replace(/[^a-z0-9]+/g, '-')
    .replace(/^-+|-+$/g, '')
    .slice(0, maxLength)
    .replace(/-+$/g, '')
  return cleaned || 'dev'
}

/** Extract the registrable apex domain from a public hostname (e.g. `collab-kasadis-gem.summitflow.dev` -> `summitflow.dev`). */
export function baseDomainFromHost(host: string | null | undefined): string | null {
  if (!host) return null
  const parts = host.trim().toLowerCase().split('.').filter(Boolean)
  if (parts.length < 2) return null
  return parts.slice(-2).join('.')
}

/**
 * Build a collision-free, DNS-valid 3rd-level preview hostname.
 * Default template: `{{project}}-{{slug}}.{{domain}}` (free 1-level Cloudflare Universal SSL).
 * Dedicated project domains can pass `template: '{{slug}}.{{domain}}'`.
 */
export function buildPreviewHostname(input: {
  projectId: string
  slug: string
  domain: string
  prefix?: string | null
  template?: string | null
  takenSlugs?: ReadonlySet<string>
  takenUrls?: ReadonlySet<string>
}): { hostname: string; slug: string } {
  const domain = input.domain.trim().toLowerCase()
  if (!DOMAIN.test(domain)) throw new HttpError(422, `Invalid preview domain "${domain}"`)

  const prefix = normalizeSlug(input.prefix || input.projectId, 20)
  const baseSlug = normalizeSlug(input.slug, 36)
  const template = (input.template || '{{project}}-{{slug}}.{{domain}}').trim()

  const renderLabel = (candidateSlug: string): string => {
    const rawHost = template
      .replace(/\{\{project\}\}/g, prefix)
      .replace(/\{\{slug\}\}/g, candidateSlug)
      .replace(/\{\{domain\}\}/g, domain)
      .toLowerCase()
    const [firstLabel, ...rest] = rawHost.split('.')
    const safeFirst = normalizeSlug(firstLabel ?? candidateSlug, 63)
    return [safeFirst, ...rest].join('.')
  }

  let suffix = 1
  while (suffix < 100) {
    const candidateSlug = suffix === 1 ? baseSlug : `${baseSlug.slice(0, 32)}-${suffix}`
    const hostname = renderLabel(candidateSlug)
    const url = `https://${hostname}`
    if (!input.takenUrls?.has(url) && !input.takenSlugs?.has(candidateSlug))
      return { hostname, slug: candidateSlug }
    suffix += 1
  }
  throw new HttpError(409, 'No free preview hostname available for this slug')
}

/** Pick the lowest unused preview port in `[min, max]` for `host`. */
export function allocatePreviewPort(
  existing: readonly PreviewRow[],
  host: string,
  min = PREVIEW_PORT_MIN,
  max = PREVIEW_PORT_MAX,
): number {
  const used = new Set(existing.filter((p) => p.host === host).map((p) => p.port))
  for (let port = min; port <= max; port += 1) {
    if (!used.has(port)) return port
  }
  throw new HttpError(409, `All preview ports (${min}-${max}) are in use on ${host}`)
}

/** Render a loopback Caddy reverse-proxy config for all previews hosted on `localHost`. */
export function renderPreviewCaddy(
  previews: readonly PreviewRow[],
  localHost: string,
  listenPort = 8080,
): string {
  const local = previews
    .filter((p) => p.host === localHost)
    .sort((a, b) => a.url.localeCompare(b.url))
  if (local.length === 0) {
    return '# Managed by Aico previews (no active local previews)\n'
  }
  const blocks = local.map((p) => {
    const hostname = new URL(p.url).hostname
    return [
      `http://${hostname}:${listenPort} {`,
      `  bind 127.0.0.1`,
      `  reverse_proxy 127.0.0.1:${p.port}`,
      `}`,
    ].join('\n')
  })
  return `# Managed by Aico previews on ${localHost}\n${blocks.join('\n\n')}\n`
}

function writeCaddyFileAtomic(file: string, content: string): void {
  mkdirSync(dirname(file), { recursive: true })
  const tmp = `${file}.tmp-${process.pid}`
  writeFileSync(tmp, content, { mode: 0o644 })
  renameSync(tmp, file)
}

export function registerPreviewRoutes(router: Router, options: PreviewRouteOptions): void {
  const { store, host } = options
  const defaultDomain = options.defaultDomain ?? null
  const agentBrowserUrl = normalizeAgentBrowserUrl(options.agentBrowserUrl)

  const syncCaddy = async () => {
    if (!options.caddyFile) return
    const content = renderPreviewCaddy(store.listPreviews(), host, options.caddyListenPort ?? 8080)
    writeCaddyFileAtomic(options.caddyFile, content)
    await options.onCaddyUpdated?.(options.caddyFile)
  }

  // Ensure Caddy always has a readable non-empty snippet on startup.
  if (options.caddyFile && !existsSync(options.caddyFile)) {
    try {
      writeCaddyFileAtomic(
        options.caddyFile,
        renderPreviewCaddy(store.listPreviews(), host, options.caddyListenPort ?? 8080),
      )
    } catch {
      // Non-fatal if the path is not writable in a read-only test environment.
    }
  }

  router.on(
    'GET',
    '/api/previews',
    (ctx) => {
      const project = ctx.query.get('project')?.trim().toLowerCase() || null
      const filterHost = ctx.query.get('host')?.trim().toLowerCase() || null
      const owner = ctx.query.get('owner')?.trim().toLowerCase() || null
      const items = store.listPreviews().filter((item) => {
        if (!canAccessHost(ctx.user, item.host, host)) return false
        if (!canAccessProject(ctx.user, item.project_id)) return false
        if (project && item.project_id.toLowerCase() !== project) return false
        if (filterHost && item.host.toLowerCase() !== filterHost) return false
        if (owner && (item.owner_email ?? '').toLowerCase() !== owner) return false
        return true
      })
      const isOwner = !ctx.user || ctx.user.role === 'owner'
      return {
        items,
        total: items.length,
        ...(isOwner && agentBrowserUrl ? { agentBrowserUrl } : {}),
      }
    },
    { collaborator: true },
  )

  router.on(
    'POST',
    '/api/previews',
    async (ctx) => {
      if (!canAccessHost(ctx.user, host, host)) {
        throw new HttpError(403, 'Access to this preview host is not granted')
      }
      if (
        ctx.user?.multiUser &&
        ctx.user.role !== 'owner' &&
        ctx.user.permissions?.managePreviews !== true
      ) {
        throw new HttpError(403, 'You do not have permission to manage previews on this hub')
      }
      const body = objectBody(await ctx.body())
      const projectId = requiredString(body, 'project_id', { max: 80, pattern: PROJECT_ID })
      if (!canAccessProject(ctx.user, projectId)) {
        throw new HttpError(403, `Access to project ${projectId} is not granted`)
      }
      const rawSlug = requiredString(body, 'slug', { max: 80 })
      const domain = optionalString(body, 'domain', { max: 253 }) || defaultDomain
      const prefix = optionalString(body, 'prefix', { max: 32 }) || null
      const requested = optionalString(body, 'template', { max: 160 })?.trim()
      const branch = optionalString(body, 'branch', { max: 120 }) || null
      const title = optionalString(body, 'title', { max: 160 }) || null
      const explicitPort = optionalInt(body, 'port')

      if (
        ctx.user?.role === 'collaborator' &&
        explicitPort !== undefined &&
        (explicitPort < PREVIEW_PORT_MIN || explicitPort > PREVIEW_PORT_MAX)
      ) {
        throw new HttpError(
          403,
          `Collaborator preview ports must be between ${PREVIEW_PORT_MIN} and ${PREVIEW_PORT_MAX}`,
        )
      }

      const existing = store.listPreviews()
      if (ctx.user?.role === 'collaborator') {
        if (domain !== defaultDomain || prefix || requested) {
          throw new HttpError(403, 'Use the preview address configured for this project')
        }
        if (
          explicitPort !== undefined &&
          existing.some((p) => p.host === host && p.port === explicitPort)
        ) {
          throw new HttpError(409, 'Preview port already in use')
        }
      }
      const port =
        explicitPort !== undefined
          ? explicitPort
          : allocatePreviewPort(existing, host, PREVIEW_PORT_MIN, PREVIEW_PORT_MAX)
      if (port < 1024 || port > 65_535)
        throw new HttpError(422, 'port must be between 1024 and 65535')

      const takenUrls = new Set(existing.map((p) => p.url))
      const slug = normalizeSlug(rawSlug)
      let url: string
      let finalSlug = slug
      if (domain) {
        let template: string | null
        try {
          template = parsePreviewHostnameTemplate(
            requested || options.projectTemplate?.(projectId) || null,
          )
        } catch (error) {
          throw new HttpError(422, (error as Error).message)
        }
        const built = buildPreviewHostname({
          takenSlugs: new Set(
            existing
              .filter((p) => p.host === host && p.project_id === projectId)
              .map((p) => p.slug),
          ),
          projectId,
          slug,
          domain,
          prefix,
          template,
          takenUrls,
        })
        url = `https://${built.hostname}`
        finalSlug = built.slug
      } else {
        url = `http://127.0.0.1:${port}`
      }

      const id = `${host}:${projectId}:${finalSlug}`
      const row = store.upsertPreview({
        id,
        projectId,
        slug: finalSlug,
        host,
        port,
        url,
        branch,
        ownerEmail: ctx.user?.email ?? null,
        ownerName: ctx.user?.name ?? null,
        title,
      })
      await syncCaddy()
      return row
    },
    { collaborator: true },
  )

  router.on(
    'DELETE',
    '/api/previews/:id',
    async (ctx) => {
      if (
        ctx.user?.multiUser &&
        ctx.user.role !== 'owner' &&
        ctx.user.permissions?.managePreviews !== true
      ) {
        throw new HttpError(403, 'You do not have permission to manage previews on this hub')
      }
      const existing = store.listPreviews().find((p) => p.id === ctx.params.id)
      if (existing && !canAccessHost(ctx.user, existing.host, host)) {
        throw new HttpError(403, 'Access to this preview host is not granted')
      }
      if (existing && !canAccessProject(ctx.user, existing.project_id)) {
        throw new HttpError(403, `Access to project ${existing.project_id} is not granted`)
      }
      const deleted = store.deletePreview(ctx.params.id)
      if (!deleted) throw new HttpError(404, `Preview ${ctx.params.id} not found`)
      await syncCaddy()
      return { deleted: true, id: ctx.params.id }
    },
    { collaborator: true },
  )
}
