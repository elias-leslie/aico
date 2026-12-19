import { spawnSync } from 'node:child_process'
import { chmodSync, existsSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join, resolve } from 'node:path'
import { afterEach, expect, it } from 'vitest'

const script = resolve(__dirname, '../../../scripts/standby-address.sh')
const dirs: string[] = []
afterEach(() => {
  for (const dir of dirs.splice(0)) rmSync(dir, { recursive: true, force: true })
})

interface MachineOptions {
  ready?: boolean | 'error'
  env?: Record<string, string>
}

function machine(
  workstationUp: boolean,
  connectorOn: boolean,
  healthy: boolean | number[] = true,
  options: MachineOptions = {},
) {
  const dir = mkdtempSync(join(tmpdir(), 'standby-address-'))
  dirs.push(dir)
  const tool = (name: string, body: string) => {
    writeFileSync(join(dir, name), `#!/bin/sh\n${body}\n`)
    chmodSync(join(dir, name), 0o755)
  }
  const ready = options.ready ?? true
  const healthCodes = Array.isArray(healthy) ? healthy : [healthy ? 0 : 22]
  const callsFile = join(dir, 'calls')
  const sleepsFile = join(dir, 'sleeps')
  const attemptFile = join(dir, 'health-attempt')
  const readyResponse =
    ready === 'error' ? 'exit 7' : `echo '{"readyConnections":${ready ? 4 : 0}}'`
  const healthCases = healthCodes
    .map((code, index) => `${index + 1}) exit ${code} ;;`)
    .concat(`*) exit ${healthCodes[healthCodes.length - 1] ?? 0} ;;`)
    .join('\n          ')

  tool('ssh', workstationUp ? 'for arg do command="$arg"; done; sh -c "$command"' : 'exit 255')
  tool('sleep', `echo "sleep $*" >> '${callsFile}'\necho "$*" >> '${sleepsFile}'`)
  tool(
    'curl',
    `case "$*" in
      *:20299/ready)
        echo ready >> '${callsFile}'
        ${readyResponse}
        ;;
      *:3002/health)
        echo health >> '${callsFile}'
        n=$(cat '${attemptFile}' 2>/dev/null || echo 0)
        n=$((n + 1))
        echo "$n" > '${attemptFile}'
        case "$*" in *-f*)
          case "$n" in
          ${healthCases}
          esac
        ;; esac
        ;;
      *:3002/) exit 0 ;;
      *) exit 1 ;;
    esac`,
  )
  tool('systemctl', `exit ${connectorOn ? 0 : 3}`)
  tool('sudo', `echo "$4" >> '${join(dir, 'changes')}'`)
  const readLines = (file: string) =>
    existsSync(file) ? readFileSync(file, 'utf8').trim().split('\n').filter(Boolean) : []
  const run = () =>
    spawnSync('bash', [script], {
      cwd: dir,
      encoding: 'utf8',
      env: { PATH: `${dir}:/usr/bin:/bin`, AICO_DATA_DIR: dir, HOME: dir, ...options.env },
    })
  const changes = () =>
    existsSync(join(dir, 'changes')) ? readFileSync(join(dir, 'changes'), 'utf8').trim() : ''
  const count = () =>
    existsSync(join(dir, 'standby-address.count'))
      ? readFileSync(join(dir, 'standby-address.count'), 'utf8').trim()
      : ''
  return {
    dir,
    run,
    changes,
    count,
    calls: () => readLines(callsFile),
    sleeps: () => readLines(sleepsFile),
  }
}

it('steps back only after the workstation answered twice in a row', () => {
  const m = machine(true, true)
  expect(m.run().status).toBe(0)
  expect(m.changes()).toBe('')
  m.run()
  expect(m.changes()).toBe('stop')
})

it('comes back at the first check the workstation misses', () => {
  const m = machine(false, false)
  expect(m.run().stdout).toContain('now on')
  expect(m.changes()).toBe('start')
})

it('touches nothing when already right, and exits clean with the workstation off', () => {
  const off = machine(false, true)
  expect(off.run().status).toBe(0)
  expect(off.changes()).toBe('')
  const on = machine(true, false)
  on.run()
  on.run()
  expect(on.changes()).toBe('')
})

it('uses the standby when the page answers but the session service is unhealthy', () => {
  const m = machine(true, false, false)
  expect(m.run().status).toBe(0)
  expect(m.changes()).toBe('start')
})

it('keeps the standby off and counts as healthy when a transient /health miss recovers on recheck', () => {
  const m = machine(true, false, [7, 0])
  const res = m.run()
  expect(res.status).toBe(0)
  expect(res.stdout).toContain('already off')
  expect(m.changes()).toBe('')
  expect(m.count()).toBe('1')
  expect(m.calls()).toEqual(['ready', 'health', 'sleep 2', 'health'])
  expect(m.sleeps()).toEqual(['2'])

  // Also preserves the consecutive-healthy streak when stepping back from standby.
  const steppingBack = machine(true, true, [22, 0])
  expect(steppingBack.run().status).toBe(0)
  expect(steppingBack.count()).toBe('1')
  expect(steppingBack.changes()).toBe('')
  expect(steppingBack.run().status).toBe(0)
  expect(steppingBack.count()).toBe('2')
  expect(steppingBack.changes()).toBe('stop')
  expect(steppingBack.calls()).toEqual(['ready', 'health', 'sleep 2', 'health', 'ready', 'health'])
})

it('still takes over on the same tick when /health fails both attempts', () => {
  const m = machine(true, false, [22, 22])
  const res = m.run()
  expect(res.status).toBe(0)
  expect(res.stdout).toContain('now on')
  expect(m.changes()).toBe('start')
  expect(m.count()).toBe('0')
  expect(m.calls()).toEqual(['ready', 'health', 'sleep 2', 'health'])
  expect(m.sleeps()).toEqual(['2'])
})

it('fails immediately without retrying /health when tunnel /ready fails or SSH is unreachable', () => {
  const tunnelNotReady = machine(true, false, true, { ready: false })
  expect(tunnelNotReady.run().status).toBe(0)
  expect(tunnelNotReady.changes()).toBe('start')
  expect(tunnelNotReady.calls()).toEqual(['ready'])
  expect(tunnelNotReady.sleeps()).toEqual([])

  const readyError = machine(true, false, true, { ready: 'error' })
  expect(readyError.run().status).toBe(0)
  expect(readyError.changes()).toBe('start')
  expect(readyError.calls()).toEqual(['ready'])
  expect(readyError.sleeps()).toEqual([])

  const sshDown = machine(false, false, true)
  expect(sshDown.run().status).toBe(0)
  expect(sshDown.changes()).toBe('start')
  expect(sshDown.calls()).toEqual([])
  expect(sshDown.sleeps()).toEqual([])
})

it('validates AICO_STANDBY_ADDRESS_RETRY_DELAY and falls back safely on invalid input', () => {
  const custom = machine(true, false, [22, 0], {
    env: { AICO_STANDBY_ADDRESS_RETRY_DELAY: '0.5' },
  })
  expect(custom.run().status).toBe(0)
  expect(custom.changes()).toBe('')
  expect(custom.sleeps()).toEqual(['0.5'])

  const injected = machine(true, false, [22, 0], {
    env: { AICO_STANDBY_ADDRESS_RETRY_DELAY: '1; touch pwned' },
  })
  expect(injected.run().status).toBe(0)
  expect(injected.changes()).toBe('')
  expect(injected.sleeps()).toEqual(['2'])
  expect(existsSync(join(injected.dir, 'pwned'))).toBe(false)
})
