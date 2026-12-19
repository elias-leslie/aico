import { existsSync, mkdtempSync, rmSync } from 'node:fs'
import { createServer, type Socket } from 'node:net'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { Duplex, Readable, Writable } from 'node:stream'
import { expect, it, vi } from 'vitest'
import { requestExec, runExec, serveExec } from './exec'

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

function decodePackets(raw: Buffer): Map<number, Buffer> {
  const out = new Map<number, Buffer[]>()
  for (let at = 0; at < raw.length; ) {
    const fd = raw[at] as number
    const size = raw.readUInt32BE(at + 1)
    const list = out.get(fd) ?? []
    list.push(raw.subarray(at + 5, at + 5 + size))
    out.set(fd, list)
    at += 5 + size
  }
  return new Map([...out.entries()].map(([fd, chunks]) => [fd, Buffer.concat(chunks)]))
}

it('serveExec keeps at most one drain listener under concurrent stdout+stderr backpressure and cleans up on exit', async () => {
  const chunks: Buffer[] = []
  let maxDrainListeners = 0
  const pendingCallbacks: (() => void)[] = []
  const channel = new Duplex({
    highWaterMark: 16,
    read() {},
    write(chunk: Buffer, _encoding, callback) {
      chunks.push(Buffer.from(chunk))
      maxDrainListeners = Math.max(maxDrainListeners, channel.listenerCount('drain'))
      pendingCallbacks.push(callback)
      setTimeout(() => {
        const next = pendingCallbacks.shift()
        next?.()
      }, 2)
    },
  })
  const origWrite = channel.write.bind(channel)
  channel.write = ((...args: Parameters<Duplex['write']>) => {
    const ok = origWrite(...args)
    maxDrainListeners = Math.max(maxDrainListeners, channel.listenerCount('drain'))
    return ok
  }) as Duplex['write']
  const finished = new Promise<void>((resolve) => channel.once('finish', resolve))
  serveExec(channel, [
    process.execPath,
    '-e',
    'for (let i = 0; i < 40; i++) { process.stdout.write("O".repeat(2048)); process.stderr.write("E".repeat(2048)); }',
  ])
  await finished
  maxDrainListeners = Math.max(maxDrainListeners, channel.listenerCount('drain'))
  expect(maxDrainListeners).toBeLessThanOrEqual(1)
  expect(channel.listenerCount('drain')).toBe(0)
  const decoded = decodePackets(Buffer.concat(chunks))
  expect(decoded.get(1)?.length).toBe(40 * 2048)
  expect(decoded.get(2)?.length).toBe(40 * 2048)
  expect(decoded.get(3)?.toString()).toBe('0')
})

it('serveExec removes drain listener when child exits while channel is still backpressured', async () => {
  const held: (() => void)[] = []
  const channel = new Duplex({
    highWaterMark: 1,
    read() {},
    write(_chunk: Buffer, _encoding, callback) {
      held.push(callback)
    },
  })
  serveExec(channel, [
    process.execPath,
    '-e',
    'process.stdout.write("hello"); process.stderr.write("err"); process.exit(4)',
  ])
  await vi.waitFor(() => expect(channel.writableEnded).toBe(true))
  expect(channel.listenerCount('drain')).toBe(0)
  while (held.length) held.shift()?.()
  channel.destroy()
})

it('serveExec resumes a paused child and clears drain listeners when the channel closes', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'exec-resume-'))
  const doneFile = join(dir, 'done')
  const channel = new Duplex({
    highWaterMark: 1,
    read() {},
    write(_chunk: Buffer, _encoding, _callback) {
      // Never drain: simulate a stalled/wedged consumer whose channel later closes.
    },
  })
  try {
    serveExec(channel, [
      process.execPath,
      '-e',
      `const fs = require('node:fs');
       let left = 32;
       function pump() {
         while (left > 0) {
           left--;
           if (!process.stdout.write('x'.repeat(16384))) {
             process.stdout.once('drain', pump);
             return;
           }
         }
         fs.writeFileSync(process.argv[1], 'done');
       }
       pump();`,
      doneFile,
    ])
    await vi.waitFor(() => expect(channel.listenerCount('drain')).toBe(1))
    expect(existsSync(doneFile)).toBe(false)
    const closed = new Promise<void>((resolve) => channel.once('close', resolve))
    channel.destroy()
    await closed
    expect(channel.listenerCount('drain')).toBe(0)
    await vi.waitFor(() => expect(existsSync(doneFile)).toBe(true), { timeout: 3000 })
  } finally {
    rmSync(dir, { recursive: true, force: true })
  }
})

it('serveExec normalizes negative spawn errno to exit code 127', async () => {
  const chunks: Buffer[] = []
  const channel = new Duplex({
    read() {},
    write(chunk: Buffer, _encoding, callback) {
      chunks.push(Buffer.from(chunk))
      callback()
    },
  })
  const finished = new Promise<void>((resolve) => channel.once('finish', resolve))
  serveExec(channel, ['/nonexistent-aico-fleet-exec-binary'])
  await finished
  const decoded = decodePackets(Buffer.concat(chunks))
  expect(decoded.get(2)?.toString()).toContain('ENOENT')
  expect(decoded.get(3)?.toString()).toBe('127')
})

it('runExec handles EPIPE when socket closes before deferred stdout error and stops writing further packets', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'exec-epipe-race-'))
  const socketPath = join(dir, 'exec.sock')
  const server = createServer((socket) => {
    socket.once('data', () => {
      socket.end(Buffer.concat([frame(1, 'first'), frame(1, 'second'), frame(3, '0')]))
    })
  })
  await new Promise<void>((resolve) => server.listen(socketPath, resolve))
  const epipe = Object.assign(new Error('broken pipe'), { code: 'EPIPE' })
  const writtenChunks: string[] = []
  let emitDeferredError = false
  let emittedError = false
  const stdin = new Readable({ read() {} })
  const origPause = stdin.pause.bind(stdin)
  stdin.pause = () => {
    const res = origPause()
    // socket.once('close') calls stdin.pause() right before finish(). Schedule stdout's EPIPE
    // error event for nextTick so it arrives strictly AFTER socket 'close'.
    if (emitDeferredError && !emittedError) {
      emittedError = true
      process.nextTick(() => stdout.emit('error', epipe))
    }
    return res
  }
  const stdout = new Writable({
    write(_chunk, _encoding, callback) {
      callback()
    },
  })
  stdout.write = ((chunk: Buffer, cb?: (error?: Error | null) => void) => {
    writtenChunks.push(chunk.toString())
    emitDeferredError = true
    cb?.(epipe)
    return false
  }) as Writable['write']
  const stderr = new Writable({
    write(_chunk, _encoding, callback) {
      callback()
    },
  })
  const io = { stdin, stdout, stderr }
  try {
    expect(await runExec(socketPath, ['x'], io)).toBe(1)
    expect(emittedError).toBe(true)
    expect(writtenChunks).toEqual(['first'])
    for (const stream of Object.values(io)) expect(stream.listenerCount('error')).toBe(0)
  } finally {
    server.close()
    rmSync(dir, { recursive: true, force: true })
  }
})
