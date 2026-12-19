// Scoped Cloudflare API automation for Collab Aico hubs (Option 1A).
//
// Reads ~/.config/aico/collab-cloudflare.json (or AICO_COLLAB_CF_CONFIG) and a
// separate 0600 tokenFile holding a narrowly scoped Cloudflare API token
// (DNS Edit on the collab zone, Cloudflare Tunnel Edit, Access Apps & Policies Edit).
// Tokens are never persisted to SQLite, returned in list endpoints, or logged.

import { existsSync, readFileSync } from 'node:fs'
import { homedir } from 'node:os'
import { join } from 'node:path'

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

export interface CollabCloudflareClient {
  readonly configured: boolean
  readonly domain: string | null
  syncPolicyEmail(email: string, action: 'add' | 'remove'): Promise<{ ok: boolean; detail: string }>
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
