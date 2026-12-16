#!/usr/bin/env node
// Run beside connect.json on the Mac. Approval comes from the local command only.
import { spawnSync } from 'node:child_process'
import { createHash, createPublicKey, verify } from 'node:crypto'
import {
  closeSync,
  constants,
  fstatSync,
  mkdtempSync,
  openSync,
  readFileSync,
  rmSync,
  writeFileSync,
} from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { createInterface } from 'node:readline/promises'

const format = 'aico-setup-connect-v1'
const usage = `node setup-assist-connect.mjs [--accept]
Connect project records in your existing Lima guest. Review the request on this Mac.
Use --accept only if you have already approved this specific connection locally.`
const invalid = 'Check the original setup kit and download a fresh connection package.'
const hash = (bytes) => createHash('sha256').update(bytes).digest('hex')
const digest = /^[a-f0-9]{64}$/
const isId = (id) => Number.isSafeInteger(id) && id > 0
class Problem extends Error {}

function read(name) {
  const fd = openSync(
    join(import.meta.dirname, name),
    constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK,
  )
  try {
    if (!fstatSync(fd).isFile()) throw new Problem(invalid)
    return readFileSync(fd)
  } finally {
    closeSync(fd)
  }
}

function target(payload) {
  const cfg = JSON.parse(payload)
  const { vm, kit, project, login, repo, hub, code, files } = cfg
  if (
    cfg.format !== format ||
    ![vm, kit, project, login, repo, hub, code].every((v) => typeof v === 'string') ||
    !/^collab-[a-z0-9][a-z0-9-]{0,27}$/.test(vm) ||
    !/^[a-z0-9][a-z0-9._-]*$/i.test(kit) ||
    !/^[a-z0-9][a-z0-9._-]{0,79}$/.test(project) ||
    !/^[a-zA-Z0-9][a-zA-Z0-9-]*$/.test(login) ||
    !/^[a-z0-9][a-z0-9-]{0,38}\/[\w-][\w.-]*$/i.test(repo) ||
    !isId(cfg.accountId) ||
    !isId(cfg.repoId) ||
    !hub.startsWith('https://') ||
    new URL(hub).origin !== hub ||
    !/^[A-F0-9]{4}(-[A-F0-9]{4}){3}$/.test(code)
  )
    throw new Problem(invalid)
  const names = Object.keys(files)
  const archive = names.find((name) => name === files[name] + '.tar.gz')
  if (
    names.length !== 4 ||
    !archive ||
    ![archive, 'setup-assist-guest.mjs', 'project-records.json', 'collab-release.json'].every(
      (name) => typeof files[name] === 'string' && digest.test(files[name]),
    )
  )
    throw new Problem(invalid)
  return cfg
}

async function approve({ vm, project, login, repo, hub }, accepted) {
  console.log(`Connect ${project} on ${vm} using the guest’s GitHub CLI sign-in for ${login}?
This lets Aico read and write shared project records in ${repo}.
If needed, Aico applies one signed local update in manual mode when idle.
It keeps your sessions and existing update settings. No token is copied.
If Setup Assist is running, it receives progress for this project at ${hub}.`)
  if (accepted) return true
  if (!process.stdin.isTTY || !process.stdout.isTTY)
    throw new Problem('Open Connect.command in Terminal on your Mac to review and approve.')
  const terminal = createInterface({ input: process.stdin, output: process.stdout })
  try {
    return /^y(es)?$/i.test((await terminal.question('Connect and sync? [y/N] ')).trim())
  } finally {
    terminal.close()
  }
}

function lima(vm, command, args, input) {
  return spawnSync(
    'limactl',
    ['shell', '--workdir', '/', vm, '--', 'bash', '-euc', command, 'bash', ...args],
    { input, encoding: 'utf8' },
  )
}

// The trust anchor comes from the original guest installation, never the download.
function checkSignature({ vm, kit }, { payload, signature }) {
  const result = lima(
    vm,
    `base="$HOME/workspaces/handoffs"
     for path in "$HOME/workspaces" "$base" "$base/$1" "$base/$1/Updates.json"; do
       [[ ! -L "$path" ]]
     done
     [[ -f "$path" && -O "$path" ]]
     (( (8#$(stat -c %a "$path") & 022) == 0 ))
     jq -ce .keys "$path"`,
    [kit],
  )
  if (result.status !== 0)
    throw new Problem(`Check that ${vm} is running in Lima and has its original setup kit.`)
  const keys = JSON.parse(result.stdout)
  const bytes = Buffer.from(signature, 'base64')
  if (
    bytes.toString('base64') !== signature ||
    !keys.some((key) => {
      const pub = createPublicKey({ key: Buffer.from(key, 'base64'), type: 'spki', format: 'der' })
      return (
        pub.asymmetricKeyType === 'ed25519' &&
        verify(null, Buffer.from(format + '\n' + payload), pub, bytes)
      )
    })
  )
    throw new Problem('This connection was not signed by your original Aico setup key.')
}

// Snapshot verified bytes so later changes in the download folder cannot change the transfer.
function prepare(dir, cfg, envelope) {
  const names = Object.keys(cfg.files)
  for (const name of names) {
    const bytes = read(name)
    if (hash(bytes) !== cfg.files[name]) throw new Problem(invalid)
    writeFileSync(join(dir, name), bytes, { mode: 0o600, flag: 'wx' })
  }
  writeFileSync(join(dir, 'connect.json'), envelope, { mode: 0o600, flag: 'wx' })
  const tar = spawnSync('/usr/bin/tar', ['-cf', '-', 'connect.json', ...names], {
    cwd: dir,
    env: { COPYFILE_DISABLE: '1' },
    maxBuffer: Infinity,
  })
  if (tar.status !== 0) throw new Problem(invalid)
  return tar.stdout
}

// The helper queue is optional. Its replies are never interpreted as commands or consent.
function reporter(dir, cfg) {
  try {
    const bytes = read('setup-assist.mjs')
    if (hash(bytes) !== cfg.helperSha256) return
    const helper = join(dir, 'setup-assist.mjs')
    writeFileSync(helper, bytes, { mode: 0o600, flag: 'wx' })
    const invoke = (...args) =>
      spawnSync(process.execPath, [helper, ...args], {
        env: {
          ...process.env,
          AICO_SETUP_ASSIST_HUB: cfg.hub,
          AICO_SETUP_ASSIST_PROJECT: cfg.project,
        },
        encoding: 'utf8',
      })
    const status = JSON.parse(invoke('status').stdout)
    if (status.running && !status.thread?.closed)
      return (state, message) => invoke('report', 'sync', state, message)
  } catch {
    // Connection works independently of a support session.
  }
}

const failures = new Map([
  ['Invalid package.', invalid],
  ['Wrong device.', 'Use the connection package for this guest.'],
  ['Login required.', 'Check the GitHub CLI sign-in inside the guest, then reconnect.'],
  ['Repository unavailable.', 'Check guest access to the private records repository.'],
  [
    'Existing settings.',
    'Aico kept your existing settings. Check for a different channel or pairing.',
  ],
  ['Deferred.', 'The guest is busy. Keep working and reconnect when it is idle.'],
  ['Update failed.', 'The signed guest update failed. Check the guest’s network connection.'],
  ['Pairing failed.', 'Check the invitation and the guest’s project access.'],
  ['Sync failed.', 'Check records access and connectivity inside the guest, then reconnect.'],
])

async function main(args) {
  if (args.length === 1 && args[0] === '--help') return console.log(usage)
  if (args.length && (args.length !== 1 || args[0] !== '--accept')) throw new Problem(usage)
  const envelope = read('connect.json')
  const signed = JSON.parse(envelope)
  const cfg = target(signed.payload)
  if (!(await approve(cfg, args[0] === '--accept')))
    return console.log('Cancelled. No changes made.')
  checkSignature(cfg, signed)
  const dir = mkdtempSync(join(tmpdir(), 'aico-connect-'))
  try {
    const input = prepare(dir, cfg, envelope)
    const report = reporter(dir, cfg)
    report?.('working', 'Connecting shared project records.')
    console.log('Connecting in the guest. Keep this window open while Aico checks for updates.')
    const result = lima(
      cfg.vm,
      `umask 077
       dir=$(mktemp -d "$HOME/workspaces/handoffs/connect.XXXXXXXX")
       trap 'rm -rf -- "$dir"' EXIT
       cd "$dir"
       tar -xf - --no-same-owner --no-same-permissions
       node setup-assist-guest.mjs`,
      [],
      input,
    )
    const line = result.stdout?.trim()
    if (result.status === 0 && line === 'Connected and synced.') {
      report?.('passed', 'Connected and synced.')
      return console.log('Connected and synced.')
    }
    const message = failures.get(line) ?? 'Unable to finish. Check the guest and try again.'
    report?.('blocked', message)
    throw new Problem(message)
  } finally {
    rmSync(dir, { recursive: true, force: true })
  }
}

main(process.argv.slice(2)).catch((error) => {
  console.error(error instanceof Problem ? error.message : invalid)
  process.exitCode = 1
})
