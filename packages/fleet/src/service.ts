// A broken fleet link must leave the local session service available.
import { hostname } from 'node:os'
import { HttpError } from '@aico/shared/http'
import type { StatusRow } from '@aico/status'
import type { CoordinationHandler } from './coordination'
import { Fleet } from './fleet'
import { machineName } from './identity'
import { guestPower, peerStatusRow } from './power'
import { pveRequest } from './proxmox'
import { type FleetSettings, readSettings } from './settings'

export class FleetService {
  private powerRead: { at: number; value: ReadonlyMap<string, string> } | null = null
  private fleet: Fleet | null = null
  private settings: FleetSettings | null = null
  private retry: NodeJS.Timeout | null = null
  private working: Promise<void> | null = null
  private stopped = false
  constructor(
    private readonly env: NodeJS.ProcessEnv,
    private readonly controlSocket: string,
    private readonly log = (text: string) => console.error(`[fleet] ${text}`),
    private readonly coordination?: CoordinationHandler,
  ) {}

  async coordinate(peer: string, body: unknown): Promise<unknown> {
    if (this.stopped || !this.fleet) throw new HttpError(503, 'coordination_unavailable')
    return this.fleet.coordinate(peer, body)
  }

  retryNow(peer: string): void {
    this.fleet?.retryNow(peer)
  }

  start(): Promise<void> {
    this.working = this.attempt().finally(() => {
      this.working = null
    })
    return this.working
  }
  private async attempt(): Promise<void> {
    try {
      this.settings = readSettings(this.env, this.controlSocket)
      if (!this.settings || this.stopped) return
      this.fleet = new Fleet({
        settings: this.settings,
        coordination: this.coordination,
        env: this.env,
        failed: (error) => this.fault(error),
      })
      await this.fleet.start()
      await this.clearFailure()
    } catch (error) {
      await this.failed(error)
    }
  }
  /** The link is up: the machine-wide failure row an earlier attempt wrote no longer holds. Peer rows
   * share their ids with the live link's rows, which replace them. */
  private async clearFailure(): Promise<void> {
    const settings = this.settings
    if (!settings) return
    try {
      const url = new URL(settings.statusUrl)
      url.searchParams.set('id', `fleet/${settings.machine}`)
      const response = await fetch(url, { method: 'DELETE', signal: AbortSignal.timeout(10_000) })
      if (!response.ok) throw new Error(`Status answered ${response.status}`)
    } catch (error) {
      this.log(`Could not clear the link failure row: ${String(error)}`)
    }
  }
  /** Hub reloads use the same failure report and retry as fleet startup. */
  fault(error: unknown): void {
    if (this.stopped || this.working) return
    this.working = this.failed(error).finally(() => {
      this.working = null
    })
  }
  /** Guest power for the failure rows, read at most once per powerCacheMs; empty when it can't be read. */
  private async peerPower(settings: FleetSettings): Promise<ReadonlyMap<string, string>> {
    if (!settings.proxmox) return new Map()
    const cacheMs = settings.powerCacheMs ?? 60_000
    if (this.powerRead && Date.now() - this.powerRead.at < cacheMs) return this.powerRead.value
    let value: ReadonlyMap<string, string> = new Map()
    try {
      value = await guestPower(
        pveRequest(this.env, { timeoutMs: settings.powerTimeoutMs ?? 10_000 }),
      )
    } catch (error) {
      this.log(`Could not read guest power: ${(error as Error).message}`)
    }
    this.powerRead = { at: Date.now(), value }
    return value
  }
  private async failed(error: unknown): Promise<void> {
    const message = error instanceof Error ? error.message : String(error)
    this.log(`Link failed: ${message}`)
    try {
      await this.fleet?.close()
    } catch (error) {
      this.log(`Link cleanup failed: ${String(error)}`)
    }
    this.fleet = null
    if (this.stopped) return
    const settings = this.settings
    const machine = settings?.machine ?? machineName(hostname())
    // This machine's link failed. A peer that is off stays off: the failure isn't about it.
    const power = settings?.peers.length ? await this.peerPower(settings) : new Map()
    const rows: StatusRow[] = settings?.peers.length
      ? settings.peers.map((peer) =>
          power.get(peer.name) === 'stopped'
            ? peerStatusRow(
                { machine, deadMs: settings.deadMs },
                { name: peer.name, connected: false, lastSeen: null },
                'peer',
                'stopped',
                Date.now(),
              )
            : {
                id: `fleet/${machine}/${peer.name}`,
                what: `Link to ${peer.name}`,
                kind: 'machine',
                machine: peer.name,
                state: 'failed',
                meaning: `Link failed: ${message}`.slice(0, 300),
                next_run: new Date(Date.now() + settings.deadMs).toISOString(),
                actions: [{ kind: 'detail', ref: 'tether hosts' }],
              },
        )
      : [
          {
            id: `fleet/${machine}`,
            what: 'Fleet link',
            kind: 'service',
            machine,
            state: 'failed',
            meaning: `Link failed: ${message}`.slice(0, 300),
            actions: [{ kind: 'detail', ref: 'tether hosts' }],
          },
        ]
    try {
      const url = new URL(
        settings?.statusUrl ??
          `${this.env.AICO_WEB_URL || 'http://127.0.0.1:3002'}/api/status/rows`,
      )
      if (url.protocol !== 'http:' || url.hostname !== '127.0.0.1')
        throw new Error('Fleet Status writer must use loopback HTTP')
      const response = await fetch(url, {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify(rows),
        signal: AbortSignal.timeout(settings?.deadMs ?? 300000),
      })
      if (!response.ok) throw new Error(`Status answered ${response.status}`)
    } catch (error) {
      this.log(`Could not write link Status: ${String(error)}`)
    }
    if (this.stopped) return
    if (this.retry) clearTimeout(this.retry)
    this.retry = setTimeout(() => {
      this.retry = null
      void this.start()
    }, settings?.retryMinMs ?? 5000)
    this.retry.unref()
  }
  async close(): Promise<void> {
    this.stopped = true
    if (this.retry) clearTimeout(this.retry)
    await this.working
    await this.fleet?.close()
  }
}
