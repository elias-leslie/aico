import { once } from 'node:events'
import { StringDecoder } from 'node:string_decoder'

type Tty = Pick<NodeJS.Process, 'stdin' | 'stdout' | 'stderr'>
type InteractiveTerminal = {
  output: AsyncIterable<Buffer>
  send(text: string): Promise<void>
  close(): void
  resize(): Promise<void>
}

export async function interactiveShell(
  terminal: InteractiveTerminal,
  { stdin, stdout, stderr }: Tty = process,
): Promise<number> {
  const wasRaw = stdin.isRaw
  const decoder = new StringDecoder('utf8')
  let done = false
  let status = 0
  const detach = (code = 0) => {
    if (done) return
    done = true
    status = code
    stdin.pause()
    terminal.close()
  }
  const failed = () => detach(1)
  const end = () => detach()
  const interrupted = () => detach(130)
  const terminated = () => detach(143)
  const hangup = () => detach(129)
  const resize = () => void terminal.resize().catch(failed)
  const input = async (bytes: Buffer) => {
    stdin.pause()
    const text = decoder.write(bytes)
    const detachAt = text.indexOf('\x1d')
    try {
      if (text && detachAt !== 0) await terminal.send(detachAt < 0 ? text : text.slice(0, detachAt))
      if (detachAt >= 0) end()
      else if (!done) stdin.resume()
    } catch {
      failed()
    }
  }
  try {
    stderr.write('Press Ctrl+] to detach and keep the shell running. Type exit to end it.\n')
    process.once('SIGINT', interrupted).once('SIGTERM', terminated).once('SIGHUP', hangup)
    stdout.on('resize', resize)
    stdin.setRawMode(true)
    stdin.on('data', input).once('end', end).once('error', failed).resume()
    for await (const bytes of terminal.output) {
      if (!stdout.write(bytes)) await once(stdout, 'drain')
    }
    return status
  } finally {
    end()
    stdin.off('data', input).off('end', end).off('error', failed)
    stdout.off('resize', resize)
    process.off('SIGINT', interrupted).off('SIGTERM', terminated).off('SIGHUP', hangup)
    stdin.setRawMode(wasRaw)
  }
}
