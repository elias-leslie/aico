import { spawn } from 'node:child_process'
import { lstatSync } from 'node:fs'
import { PassThrough } from 'node:stream'
import {
  followEvents,
  HOST_CREATE_TIMEOUT_MS,
  type HostInfo,
  type SessionDescriptor,
  TetherClient,
  tetherSocketPath,
} from '@aico/tether-client'
import {
  attachEnvironment,
  ControlTerminal,
  controlSocketPath,
  FLEET_BIN,
  ownAttachTarget,
  VIEWER_CREDIT_BYTES,
} from '@aico/tether-client/term'
import { interactiveShell } from './remote-terminal'

// Only the local Tether can vouch for a peer. A browser link, a DNS name and
// even a pre-existing SSH alias are never substitutes for a verified route.
const client = () => new TetherClient(tetherSocketPath(process.env, process.getuid?.()))

type Peer = HostInfo & { peerHub?: boolean }

function available(peer: Peer, local?: string) {
  if (
    peer.state !== 'connected' ||
    !/^[A-Za-z0-9][A-Za-z0-9._-]{0,63}$/.test(peer.name) ||
    !local ||
    !/^[a-f0-9]{64}$/.test(local) ||
    !peer.machineFingerprint ||
    !/^[a-f0-9]{64}$/.test(peer.machineFingerprint) ||
    peer.machineFingerprint === local ||
    peer.control !== controlSocketPath(peer.name)
  )
    return false
  try {
    const socket = lstatSync(peer.control)
    return socket.isSocket() && socket.uid === process.getuid?.() && !(socket.mode & 0o077)
  } catch {
    return false
  }
}

// An independent guest controls its own power. Tether verifies its hostname
// and machine ID on link-up. A collab alias alone cannot name another hub.
// The guest checks its management grant on every control and exec channel.
function rebootable(peer: Peer) {
  if (peer.sessions !== 0) return false
  if (!peer.peerHub) return peer.canSleep === true && peer.canWake === true
  const machine = peer.hostname?.toLowerCase().split('.')[0]
  return (
    /^collab-[a-z0-9][a-z0-9-]{0,24}$/.test(peer.name) &&
    (machine === peer.name || machine === `lima-${peer.name}`)
  )
}

export async function fleetList() {
  const roster = await client().hostRoster({ machineFingerprints: true })
  return roster.items.map((peer) => {
    const online = available(peer, roster.machineFingerprint)
    return {
      host: peer.name,
      state: peer.state,
      sessions: peer.sessions,
      shell: online,
      exec: online,
      agent: online,
      reboot: online && rebootable(peer),
      wake: peer.canWake === true,
    }
  })
}

async function target(tether: TetherClient, host: string, expected?: Peer) {
  const roster = await tether.hostRoster({ machineFingerprints: true })
  const matches = roster.items.filter((p) => p.name === host)
  const peer = matches[0]
  if (
    matches.length !== 1 ||
    !available(peer, roster.machineFingerprint) ||
    (expected && peer.machineFingerprint !== expected.machineFingerprint)
  )
    throw new Error('No verified Fleet connection to this machine. Check st aico remote list.')
  return peer
}

function command(peer: Peer, argv: string[], capture = false) {
  return new Promise<{ code: number; output: string }>((resolve, reject) => {
    const child = spawn(FLEET_BIN, ['fleet', 'exec', peer.control, '--', ...argv], {
      stdio: capture ? ['ignore', 'pipe', 'ignore'] : 'inherit',
    })
    let output = ''
    child.stdout?.on('data', (chunk: Buffer) => {
      output += chunk.toString()
    })
    child.once('error', reject)
    child.once('close', (code) => resolve({ code: code ?? 255, output: output.trim() }))
  })
}

export async function fleetExec(host: string, argv: string[]) {
  if (!argv[0]) throw new Error('Give a command after --.')
  const result = await command(await target(client(), host), argv)
  if (result.code === 255)
    console.error('Fleet returned 255. The connection may have dropped. Check before repeating.')
  return result.code
}

export async function fleetShell(host: string, project?: string, attach?: string) {
  if (!process.stdin.isTTY || !process.stdout.isTTY)
    throw new Error('Use an interactive terminal for shell, or use st aico remote exec.')
  if (attach !== undefined && !/^[0-9a-f]{8}$/.test(attach))
    throw new Error('Use the eight-character session ID from Aico.')
  const tether = client()
  const peer = await target(tether, host)
  const size = () => ({ cols: process.stdout.columns, rows: process.stdout.rows })
  const session = attach
    ? await tether.getSession(attach)
    : (
        await tether.request<SessionDescriptor>(
          'POST',
          '/v1/sessions',
          { host, projectId: project, origin: 'cli', tool: 'shell', size: size() },
          { timeoutMs: HOST_CREATE_TIMEOUT_MS },
        )
      ).body
  if (
    session.host !== host ||
    (attach && session.id !== attach) ||
    (project && session.projectId !== project) ||
    session.tool !== 'shell' ||
    session.status !== 'running' ||
    !session.available
  )
    throw new Error('This is not a running shell on the requested machine and project.')
  console.error(`Resume with st aico remote shell ${host} --attach ${session.id}`)
  const route = ownAttachTarget(await tether.attach(session.id), process.env, host)
  if (route.generation !== session.generation) throw new Error('The shell was replaced.')
  await target(tether, host, peer)
  const link = new ControlTerminal(route.argv, attachEnvironment(route), size(), {
    historyLines: 0,
    creditBytes: VIEWER_CREDIT_BYTES,
  })
  const output = new PassThrough()
  link.onData((text) => {
    output.write(text, () => link.delivered(text.length))
  })
  link.onExit(() => output.end())
  await link.ready
  if (link.closed) throw new Error('Could not attach. The shell may still be running.')
  return interactiveShell({
    output,
    send: async (text) => link.write(text),
    resize: async () => link.resize(process.stdout.columns, process.stdout.rows),
    close: () => {
      link.kill()
      output.end()
    },
  })
}

async function bootId(peer: Peer) {
  const { code, output } = await command(peer, ['cat', '/proc/sys/kernel/random/boot_id'], true)
  if (code !== 0 || !/^[a-f0-9]{8}-(?:[a-f0-9]{4}-){3}[a-f0-9]{12}$/.test(output)) return null
  return output
}

// Watch the existing Tether event stream, including its initial snapshot in
// case the machine already returned. A reconnect alone is not a reboot.
function watchBoot(tether: TetherClient, peer: Peer, previous: string) {
  return new Promise<void>((resolve, reject) => {
    const timer = setTimeout(() => finish(false), HOST_CREATE_TIMEOUT_MS)
    const finish = (verified: boolean) => {
      clearTimeout(timer)
      stop()
      if (verified) resolve()
      else reject(new Error('Reboot not confirmed. Check the machine before trying again.'))
    }
    const verify = async () => {
      const roster = await tether.hostRoster({ machineFingerprints: true })
      const now = roster.items.find((item) => item.name === peer.name)
      if (!now || now.machineFingerprint !== peer.machineFingerprint) return finish(false)
      if (!available(now, roster.machineFingerprint)) return
      const next = await bootId(now)
      if (next && next !== previous) finish(true)
    }
    const check = () => void verify().catch(() => finish(false))
    const stop = followEvents(tether, {
      onResync: check,
      onEvent(event) {
        if (event.type === 'peer.state' && event.data.host === peer.name) check()
      },
    })
  })
}

export async function fleetReboot(host: string) {
  const tether = client()
  const peer = await target(tether, host)
  if (!rebootable(peer)) throw new Error('Only an idle, managed guest can be rebooted.')
  const before = await bootId(peer)
  if (!before) throw new Error('Cannot verify the current boot. Reboot was not requested.')
  // A failed session refresh serves cached descriptors. An empty cache is
  // not evidence that the guest is idle.
  const started = Date.now()
  const sessions = await tether.listSessions()
  const current = await target(tether, host, peer)
  if (!current.listedAt || current.listedAt < started)
    throw new Error('Could not refresh guest sessions. Reboot was not requested.')
  if (sessions.some((s) => s.host === host) || !rebootable(current))
    throw new Error('The guest changed or has active sessions. Reboot was not requested.')
  const { code } = await command(peer, [
    'sudo',
    '-n',
    '/usr/bin/systemctl',
    '--no-ask-password',
    'reboot',
  ])
  if (code !== 0 && code !== 255) return code
  console.error(`Waiting for ${host} to return with a new boot ID.`)
  await watchBoot(tether, peer, before)
  console.error(`${host} rebooted and reconnected to Fleet.`)
  return 0
}
