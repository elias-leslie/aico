import { describe, expect, it, vi } from 'vitest'
import {
  buildScreenRepaint,
  buildSeed,
  ControlProtocol,
  controlArgv,
  decodeOutputValue,
  inputCommands,
  leavesAlternateScreen,
  parseSeedFlags,
  SEED_FLAGS,
  type SeedFlags,
  seedHistoryLines,
  socketArgsOf,
  tmuxCommandArgv,
} from './protocol'
import { FLEET_BIN } from './remote'

const ESC = '\x1b'

function flags(overrides: Partial<SeedFlags> = {}): SeedFlags {
  return {
    paneId: '%3',
    pane_height: 24,
    pane_width: 80,
    alternate_on: 0,
    alternate_saved_x: 0,
    alternate_saved_y: 0,
    cursor_x: 4,
    cursor_y: 1,
    cursor_flag: 1,
    insert_flag: 0,
    keypad_cursor_flag: 0,
    keypad_flag: 0,
    wrap_flag: 1,
    origin_flag: 0,
    mouse_standard_flag: 0,
    mouse_button_flag: 0,
    mouse_any_flag: 0,
    mouse_sgr_flag: 0,
    scroll_region_upper: 0,
    scroll_region_lower: 23,
    history_size: 0,
    client_pid: 4242,
    ...overrides,
  }
}

describe('decodeOutputValue', () => {
  it('turns octal escapes back into bytes and keeps everything else', () => {
    expect([...decodeOutputValue('a\\015\\012\\134b')]).toEqual([0x61, 0x0d, 0x0a, 0x5c, 0x62])
  })

  it('keeps a backslash that does not start an escape', () => {
    expect(decodeOutputValue('x\\9y\\').toString('latin1')).toBe('x\\9y\\')
  })

  it('passes raw UTF-8 bytes through unchanged', () => {
    const raw = Buffer.from('❯ é', 'utf8').toString('latin1')
    expect(decodeOutputValue(raw).toString('utf8')).toBe('❯ é')
  })
})

describe('parseSeedFlags', () => {
  it('reads the pane id and every flag in order', () => {
    const values = SEED_FLAGS.map((_, i) => (i === 0 ? '%7' : String(i)))
    const parsed = parseSeedFlags(values.join(' '))
    expect(parsed?.paneId).toBe('%7')
    expect(parsed?.pane_height).toBe(1)
    expect(parsed?.alternate_on).toBe(2)
    expect(parsed?.scroll_region_lower).toBe(SEED_FLAGS.length - 3)
    expect(parsed?.history_size).toBe(SEED_FLAGS.length - 2)
    expect(parsed?.client_pid).toBe(SEED_FLAGS.length - 1)
  })

  it('rejects a malformed or short line', () => {
    expect(parseSeedFlags('')).toBeNull()
    expect(parseSeedFlags('%1 0 0')).toBeNull()
    expect(parseSeedFlags(['x', ...SEED_FLAGS.slice(1).map(() => '0')].join(' '))).toBeNull()
    expect(parseSeedFlags(['%1', ...SEED_FLAGS.slice(1).map(() => '1.5')].join(' '))).toBeNull()
  })
})

describe('buildSeed', () => {
  it('resets, writes history and screen, then places the cursor', () => {
    const seed = buildSeed(flags(), ['one', 'two'], [])
    expect(seed.startsWith(`${ESC}c`)).toBe(true)
    expect(seed).toContain(`one${ESC}[0m\r\ntwo${ESC}[0m`)
    expect(seed).toContain(`${ESC}[1;24r`)
    expect(seed.endsWith(`${ESC}[2;5H`)).toBe(true)
  })

  it('puts the saved normal screen under an alternate one, without the hidden history', () => {
    const screen = ['h1', 'h2', 'alt1', 'alt2']
    const f = flags({
      pane_height: 2,
      alternate_on: 1,
      alternate_saved_x: 2,
      alternate_saved_y: 1,
      history_size: 2,
    })
    const seed = buildSeed(f, screen, ['n1', 'n2'])
    const normalAt = seed.indexOf(`${ESC}cn1${ESC}[0m\r\nn2`)
    const switchAt = seed.indexOf(`${ESC}[2;3H${ESC}[?1049h${ESC}[H`)
    const altAt = seed.indexOf(`alt1${ESC}[0m\r\nalt2`)
    expect(normalAt).toBe(0)
    expect(switchAt).toBeGreaterThan(normalAt)
    expect(altAt).toBeGreaterThan(switchAt)
    expect(seed).not.toContain('h1')
    expect(seedHistoryLines(f, screen)).toBe(0)
  })

  it("splits the alternate screen from history by the pane's own height", () => {
    // An unsized client knows no rows of its own: the pane's height decides.
    const seed = buildSeed(flags({ pane_height: 1, alternate_on: 1 }), ['h1', 'alt'], ['n1', 'n2'])
    expect(seed).toContain(`${ESC}cn2${ESC}[0m`)
    expect(seed).not.toContain('n1')
    expect(seed).not.toContain('h1')
    expect(seed).toContain(`${ESC}[?1049h${ESC}[Halt${ESC}[0m`)
  })

  it('counts the history lines a normal-screen seed carries', () => {
    expect(seedHistoryLines(flags({ pane_height: 2 }), ['a', 'b', 'c', 'd', 'e'])).toBe(3)
    expect(seedHistoryLines(flags({ pane_height: 2 }), ['a', 'b'])).toBe(0)
  })

  it('restores the modes tmux reports', () => {
    const seed = buildSeed(
      flags({
        cursor_flag: 0,
        wrap_flag: 0,
        insert_flag: 1,
        keypad_cursor_flag: 1,
        keypad_flag: 1,
        origin_flag: 1,
        mouse_button_flag: 1,
        mouse_any_flag: 1,
        mouse_sgr_flag: 1,
      }),
      ['x'],
      [],
    )
    for (const mode of ['[?25l', '[?7l', '[4h', '[?1h', '=', '[?6h', '[?1002h', '[?1006h'])
      expect(seed).toContain(`${ESC}${mode}`)
    expect(seed).not.toContain(`${ESC}[?1003h`)
  })

  it('asks for any-event tracking when that is the only mouse mode', () => {
    expect(buildSeed(flags({ mouse_any_flag: 1 }), ['x'], [])).toContain(`${ESC}[?1003h`)
  })
})

describe('buildScreenRepaint', () => {
  it('rewrites each visible row in place without a reset, keeping history', () => {
    const paint = buildScreenRepaint(flags({ pane_height: 2 }), ['top', 'bottom'])
    expect(paint).not.toContain(`${ESC}c`)
    expect(paint).toContain(`${ESC}[1;1H${ESC}[2Ktop${ESC}[0m${ESC}[2;1H${ESC}[2Kbottom`)
    // Rows below the pane are cleared, the cursor goes back where tmux has it.
    expect(paint).toContain(`bottom${ESC}[0m${ESC}[J`)
    expect(paint).toContain(`${ESC}[2;5H`)
  })

  it('sets every mode explicitly, since nothing reset them', () => {
    const off = buildScreenRepaint(flags(), ['x'])
    for (const mode of ['[?25h', '[?7h', '[4l', '[?1l', '>', '[?1000l', '[?1006l'])
      expect(off).toContain(`${ESC}${mode}`)
    const on = buildScreenRepaint(
      flags({
        cursor_flag: 0,
        wrap_flag: 0,
        keypad_flag: 1,
        mouse_standard_flag: 1,
        mouse_sgr_flag: 1,
      }),
      ['x'],
    )
    for (const mode of ['[?25l', '[?7l', '=', '[?1000h', '[?1006h'])
      expect(on).toContain(`${ESC}${mode}`)
    // Mouse modes are cleared before the ones in use are set again.
    expect(on.indexOf(`${ESC}[?1000h`)).toBeGreaterThan(on.indexOf(`${ESC}[?1000l`))
  })
})

describe('leavesAlternateScreen', () => {
  it('matches the ways a program leaves the alternate screen', () => {
    for (const mode of ['1049', '1047', '47'])
      expect(leavesAlternateScreen(`x${ESC}[?${mode}l`)).toBe(true)
    expect(leavesAlternateScreen(`${ESC}[?1049h`)).toBe(false)
    expect(leavesAlternateScreen(`${ESC}[?1000l`)).toBe(false)
  })
})

describe('controlArgv', () => {
  it('turns the attach argv into a control client with backlog pausing', () => {
    expect(controlArgv(['/usr/bin/tmux', '-S', '/s.sock', 'attach-session', '-t', 'main'])).toEqual(
      [
        '/usr/bin/tmux',
        '-C',
        '-S',
        '/s.sock',
        'attach-session',
        '-t',
        'main',
        '-f',
        'pause-after=5',
      ],
    )
  })

  it('refuses an argv that does not attach', () => {
    expect(() => controlArgv(['tmux', 'new-session'])).toThrow()
  })

  it('puts -C after the remote tmux, never after ssh (its compression flag)', () => {
    const argv = controlArgv(remoteArgv)
    expect(argv.slice(0, 8)).toEqual(remoteArgv.slice(0, 8))
    expect(argv.slice(8, 10)).toEqual(['-C', '-u'])
    expect(argv.indexOf('-C')).toBe(8)
    expect(argv.slice(-2)).toEqual(['-f', 'pause-after=5'])
    expect(() => controlArgv([...remoteArgv.slice(0, 5), 'tmux', 'attach'])).toThrow()
  })
})

const remoteArgv = [
  FLEET_BIN,
  'fleet',
  'exec',
  '/run/user/1000/aico/fleet/w/exec.sock',
  '--',
  'env',
  'LANG=C.UTF-8',
  '/usr/bin/tmux',
  '-u',
  '-S',
  '/home/k/s.sock',
  'attach-session',
  '-t',
  '$3',
]

describe('socketArgsOf', () => {
  it('keeps only the socket arguments', () => {
    expect(socketArgsOf(['tmux', '-S', '/s', 'attach-session', '-t', 'x'])).toEqual(['-S', '/s'])
    expect(socketArgsOf(['tmux', '-L', 'n', 'attach'])).toEqual(['-L', 'n'])
  })

  it("reads the remote tmux's, not ssh's -S", () => {
    expect(socketArgsOf(remoteArgv)).toEqual(['-S', '/home/k/s.sock'])
  })
})

describe('tmuxCommandArgv', () => {
  it('runs a one-shot command on the same server, locally or over the same ssh', () => {
    expect(
      tmuxCommandArgv(
        ['/usr/bin/tmux', '-S', '/s', 'attach-session', '-t', 'x'],
        ['load-buffer', '-'],
      ),
    ).toEqual(['/usr/bin/tmux', '-S', '/s', 'load-buffer', '-'])
    expect(tmuxCommandArgv(remoteArgv, ['load-buffer', '-b', "a'b", '-'])).toEqual([
      ...remoteArgv.slice(0, 8),
      '-u',
      '-S',
      '/home/k/s.sock',
      'load-buffer',
      '-b',
      "a'b",
      '-',
    ])
  })
})

describe('inputCommands', () => {
  it('types bytes as hex keys into the pane, in bounded chunks', () => {
    expect(inputCommands('%2', Buffer.from('a\x1b'))).toEqual(['send-keys -t %2 -H 61 1b'])
    const long = inputCommands('%2', Buffer.alloc(1100, 0x61))
    expect(long).toHaveLength(3)
    expect(long[2].split(' ').length).toBe(4 + 76)
  })
})

describe('ControlProtocol', () => {
  function protocol() {
    const output = vi.fn()
    const pause = vi.fn()
    const exit = vi.fn()
    return { p: new ControlProtocol({ output, pause, exit }), output, pause, exit }
  }

  it('skips the block tmux opens the session with and matches replies in order', () => {
    const { p } = protocol()
    const replies: string[][] = []
    p.expect(2, (blocks) => replies.push(...blocks.map((b) => b.lines)))
    p.feed(Buffer.from('%begin 1 1 0\n%end 1 1 0\n'))
    p.feed(Buffer.from('%begin 1 2 1\nfirst\n%end 1 2 1\n%begin 1 3 1\nsec'))
    expect(replies).toEqual([])
    p.feed(Buffer.from('ond\n%end 1 3 1\n'))
    expect(replies).toEqual([['first'], ['second']])
  })

  it('decodes reply text as UTF-8', () => {
    const { p } = protocol()
    let line = ''
    p.expect(1, ([block]) => {
      line = block.lines[0]
    })
    p.feed(
      Buffer.concat([
        Buffer.from('%begin 1 2 1\n'),
        Buffer.from('❯ • é\n'),
        Buffer.from('%end 1 2 1\n'),
      ]),
    )
    expect(line).toBe('❯ • é')
  })

  it('reports pane output, extended output, pauses and exit', () => {
    const { p, output, pause, exit } = protocol()
    p.feed(Buffer.from('%output %1 hi\\015\\012\n%extended-output %1 12 : yo\n%pause %1\n%exit\n'))
    expect(output.mock.calls.map(([pane, bytes]) => [pane, bytes.toString()])).toEqual([
      ['%1', 'hi\r\n'],
      ['%1', 'yo'],
    ])
    expect(pause).toHaveBeenCalledWith('%1')
    expect(exit).toHaveBeenCalled()
  })

  it('ignores a pause notice inside the reply of a command that can cause one', () => {
    const { p } = protocol()
    let lines: string[] = []
    p.expect(
      2,
      ([resume, capture]) => {
        lines = [...resume.lines, ...capture.lines]
      },
      [0],
    )
    p.feed(Buffer.from('%begin 1 2 1\n%continue %0\n%end 1 2 1\n'))
    p.feed(Buffer.from('%begin 1 3 1\nscreen\n%end 1 3 1\n'))
    expect(lines).toEqual(['screen'])
  })

  it('keeps pause-like and %end-like pane text inside a capture', () => {
    // A capture is pane content: a line that reads like a notice or like
    // another reply's %end is text, and only this block's own %end closes it.
    const { p } = protocol()
    const replies: string[][] = []
    p.expect(2, (blocks) => replies.push(...blocks.map((b) => b.lines)))
    p.feed(
      Buffer.from(
        '%begin 1700 5 1\n%continue %0\n%end 1700 4 1\n%error 1 1 1\n%end x\n%end 1700 5 1\n' +
          '%begin 1700 6 1\nlast\n%end 1700 6 1\n',
      ),
    )
    expect(replies).toEqual([['%continue %0', '%end 1700 4 1', '%error 1 1 1', '%end x'], ['last']])
  })

  it('reports an error reply as an error block', () => {
    const { p } = protocol()
    let error = false
    p.expect(1, ([block]) => {
      error = block.error
    })
    p.feed(Buffer.from('%begin 9 2 1\nno such pane\n%error 9 2 1\n'))
    expect(error).toBe(true)
  })

  it('lets a reply handler act before the output that follows its %end', () => {
    const order: string[] = []
    const p = new ControlProtocol({
      output: (_pane, bytes) => order.push(`out:${bytes.toString()}`),
      pause: () => {},
      exit: () => {},
    })
    p.expect(1, () => order.push('reply'))
    p.feed(Buffer.from('%output %1 before\n%begin 1 2 1\n%end 1 2 1\n%output %1 after\n'))
    expect(order).toEqual(['out:before', 'reply', 'out:after'])
  })
})
