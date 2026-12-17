import { PassThrough } from 'node:stream'
import { describe, expect, it, vi } from 'vitest'
import { interactiveShell } from './remote-terminal'

function shell(wasRaw = false) {
  const stdin = Object.assign(new PassThrough(), {
    isRaw: wasRaw,
    setRawMode: vi.fn().mockReturnThis(),
  })
  const stdout = new PassThrough()
  const stderr = new PassThrough()
  const output = new PassThrough()
  const terminal = {
    output,
    close: vi.fn(() => {
      output.end()
    }),
    send: vi.fn(async (_text: string) => {}),
    resize: vi.fn(async () => {}),
  }
  const listeners = () =>
    ['SIGINT', 'SIGHUP', 'SIGTERM'].map((signal) => process.listenerCount(signal))
  const baseline = listeners()
  const tty = { stdin, stdout, stderr } as unknown as Parameters<typeof interactiveShell>[1]
  const done = interactiveShell(terminal, tty)
  expect(stdin.setRawMode).toHaveBeenCalledWith(true)
  expect(stderr.read().toString()).toContain('Ctrl+]')
  const checkCleanup = () => {
    expect(terminal.close).toHaveBeenCalledTimes(1)
    expect(stdin.setRawMode).toHaveBeenLastCalledWith(wasRaw)
    expect(stdin.isPaused()).toBe(true)
    expect(stdin.listenerCount('data')).toBe(0)
    expect(stdin.listenerCount('end')).toBe(0)
    expect(stdin.listenerCount('error')).toBe(0)
    expect(stdout.listenerCount('resize')).toBe(0)
    expect(listeners()).toEqual(baseline)
  }
  return { stdin, stdout, terminal, done, checkCleanup }
}

describe('interactive Fleet terminal', () => {
  it('forwards resize and input, detaches on Ctrl+] and restores the original TTY', async () => {
    const { stdin, stdout, terminal, done, checkCleanup } = shell()
    stdout.emit('resize')
    expect(terminal.resize).toHaveBeenCalledTimes(1)
    terminal.output.write('ready\n')
    const input = Buffer.from('hello 🗻\x1dnever send this')
    stdin.write(input.subarray(0, 7))
    stdin.write(input.subarray(7))
    expect(await done).toBe(0)
    expect(stdout.read().toString()).toBe('ready\n')
    expect(terminal.send.mock.calls.flat().join('')).toBe('hello 🗻')
    checkCleanup()
  })

  it('preserves an existing raw setting when the remote shell exits', async () => {
    const { terminal, done, checkCleanup } = shell(true)
    terminal.output.end()
    expect(await done).toBe(0)
    checkCleanup()
  })

  it('closes cleanly on a failed resize', async () => {
    const { stdout, terminal, done, checkCleanup } = shell()
    terminal.resize.mockRejectedValueOnce(new Error('Connection closed'))
    stdout.emit('resize')
    expect(await done).toBe(1)
    checkCleanup()
  })

  it('does not replay a failed send', async () => {
    const { stdin, terminal, done, checkCleanup } = shell()
    terminal.send.mockRejectedValueOnce(new Error('Connection closed'))
    stdin.write('hello')
    expect(await done).toBe(1)
    expect(terminal.send).toHaveBeenCalledTimes(1)
    checkCleanup()
  })
})
