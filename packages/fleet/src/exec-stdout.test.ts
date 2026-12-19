import { mkdtempSync, rmSync } from 'node:fs'
import { createServer, type Socket } from 'node:net'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { Readable, Writable } from 'node:stream'
import { expect, it } from 'vitest'
import { requestExec, runExec } from './exec'

const frame = (fd: number, text: string) => {
  const data = Buffer.from(text)
  const head = Buffer.alloc(5)
  head[0] = fd
  head.writeUInt32BE(data.length, 1)
  return Buffer.concat([head, data])
}

it('keeps a whole JSON list a command prints, not only its last 4096 characters', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'exec-stdout-'))
  const socketPath = join(dir, 'exec.sock')
  // Ten phones at about 961 bytes each, sent in several frames like a real channel.
  const phones = Array.from({ length: 10 }, (_, i) => ({ id: `phone-${i}`, pad: 'x'.repeat(940) }))
  const json = `${JSON.stringify(phones)}\n`
  const server = createServer((socket) => {
    socket.on('data', () => {})
    socket.once('end', () => {
      for (let at = 0; at < json.length; at += 3000)
        socket.write(frame(1, json.slice(at, at + 3000)))
      socket.write(frame(3, '0'))
      socket.end()
    })
  })
  await new Promise<void>((resolve) => server.listen(socketPath, resolve))
  try {
    const result = await requestExec(socketPath, ['x'], Buffer.alloc(0))
    expect(json.length).toBeGreaterThan(9000)
    expect(result).toMatchObject({ code: 0, ended: true })
    expect(JSON.parse(result.stdout.trim())).toEqual(phones)
  } finally {
    server.close()
    rmSync(dir, { recursive: true, force: true })
  }
})

it('lets a caller abort an accepted but silent read without waiting for the peer', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'exec-abort-'))
  const socketPath = join(dir, 'exec.sock')
  let peer: Socket | undefined
  const server = createServer({ allowHalfOpen: true }, (socket) => {
    peer = socket
    socket.on('data', () => {})
  })
  await new Promise<void>((resolve) => server.listen(socketPath, resolve))
  let watchdog: NodeJS.Timeout | undefined
  try {
    const result = await Promise.race([
      requestExec(socketPath, ['read-only-fixture'], Buffer.alloc(0), AbortSignal.timeout(50)),
      new Promise<null>((resolve) => {
        watchdog = setTimeout(() => resolve(null), 300)
      }),
    ])
    expect(peer).toBeDefined()
    expect(result).toMatchObject({ ended: false, code: 255 })
  } finally {
    clearTimeout(watchdog)
    peer?.destroy()
    server.close()
    rmSync(dir, { recursive: true, force: true })
  }
})

it.each([false, true])(
  'flushes both outputs before reporting status (broken pipe %s)',
  async (broken) => {
    const dir = mkdtempSync(join(tmpdir(), 'exec-pipe-'))
    const socketPath = join(dir, 'exec.sock')
    const server = createServer((socket) => {
      socket.once('data', () => {
        socket.end(Buffer.concat([frame(1, 'out'), frame(2, 'warning'), frame(3, '7')]))
      })
    })
    await new Promise<void>((resolve) => server.listen(socketPath, resolve))
    const received: string[] = []
    const output = (fail: boolean) =>
      new Writable({
        highWaterMark: 1,
        write(data, _encoding, done) {
          setImmediate(() => {
            received.push(data.toString())
            done(fail ? Object.assign(new Error('broken pipe'), { code: 'EPIPE' }) : null)
          })
        },
      })
    const io = { stdin: Readable.from([]), stdout: output(broken), stderr: output(false) }
    try {
      expect(await runExec(socketPath, ['x'], io)).toBe(broken ? 1 : 7)
      expect(received).toEqual(['out', 'warning'])
      for (const stream of Object.values(io)) expect(stream.listenerCount('error')).toBe(0)
    } finally {
      server.close()
      rmSync(dir, { recursive: true, force: true })
    }
  },
)
