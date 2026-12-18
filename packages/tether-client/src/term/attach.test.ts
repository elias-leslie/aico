import { describe, expect, it } from 'vitest'
import { TetherUnavailable } from '../client/index'
import { attachEnvironment, attachFromTether, ownAttachTarget, trustedSocket } from './attach'
import { FLEET_BIN } from './remote'

const hex = 'ab'.repeat(16)
const env = { HOME: '/home/me' }
const ownSocket = `/home/me/.local/state/tether/default/tmux/${hex}/server.sock`

describe('trusted sockets', () => {
  it("accepts the caller's own instances", () => {
    expect(trustedSocket(ownSocket, env)).toBe(true)
    expect(trustedSocket(ownSocket.replace('/default/', '/p3test/'), env)).toBe(true)
    expect(trustedSocket(ownSocket, { XDG_STATE_HOME: '/s' })).toBe(false)
    expect(
      trustedSocket(`/s/tether/default/tmux/${hex}/server.sock`, { XDG_STATE_HOME: '/s' }),
    ).toBe(true)
  })

  it.each([
    // The retired agent-user Tether's runtime tree is no longer trusted.
    `/run/user/1000/tether/default/tmux/${hex}/server.sock`,
    `/home/me/.local/state/tether/default/tmux/${'ab'.repeat(15)}/server.sock`,
    `/home/me/.local/state/tether/default/tmux/${hex}/../server.sock`,
    `/home/me/.local/state/tether/Default/tmux/${hex}/server.sock`,
    `/home/other/.local/state/tether/default/tmux/${hex}/server.sock`,
    '/tmp/x.sock',
    undefined,
  ])('refuses %s', (path) => {
    expect(trustedSocket(path, env)).toBe(false)
  })
})

describe('attach answer', () => {
  const answer = (argv: string[], tetherEnv: Record<string, string> = {}) => ({
    argv,
    env: tetherEnv,
  })
  const good = ['/usr/bin/tmux', '-S', ownSocket, 'attach-session', '-t', '$12']

  it('rebuilds the argv and allows only three environment keys', () => {
    const built = attachFromTether(
      answer(['/bin/sh', ...good.slice(1)], {
        TERM: 'tmux-256color',
        COLORTERM: 'truecolor',
        LD_PRELOAD: '/x.so',
        CLICOLOR: '1; id',
      }),
      env,
    )
    expect(built.argv).toEqual(good)
    expect(built.env).toEqual({ TERM: 'tmux-256color', LANG: 'C.UTF-8', COLORTERM: 'truecolor' })
  })

  it.each(['', '$1; rm -rf /', 'a b', '-d', 'x'.repeat(65), '$(id)', 'a\nb'])(
    'refuses target %j',
    (target) => {
      expect(() => attachFromTether(answer([...good.slice(0, 5), target]), env)).toThrow()
    },
  )
})

describe('attach target', () => {
  const answer = {
    generation: 'a'.repeat(64),
    argv: ['/usr/bin/tmux', '-S', ownSocket, 'attach-session', '-t', '$3'],
    env: { TERM: 'xterm-256color', COLORTERM: 'truecolor', CLICOLOR: '1' },
  }

  it("builds the argv and a fixed-key environment itself from Tether's answer", () => {
    const target = ownAttachTarget(
      {
        ...answer,
        argv: ['/bin/sh', ...answer.argv.slice(1)],
        env: { ...answer.env, LD_PRELOAD: '/x.so', PATH: '/x', CLICOLOR: '1; id' },
      },
      env,
    )
    expect(target).toEqual({
      generation: answer.generation,
      argv: ['/usr/bin/tmux', '-S', ownSocket, 'attach-session', '-t', '$3'],
      env: { TERM: 'xterm-256color', LANG: 'C.UTF-8', COLORTERM: 'truecolor' },
      host: null,
    })
    expect(attachEnvironment(target)).toEqual(target.env)
  })

  it('refuses answers that name another socket, a hostile target or extra words', () => {
    const bad = (argv: string[]) =>
      expect(() => ownAttachTarget({ ...answer, argv }, env)).toThrow(TetherUnavailable)
    bad(['tmux', 'attach'])
    bad(['/usr/bin/tmux', '-S', '/tmp/evil.sock', 'attach-session', '-t', '$3'])
    bad(['/usr/bin/tmux', '-S', ownSocket, 'attach-session', '-t', '$3; id'])
    bad(['/usr/bin/tmux', '-S', ownSocket, 'attach-session', '-t', '-d'])
    bad([...answer.argv, '-d'])
    bad([
      '/usr/bin/tmux',
      '-S',
      `/run/user/1000/tether/default/tmux/${hex}/server.sock`,
      'attach',
      '-t',
      '$3',
    ])
  })
})

describe('remote attach target', () => {
  const runtime = { ...env, XDG_RUNTIME_DIR: '/run/user/1000' }
  const control = '/run/user/1000/aico/fleet/agent-work/exec.sock'
  const remoteSocket = `/home/kasadis/.local/state/tether/default/tmux/${hex}/server.sock`
  const answer = {
    generation: 'a'.repeat(64),
    argv: ['/usr/bin/tmux', '-S', remoteSocket, 'attach-session', '-t', '$3'],
    env: { TERM: 'xterm-256color' },
    host: 'agent-work',
    fleet: { alias: 'agent-work', control },
  }

  it('runs tmux on the host over the link, every remote word quoted', () => {
    const target = ownAttachTarget(answer, runtime, 'agent-work')
    expect(target.host).toBe('agent-work')
    expect(target.argv).toEqual([
      FLEET_BIN,
      'fleet',
      'exec',
      control,
      '--',
      'env',
      'LANG=C.UTF-8',
      '/usr/bin/tmux',
      '-u',
      '-S',
      remoteSocket,
      'attach-session',
      '-t',
      '$3',
    ])
  })

  it('accepts a Lima guest home with a dotted account and still rejects traversal', () => {
    const guest = (name: string) => ({
      ...answer,
      argv: answer.argv.map((word) => word.replace('/kasadis/', `/${name}/`)),
    })
    expect(ownAttachTarget(guest('person.guest'), runtime).argv).toContain(
      remoteSocket.replace('kasadis', 'person.guest'),
    )
    expect(() => ownAttachTarget(guest('person/../root'), runtime)).toThrow(TetherUnavailable)
    expect(() => ownAttachTarget(guest('..'), runtime)).toThrow(TetherUnavailable)
  })

  it("takes the host's state dir when the hub names one", () => {
    const socket = `/srv/state/tether/default/tmux/${hex}/server.sock`
    const target = ownAttachTarget(
      {
        ...answer,
        argv: ['/usr/bin/tmux', '-S', socket, 'attach', '-t', '$3'],
        fleet: { ...answer.fleet, stateDir: '/srv/state' },
      },
      runtime,
    )
    expect(target.argv).toContain(socket)
    expect(() => ownAttachTarget(answer, { ...runtime }, null)).toThrow(TetherUnavailable)
  })

  it('refuses a host, alias, link or socket it cannot trust', () => {
    const bad = (change: Record<string, unknown>, expected?: string | null) =>
      expect(() => ownAttachTarget({ ...answer, ...change }, runtime, expected)).toThrow(
        TetherUnavailable,
      )
    bad({}, null) // the catalog says this session is local
    bad({}, 'other-host')
    bad({ host: 'a b' })
    bad({ host: '../x' })
    bad({ fleet: undefined })
    bad({ fleet: { ...answer.fleet, alias: '-oProxyCommand=id' } })
    bad({ fleet: { ...answer.fleet, alias: '10.20.0.114' } })
    bad({ fleet: { ...answer.fleet, control: '/tmp/exec.sock' } })
    bad({ fleet: { ...answer.fleet, control: '/run/user/1000/aico/fleet/other/exec.sock' } })
    bad({ fleet: { ...answer.fleet, stateDir: '/srv/../etc' } })
    bad({ argv: ['/usr/bin/tmux', '-S', '/tmp/evil.sock', 'attach-session', '-t', '$3'] })
    bad({
      argv: [
        '/usr/bin/tmux',
        '-S',
        `/etc/tether/default/tmux/${hex}/server.sock`,
        'attach',
        '-t',
        '$3',
      ],
    })
    bad({ argv: ['/usr/bin/tmux', '-S', remoteSocket, 'attach-session', '-t', "$3'; id; '"] })
  })
})
