import { execFile } from 'node:child_process'
import { readdir, readFile, readlink } from 'node:fs/promises'
import type { Socket } from 'node:net'
import { promisify } from 'node:util'
import type { SessionDescriptor } from '@aico/tether-client'
import { TMUX_BIN, trustedSocket } from '@aico/tether-client/term'

const tmux = promisify(execFile)
const PANE_SCOPE =
  /^\/user\.slice\/user-(\d+)\.slice\/user@\1\.service\/app\.slice\/tmux-spawn-[0-9a-f]{8}-(?:[0-9a-f]{4}-){3}[0-9a-f]{12}\.scope$/

async function controlGroup(pid: string) {
  const info = await readFile(`/proc/${pid}/cgroup`, 'utf8')
  return /^0::(\/[^\r\n]*)$/m.exec(info)?.[1]
}

// /proc/net/tcp describes both directions of the connection. Find the client
// FD from the reversed tuple, never from a PID or header sent in the request.
async function teamClientSocket(socket: Socket) {
  const ipv4Loopback = (address: string | undefined) =>
    address === '127.0.0.1' || address === '::ffff:127.0.0.1'
  if (
    socket.destroyed ||
    !ipv4Loopback(socket.localAddress) ||
    !ipv4Loopback(socket.remoteAddress) ||
    !socket.localPort ||
    !socket.remotePort
  )
    return null
  const endpoint = (port: number) => `0100007F:${port.toString(16).toUpperCase().padStart(4, '0')}`
  const from = endpoint(socket.remotePort)
  const to = endpoint(socket.localPort)
  const entries = await readFile('/proc/net/tcp', 'utf8')
  for (const entry of entries.split('\n')) {
    const fields = entry.trim().split(/\s+/)
    if (
      fields[1] === from &&
      fields[2] === to &&
      fields[3] === '01' &&
      /^[1-9]\d*$/.test(fields[9])
    )
      return `socket:[${fields[9]}]`
  }
  return null
}

export async function teamAgentCaller(socket: Socket, session: SessionDescriptor) {
  const target = session.tmux
  if (
    !target?.socket ||
    !trustedSocket(target.socket) ||
    !target.paneId ||
    !/^%\d+$/.test(target.paneId)
  )
    return false
  try {
    const { stdout } = await tmux(
      TMUX_BIN,
      [
        '-S',
        target.socket,
        'display-message',
        '-p',
        '-t',
        target.paneId,
        '#{session_id} #{pane_pid}',
      ],
      { timeout: 1_000 },
    )
    const [sessionId, panePid] = stdout.trim().split(' ')
    if (sessionId !== target.sessionId || !/^[1-9]\d*$/.test(panePid)) return false
    const group = await controlGroup(panePid)
    if (!group || !PANE_SCOPE.test(group)) return false
    const [client, processes] = await Promise.all([
      teamClientSocket(socket),
      readFile(`/sys/fs/cgroup${group}/cgroup.procs`, 'utf8'),
    ])
    if (!client) return false
    for (const pid of processes.split('\n').filter((value) => /^[1-9]\d*$/.test(value))) {
      const path = `/proc/${pid}/fd`
      try {
        for (const fd of await readdir(path)) {
          if ((await readlink(`${path}/${fd}`).catch(() => null)) !== client) continue
          if (!socket.destroyed && (await controlGroup(pid)) === group) return true
        }
      } catch {
        // A pane process may exit while the request is being checked.
      }
    }
  } catch {
    // An unprovable session cannot read or reply to a dispatch.
  }
  return false
}
