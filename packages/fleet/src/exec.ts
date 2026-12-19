// A local CLI carries stdin/stdout/stderr and exit status through an exec channel.
import { spawn } from 'node:child_process'
import { createConnection } from 'node:net'
import { homedir } from 'node:os'
import { join } from 'node:path'
import type { Duplex, Readable, Writable } from 'node:stream'

export function execArgv(socket: string, argv: string[], env = process.env): string[] {
  return [
    env.TETHER_BIN || join(env.HOME || homedir(), '.local/lib/tether/bin/tether'),
    'fleet',
    'exec',
    socket,
    '--',
    ...argv,
  ]
}

function packet(fd: number, data: Buffer): Buffer {
  const header = Buffer.alloc(5)
  header[0] = fd
  header.writeUInt32BE(data.length, 1)
  return Buffer.concat([header, data])
}

/** Commands run as this machine's Aico user, with the same authority as its pinned peers. */
export function serveExec(channel: Duplex, argv: string[]): void {
  const [command, ...args] = argv
  if (!command) {
    channel.destroy(new Error('Empty command'))
    return
  }
  const child = spawn(command, args, { stdio: ['pipe', 'pipe', 'pipe'] })
  channel.pipe(child.stdin)
  // A command that stopped reading can't leave its input unread: every channel shares the one link,
  // and a channel nobody reads pauses all of them.
  const discardInput = () => {
    channel.unpipe(child.stdin)
    channel.resume()
  }
  child.stdin.on('error', discardInput)
  child.stdin.once('close', discardInput)
  let outputPaused = false
  const resumeOutput = () => {
    outputPaused = false
    child.stdout.resume()
    if (!outputPaused) child.stderr.resume()
  }
  const send = (fd: number, data: Buffer) => {
    if (channel.destroyed || channel.writableEnded) return
    if (!channel.write(packet(fd, data)) && !outputPaused) {
      outputPaused = true
      child.stdout.pause()
      child.stderr.pause()
      channel.once('drain', resumeOutput)
    }
  }
  child.stdout.on('data', (data: Buffer) => send(1, data))
  child.stderr.on('data', (data: Buffer) => send(2, data))
  child.once('error', (error) => send(2, Buffer.from(error.message)))
  child.once('close', (code) => {
    channel.off('drain', resumeOutput)
    outputPaused = false
    const exitCode = code === null ? 1 : code < 0 ? 127 : code
    if (!channel.destroyed && !channel.writableEnded)
      channel.end(packet(3, Buffer.from(String(exitCode))))
  })
  // A broken view does not kill work. stdin closes; the command owns its lifetime.
  channel.once('close', () => {
    child.stdin.end()
    // A closed channel will never drain. Discard remaining output so the child can finish.
    channel.off('drain', resumeOutput)
    outputPaused = false
    child.stdout.resume()
    child.stderr.resume()
  })
}

export async function runExec(
  socketPath: string,
  argv: string[],
  { stdin, stdout, stderr }: { stdin: Readable; stdout: Writable; stderr: Writable } = process,
): Promise<number> {
  return new Promise((resolve) => {
    const socket = createConnection(socketPath)
    let buffer: Buffer = Buffer.alloc(0)
    let code = 255
    let failed = false
    let closed = false
    let finishing = false
    let pending = 0
    const fail = () => {
      failed = true
      socket.destroy()
    }
    const finish = () => {
      if (finishing || !closed || pending) return
      finishing = true
      const done = () => {
        for (const stream of [stdin, stdout, stderr]) stream.off('error', fail)
        resolve(failed ? 1 : code)
      }
      // Node emits a stream write error (e.g. EPIPE) after its callback, and socket close can
      // arrive before that deferred error event. Keep error listeners attached until next turn.
      if (failed) setImmediate(done)
      else done()
    }
    for (const stream of [stdin, stdout, stderr]) stream.on('error', fail)
    const written = (error?: Error | null) => {
      pending--
      if (error) fail()
      if (!pending) {
        if (closed) finish()
        else if (!failed) socket.resume()
      }
    }
    socket.once('connect', () => {
      if (failed) return
      socket.write(`${JSON.stringify(argv)}\n`)
      stdin.pipe(socket)
    })
    socket.on('data', (chunk: Buffer) => {
      if (failed) return
      buffer = Buffer.concat([buffer, chunk])
      while (!failed && buffer.length >= 5) {
        const size = buffer.readUInt32BE(1)
        if (size > 1024 * 1024) {
          socket.destroy(new Error('Invalid fleet exec packet'))
          return
        }
        if (buffer.length < size + 5) break
        const fd = buffer[0]
        const data = buffer.subarray(5, size + 5)
        buffer = buffer.subarray(size + 5)
        if (fd === 1 || fd === 2) {
          // Finish parsing this chunk, but pull no more until both sinks catch up.
          pending++
          if (!(fd === 1 ? stdout : stderr).write(data, written)) socket.pause()
        } else if (fd === 3) code = Number(data.toString())
      }
    })
    socket.on('error', (error) => console.error(`Fleet command: ${error.message}`))
    socket.once('close', () => {
      stdin.unpipe(socket)
      stdin.pause()
      closed = true
      finish()
    })
  })
}

/**
 * Output kept from a command (the tail). stdout carries answers callers parse whole (a JSON list of
 * paired phones is about 1 KB each, an update result a build log); stderr only a reason line.
 */
const STDOUT_KEPT = 4 * 1024 * 1024

/** Buffered input is written to the encrypted channel, never command arguments.
 * A caller may abort its read; this closes its channel, not the remote command. */
export async function requestExec(
  socketPath: string,
  argv: string[],
  input: Buffer,
  signal?: AbortSignal,
): Promise<{ code: number; stdout: string; output: string; ended: boolean }> {
  return new Promise((resolve) => {
    const socket = createConnection({ path: socketPath, allowHalfOpen: true, signal })
    let pending: Buffer = Buffer.alloc(0)
    let code = 255
    let ended = false
    let stdout = ''
    let output = ''
    socket.once('connect', () =>
      socket.end(Buffer.concat([Buffer.from(`${JSON.stringify(argv)}\n`), input])),
    )
    socket.on('data', (chunk) => {
      pending = Buffer.concat([pending, chunk])
      while (pending.length >= 5) {
        const size = pending.readUInt32BE(1)
        if (size > 1024 * 1024) {
          socket.destroy()
          return
        }
        if (pending.length < size + 5) break
        const fd = pending[0]
        const data = pending.subarray(5, size + 5).toString()
        if (fd === 1) stdout = (stdout + data).slice(-STDOUT_KEPT)
        else if (fd === 2) output = (output + data).slice(-4096)
        else if (fd === 3) {
          const parsed = Number(data)
          if (Number.isInteger(parsed)) {
            code = parsed
            ended = true
          }
        }
        pending = pending.subarray(size + 5)
      }
    })
    socket.on('error', () => {})
    socket.once('end', () => socket.destroy())
    socket.once('close', () => resolve({ code, stdout, output, ended }))
  })
}
