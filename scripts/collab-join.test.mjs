// st check vitest -- --config scripts/vitest.config.mjs scripts/collab-join.test.mjs
import { execFileSync, spawnSync } from 'node:child_process'
import { generateKeyPairSync } from 'node:crypto'
import {
  copyFileSync,
  existsSync,
  mkdirSync,
  mkdtempSync,
  readdirSync,
  readFileSync,
  rmSync,
  writeFileSync,
} from 'node:fs'
import { tmpdir } from 'node:os'
import { dirname, join } from 'node:path'
import { afterEach, expect, it, vi } from 'vitest'
import { parseHosts } from '../packages/fleet/src/hosts'
import { publicKeyOf } from '../packages/fleet/src/identity'
import { readSettings } from '../packages/fleet/src/settings'
import { parseAllowlist } from '../packages/fleet/src/trust'

vi.mock('node:os', async (original) => ({
  ...(await original()),
  hostname: () => 'collab-mac',
}))

const key = () => publicKeyOf(generateKeyPairSync('ed25519').publicKey)
const read = (path) => readFileSync(path, 'utf8')
const readJson = (path) => JSON.parse(read(path))
const roots = []
afterEach(() => {
  for (const root of roots.splice(0)) rmSync(root, { recursive: true, force: true })
})

function fixture() {
  const root = mkdtempSync(join(tmpdir(), 'join-'))
  roots.push(root)
  const home = join(root, 'mac user')
  const repo = join(home, 'checkout')
  const guest = join(root, 'guest')
  const config = join(guest, '.config/aico')
  const pins = join(root, 'fleet-peers.json')
  const bin = join(root, 'bin')
  const bundleFile = join(repo, 'join bundle.json')
  const env = {
    HOME: home,
    USER: 'macuser',
    GIT_CONFIG_GLOBAL: '/dev/null',
    GIT_CONFIG_NOSYSTEM: '1',
    PATH: [bin, dirname(process.execPath), '/usr/bin', '/bin'].join(':'),
    ROOT: root,
    XDG_RUNTIME_DIR: join(root, 'run'),
  }
  const bundle = {
    schemaVersion: 1,
    peerName: 'collab-mac',
    identity: { runtime: { backend_port: 3002 } },
    users: { users: [{ role: 'owner', email: 'guest@example.org' }] },
    remoteHub: { name: 'collab-linux', publicKey: key(), fleetHostname: 'fleet.example.org' },
    cloudflare: { tunnelToken: 'synthetic-bundle-marker' },
  }
  for (const directory of [
    bin,
    guest,
    join(guest, 'tmp'),
    join(repo, 'scripts'),
    join(repo, 'native/lima-host'),
  ]) {
    mkdirSync(directory, { recursive: true })
  }
  const stub = (name, script) =>
    writeFileSync(join(bin, name), '#!/bin/bash\nset -eu\n' + script + '\n', { mode: 0o755 })
  for (const name of ['launchctl', 'openssl', 'cloudflared', 'caddy', 'systemctl'])
    stub(name, 'exit 0')
  stub('uname', 'if [ "$HOME" = "$ROOT/guest" ]; then echo Linux; else echo Darwin; fi')
  stub('hostname', 'echo collab-mac')
  stub('findmnt', 'test -n "${MOUNTED:-}"')
  stub(
    'npm',
    `
[[ "$HOME" = "$ROOT/guest" ]]
case "$*" in
  'prefix -g')
    if [ -f "$HOME/npm-prefix" ]; then cat "$HOME/npm-prefix"; else echo /usr; fi ;;
  "config set prefix $HOME/.local --location=user")
    set -C
    echo "$HOME/.local" > "$HOME/npm-prefix" ;;
  *) exit 1 ;;
esac`,
  )
  stub(
    'limactl',
    `
case "$1" in
  list|start) exit 0 ;;
  shell)
    [[ "$2 $3 $4 $5" == "--workdir / collab-mac --" ]]
    shift 5
    cd /
    export HOME="$ROOT/guest" TMPDIR="$ROOT/guest/tmp"
    exec "$@" ;;
  *) exit 1 ;;
esac`,
  )
  stub(
    'sudo',
    `
case "$1" in
  node)
    [[ "$2 $3" == "- /etc/aico/fleet-peers.json" ]]
    shift 3
    exec node - "$ROOT/fleet-peers.json" "$@" ;;
  hostnamectl|systemctl) exit 0 ;;
  install)
    if [ "$2" = -d ]; then exit 0; fi
    [[ "$2 $3 $4 $5" == "-m 600 /dev/stdin /etc/cloudflared/collab-token" ]]
    cat > "$ROOT/token-input" ;;
  tee) cat > "$ROOT/$(basename "$2")" ;;
  *) exit 1 ;;
esac`,
  )
  stub(
    'tether',
    `
[[ "$*" == "fleet identity collaborator" ]]
echo '{"name":"collab-mac","role":"collaborator"}'`,
  )
  copyFileSync(join(import.meta.dirname, 'collab-join.sh'), join(repo, 'scripts/collab-join.sh'))
  for (const name of [
    'lima-host.mjs',
    'server.mjs',
    'aico-vm.5s.sh',
    'com.aico.lima-host.plist.example',
  ]) {
    writeFileSync(join(repo, 'native/lima-host', name), 'placeholder')
  }
  writeFileSync(
    join(repo, 'scripts/install.sh'),
    `
set -eu
[[ "$1" = --start && "$PWD" = "$HOME/.local/lib/aico/releases/$AICO_INSTALL_SOURCE_SHA" ]]
mkdir -p "$HOME/.local/bin"
ln -sf "$ROOT/bin/tether" "$HOME/.local/bin/tether"`,
  )
  const git = (...args) => execFileSync('git', args, { cwd: repo, env, encoding: 'utf8' }).trim()
  git('init', '--quiet', '--template=')
  writeFileSync(join(repo, 'scripts/committed'), 'source')
  writeFileSync(join(repo, 'scripts/local.db'), 'synthetic')
  git('add', '.')
  git('-c', 'user.name=Fixture', '-c', 'user.email=fixture@example.org', 'commit', '-qm', 'fixture')
  const release = join(guest, '.local/lib/aico/releases', git('rev-parse', 'HEAD'))
  writeFileSync(join(repo, 'scripts/committed'), 'uncommitted')
  writeFileSync(join(repo, 'scripts/untracked'), 'private')
  const run = (extra = {}) => {
    writeFileSync(bundleFile, JSON.stringify(bundle))
    const result = spawnSync('bash', ['scripts/collab-join.sh', '--bundle', bundleFile], {
      env: { ...env, ...extra },
      cwd: repo,
      encoding: 'utf8',
    })
    expect(result.stdout + result.stderr).not.toContain(bundle.cloudflare.tunnelToken)
    return result
  }
  return { run, root, guest, config, pins, env, release, bundle }
}

it('joins from an unmounted Mac directory and produces settings readable by Fleet and Tether', () => {
  const { run, root, guest, config, pins, env, release, bundle } = fixture()
  const result = run()
  expect(result.status, result.stderr).toBe(0)
  expect(result.stdout).toContain('aico-peer:')
  expect(read(join(release, 'scripts/committed'))).toBe('source')
  for (const file of ['.git', 'join bundle.json', 'scripts/untracked', 'scripts/local.db']) {
    expect(existsSync(join(release, file))).toBe(false)
  }
  expect(readdirSync(join(guest, 'tmp'))).toEqual([])
  expect(read(join(root, 'token-input'))).toBe(bundle.cloudflare.tunnelToken)
  expect(readJson(join(config, 'identity.json'))).toEqual(bundle.identity)
  expect(readJson(join(config, 'users.json'))).toEqual(bundle.users)
  const settings = readSettings({ ...env, HOME: guest }, '/control.sock')
  expect(settings?.stateDir).toBe(join(guest, '.local/state/aico'))
  expect(settings?.peers).toMatchObject([
    { name: 'collab-linux', wan: true, peerHub: true, personal: false, databases: ['web'] },
  ])
  expect(read(join(root, 'cloudflared-fleet-remote.service'))).toContain(
    '127.0.0.1:' + settings?.peers[0]?.endpoint.port,
  )
  const hosts = parseHosts(read(join(guest, '.config/tether/hosts.json')))
  expect(hosts.errors).toEqual([])
  expect(hosts.hosts).toMatchObject([
    { name: 'collab-linux', sync: settings?.syncSocket, peerHub: true },
  ])
  expect(parseAllowlist(readJson(pins))).toEqual({
    pins: [{ name: 'collab-linux', role: 'collaborator', publicKey: bundle.remoteHub.publicKey }],
    usedAskIds: [],
  })
})

it('keeps npm tool updates in the guest account and respects an existing prefix', () => {
  const { run, guest } = fixture()
  const prefix = join(guest, 'npm-prefix')
  const first = run()
  expect(first.status, first.stderr).toBe(0)
  if (spawnSync('test', ['-w', '/usr']).status === 0) {
    expect(existsSync(prefix)).toBe(false)
  } else {
    expect(read(prefix).trim()).toBe(join(guest, '.local'))
  }
  writeFileSync(prefix, '/opt/custom-node')
  const second = run()
  expect(second.status, second.stderr).toBe(0)
  expect(read(prefix)).toBe('/opt/custom-node')
})

it('preserves pins and used approvals across reruns and refuses a changed identity', () => {
  const { run, pins, bundle } = fixture()
  const other = { name: 'collab-other', publicKey: key(), role: 'worker' }
  writeFileSync(pins, JSON.stringify({ pins: [other], usedAskIds: ['consumed'] }))
  expect(run().status).toBe(0)
  expect(run().status).toBe(0)
  const previous = read(pins)
  const approved = parseAllowlist(JSON.parse(previous))
  expect(approved.pins).toHaveLength(2)
  expect(approved.pins[0]).toEqual(other)
  expect(approved.usedAskIds).toEqual(['consumed'])
  bundle.remoteHub.publicKey = key()
  expect(run().stderr).toContain('Revoke the old key')
  expect(read(pins)).toBe(previous)
})

it('never sends the bundle to a VM with host mounts or links a personal hub', () => {
  const { run, root, config, guest, pins, release, bundle } = fixture()
  expect(run({ MOUNTED: 'yes' }).status).not.toBe(0)
  expect(existsSync(release)).toBe(false)
  bundle.remoteHub.name = 'personal'
  const result = run()
  expect(result.status, result.stderr).toBe(0)
  expect(result.stdout).not.toContain('aico-peer:')
  for (const file of [
    pins,
    join(config, 'fleet.json'),
    join(guest, '.config/tether/hosts.json'),
    join(root, 'cloudflared-fleet-remote.service'),
  ]) {
    expect(existsSync(file)).toBe(false)
  }
})

it('uses an isolated Ubuntu guest with syntactically valid provisioning', () => {
  const template = read(join(import.meta.dirname, '../docs/collab/lima-collab.yaml'))
  expect(template).toMatch(/^vmType: "vz"$/m)
  expect(template).toMatch(/^mounts: \[\]$/m)
  expect(template).toMatch(/^  forwardAgent: false$/m)
  const provision = template.split('    script: |\n')[1].replace(/^      /gm, '')
  execFileSync('bash', ['-n'], { input: provision })
})
