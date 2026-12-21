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
  statSync,
  writeFileSync,
} from 'node:fs'
import { tmpdir } from 'node:os'
import { basename, dirname, join } from 'node:path'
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

function fixture(team = false) {
  const root = mkdtempSync(join(tmpdir(), 'join-'))
  roots.push(root)
  const home = join(root, 'mac & user')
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
    users: {
      users: [
        { role: 'owner', email: 'guest@example.org' },
        { role: 'collaborator', email: 'remote@example.org' },
      ],
    },
    remoteHub: { name: 'collab-linux', publicKey: key(), fleetHostname: 'fleet.example.org' },
    cloudflare: { tunnelToken: 'synthetic-bundle-marker' },
  }
  for (const directory of [
    bin,
    guest,
    join(guest, 'tmp'),
    join(repo, 'scripts'),
    join(repo, 'native/hook'),
    join(repo, 'native/lima-host'),
  ]) {
    mkdirSync(directory, { recursive: true })
  }
  const stub = (name, script) =>
    writeFileSync(join(bin, name), '#!/bin/bash\nset -eu\n' + script + '\n', { mode: 0o755 })
  for (const name of ['launchctl', 'openssl', 'cloudflared', 'caddy', 'systemctl'])
    stub(name, 'exit 0')
  stub('uname', 'if [ "$HOME" = "$ROOT/guest" ]; then echo Linux; else echo Darwin; fi')
  stub('hostname', 'echo "${GUEST_HOST:-collab-mac}"')
  stub('findmnt', `echo "\${MOUNTED:-ext4}"`)
  stub(
    'curl',
    `
[[ "$*" == *http://127.0.0.1:3002/health ]]
if [ "$HOME" = "$ROOT/guest" ]; then
  [[ -z "\${WEB_DOWN:-}" ]] || exit 7
else
  [[ -z "\${FORWARD_DOWN:-}" ]] || exit 7
fi
echo '{"service":"aico-web","status":"healthy","tether":{"status":"healthy"}}'`,
  )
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
  list)
    [[ -z "\${LIST_FAIL:-}" ]] || exit 1
    if [ -f "$ROOT/started" ]; then echo collab-mac; fi ;;
  start)
    [[ -z "\${NO_START:-}" ]] || exit 1
    if [ -f "$ROOT/started" ]; then
      [[ "$*" == 'start --yes collab-mac' ]]
    else
      [[ "$*" == 'start --yes --name=collab-mac '* ]]
      touch "$ROOT/started"
    fi ;;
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
  snap|apt-get) exit 0 ;;
  hostnamectl|systemctl) exit 0 ;;
  test) [[ "$2" == -f && "$3" == /etc/cloud/cloud.cfg.d/99-aico-hostname.cfg && -z "\${FOREIGN_VM:-}" ]] ;;
  bash)
    [[ "$2" == */scripts/collab-guest.sh && "$4" == 1.26 ]]
    echo "$3" > "$ROOT/guest-tools"
    [[ -z "\${TOOLS_FAIL:-}" ]] ;;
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
  writeFileSync(join(repo, 'scripts/collab-guest.sh'), 'exit 0')
  writeFileSync(join(repo, 'native/hook/go.mod'), 'module aico/hook\n\ngo 1.26.1\n')
  writeFileSync(
    join(repo, 'native/hook/install.sh'),
    `set -eu
[[ "$1" == --binary-only && "$AICO_HOOK_GO" == /usr/lib/go-1.26/bin/go ]]
echo "$AICO_HOOK_REL" > "$ROOT/hook-revision"`,
  )
  for (const name of ['lima-host.mjs', 'server.mjs', 'aico-vm.5s.sh']) {
    writeFileSync(join(repo, 'native/lima-host', name), 'placeholder')
  }
  const plist = 'native/lima-host/com.aico.lima-host.plist.example'
  copyFileSync(join(import.meta.dirname, '..', plist), join(repo, plist))
  for (const name of ['AicoMenu.swift', 'install-menu.sh']) {
    const file = join('native/lima-host', name)
    copyFileSync(join(import.meta.dirname, '..', file), join(repo, file))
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
  if (team) {
    mkdirSync(join(repo, 'team'))
    writeFileSync(join(repo, 'team/context.json'), '{}')
    writeFileSync(join(repo, 'scripts/collab-team.sh'), '[[ "$1" == --apply ]]')
  }
  git('add', '.')
  git('-c', 'user.name=Fixture', '-c', 'user.email=fixture@example.org', 'commit', '-qm', 'fixture')
  const release = join(guest, '.local/lib/aico/releases', git('rev-parse', 'HEAD'))
  writeFileSync(join(repo, 'native/lima-host/install-menu.sh'), 'uncommitted')
  writeFileSync(join(repo, 'scripts/committed'), 'uncommitted')
  writeFileSync(join(repo, 'scripts/untracked'), 'private')
  const run = (extra = {}, flags = []) => {
    writeFileSync(bundleFile, JSON.stringify(bundle))
    const result = spawnSync(
      'bash',
      [
        '-c',
        'umask 002; exec bash "$@"',
        'bash',
        'scripts/collab-join.sh',
        '--bundle',
        bundleFile,
        ...flags,
      ],
      { env: { ...env, ...extra }, cwd: repo, encoding: 'utf8' },
    )
    if (bundle.cloudflare.tunnelToken)
      expect(result.stdout + result.stderr).not.toContain(bundle.cloudflare.tunnelToken)
    return result
  }
  return { run, root, guest, config, pins, env, release, bundle }
}

it('refuses an overlong Fleet name before starting guest setup', () => {
  const { run, config, bundle } = fixture()
  bundle.peerName = 'collab-' + 'a'.repeat(26)
  const result = run()
  expect(result.status).not.toBe(0)
  expect(result.stderr).toContain('up to 25')
  expect(existsSync(join(config, 'users.json'))).toBe(false)
})

it('reports managed enrollment pending on fresh and existing guests without granting access', () => {
  const { run, root, bundle, config, pins, release } = fixture()
  // Current managed bundles contain no credentials, even when the invite has a historical peer.
  bundle.fleetMode = 'managed'
  const fresh = run()
  expect(fresh.status, fresh.stderr).toBe(0)
  expect(fresh.stdout).toContain('Fleet enrollment pending for collab-mac')
  expect(fresh.stdout).toContain('Download Mac kit')
  expect(fresh.stdout).not.toContain('aico-peer:')
  expect(read(join(root, 'guest-tools')).trim()).toBe('local')
  expect(statSync(join(release, 'scripts/committed')).mode & 0o077).toBe(0)
  expect(existsSync(join(config, 'fleet.json'))).toBe(false)
  expect(existsSync(pins)).toBe(false)
  expect(existsSync(join(root, 'token-input'))).toBe(false)

  // Older shared-workspace bundles have no mode or peer identity.
  delete bundle.fleetMode
  bundle.remoteHub = { url: 'https://aico.example.org' }
  bundle.cloudflare = {}
  const existing = run({ NO_START: 'yes' }, ['--existing-vm', 'collab-mac'])
  expect(existing.status, existing.stderr).toBe(0)
  expect(existing.stdout).toContain('Verified Aico and Tether inside collab-mac')
  expect(existing.stdout).toContain('Fleet enrollment pending for collab-mac')
  expect(existsSync(pins)).toBe(false)
})

it('honors an explicit standalone install without starting an invited peer tunnel', () => {
  const { run, root, config, pins } = fixture()
  const result = run({}, ['--standalone'])
  expect(result.status, result.stderr).toBe(0)
  expect(result.stdout).toContain('Standalone Aico setup complete')
  expect(result.stdout).not.toContain('Fleet enrollment pending')
  expect(result.stdout).not.toContain('aico-peer:')
  expect(read(join(root, 'guest-tools')).trim()).toBe('local')
  expect(existsSync(join(config, 'fleet.json'))).toBe(false)
  expect(existsSync(pins)).toBe(false)
  expect(existsSync(join(root, 'token-input'))).toBe(false)
})

it('joins from an unmounted Mac directory and produces settings readable by Fleet and Tether', () => {
  const { run, root, guest, config, pins, env, release, bundle } = fixture()
  const result = run()
  expect(result.status, result.stderr).toBe(0)
  const plist = read(join(env.HOME, 'Library/LaunchAgents/com.aico.lima-host.plist'))
  expect(plist).toContain(join(root, 'mac &amp; user/.local/share/aico-lima-host/server.mjs'))
  expect(plist).not.toContain('REPLACE_')
  for (const name of ['AicoMenu.swift', 'install-menu.sh']) {
    expect(read(join(env.HOME, '.local/share/aico-lima-host', name))).toBe(
      read(join(import.meta.dirname, '../native/lima-host', name)),
    )
  }
  expect(result.stdout).toContain(
    'install-menu.sh --guest collab-mac --web-url http://127.0.0.1:3002',
  )
  expect(existsSync(join(env.HOME, 'Applications/Aico VM.app'))).toBe(false)
  expect(readdirSync(join(env.HOME, 'Library/LaunchAgents'))).toEqual(['com.aico.lima-host.plist'])
  expect(existsSync(join(release, 'native/lima-host'))).toBe(false)
  const pairing = result.stdout.match(/^aico-peer:(\S+)$/m)?.[1]
  expect(JSON.parse(Buffer.from(pairing, 'base64url').toString())).toEqual({
    name: 'collab-mac',
    role: 'collaborator',
    dial: true,
  })
  expect(read(join(release, 'scripts/committed'))).toBe('source')
  for (const file of ['.git', 'join bundle.json', 'scripts/untracked', 'scripts/local.db']) {
    expect(existsSync(join(release, file))).toBe(false)
  }
  expect(readdirSync(join(guest, 'tmp'))).toEqual([])
  expect(read(join(root, 'token-input'))).toBe(bundle.cloudflare.tunnelToken)
  expect(read(join(root, 'guest-tools')).trim()).toBe('tunnel')
  expect(read(join(root, 'hook-revision')).trim()).toBe(basename(release))
  expect(readJson(join(config, 'identity.json'))).toEqual(bundle.identity)
  expect(readJson(join(config, 'users.json'))).toEqual(bundle.users)
  const settings = readSettings({ ...env, HOME: guest }, '/control.sock')
  expect(settings?.stateDir).toBe(join(guest, '.local/state/aico'))
  expect(settings?.peers).toMatchObject([
    {
      name: 'collab-linux',
      wan: true,
      peerHub: true,
      dial: true,
      personal: false,
      databases: ['web'],
      syncUsers: ['remote@example.org'],
    },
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

it('stops on an unreadable Lima inventory and resumes an interrupted install without a reset', () => {
  const { run, root, config } = fixture()
  expect(run({ LIST_FAIL: 'yes' }).status).not.toBe(0)
  expect(existsSync(join(root, 'started'))).toBe(false)
  expect(run({ TOOLS_FAIL: 'yes' }).status).not.toBe(0)
  expect(existsSync(join(root, 'started'))).toBe(true)
  expect(existsSync(join(config, 'users.json'))).toBe(false)
  const resumed = run()
  expect(resumed.status, resumed.stderr).toBe(0)
})

it('distinguishes a failed service from a broken Mac port forward', () => {
  const { run } = fixture()
  const down = run({ WEB_DOWN: 'yes' })
  expect(down.status).not.toBe(0)
  expect(down.stderr).toContain('journalctl --user')
  const blocked = run({ FORWARD_DOWN: 'yes' })
  expect(blocked.status).not.toBe(0)
  expect(blocked.stderr).toContain('Mac port')
  expect(blocked.stdout).not.toContain('aico-peer:')
})

it('targets only a prepared running second VM without replacing the Mac dashboard or checking the first VM’s port', () => {
  const { run, root, env, config } = fixture()
  const args = ['--existing-vm', 'collab-mac']
  expect(run({}, args).status).not.toBe(0)
  expect(existsSync(join(root, 'started'))).toBe(false)
  writeFileSync(join(root, 'started'), '')
  expect(run({}, ['--existing-vm', 'collab-other']).status).not.toBe(0)
  expect(run({ GUEST_HOST: 'collab-other' }, args).status).not.toBe(0)
  expect(existsSync(join(config, 'users.json'))).toBe(false)
  const opts = { NO_START: 'yes', FORWARD_DOWN: 'yes' }
  const result = run(opts, args)
  expect(result.status, result.stderr).toBe(0)
  expect(result.stdout).toContain('Verified Aico and Tether inside collab-mac')
  expect(result.stdout).not.toContain('localhost:')
  expect(result.stdout).toContain('aico-peer:')
  expect(existsSync(join(env.HOME, '.local/share/aico-lima-host'))).toBe(false)
  expect(existsSync(join(env.HOME, 'Library/LaunchAgents'))).toBe(false)
  expect(run({ ...opts, WEB_DOWN: 'yes' }, args).status).not.toBe(0)
})

it('keeps local setup independent of Cloudflare and protects existing VM ownership', () => {
  const { run, guest, root, bundle, config } = fixture()
  bundle.remoteHub.name = 'personal'
  bundle.cloudflare.tunnelToken = null
  const first = run()
  expect(first.status, first.stderr).toBe(0)
  expect(read(join(root, 'guest-tools')).trim()).toBe('local')
  expect(existsSync(join(root, 'token-input'))).toBe(false)
  expect(
    read(join(guest, '.config/systemd/user/tether@default.service.d/10-collab.conf')),
  ).toContain('UnsetEnvironment=TETHER_AICO_URL')
  const before = read(join(config, 'users.json'))
  bundle.users.users[0].email = 'someone-else@example.org'
  expect(run().status).not.toBe(0)
  expect(read(join(config, 'users.json'))).toBe(before)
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

it('cannot replace management with web sync, even before approval or after revocation', () => {
  const { run, pins, bundle, config, guest } = fixture()
  expect(run().status).toBe(0)
  const fleet = join(config, 'fleet.json')
  const hosts = join(guest, '.config/tether/hosts.json')
  const granted = readJson(pins)
  granted.pins[0].manage = { guest: bundle.peerName, expiresAt: null }
  granted.usedAskIds = ['consumed']
  writeFileSync(pins, JSON.stringify(granted))
  const verifyNoChanges = () => {
    const before = [pins, fleet, hosts].map(read)
    const result = run()
    expect(result.status).not.toBe(0)
    expect(result.stderr).toContain('web sync')
    expect(result.stdout).not.toContain('aico-peer:')
    expect([pins, fleet, hosts].map(read)).toEqual(before)
  }
  verifyNoChanges()
  const settings = readJson(fleet)
  const manager = settings.peers[0]
  delete manager.syncUsers
  Object.assign(manager, { databases: [], tools: [], dial: false })
  writeFileSync(fleet, JSON.stringify(settings))
  writeFileSync(hosts, '[]')
  verifyNoChanges()
  writeFileSync(pins, JSON.stringify({ pins: [], usedAskIds: ['consumed'] }))
  verifyNoChanges()
})

it('preserves a separate manager while updating an existing web sync peer', () => {
  const { run, pins, bundle, config, guest } = fixture()
  expect(run().status).toBe(0)
  const fleet = join(config, 'fleet.json')
  const settings = readJson(fleet)
  const manager = {
    name: 'manager',
    endpoint: settings.listen,
    peerHub: true,
    personal: false,
    wan: true,
    dial: false,
    databases: [],
    tools: [],
  }
  settings.peers.push(manager)
  writeFileSync(fleet, JSON.stringify(settings))
  const granted = readJson(pins)
  granted.pins.push({
    name: manager.name,
    role: 'collaborator',
    publicKey: key(),
    manage: { guest: bundle.peerName, expiresAt: null },
  })
  granted.usedAskIds = ['consumed']
  writeFileSync(pins, JSON.stringify(granted))
  expect(run().status).toBe(0)
  expect(readJson(pins)).toEqual(granted)
  expect(readJson(fleet).peers).toEqual(settings.peers)
  expect(readJson(join(guest, '.config/tether/hosts.json')).map((h) => h.name)).toEqual([
    bundle.remoteHub.name,
  ])
})

it('never sends the bundle to a VM with host mounts or links a personal hub', () => {
  const { run, root, config, guest, pins, release, bundle } = fixture()
  expect(run({ MOUNTED: 'virtiofs' }).status).not.toBe(0)
  expect(run({ SSH_AUTH_SOCK: '/tmp/ssh' }).status).not.toBe(0)
  expect(run({ FOREIGN_VM: 'yes' }).status).not.toBe(0)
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
  expect(template).toMatch(/^ {2}forwardAgent: false$/m)
  expect(template).toContain('guestIPMustBeZero: false\n    proto: any\n    ignore: true')
  const provision = template.split('    script: |\n')[1].replace(/^ {6}/gm, '')
  execFileSync('bash', ['-n'], { input: provision })
})

it('repairs missing GitHub and Go tools and avoids package downloads on a prepared guest', () => {
  const bin = mkdtempSync(join(tmpdir(), 'collab-tools-'))
  roots.push(bin)
  const stub = (name, script = 'exit 0') =>
    writeFileSync(join(bin, name), `#!/bin/bash\n${script}\n`, { mode: 0o755 })
  for (const tool of [
    'curl',
    'git',
    'jq',
    'tmux',
    'openssl',
    'make',
    'g++',
    'python3',
    'caddy',
    'systemctl',
    'npm',
    'node',
  ])
    stub(tool)
  stub('apt-get', 'echo "$*"')
  const prepare = () =>
    execFileSync('/bin/bash', [join(import.meta.dirname, 'collab-guest.sh'), 'local', '1.26'], {
      env: { PATH: bin },
      encoding: 'utf8',
    })
  expect(prepare()).toContain('git gh ripgrep')
  stub('gh')
  stub('rg')
  stub('dpkg-query', 'echo "deinstall ok config-files"')
  expect(prepare()).toContain('golang-1.26-go')
  stub('dpkg-query', '[[ "$3" == golang-1.26-go ]] && echo "install ok installed"')
  expect(prepare()).toContain('restic')
  stub('restic')
  expect(prepare()).toBe('')
})

it('gives the guest services a local browser on first startup', () => {
  const { run, guest } = fixture(true)
  const result = run()
  expect(result.status, result.stderr).toBe(0)
  for (const service of ['tether@default', 'aico-web']) {
    const conf = read(join(guest, '.config/systemd/user', service + '.service.d/10-collab.conf'))
    expect(conf).toContain('ST_BROWSER_LOCAL_CHROME=/snap/bin/chromium')
    expect(conf).toContain('ST_BROWSER_DISABLE_DEFAULT_VM_HOST=1')
  }
})
