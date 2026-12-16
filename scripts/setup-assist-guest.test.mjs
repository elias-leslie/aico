// st check vitest -- --config scripts/vitest.config.mjs scripts/setup-assist-guest.test.mjs
import { execFileSync, spawnSync } from 'node:child_process'
import { createHash, generateKeyPairSync, sign, X509Certificate } from 'node:crypto'
import {
  existsSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  rmSync,
  symlinkSync,
  writeFileSync,
} from 'node:fs'
import { tmpdir } from 'node:os'
import { dirname, join } from 'node:path'
import { expect, it, onTestFinished } from 'vitest'

const script = 'setup-assist-guest.mjs'
const release = 'collab-release.json'
const invite = 'project-records.json'
const sha = (bytes) => createHash('sha256').update(bytes).digest('hex')
const read = (path) => readFileSync(path, 'utf8')
const put = (path, bytes, mode = 0o600) => {
  mkdirSync(dirname(path), { recursive: true })
  writeFileSync(path, bytes, { mode })
}

function fixture() {
  const root = mkdtempSync(join(tmpdir(), 'assist-guest-'))
  onTestFinished(() => rmSync(root, { recursive: true, force: true }))
  const home = join(root, 'home')
  const cwd = join(root, 'extracted')
  const bin = join(home, '.local/bin')
  const settings = join(home, '.config/aico')
  const state = join(home, '.local/state/aico')
  const records = join(settings, invite)
  mkdirSync(cwd, { mode: 0o700 })
  put(join(cwd, script), read(join(import.meta.dirname, script)))
  const { publicKey, privateKey } = generateKeyPairSync('ed25519')
  const keys = [publicKey.export({ format: 'der', type: 'spki' }).toString('base64')]
  const seal = (doc) => {
    const payload = JSON.stringify(doc)
    const signature = sign(null, Buffer.from(doc.format + '\n' + payload), privateKey).toString(
      'base64',
    )
    return JSON.stringify({ payload, signature })
  }
  put(join(home, 'workspaces/handoffs/My-Kit/Updates.json'), JSON.stringify({ keys }))
  put(
    join(home, '.config/systemd/user/aico-web.service.d/10-collab.conf'),
    '[Service]\nEnvironment=AICO_HOST_NAME=collab-mac\n',
  )
  const cert = execFileSync(
    'openssl',
    [
      'req',
      '-new',
      '-x509',
      '-newkey',
      'ed25519',
      '-nodes',
      '-subj',
      '/CN=test',
      '-keyout',
      '/dev/null',
    ],
    { stdio: ['ignore', 'pipe', 'ignore'] },
  )
  put(join(state, 'fleet-cert.pem'), cert)
  const local = new X509Certificate(cert).publicKey
    .export({ format: 'der', type: 'spki' })
    .toString('base64')
  const peer = { publicKey: local, authors: ['sam'], role: 'editor' }
  const plan = {
    format: 'aico-setup-connect-v1',
    hub: 'https://aico.example',
    project: 'site',
    vm: 'collab-mac',
    kit: 'My-Kit',
    login: 'sam-gh',
    accountId: 2,
    repo: 'Example/records',
    repoId: 3,
    helperSha256: 'f'.repeat(64),
  }
  const project = {
    repoUrl: 'https://github.com/' + plan.repo,
    repoId: plan.repoId,
    patLoginName: 'site-records',
    owner: 'sam',
    devices: {
      main: { publicKey: keys[0], hubUrl: plan.hub, role: 'editor', authors: ['owner'] },
      'collab-mac': peer,
    },
    members: {},
  }
  const invitation = JSON.stringify({ projects: { site: project } })
  put(join(cwd, invite), invitation)
  plan.code = sha(invitation).slice(0, 16).toUpperCase().match(/.{4}/g).join('-')
  const asset = sha('archive') + '.tar.gz'
  put(join(cwd, asset), 'archive')
  const commit = 'b'.repeat(40)
  put(
    join(cwd, release),
    seal({
      format: 'aico-collab-release-v1',
      sha256: sha('archive'),
      commit,
      size: 7,
      sequence: 4,
      platforms: [process.platform + '-' + process.arch],
    }),
  )
  plan.files = Object.fromEntries(
    [script, release, asset, invite].map((name) => [name, sha(read(join(cwd, name)))]),
  )
  const pack = () => put(join(cwd, 'connect.json'), seal(plan))
  pack()
  const installed = JSON.stringify({
    projects: {
      site: {
        ...project,
        patLoginName: undefined,
        githubCli: { login: plan.login, id: plan.accountId },
      },
    },
  })
  function stub(name, script) {
    put(join(bin, name), '#!/bin/bash\nset -eu\necho "$*" >> "$HOME/log"\n' + script, 0o700)
  }
  stub(
    'gh',
    `
    [[ -z ${'$'}{GH_TOKEN:-} && -z ${'$'}{GITHUB_TOKEN:-} && -z ${'$'}{GH_HOST:-} ]]
    [[ "$*" == 'api --hostname github.com user' ]] && { echo '{"login":"sam-gh","id":2}'; exit; }
    [[ "$*" == 'api --hostname github.com repos/Example/records' ]]
    echo '{"id":3,"full_name":"Example/records","permissions":{"push":true},"private":true,"fork":false,"archived":false}'
  `,
  )
  stub(
    'tether',
    `
    [[ "$*" == '--json sessions list' ]]
    if test -f busy; then echo '{"items":[{"status":"idle"}]}'; else echo '{"items":[{"host":"remote"}]}'; fi
  `,
  )
  stub(
    'st',
    `
    case "$*" in
    '-P site records --help') if test -e new; then echo --github-cli; else echo 'old version'; fi ;;
    'collab-release enable --config '*)
      [[ "$5 $6" == '--mode manual' ]]
      mkdir -p .config/aico .local/state/aico/collab-release
      cp "$4" .config/aico/collab-release.json
      echo '{"mode":"manual"}' >.local/state/aico/collab-release/mode.json
      echo '{"state":"Ready to update","availableCommit":"${commit}"}' ;;
    'collab-release update')
      if test -f defer; then echo '{"state":"Deferred"}'; exit; fi
      touch new
      echo '{"state":"Current","installedCommit":"${commit}","installedSequence":4}' ;;
    '-P site records device') echo '{"name":"collab-mac","publicKey":"${local}"}' ;;
    '-P site records enroll '*)
      [[ "$6 $7 $8" == '--code ${plan.code} --github-cli' && -f "$5" ]]
      mkdir -p .config/aico
      echo '${installed}' >.config/aico/project-records.json ;;
    '-P site records sync')
      if test -e pending; then echo '{"enabled":true,"canEdit":true,"author":"sam","pending":1,"state":"saved"}'
      else echo '{"enabled":true,"canEdit":true,"author":"sam","pending":0,"state":"published"}'; fi ;;
    *) exit 1 ;;
    esac
  `,
  )
  const run = (expected) => {
    const child = spawnSync(process.execPath, [script], {
      cwd,
      encoding: 'utf8',
      env: {
        HOME: home,
        PATH: '/usr/bin:/bin',
        GH_TOKEN: 'temporary',
        GITHUB_TOKEN: 'transient',
        GH_HOST: 'elsewhere',
      },
    })
    expect(child.stderr).toBe('')
    expect(child.stdout).toBe(expected + '\n')
    expect(child.status).toBe(expected === 'Connected and synced.' ? 0 : 1)
  }
  const calls = () => (existsSync(join(home, 'log')) ? read(join(home, 'log')) : '')
  return {
    run,
    calls,
    home,
    cwd,
    settings,
    state,
    records,
    invitation,
    installed,
    asset,
    plan,
    pack,
    stub,
  }
}

it('updates an idle guest with the original pin, pairs the preinstalled invitation and confirms sync', () => {
  const f = fixture()
  put(f.records, f.invitation)
  f.run('Connected and synced.')
  expect(read(f.records).trim()).toBe(f.installed)
  f.run('Connected and synced.')
  expect(f.calls().match(/collab-release enable/g)).toHaveLength(1)
  expect(f.calls().match(/records enroll/g)).toHaveLength(1)
  expect(f.calls().match(/records sync/g)).toHaveLength(2)
})

it('preserves existing channels on capable guests and refuses conflicting projects', () => {
  const f = fixture()
  const channel = join(f.settings, release)
  put(channel, '{"directory":"other"}')
  f.run('Existing settings.')
  put(join(f.home, 'new'), '')
  f.run('Connected and synced.')
  expect(read(channel)).toBe('{"directory":"other"}')
  expect(f.calls()).not.toContain('collab-release')
  put(f.records, '{"projects":{"site":{"owner":"other"}}}')
  f.run('Existing settings.')
  expect(read(f.records)).toContain('other')
})

it('keeps busy sessions and pins, including a dangling symlink, and resumes a deferred local update', () => {
  const f = fixture()
  const pin = join(f.settings, 'release-pin.json')
  mkdirSync(f.settings, { recursive: true })
  symlinkSync('missing', pin)
  f.run('Existing settings.')
  rmSync(pin)
  const busy = join(f.home, 'busy')
  put(busy, '')
  f.run('Deferred.')
  expect(f.calls()).not.toContain('collab-release')
  rmSync(busy)
  const defer = join(f.home, 'defer')
  put(defer, '')
  f.run('Deferred.')
  expect(existsSync(f.records)).toBe(false)
  rmSync(defer)
  f.run('Connected and synced.')
  expect(f.calls().match(/collab-release enable/g)).toHaveLength(1)
})

it('rejects a changed envelope, manifest or archive before running subprocesses', () => {
  const f = fixture()
  const path = join(f.cwd, 'connect.json')
  put(path, read(path).replace('sam-gh', 'bad-gh'))
  f.run('Invalid package.')
  f.pack()
  put(join(f.cwd, f.asset), 'altered')
  f.run('Invalid package.')
  put(join(f.cwd, f.asset), 'archive')
  const manifest = join(f.cwd, release)
  put(manifest, read(manifest).replace('bbb', 'aaa'))
  f.plan.files[release] = sha(read(manifest))
  f.pack()
  f.run('Invalid package.')
  expect(f.calls()).toBe('')
})

it('rejects the wrong device, repository or account before updating', () => {
  const f = fixture()
  f.plan.accountId = 7
  f.pack()
  f.run('Login required.')
  f.plan.accountId = 2
  f.pack()
  f.stub('gh', `if [[ "$4" == user ]]; then echo '{"login":"sam-gh","id":2}'; else echo '{}'; fi`)
  f.run('Repository unavailable.')
  f.plan.vm = 'collab-other'
  f.pack()
  f.run('Wrong device.')
  expect(f.calls()).not.toContain('collab-release')
})

it('never echoes command diagnostics', () => {
  const f = fixture()
  f.stub('gh', 'echo private-output; echo private-error >&2; exit 1')
  f.run('Login required.')
  expect(f.calls()).not.toContain('collab-release')
})

it('does not signal success until the enrolled project reports a clean sync', () => {
  const f = fixture()
  put(join(f.home, 'pending'), '')
  f.run('Sync failed.')
  expect(f.calls()).toContain('records sync')
})
