import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import type { Server } from 'node:http'
import type { AddressInfo } from 'node:net'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, beforeEach, describe, expect, it } from 'vitest'
// @ts-expect-error native JS controller has no d.ts; tested directly end-to-end
import { createLimaHostServer } from '../../../native/lima-host/lima-host.mjs'
import { LimaError, LimaVmProvider } from './lima'
import { ProxmoxVmProvider } from './vm-provider'

const TOKEN = 'aico-test-lima-token-0123456789abcdef'

describe('LimaVmProvider + native/lima-host end-to-end', () => {
  let limaHome: string
  let server: Server
  let baseUrl: string
  let state: Map<
    string,
    { status: 'Running' | 'Stopped'; cpus: number; memory: number; disk: number }
  >
  let commands: string[][]

  beforeEach(async () => {
    limaHome = mkdtempSync(join(tmpdir(), 'aico-lima-'))
    mkdirSync(join(limaHome, 'collab-nate-mbp'), { recursive: true })
    writeFileSync(join(limaHome, 'collab-nate-mbp', 'diffdisk'), 'disk-v1')
    mkdirSync(join(limaHome, 'personal-mac'), { recursive: true })
    writeFileSync(join(limaHome, 'personal-mac', 'diffdisk'), 'private')

    state = new Map([
      [
        'collab-nate-mbp',
        { status: 'Running', cpus: 4, memory: 8 * 1024 ** 3, disk: 60 * 1024 ** 3 },
      ],
      ['personal-mac', { status: 'Running', cpus: 2, memory: 4 * 1024 ** 3, disk: 20 * 1024 ** 3 }],
    ])
    commands = []

    const runLima = async (args: string[]) => {
      commands.push(args)
      if (args[0] === 'list') {
        return [...state.entries()]
          .map(([name, info]) => JSON.stringify({ name, arch: 'aarch64', vmType: 'vz', ...info }))
          .join('\n')
      }
      if (args[0] === 'start') {
        const cur = state.get(args[1])
        if (cur) cur.status = 'Running'
        return ''
      }
      if (args[0] === 'stop') {
        const cur = state.get(args[1])
        if (cur) cur.status = 'Stopped'
        return ''
      }
      if (args[0] === 'clone') {
        const [, template, target] = args
        const src = state.get(template)
        if (!src) throw new Error('missing template')
        state.set(target, { ...src, status: 'Stopped' })
        mkdirSync(join(limaHome, target), { recursive: true })
        writeFileSync(join(limaHome, target, 'diffdisk'), 'cloned-disk')
        return ''
      }
      return ''
    }

    server = createLimaHostServer({ token: TOKEN, prefix: 'collab-', limaHome, runLima })
    await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve))
    const port = (server.address() as AddressInfo).port
    baseUrl = `http://127.0.0.1:${port}`
  })

  afterEach(async () => {
    await new Promise<void>((resolve) => server.close(() => resolve()))
    rmSync(limaHome, { recursive: true, force: true })
  })

  it('lists only allowlisted collab-* VMs and enforces Bearer auth + prefix scope', async () => {
    const provider = new LimaVmProvider({ baseUrl, token: TOKEN })
    const guests = await provider.listGuests()
    expect(guests).toHaveLength(1)
    expect(guests[0]).toMatchObject({
      name: 'collab-nate-mbp',
      provider: 'lima',
      status: 'running',
      cpus: 4,
      detail: 'aarch64',
    })

    const power = await provider.guestPower()
    expect(power.get('collab-nate-mbp')).toBe('running')
    expect(power.has('personal-mac')).toBe(false)

    // Refuses non-prefixed VM.
    await expect(provider.stop('personal-mac')).rejects.toMatchObject({ status: 403 })

    // Refuses wrong token.
    const bad = new LimaVmProvider({ baseUrl, token: 'wrong-token-value-1234567890' })
    await expect(bad.listGuests()).rejects.toMatchObject({ status: 401 })
  })

  it('supports start, stop, clone, and stopped-VM APFS CoW snapshots + rollback', async () => {
    const provider = new LimaVmProvider({ baseUrl, token: TOKEN })

    // Snapshot while running must be refused (409).
    await expect(
      provider.createSnapshot('collab-nate-mbp', 'before-upgrade'),
    ).rejects.toMatchObject({
      status: 409,
    })

    // Stop VM, snapshot, mutate disk, rollback, verify disk restored, then delete snapshot.
    await provider.stop('collab-nate-mbp')
    expect((await provider.guestPower()).get('collab-nate-mbp')).toBe('stopped')

    const snap = await provider.createSnapshot('collab-nate-mbp', 'before-upgrade')
    expect(snap.tag).toBe('before-upgrade')
    expect((await provider.listSnapshots('collab-nate-mbp')).map((s) => s.tag)).toEqual([
      'before-upgrade',
    ])

    writeFileSync(join(limaHome, 'collab-nate-mbp', 'diffdisk'), 'disk-corrupted')
    await provider.rollbackSnapshot('collab-nate-mbp', 'before-upgrade')
    expect(readFileSync(join(limaHome, 'collab-nate-mbp', 'diffdisk'), 'utf8')).toBe('disk-v1')

    await provider.deleteSnapshot('collab-nate-mbp', 'before-upgrade')
    expect(await provider.listSnapshots('collab-nate-mbp')).toEqual([])

    // Clone into a fresh collab VM and start it.
    await provider.clone('collab-nate-mbp', 'collab-nate-sys', { cpus: 6, memoryGiB: 12 })
    expect(commands).toContainEqual([
      'clone',
      'collab-nate-mbp',
      'collab-nate-sys',
      '--cpus',
      '6',
      '--memory',
      '12',
    ])
    await provider.start('collab-nate-sys')
    expect((await provider.guestPower()).get('collab-nate-sys')).toBe('running')
  })

  it('marks unreachable Mac host clearly so Aico treats off hosts as off', async () => {
    const provider = new LimaVmProvider({
      baseUrl: 'http://127.0.0.1:1',
      token: TOKEN,
      timeoutMs: 1000,
    })
    let caught: unknown
    try {
      await provider.guestPower()
    } catch (error) {
      caught = error
    }
    expect(caught).toBeInstanceOf(LimaError)
    expect((caught as LimaError).unreachable).toBe(true)
  })

  it('serves the local on-demand VM dashboard and enforces same-origin CSRF nonce on /ui/*', async () => {
    const htmlRes = await fetch(`${baseUrl}/`)
    expect(htmlRes.status).toBe(200)
    expect(htmlRes.headers.get('content-type')).toContain('text/html')
    const html = await htmlRes.text()
    expect(html).toContain('Aico VM Control')
    expect(html).toContain('class="btn primary" href="http://localhost:3002"')
    expect(html).toContain('class="btn" href="https://aico.summitflow.dev"')

    const nonceMatch = /const NONCE = "([0-9a-f]{64})"/.exec(html)
    expect(nonceMatch).not.toBeNull()
    const nonce = nonceMatch?.[1] as string

    // Missing nonce is refused.
    const noNonce = await fetch(`${baseUrl}/ui/guests`)
    expect(noNonce.status).toBe(403)

    // Cross-origin POST is refused even with nonce.
    const badOrigin = await fetch(`${baseUrl}/ui/guests/collab-nate-mbp/start`, {
      method: 'POST',
      headers: {
        Origin: 'https://evil.example',
        'X-Aico-Lima-Token': nonce,
      },
    })
    expect(badOrigin.status).toBe(403)

    // Valid same-origin UI GET & POST start/stop/restart succeed.
    const uiList = await fetch(`${baseUrl}/ui/guests`, {
      headers: { 'X-Aico-Lima-Token': nonce },
    })
    expect(uiList.status).toBe(200)

    const uiStart = await fetch(`${baseUrl}/ui/guests/collab-nate-mbp/start`, {
      method: 'POST',
      headers: {
        Origin: baseUrl,
        'X-Aico-Lima-Token': nonce,
      },
    })
    expect(uiStart.status).toBe(200)

    const uiRestart = await fetch(`${baseUrl}/ui/guests/collab-nate-mbp/restart`, {
      method: 'POST',
      headers: {
        Origin: baseUrl,
        'X-Aico-Lima-Token': nonce,
      },
    })
    expect(uiRestart.status).toBe(200)
  })
})

describe('ProxmoxVmProvider adapter', () => {
  it('adapts Proxmox cluster resources to the shared VmProvider interface', async () => {
    const calls: [string, string][] = []
    const provider = new ProxmoxVmProvider({
      call: async (method, path) => {
        calls.push([method, path])
        if (path === '/cluster/resources?type=vm') {
          return [
            {
              vmid: 220,
              type: 'qemu',
              node: 'davion-gem',
              name: 'kasadis-gem',
              status: 'running',
              maxcpu: 4,
              maxmem: 4096,
              template: 0,
            },
            {
              vmid: 9001,
              type: 'qemu',
              node: 'davion-gem',
              name: 'ubuntu-2404-agent-ready',
              status: 'stopped',
              maxcpu: 2,
              maxmem: 2048,
              template: 1,
            },
          ]
        }
        return 'UPID:davion-gem:1'
      },
    })

    const guests = await provider.listGuests()
    expect(guests).toEqual([
      {
        name: 'kasadis-gem',
        provider: 'proxmox',
        status: 'running',
        cpus: 4,
        memoryBytes: 4096,
        diskBytes: 0,
        id: '220',
        detail: 'qemu',
      },
    ])
    await provider.stop('kasadis-gem')
    expect(calls).toContainEqual(['POST', '/nodes/davion-gem/qemu/220/status/shutdown'])
  })
})
