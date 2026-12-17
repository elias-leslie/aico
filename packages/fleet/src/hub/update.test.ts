import { execFileSync, spawn } from 'node:child_process'
import { generateKeyPairSync } from 'node:crypto'
import {
  copyFileSync,
  existsSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  rmSync,
  writeFileSync,
} from 'node:fs'
import { hostname, tmpdir } from 'node:os'
import { dirname, join } from 'node:path'
import { afterEach, beforeEach, expect, it, vi } from 'vitest'
import type { HostEntry } from '../hosts'
import { RELEASE_FILES, releaseHash, SIGNED_RELEASE, signRelease, verifyRelease } from '../releases'
import { TEST_PORTS } from './testing'
import {
  installStarted,
  NOTHING_TO_SEND,
  pushRelease,
  receiveUpdate,
  UPDATE_BUSY_EXIT,
  UPDATE_PINNED_EXIT,
  updateResult,
} from './update'

const API_VERSION = TEST_PORTS.apiVersion
/** The update rolls this database back with the release it replaces. */
const PORTS = { ...TEST_PORTS, dbFile: 'tether.db' }

const mocks = vi.hoisted(() => ({ exec: vi.fn(), pins: vi.fn(), keys: vi.fn(), run: vi.fn() }))
vi.mock('../exec', async (original) => ({
  ...(await original<typeof import('../exec')>()),
  requestExec: mocks.exec,
}))
vi.mock('../trust', async (original) => ({
  ...(await original<typeof import('../trust')>()),
  readPins: mocks.pins,
}))
vi.mock('../releases', async (original) => ({
  ...(await original<typeof import('../releases')>()),
  readUpdateKeys: mocks.keys,
}))
vi.mock('node:child_process', async (original) => ({
  ...(await original<typeof import('node:child_process')>()),
  spawnSync: mocks.run,
}))
let dir: string, release: string, lib: string, signer: string, state: string, report: string
const pair = generateKeyPairSync('ed25519')
const machine = hostname().split('.')[0]?.toLowerCase() as string
const entry = {
  name: 'worker',
  socket: '/run/user/4321/tether/default/control.sock',
  stateDir: null,
} as HostEntry
const target = { entry, control: '/test/exec.sock', instance: 'default' }
const id = '11111111-1111-1111-1111-111111111111'
it('does not send an updater to a collaborator with a shell link', async () => {
  mocks.pins.mockReturnValue([
    { name: machine, role: 'full' },
    { name: 'worker', role: 'collaborator' },
  ])
  expect((await pushRelease(release, target, PORTS)).output).toContain('independent')
  expect(mocks.exec).not.toHaveBeenCalled()
})
function put(path: string, text: string, mode = 0o644) {
  mkdirSync(dirname(path), { recursive: true })
  writeFileSync(path, text, { mode })
}
function sign() {
  const input = signRelease(release, signer, API_VERSION, 2000)
  put(join(release, SIGNED_RELEASE), input)
  return input
}
beforeEach(async () => {
  dir = mkdtempSync(join(tmpdir(), 'aico-update-'))
  release = join(dir, 'release')
  lib = join(dir, 'home/.local/lib/tether')
  state = join(dir, 'state')
  signer = join(dir, 'signer')
  put(signer, pair.privateKey.export({ type: 'pkcs8', format: 'pem' }).toString(), 0o600)
  for (const file of RELEASE_FILES)
    put(
      join(release, file),
      file === 'bin/tether' ? '#!/bin/sh\nexit 0\n' : `fixture ${file}\n`,
      0o755,
    )
  for (const script of ['install-release.sh', 'install-shims.sh'])
    copyFileSync(
      join(import.meta.dirname, '../../../tether/scripts', script),
      join(release, 'scripts', script),
    )
  put(join(release, 'shims/shims.list'), '')
  for (const file of RELEASE_FILES)
    put(
      join(lib, file),
      file === 'dist/tether.mjs' ? 'previous bundle' : readFileSync(join(release, file), 'utf8'),
      0o755,
    )
  put(join(dir, 'home/.local/state/tether/default/tether.db'), 'fixture db')
  put(join(dir, 'bin/systemctl'), '#!/bin/sh\nexit 0\n', 0o755)
  const config = join(dir, 'fleet.json')
  put(
    config,
    JSON.stringify({
      machine,
      stateDir: state,
      allowlist: '/test/pins',
      listen: { address: '127.0.0.1', port: 7449 },
      peers: [{ name: 'worker', endpoint: { address: '127.0.0.1', port: 7450 } }],
      syncSocket: join(dir, 'sync.sock'),
      peerRoot: '/run/user/' + process.getuid?.() + '/aico/fleet',
      retryMinMs: 1,
      retryMaxMs: 1,
      deadMs: 300000,
      statusMs: 5000,
      statusUrl: 'http://127.0.0.1:3002/api/status/rows',
    }),
  )
  vi.stubEnv('HOME', join(dir, 'home'))
  vi.stubEnv('XDG_CONFIG_HOME', join(dir, 'home/.config'))
  vi.stubEnv('XDG_STATE_HOME', join(dir, 'home/.local/state'))
  vi.stubEnv('AICO_FLEET_CONFIG', config)
  vi.stubEnv('TETHER_LIB_DIR', lib)
  vi.stubEnv('PATH', join(dir, 'bin') + ':/usr/bin:/bin')
  mocks.pins.mockReturnValue([
    { name: machine, role: 'full' },
    { name: 'worker', role: 'worker' },
  ])
  mocks.keys.mockReturnValue([pair.publicKey])
  mocks.exec.mockReset()
  const real = await vi.importActual<typeof import('node:child_process')>('node:child_process')
  report = ''
  mocks.run.mockImplementation((command, args, options) => {
    if (command === 'systemd-run') {
      report = args.at(-1)
      return { status: 0, stdout: '', stderr: '' }
    }
    return real.spawnSync(command, args, options)
  })
})
afterEach(() => {
  vi.unstubAllEnvs()
  rmSync(dir, { recursive: true, force: true })
})
it('refuses unsigned releases, worker senders and unpinned recipients before exec', async () => {
  expect((await pushRelease(release, target, PORTS)).code).toBeNull()
  sign()
  mocks.pins.mockReturnValue([
    { name: machine, role: 'worker' },
    { name: 'worker', role: 'worker' },
  ])
  expect((await pushRelease(release, target, PORTS)).output).toContain('full peer')
  mocks.pins.mockReturnValue([{ name: machine, role: 'full' }])
  expect((await pushRelease(release, target, PORTS)).output).toContain('approved')
  expect(mocks.exec).not.toHaveBeenCalled()
})
it('refuses a stale signed envelope whose bundle differs from the running release', async () => {
  sign()
  put(join(release, 'dist/tether.mjs'), 'newer bundle')
  expect((await pushRelease(release, target, PORTS)).output).toContain('stale')
  expect(mocks.exec).not.toHaveBeenCalled()
})
it('verifies receive-update before any installer runs, rejects old APIs and treats equal hashes as a no-op', () => {
  const envelope = sign()
  expect(() =>
    receiveUpdate('{}', { instance: 'default', socket: entry.socket, stateDir: null, id }, PORTS),
  ).toThrow('Update refused')
  const older = signRelease(release, signer, API_VERSION - 1, 1000)
  expect(() =>
    receiveUpdate(older, { instance: 'default', socket: entry.socket, stateDir: null, id }, PORTS),
  ).toThrow('older API')
  for (const file of RELEASE_FILES)
    put(join(lib, file), readFileSync(join(release, file), 'utf8'), 0o755)
  expect(
    receiveUpdate(
      envelope,
      { instance: 'default', socket: entry.socket, stateDir: null, id },
      PORTS,
    ).stdout,
  ).toBe('Already installed')
  expect(report).toBe('')
})
it('refuses an older signed release even within the same API version', () => {
  const older = sign()
  const current = join(dir, 'current')
  for (const file of RELEASE_FILES) put(join(current, file), 'newer ' + file)
  put(join(lib, SIGNED_RELEASE), signRelease(current, signer, API_VERSION, 3000))
  expect(() =>
    receiveUpdate(older, { instance: 'default', socket: entry.socket, stateDir: null, id }, PORTS),
  ).toThrow('older signed release')
})
it('reports the real busy result and succeeds on a subsequent signed push', async () => {
  const input = sign()
  const digest = verifyRelease(input, [pair.publicKey]).releaseHash
  mkdirSync(lib, { recursive: true })
  const holder = spawn(
    'flock',
    [join(lib, '.update.lock'), 'bash', '-c', 'echo ready; read value'],
    { stdio: ['pipe', 'pipe', 'ignore'] },
  )
  await new Promise<void>((resolve) => holder.stdout.once('data', () => resolve()))
  mocks.exec.mockImplementation(async (_socket, argv: string[], body: Buffer) => {
    if (argv[2]?.includes('receive-update')) {
      const result = receiveUpdate(
        body.toString(),
        {
          instance: argv[4] as string,
          socket: argv[5] as string,
          stateDir: null,
          id: argv[7] as string,
        },
        PORTS,
      )
      try {
        execFileSync('bash', ['-c', report], { env: process.env, stdio: 'pipe' })
      } catch {}
      return result
    }
    return {
      code: 0,
      stdout: JSON.stringify(updateResult(argv[4] as string, argv[5] as string)),
      output: '',
    }
  })
  try {
    const busy = await pushRelease(release, target, PORTS)
    expect(busy.code).toBe(UPDATE_BUSY_EXIT)
    expect(installStarted(busy)).toBe(false)
  } finally {
    holder.stdin.end()
    await new Promise((resolve) => holder.once('close', resolve))
  }
  const result = await pushRelease(release, target, PORTS)
  expect(result.code).toBe(0)
  expect(installStarted(result)).toBe(true)
  expect(releaseHash(lib)).toBe(digest)
})

it('removes stale update metadata when an unsigned local release is installed', () => {
  put(join(lib, SIGNED_RELEASE), 'stale metadata')
  mkdirSync(join(release, 'scripts/shims'), { recursive: true })
  for (const file of ['tether-shim', 'shims.list'])
    copyFileSync(join(release, 'shims', file), join(release, 'scripts/shims', file))
  execFileSync('bash', [join(release, 'scripts/install-release.sh')], {
    env: process.env,
    stdio: 'pipe',
  })
  expect(existsSync(join(lib, SIGNED_RELEASE))).toBe(false)
})

it('signs the installed release where the update signing key is held', () => {
  const calls = join(dir, 'sign-calls')
  put(join(release, 'bin/tether'), `#!/bin/sh\necho "$@" >> ${calls}\n`, 0o755)
  mkdirSync(join(release, 'scripts/shims'), { recursive: true })
  for (const file of ['tether-shim', 'shims.list'])
    copyFileSync(join(release, 'shims', file), join(release, 'scripts/shims', file))
  const install = () =>
    execFileSync('bash', [join(release, 'scripts/install-release.sh')], {
      env: process.env,
      stdio: 'pipe',
    })
  install()
  expect(existsSync(calls)).toBe(false)
  put(join(dir, 'home/.local/state/aico/secrets/update-signing-key'), 'key', 0o600)
  install()
  expect(readFileSync(calls, 'utf8')).toBe(`fleet sign-update ${lib}\n`)
})

it('a standby with neither a signed release nor the signing key has nothing to send', async () => {
  const result = await pushRelease(release, target, PORTS)
  expect(result).toMatchObject({ code: null, stdout: NOTHING_TO_SEND })
})

it('names why a release could not be sent', async () => {
  put(join(dir, 'home/.local/state/aico/secrets/update-signing-key'), 'key', 0o600)
  const result = await pushRelease(release, target, PORTS)
  expect(result.code).toBeNull()
  expect(result.output).toMatch(
    /^No usable signed release \(.*signed-update\.json.*\); nothing sent$/,
  )
})

it('worker installation stops at failed signature verification before replacing code', () => {
  const before = readFileSync(join(lib, 'dist/tether.mjs'), 'utf8')
  put(join(dir, 'bin/sudo'), '#!/bin/sh\nexit 0\n', 0o755)
  put(join(dir, 'bin/node'), `#!/bin/sh\nexec ${process.execPath} "$@"\n`, 0o755)
  const marker = join(dir, 'candidate-executed')
  put(
    join(release, 'dist/tether.mjs'),
    `import {writeFileSync} from 'node:fs';writeFileSync(${JSON.stringify(marker)},'executed');process.exit(0)`,
  )
  put(join(release, SIGNED_RELEASE), '{}')
  put(join(dir, 'commands.json'), '[]')
  const script = join(import.meta.dirname, '../../../../scripts/install-worker.sh')
  expect(() =>
    execFileSync(
      'bash',
      [
        script,
        release,
        process.env.AICO_FLEET_CONFIG as string,
        signer,
        signer,
        join(dir, 'commands.json'),
      ],
      { env: process.env, stdio: 'pipe' },
    ),
  ).toThrow()
  expect(readFileSync(join(lib, 'dist/tether.mjs'), 'utf8')).toBe(before)
  expect(existsSync(marker)).toBe(false)
})

it('reports a failed health check and restores the prior release and database', () => {
  const oldHash = releaseHash(lib)
  put(join(release, 'bin/tether'), '#!/bin/sh\nexit 1\n', 0o755)
  put(join(dir, 'bin/sleep'), '#!/bin/sh\nexit 0\n', 0o755)
  put(
    join(dir, 'bin/systemctl'),
    `#!/bin/sh\ncase "$*" in *start*) if grep -q "exit 1" "${join(lib, 'bin/tether')}"; then echo changed > "${join(dir, 'home/.local/state/tether/default/tether.db')}"; fi;; esac\nexit 0\n`,
    0o755,
  )
  const input = sign()
  const digest = verifyRelease(input, [pair.publicKey]).releaseHash
  receiveUpdate(input, { instance: 'default', socket: entry.socket, stateDir: null, id }, PORTS)
  expect(() => execFileSync('bash', ['-c', report], { env: process.env, stdio: 'pipe' })).toThrow()
  expect(updateResult(id, digest)).toMatchObject({
    code: 1,
    output: expect.stringContaining('previous release'),
  })
  expect(releaseHash(lib)).toBe(oldHash)
  expect(readFileSync(join(dir, 'home/.local/state/tether/default/tether.db'), 'utf8')).toBe(
    'fixture db',
  )
  expect(existsSync(join(lib, SIGNED_RELEASE))).toBe(false)
})

it('enforces receiver-side release-pin.json fail-closed in receiveUpdate and install-release.sh', () => {
  const pinFile = join(dir, 'home/.config/aico/release-pin.json')
  const before = readFileSync(join(lib, 'dist/tether.mjs'), 'utf8')
  const envelope = sign()

  // 1. Pinned host refuses receiveUpdate before staging/systemd-run.
  put(pinFile, JSON.stringify({ pinned: true, reason: 'stay put' }), 0o600)
  const pinnedRes = receiveUpdate(
    envelope,
    { instance: 'default', socket: entry.socket, stateDir: null, id },
    PORTS,
  )
  expect(pinnedRes.code).toBe(UPDATE_PINNED_EXIT)
  expect(installStarted(pinnedRes)).toBe(false)
  expect(report).toBe('')
  expect(readFileSync(join(lib, 'dist/tether.mjs'), 'utf8')).toBe(before)

  // 2. Malformed release-pin.json fails closed in receiveUpdate.
  put(pinFile, '{broken', 0o600)
  const corruptRes = receiveUpdate(
    envelope,
    { instance: 'default', socket: entry.socket, stateDir: null, id },
    PORTS,
  )
  expect(corruptRes.code).toBe(UPDATE_PINNED_EXIT)
  expect(installStarted(corruptRes)).toBe(false)
  expect(report).toBe('')

  // 3. Direct install-release.sh enforces pin fail-closed when files differ, and stays idempotent when files already match.
  mkdirSync(join(release, 'scripts/shims'), { recursive: true })
  for (const file of ['tether-shim', 'shims.list'])
    copyFileSync(join(release, 'shims', file), join(release, 'scripts/shims', file))
  expect(() =>
    execFileSync('bash', [join(release, 'scripts/install-release.sh')], {
      env: process.env,
      stdio: 'pipe',
    }),
  ).toThrow()
  expect(readFileSync(join(lib, 'dist/tether.mjs'), 'utf8')).toBe(before)

  put(pinFile, JSON.stringify({ pinned: true }), 0o600)
  expect(() =>
    execFileSync('bash', [join(release, 'scripts/install-release.sh')], {
      env: process.env,
      stdio: 'pipe',
    }),
  ).toThrow()
  expect(readFileSync(join(lib, 'dist/tether.mjs'), 'utf8')).toBe(before)

  // Unpin -> installs; re-pin -> idempotent ExecStartPre with matching bytes still exits 0.
  rmSync(pinFile)
  execFileSync('bash', [join(release, 'scripts/install-release.sh')], {
    env: process.env,
    stdio: 'pipe',
  })
  put(pinFile, JSON.stringify({ pinned: true }), 0o600)
  execFileSync('bash', [join(release, 'scripts/install-release.sh')], {
    env: process.env,
    stdio: 'pipe',
  })
})

it('does not self-deadlock when a pre-Wave-2 parent holds flock 9 without TETHER_UPDATE_LOCKED', () => {
  const pinFile = join(dir, 'home/.config/aico/release-pin.json')
  const before = readFileSync(join(lib, 'dist/tether.mjs'), 'utf8')
  const script = join(release, 'scripts/install-release.sh')
  mkdirSync(join(release, 'scripts/shims'), { recursive: true })
  for (const file of ['tether-shim', 'shims.list'])
    copyFileSync(join(release, 'shims', file), join(release, 'scripts/shims', file))

  const runUnderPreWave2Parent = () =>
    execFileSync(
      'bash',
      [
        '-c',
        [
          'set -eu',
          'exec 9>"$TETHER_LIB_DIR/.update.lock"',
          'flock -n 9',
          'unset TETHER_UPDATE_LOCKED',
          'bash "$1"',
          'if flock -n "$TETHER_LIB_DIR/.update.lock" true; then',
          '  echo "parent lock was released" >&2',
          '  exit 99',
          'fi',
        ].join('\n'),
        'pre-wave2-parent',
        script,
      ],
      { env: process.env, stdio: 'pipe', timeout: 5000 },
    )

  // Fail-closed release-pin enforcement stays active and returns promptly with exit 76.
  for (const pinContent of [JSON.stringify({ pinned: true, reason: 'stay put' }), '{broken']) {
    put(pinFile, pinContent, 0o600)
    let exitCode: number | undefined
    try {
      runUnderPreWave2Parent()
    } catch (error) {
      exitCode = (error as { status?: number }).status
    }
    expect(exitCode).toBe(UPDATE_PINNED_EXIT)
    expect(readFileSync(join(lib, 'dist/tether.mjs'), 'utf8')).toBe(before)
  }

  // Unpinned install completes promptly, updates lib, and keeps parent's fd 9 lock held.
  rmSync(pinFile)
  runUnderPreWave2Parent()
  expect(readFileSync(join(lib, 'dist/tether.mjs'), 'utf8')).toBe('fixture dist/tether.mjs\n')
})

it('still serializes install-release.sh behind a separate process holding .update.lock', async () => {
  const before = readFileSync(join(lib, 'dist/tether.mjs'), 'utf8')
  const script = join(release, 'scripts/install-release.sh')
  mkdirSync(join(release, 'scripts/shims'), { recursive: true })
  for (const file of ['tether-shim', 'shims.list'])
    copyFileSync(join(release, 'shims', file), join(release, 'scripts/shims', file))

  const holder = spawn(
    'flock',
    [join(lib, '.update.lock'), 'bash', '-c', 'echo ready; read value'],
    { stdio: ['pipe', 'pipe', 'ignore'] },
  )
  await new Promise<void>((resolve) => holder.stdout.once('data', () => resolve()))

  const childEnv = { ...process.env }
  delete childEnv.TETHER_UPDATE_LOCKED
  const child = spawn('bash', [script], { env: childEnv, stdio: 'pipe' })
  const childDone = new Promise<number | null>((resolve) =>
    child.once('close', (code) => resolve(code)),
  )

  try {
    await new Promise((resolve) => setTimeout(resolve, 250))
    expect(child.exitCode).toBeNull()
    expect(readFileSync(join(lib, 'dist/tether.mjs'), 'utf8')).toBe(before)

    holder.stdin.end()
    await new Promise((resolve) => holder.once('close', resolve))
    expect(await childDone).toBe(0)
    expect(readFileSync(join(lib, 'dist/tether.mjs'), 'utf8')).toBe('fixture dist/tether.mjs\n')
  } finally {
    holder.stdin.end()
    if (holder.exitCode === null) holder.kill()
    if (child.exitCode === null) child.kill()
  }
})
