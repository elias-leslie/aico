// Client for `aico-lima-host` (native/lima-host): Proxmox-style VM management
// for isolated macOS Lima (`vz`) VMs over a loopback Cloudflare TCP tunnel or
// private HTTPS endpoint.

import type { GuestPowerState, ManagedGuest, VmProvider, VmSnapshot } from './vm-provider'

export class LimaError extends Error {
  constructor(
    message: string,
    readonly status?: number,
    readonly unreachable = false,
  ) {
    super(message)
  }
}

export interface LimaClientOptions {
  /** Base URL of `aico-lima-host`, e.g. `http://127.0.0.1:7489` (via cloudflared access tcp). */
  baseUrl: string
  /** Bearer token read from Aico Logins (never logged). */
  token: string | (() => Promise<string>)
  /** Request timeout in ms (default 15s for metadata, 120s for start/stop/clone). */
  timeoutMs?: number
  /** Injectable fetch for tests. */
  fetch?: typeof globalThis.fetch
}

const DEFAULT_TIMEOUT_MS = 15_000
const ACTION_TIMEOUT_MS = 120_000
const NAME_PATTERN = /^[a-z0-9][a-z0-9-]{0,31}$/
const TAG_PATTERN = /^[A-Za-z][A-Za-z0-9_-]{1,39}$/

function validName(name: string): string {
  if (!NAME_PATTERN.test(name)) throw new LimaError(`Invalid Lima guest name: ${name}`, 400)
  return name
}

function validTag(tag: string): string {
  if (!TAG_PATTERN.test(tag)) throw new LimaError(`Invalid snapshot tag: ${tag}`, 400)
  return tag
}

export class LimaVmProvider implements VmProvider {
  readonly kind = 'lima' as const
  private readonly baseUrl: string
  private readonly fetchImpl: typeof globalThis.fetch

  constructor(private readonly options: LimaClientOptions) {
    this.baseUrl = options.baseUrl.replace(/\/+$/, '')
    this.fetchImpl = options.fetch ?? globalThis.fetch
  }

  private async request<T>(
    method: string,
    path: string,
    body?: Record<string, unknown>,
    timeoutMs = this.options.timeoutMs ?? DEFAULT_TIMEOUT_MS,
  ): Promise<T> {
    const token =
      typeof this.options.token === 'function' ? await this.options.token() : this.options.token
    let response: Response
    try {
      response = await this.fetchImpl(`${this.baseUrl}${path}`, {
        method,
        headers: {
          Authorization: `Bearer ${token}`,
          ...(body ? { 'Content-Type': 'application/json' } : {}),
        },
        body: body ? JSON.stringify(body) : undefined,
        signal: AbortSignal.timeout(timeoutMs),
      })
    } catch (error) {
      throw new LimaError(`Lima host unreachable (${(error as Error).message})`, undefined, true)
    }
    const text = await response.text()
    let parsed: unknown = null
    if (text) {
      try {
        parsed = JSON.parse(text)
      } catch {
        parsed = { error: text }
      }
    }
    if (!response.ok) {
      const detail =
        parsed && typeof parsed === 'object' && 'error' in parsed
          ? String((parsed as { error: unknown }).error)
          : `HTTP ${response.status}`
      throw new LimaError(`Lima host refused ${method} ${path}: ${detail}`, response.status)
    }
    return parsed as T
  }

  async listGuests(): Promise<ManagedGuest[]> {
    const doc = await this.request<{ guests?: Record<string, unknown>[] }>('GET', '/guests')
    const rows = Array.isArray(doc?.guests) ? doc.guests : []
    return rows
      .filter((row) => typeof row?.name === 'string')
      .map((row) => ({
        name: String(row.name),
        provider: 'lima',
        status: row.status === 'running' ? 'running' : 'stopped',
        cpus: Number(row.cpus ?? 0),
        memoryBytes: Number(row.memoryBytes ?? 0),
        diskBytes: Number(row.diskBytes ?? 0),
        id: String(row.name),
        detail: typeof row.arch === 'string' ? row.arch : undefined,
      }))
  }

  async guestPower(): Promise<Map<string, GuestPowerState>> {
    const guests = await this.listGuests()
    return new Map(guests.map((g) => [g.name, g.status]))
  }

  async start(name: string): Promise<void> {
    await this.request(
      'POST',
      `/guests/${encodeURIComponent(validName(name))}/start`,
      undefined,
      ACTION_TIMEOUT_MS,
    )
  }

  async stop(name: string): Promise<void> {
    await this.request(
      'POST',
      `/guests/${encodeURIComponent(validName(name))}/stop`,
      undefined,
      ACTION_TIMEOUT_MS,
    )
  }

  async clone(
    template: string,
    name: string,
    options: { cpus?: number; memoryGiB?: number } = {},
  ): Promise<void> {
    await this.request(
      'POST',
      `/guests/${encodeURIComponent(validName(name))}/clone`,
      { template: validName(template), ...options },
      ACTION_TIMEOUT_MS,
    )
  }

  async listSnapshots(name: string): Promise<VmSnapshot[]> {
    const doc = await this.request<{ snapshots?: VmSnapshot[] }>(
      'GET',
      `/guests/${encodeURIComponent(validName(name))}/snapshots`,
    )
    return Array.isArray(doc?.snapshots) ? doc.snapshots : []
  }

  async createSnapshot(name: string, tag: string): Promise<VmSnapshot> {
    return this.request<VmSnapshot>(
      'POST',
      `/guests/${encodeURIComponent(validName(name))}/snapshots`,
      { tag: validTag(tag) },
      ACTION_TIMEOUT_MS,
    )
  }

  async rollbackSnapshot(name: string, tag: string): Promise<void> {
    await this.request(
      'POST',
      `/guests/${encodeURIComponent(validName(name))}/rollback`,
      { tag: validTag(tag) },
      ACTION_TIMEOUT_MS,
    )
  }

  async deleteSnapshot(name: string, tag: string): Promise<void> {
    await this.request(
      'DELETE',
      `/guests/${encodeURIComponent(validName(name))}/snapshots/${encodeURIComponent(validTag(tag))}`,
    )
  }
}
