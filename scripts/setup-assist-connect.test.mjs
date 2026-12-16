// st check vitest -- --config scripts/vitest.config.mjs scripts/setup-assist-connect.test.mjs
import { spawn, spawnSync } from 'node:child_process'
import { createHash, generateKeyPairSync, sign } from 'node:crypto'
import { once } from 'node:events'
import {
  appendFileSync,
  copyFileSync,
  existsSync,
  mkdirSync,
  mkdtempSync,
  readdirSync,
  readFileSync,
  renameSync,
  rmSync,
  symlinkSync,
  writeFileSync,
} from 'node:fs'
import { tmpdir } from 'node:os'
import { dirname, join } from 'node:path'
import { expect, it, onTestFinished } from 'vitest'

const hash = (content) => createHash('sha256').update(content).digest('hex')
const read = (path) => readFileSync(path, 'utf8')
const command = 'setup-assist-connect.mjs'

function fixture(realHelper = false) {
  const root = mkdtempSync(join(tmpdir(), 'assist-connect-'))
  onTestFinished(() => rmSync(root, { recursive: true, force: true }))
  const mac = join(root, 'Extracted Kit')
  const guest = join(root, 'Ubuntu guest')
  const handoffs = join(guest, 'workspaces/handoffs')
  const original = join(handoffs, 'Example-Kit')
  const log = join(root, 'calls')
  const reports = join(root, 'reports')
  const pin = join(original, 'Updates.json')
  mkdirSync(original, { recursive: true })
  mkdirSync(mac)
  copyFileSync(join(import.meta.dirname, command), join(mac, command))
  writeFileSync(
    join(root, 'limactl'),
    `#!/bin/bash
set -eu
[[ "$1 $2 $3 $4 $5" == 'shell --workdir / collab-mac --' ]]
echo shell >>"$ROOT/calls"
shift 5
cd /
export HOME="$ROOT/Ubuntu guest"
exec "$@"`,
    { mode: 0o700 },
  )
  const runner = `import {readdirSync, statSync, writeFileSync} from 'node:fs'
const perms = path => statSync(path).mode & 0o777
if (perms('.') !== 0o700 || readdirSync('.').some(path => perms(path) !== 0o600)) process.exit(1)
writeFileSync(process.env.ROOT + '/transferred', JSON.stringify(readdirSync('.').sort()))
console.error('private-diagnostic')
console.log(process.env.RESULT ?? 'Connected and synced.')
if (process.env.RESULT) process.exitCode = 1`
  const helper = realHelper
    ? read(join(import.meta.dirname, 'setup-assist.mjs'))
    : `import {appendFileSync} from 'node:fs'
if (process.env.AICO_SETUP_ASSIST_HUB !== 'https://hub.example' ||
    process.env.AICO_SETUP_ASSIST_PROJECT !== 'test') process.exit(1)
if (process.argv[2] === 'status')
  console.log(JSON.stringify({ running: true, thread: { replies: [{ detail:'private-reply' }] } }))
else appendFileSync(process.env.ROOT + '/reports', JSON.stringify(process.argv.slice(2))+'\\n')`
  const archive = Buffer.alloc(2 * 1024 * 1024)
  const content = {
    'setup-assist-guest.mjs': runner,
    'project-records.json': 'invitation',
    'collab-release.json': 'release',
    [hash(archive) + '.tar.gz']: archive,
  }
  for (const [name, data] of Object.entries(content)) writeFileSync(join(mac, name), data)
  writeFileSync(join(mac, 'setup-assist.mjs'), helper)
  writeFileSync(join(mac, 'unrelated.txt'), 'never transfer')
  const { publicKey, privateKey } = generateKeyPairSync('ed25519')
  const writePin = (pub) =>
    writeFileSync(
      pin,
      JSON.stringify({ keys: [pub.export({ type: 'spki', format: 'der' }).toString('base64')] }),
      { mode: 0o600 },
    )
  writePin(publicKey)
  const files = Object.fromEntries(Object.entries(content).map(([k, v]) => [k, hash(v)]))
  function update(overrides = {}) {
    const payload = JSON.stringify({
      format: 'aico-setup-connect-v1',
      hub: 'https://hub.example',
      project: 'test',
      vm: 'collab-mac',
      kit: 'Example-Kit',
      login: 'ExampleUser',
      accountId: 456,
      repo: 'example/records',
      repoId: 123,
      code: 'ABCD-EFAB-1234-5678',
      helperSha256: hash(helper),
      files,
      ...overrides,
    })
    const signature = sign(null, Buffer.from('aico-setup-connect-v1\n' + payload), privateKey)
    writeFileSync(
      join(mac, 'connect.json'),
      JSON.stringify({ payload, signature: signature.toString('base64') }),
    )
  }
  update()
  function run({ args = ['--accept'], terminal, result } = {}) {
    const cmd = [process.execPath, join(mac, command), ...args]
    // Feed a real terminal, including readline's default refusal on Enter.
    const options = {
      env: {
        HOME: root,
        ROOT: root,
        TMPDIR: root,
        RESULT: result,
        PATH: [root, dirname(process.execPath), '/usr/bin', '/bin'].join(':'),
      },
      input: terminal === undefined ? 'yes\n' : terminal + '\n',
      encoding: 'utf8',
    }
    const proc =
      terminal === undefined
        ? spawnSync(cmd[0], cmd.slice(1), options)
        : spawnSync('script', ['-qec', 'node ./setup-assist-connect.mjs', '/dev/null'], {
            ...options,
            cwd: mac,
          })
    const message = proc.stdout + proc.stderr
    expect(message).not.toMatch(/private-diagnostic|private-reply|ABCD-EFAB|private-raw/)
    expect(readdirSync(root).some((name) => name.startsWith('aico-connect-'))).toBe(false)
    expect(readdirSync(handoffs)).toEqual(['Example-Kit'])
    return { message, status: proc.status }
  }
  return {
    root,
    mac,
    run,
    writePin,
    log,
    reports,
    update,
    files,
    pin,
    transferred: join(root, 'transferred'),
  }
}

it('retains progress in an active helper queue when the browser is offline', async () => {
  const { root, mac, run } = fixture(true)
  const helper = join(mac, 'setup-assist.mjs')
  const env = { HOME: root, PATH: process.env.PATH }
  const proc = spawn(
    process.execPath,
    [helper, 'start', '--hub', 'https://hub.example', '--project', 'test', '--print-url'],
    { env },
  )
  const exited = once(proc, 'exit')
  const call = (command) =>
    spawnSync(process.execPath, [helper, command], { env, encoding: 'utf8' })
  try {
    await once(proc.stdout, 'data')
    expect(run().status).toBe(0)
    expect(JSON.parse(call('status').stdout)).toMatchObject({
      connected: false,
      running: true,
      pending: 2,
    })
  } finally {
    call('stop')
    await exited
  }
})

it('only a local yes or an explicit --accept can contact Lima', () => {
  const { run, log, reports } = fixture()
  expect(run({ args: [] }).status).toBe(1)
  expect(run({ args: ['--accept', 'unexpected'] }).status).toBe(1)
  const refusal = run({ terminal: '' })
  expect(refusal.message).toContain('Cancelled')
  expect(existsSync(log)).toBe(false)
  expect(existsSync(reports)).toBe(false)
  const approved = run({ terminal: 'yes' })
  for (const item of [
    'test',
    'collab-mac',
    'example/records',
    'ExampleUser',
    'manual mode',
    'sessions',
  ])
    expect(approved.message).toContain(item)
  expect(approved.message).toContain('Connected and synced.')
  expect(approved.status).toBe(0)
})

it('transfers exactly the signed files and queues only local progress', () => {
  const { run, files, transferred, reports, log } = fixture()
  expect(run().status).toBe(0)
  expect(read(log)).toBe('shell\nshell\n')
  expect(JSON.parse(read(transferred))).toEqual(['connect.json', ...Object.keys(files)].sort())
  expect(
    read(reports)
      .trim()
      .split('\n')
      .map((line) => JSON.parse(line)),
  ).toEqual([
    ['report', 'sync', 'working', 'Connecting shared project records.'],
    ['report', 'sync', 'passed', 'Connected and synced.'],
  ])
})

it('rejects an unrelated key, a replaced original pin or an altered signed runner', () => {
  const { run, writePin, log, pin, transferred } = fixture()
  writePin(generateKeyPairSync('ed25519').publicKey)
  expect(run().status).toBe(1)
  renameSync(pin, pin + '.other')
  symlinkSync(pin + '.other', pin)
  expect(run().status).toBe(1)
  expect(read(log)).toBe('shell\nshell\n')
  expect(existsSync(transferred)).toBe(false)
  const second = fixture()
  appendFileSync(join(second.mac, 'setup-assist-guest.mjs'), '\n// changed')
  expect(second.run().status).toBe(1)
  expect(read(second.log)).toBe('shell\n')
})

it('rejects unsafe targets, extra files and non-regular transfers', () => {
  const { mac, run, log, files, update } = fixture()
  for (const change of [
    { kit: '../other' },
    { vm: '--help' },
    { files: { ...files, extra: hash('') } },
  ]) {
    update(change)
    expect(run().status).toBe(1)
  }
  expect(existsSync(log)).toBe(false)
  update()
  const invitation = join(mac, 'project-records.json')
  renameSync(invitation, invitation + '.saved')
  symlinkSync(invitation + '.saved', invitation)
  expect(run().status).toBe(1)
  expect(read(log)).toBe('shell\n')
})

it('keeps offline operation independent of a changed helper, and filters guest diagnostics', () => {
  const { run, reports, mac } = fixture()
  const busy = run({ result: 'Deferred.' })
  expect(busy.status).toBe(1)
  expect(busy.message).toContain('guest is busy')
  expect(read(reports)).toContain('blocked')
  const before = read(reports)
  appendFileSync(join(mac, 'setup-assist.mjs'), '\n// replaced')
  expect(run({ result: 'Connected and synced.\nprivate-raw' }).status).toBe(1)
  expect(run().status).toBe(0)
  expect(read(reports)).toBe(before)
})
