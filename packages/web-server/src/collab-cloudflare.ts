// Scoped Cloudflare API automation for Collab Aico hubs (Option 1A).
//
// Reads ~/.config/aico/collab-cloudflare.json (or AICO_COLLAB_CF_CONFIG) and a
// separate 0600 tokenFile holding a narrowly scoped Cloudflare API token
// (DNS Edit on the collab zone, Cloudflare Tunnel Edit, Access Apps & Policies Edit).
// Tokens are never persisted to SQLite, returned in list endpoints, or logged.

import { existsSync, readFileSync } from 'node:fs'
import { homedir } from 'node:os'
import { join } from 'node:path'
import { HttpError } from './tether'

const CF_API = 'https://api.cloudflare.com/client/v4'

export interface CollabCloudflareConfig {
  accountId: string
  zoneId: string
  domain: string
  accessPolicyId: string
  accessIdpId?: string
  previewsAppId?: string
  tokenFile: string
}

export interface ProvisionedPeerTunnel {
  tunnelId: string
  peerHostname: string
  fleetHostname: string
  previewHostname: string
  accessAppId: string
  accessAud: string
}

export interface CollabCloudflareClient {
  readonly configured: boolean
  readonly domain: string | null
  syncPolicyEmail(email: string, action: 'add' | 'remove'): Promise<{ ok: boolean; detail: string }>
  ensurePeerTunnel(input: {
    deviceSlug: string
    previewSlug: string
    displayName: string
    /** If set, an existing tunnel with this name may only be reused when its id matches. */
    expectedTunnelId?: string | null
  }): Promise<ProvisionedPeerTunnel>
  getTunnelToken(tunnelId: string): Promise<string>
  deletePeerTunnel(tunnelId: string, hostnames?: string[]): Promise<{ ok: boolean; detail: string }>
}

interface CfResponse<T> {
  success: boolean
  result: T
  errors?: { code?: number; message?: string }[]
}

function expandHome(path: string, home: string): string {
  return path === '~' ? home : path.startsWith('~/') ? join(home, path.slice(2)) : path
}

export function loadCollabCloudflareConfig(
  env: NodeJS.ProcessEnv = process.env,
): CollabCloudflareConfig | null {
  const home = env.HOME || homedir()
  const configPath = expandHome(
    env.AICO_COLLAB_CF_CONFIG?.trim() || '~/.config/aico/collab-cloudflare.json',
    home,
  )
  if (!existsSync(configPath)) return null
  try {
    const parsed = JSON.parse(readFileSync(configPath, 'utf8')) as Partial<CollabCloudflareConfig>
    if (
      !parsed.accountId ||
      !parsed.zoneId ||
      !parsed.domain ||
      !parsed.accessPolicyId ||
      !parsed.tokenFile
    ) {
      return null
    }
    const tokenFile = expandHome(parsed.tokenFile, home)
    if (!existsSync(tokenFile)) return null
    return {
      accountId: parsed.accountId.trim(),
      zoneId: parsed.zoneId.trim(),
      domain: parsed.domain.trim().toLowerCase(),
      accessPolicyId: parsed.accessPolicyId.trim(),
      accessIdpId: parsed.accessIdpId?.trim() || undefined,
      previewsAppId: parsed.previewsAppId?.trim() || undefined,
      tokenFile,
    }
  } catch {
    return null
  }
}

export function createCollabCloudflareClient(
  config: CollabCloudflareConfig | null,
  fetcher: typeof fetch = fetch,
): CollabCloudflareClient {
  if (!config) {
    return {
      configured: false,
      domain: null,
      async syncPolicyEmail() {
        return {
          ok: false,
          detail: 'Cloudflare automation not configured on this hub (manual update required)',
        }
      },
      async ensurePeerTunnel() {
        throw new Error('Cloudflare automation is not configured on this hub')
      },
      async getTunnelToken() {
        throw new Error('Cloudflare automation is not configured on this hub')
      },
      async deletePeerTunnel() {
        return {
          ok: false,
          detail: 'Cloudflare automation not configured on this hub',
        }
      },
    }
  }

  const cfg = config

  const readToken = (): string => {
    const token = readFileSync(cfg.tokenFile, 'utf8').trim()
    if (!token) throw new Error('Cloudflare API token file is empty')
    return token
  }

  async function cf<T>(method: string, path: string, body?: unknown): Promise<T> {
    const res = await fetcher(`${CF_API}${path}`, {
      method,
      headers: {
        authorization: `Bearer ${readToken()}`,
        'content-type': 'application/json',
      },
      ...(body === undefined ? {} : { body: JSON.stringify(body) }),
    })
    const data = (await res.json()) as CfResponse<T>
    if (!res.ok || !data.success) {
      const msg =
        data.errors
          ?.map((e) => e.message)
          .filter(Boolean)
          .join('; ') || `HTTP ${res.status}`
      throw new Error(`Cloudflare API ${method} ${path} failed: ${msg}`)
    }
    return data.result
  }

  async function upsertCname(hostname: string, target: string): Promise<void> {
    const existing = await cf<{ id: string }[]>(
      'GET',
      `/zones/${cfg.zoneId}/dns_records?type=CNAME&name=${encodeURIComponent(hostname)}`,
    )
    const body = { type: 'CNAME', name: hostname, content: target, proxied: true, ttl: 1 }
    if (existing[0]?.id) {
      await cf('PUT', `/zones/${cfg.zoneId}/dns_records/${existing[0].id}`, body)
    } else {
      await cf('POST', `/zones/${cfg.zoneId}/dns_records`, body)
    }
  }

  return {
    configured: true,
    domain: cfg.domain,

    async syncPolicyEmail(email, action) {
      const normalized = email.trim().toLowerCase()
      const policy = await cf<{
        name: string
        decision: string
        session_duration?: string
        include: { email?: { email: string }; [key: string]: unknown }[]
        exclude?: unknown[]
        require?: unknown[]
      }>('GET', `/accounts/${cfg.accountId}/access/policies/${cfg.accessPolicyId}`)

      const current = Array.isArray(policy.include) ? policy.include : []
      let next = current
      if (action === 'add') {
        const present = current.some((rule) => rule.email?.email?.toLowerCase() === normalized)
        if (!present) next = [...current, { email: { email: normalized } }]
      } else {
        next = current.filter((rule) => rule.email?.email?.toLowerCase() !== normalized)
      }

      if (next === current && action === 'add') {
        return { ok: true, detail: `${normalized} already in Cloudflare Access policy` }
      }
      await cf('PUT', `/accounts/${cfg.accountId}/access/policies/${cfg.accessPolicyId}`, {
        name: policy.name,
        decision: policy.decision,
        session_duration: policy.session_duration || '24h',
        include: next,
        exclude: policy.exclude ?? [],
        require: policy.require ?? [],
      })
      return {
        ok: true,
        detail:
          action === 'add'
            ? `Added ${normalized} to Cloudflare Access policy`
            : `Removed ${normalized} from Cloudflare Access policy`,
      }
    },

    async ensurePeerTunnel({ deviceSlug, previewSlug, displayName, expectedTunnelId }) {
      const tunnelName = `collab-${deviceSlug}`
      const peerHostname = `${tunnelName}.${cfg.domain}`
      const fleetHostname = `fleet-${deviceSlug}.${cfg.domain}`
      const previewHostname = `${previewSlug}.${cfg.domain}`

      const tunnels = await cf<{ id: string; name: string }[]>(
        'GET',
        `/accounts/${cfg.accountId}/cfd_tunnel?is_deleted=false&name=${encodeURIComponent(tunnelName)}`,
      )
      const existingTunnel = tunnels.find((t) => t.name === tunnelName)
      let tunnelId: string
      if (existingTunnel) {
        if (!expectedTunnelId || existingTunnel.id !== expectedTunnelId) {
          throw new HttpError(409, `Cloudflare tunnel "${tunnelName}" is already in use`)
        }
        tunnelId = existingTunnel.id
      } else {
        const created = await cf<{ id: string }>('POST', `/accounts/${cfg.accountId}/cfd_tunnel`, {
          name: tunnelName,
          config_src: 'cloudflare',
        })
        tunnelId = created.id
      }

      await cf('PUT', `/accounts/${cfg.accountId}/cfd_tunnel/${tunnelId}/configurations`, {
        config: {
          ingress: [
            { hostname: peerHostname, service: 'http://127.0.0.1:3002' },
            { hostname: fleetHostname, service: 'tcp://127.0.0.1:7449' },
            { hostname: previewHostname, service: 'http://127.0.0.1:8080' },
            { service: 'http_status:404' },
          ],
          'warp-routing': { enabled: false },
        },
      })

      const target = `${tunnelId}.cfargotunnel.com`
      await upsertCname(peerHostname, target)
      await upsertCname(fleetHostname, target)
      await upsertCname(previewHostname, target)

      const apps = await cf<{ id: string; aud: string; domain: string }[]>(
        'GET',
        `/accounts/${cfg.accountId}/access/apps?per_page=100`,
      )
      const existingApp = apps.find((a) => a.domain?.toLowerCase() === peerHostname)
      let accessAppId = existingApp?.id
      let accessAud = existingApp?.aud
      if (!accessAppId || !accessAud) {
        const createdApp = await cf<{ id: string; aud: string }>(
          'POST',
          `/accounts/${cfg.accountId}/access/apps`,
          {
            type: 'self_hosted',
            name: `SummitFlow Collab - ${displayName}`,
            domain: peerHostname,
            self_hosted_domains: [peerHostname],
            app_launcher_visible: true,
            allowed_idps: cfg.accessIdpId ? [cfg.accessIdpId] : [],
            auto_redirect_to_identity: Boolean(cfg.accessIdpId),
            session_duration: '24h',
            enable_binding_cookie: false,
            http_only_cookie_attribute: false,
            same_site_cookie_attribute: 'none',
            allow_authenticate_via_warp: false,
            options_preflight_bypass: false,
            policies: [{ id: cfg.accessPolicyId, precedence: 1 }],
          },
        )
        accessAppId = createdApp.id
        accessAud = createdApp.aud
      }

      if (cfg.previewsAppId) {
        const previewsApp = await cf<{
          id: string
          aud?: string
          uid?: string
          created_at?: string
          updated_at?: string
          domain?: string
          self_hosted_domains?: string[]
          [key: string]: unknown
        }>('GET', `/accounts/${cfg.accountId}/access/apps/${cfg.previewsAppId}`)
        const currentDomains = Array.isArray(previewsApp.self_hosted_domains)
          ? previewsApp.self_hosted_domains
          : previewsApp.domain
            ? [previewsApp.domain]
            : []
        const alreadyCovered = currentDomains.some(
          (d) => d.toLowerCase() === previewHostname.toLowerCase(),
        )
        if (!alreadyCovered) {
          const {
            id: _id,
            aud: _aud,
            uid: _uid,
            created_at: _createdAt,
            updated_at: _updatedAt,
            ...rest
          } = previewsApp
          await cf('PUT', `/accounts/${cfg.accountId}/access/apps/${cfg.previewsAppId}`, {
            ...rest,
            self_hosted_domains: [...currentDomains, previewHostname],
          })
        }
      }

      return {
        tunnelId,
        peerHostname,
        fleetHostname,
        previewHostname,
        accessAppId,
        accessAud,
      }
    },

    async getTunnelToken(tunnelId) {
      return cf<string>('GET', `/accounts/${cfg.accountId}/cfd_tunnel/${tunnelId}/token`)
    },

    async deletePeerTunnel(tunnelId, hostnames = []) {
      const normalizedHosts = hostnames.map((h) => h.trim().toLowerCase()).filter(Boolean)
      for (const hostname of normalizedHosts) {
        try {
          const existing = await cf<{ id: string }[]>(
            'GET',
            `/zones/${cfg.zoneId}/dns_records?type=CNAME&name=${encodeURIComponent(hostname)}`,
          )
          for (const rec of existing) {
            await cf('DELETE', `/zones/${cfg.zoneId}/dns_records/${rec.id}`)
          }
        } catch {
          // Best-effort DNS cleanup.
        }
      }
      if (cfg.previewsAppId && normalizedHosts.length > 0) {
        try {
          const previewsApp = await cf<{
            id: string
            aud?: string
            uid?: string
            created_at?: string
            updated_at?: string
            self_hosted_domains?: string[]
            [key: string]: unknown
          }>('GET', `/accounts/${cfg.accountId}/access/apps/${cfg.previewsAppId}`)
          const currentDomains = Array.isArray(previewsApp.self_hosted_domains)
            ? previewsApp.self_hosted_domains
            : []
          const nextDomains = currentDomains.filter(
            (d) => !normalizedHosts.includes(d.toLowerCase()),
          )
          if (nextDomains.length !== currentDomains.length && nextDomains.length > 0) {
            const {
              id: _id,
              aud: _aud,
              uid: _uid,
              created_at: _createdAt,
              updated_at: _updatedAt,
              ...rest
            } = previewsApp
            await cf('PUT', `/accounts/${cfg.accountId}/access/apps/${cfg.previewsAppId}`, {
              ...rest,
              self_hosted_domains: nextDomains,
            })
          }
        } catch {
          // Best-effort Access previews app cleanup.
        }
      }
      try {
        await cf('DELETE', `/accounts/${cfg.accountId}/cfd_tunnel/${tunnelId}/connections`)
      } catch {
        // Ignore if no active connections exist.
      }
      await cf('DELETE', `/accounts/${cfg.accountId}/cfd_tunnel/${tunnelId}`)
      return { ok: true, detail: `Deleted Cloudflare tunnel ${tunnelId}` }
    },
  }
}
