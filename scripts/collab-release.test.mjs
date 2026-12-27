// st check vitest -- --config scripts/vitest.config.mjs scripts/collab-release.test.mjs
import { execFileSync, spawnSync } from 'node:child_process'
import { createHash, generateKeyPairSync, sign } from 'node:crypto'
import {
  appendFileSync,
  existsSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  realpathSync,
  renameSync,
  rmSync,
  statSync,
  symlinkSync,
  writeFileSync,
} from 'node:fs'
import { tmpdir } from 'node:os'
import { dirname, join } from 'node:path'
import { afterEach, expect, it } from 'vitest'

const updater = join(import.meta.dirname, 'collab-release.py')
const read = (p) => readFileSync(p, 'utf8')
const json = (p) => JSON.parse(read(p))
const put = (path, body, mode = 0o600) => {
  mkdirSync(dirname(path), { recursive: true })
  writeFileSync(path, body, { mode })
}
const roots = []
afterEach(() => {
  for (const root of roots.splice(0)) rmSync(root, { recursive: true, force: true })
})

function fixture(omitBundle = '', reviewed = '', hasImporter = Boolean(reviewed)) {
  const dir = mkdtempSync(join(tmpdir(), 'release-'))
  roots.push(dir)
  const home = join(dir, 'guest')
  const repo = join(dir, 'source')
  const channel = join(dir, 'channel')
  const config = join(dir, 'config.json')
  const team = join(dir, 'team')
  const tools = join(dir, 'tools')
  const state = join(home, '.local/state/aico/collab-release')
  const current = join(home, '.local/lib/aico/collab/current')
  const log = join(home, 'calls')
  const original = join(home, '.local/lib/tether/original')
  const manifest = join(channel, 'collab-release.json')
  const key = join(dir, 'signer')
  const { publicKey, privateKey } = generateKeyPairSync('ed25519')
  const keys = [publicKey.export({ format: 'der', type: 'spki' }).toString('base64')]
  put(key, privateKey.export({ type: 'pkcs8', format: 'pem' }))
  put(config, JSON.stringify({ keys, directory: channel }))
  put(join(team, 'context.json'), '{}')
  put(join(team, 'toolkit/manifest.json'), '{}')
  put(join(team, 'toolkit/skills/project/SKILL.md'), 'reviewed team standard')
  put(original, 'old')
  put(join(home, '.config/aico/identity.json'), '{"runtime":{"backend_port":3012}}')
  put(join(home, '.config/aico/users.json'), '{"users":[]}')
  const stub = (name, script) =>
    put(join(tools, name), '#!/bin/bash\nset -eu\n' + script + '\n', 0o755)
  stub(
    'systemctl',
    `[[ "$1 $2" == "--user --no-ask-password" ]]
echo "$*" >> "$HOME/calls"
if [[ "$3" == restart && -e "$HOME/resumed" ]]; then touch "$HOME/replaced"; fi
if [[ "$3" == restart && -e "$HOME/start-on-restart" ]]; then touch "$HOME/busy"; fi
if [[ "$3" == is-active && "$5" == aico-jobs.service && -f "$HOME/inactive-jobs" ]]; then
  rm "$HOME/inactive-jobs"
  echo "private diagnostic" >&2
  exit 3
fi`,
  )
  stub('gitleaks', '[[ "$1" == dir ]]')
  stub('systemd-run', 'exit 1')
  stub('go', 'echo go1.26.1')
  stub(
    'curl',
    `[[ "$*" == *"127.0.0.1:3012/health" ]]
if [[ -f "$HOME/fail" ]]; then rm "$HOME/fail"; exit 1; fi
echo '{"service":"aico-web","status":"healthy","tether":{"status":"healthy"}}'`,
  )
  const tether = `#!/bin/bash
if [[ "$*" == "--json sessions diagnostics abcd1234" ]]; then
  if [[ -e "$HOME/replaced" ]]; then sed 's/%1/%2/g' "$HOME/pane"; else cat "$HOME/pane"; fi
  exit
fi
current='{"id":"abcd1234","tool":"codex","status":"running","generation":"generation","ownershipId":"actor","lifecycleVersion":1,"tmux":{"serverId":"abcd5678","sessionId":"$1","paneId":"%1"}}'
conversation=example
report='{"boot_id":"boot","restore_boot_id":"boot","restore_started_at":1,"restore_finished_at":1,"restored":[],"pending":[],"failed":[]}'
if [[ -e "$HOME/waiting-id" ]]; then conversation=''; fi
if [[ -e "$HOME/replaced" ]]; then
  current=$(echo "$current" | sed 's/%1/%2/')
  report='{"boot_id":"boot","restore_boot_id":"boot","restore_started_at":2,"restore_finished_at":3,"pending":[],"failed":[],"restored":[{"id":"abcd1234","resumed":true}]}'
  if [[ -e "$HOME/recovering" ]]; then report='{"boot_id":"boot","restore_boot_id":"boot","restore_started_at":2,"pending":[{"id":"abcd1234"}],"failed":[],"restored":[]}'; fi
  if [[ -e "$HOME/stale" ]]; then report=$(echo "$report" | sed 's/started_at":2/started_at":1/'); fi
  if [[ -e "$HOME/wrong-session" ]]; then conversation=other; fi
fi
if [[ "$*" == "--json recovery status" ]]; then
  if [[ -e "$HOME/held" ]]; then echo '{"sessions":[{"id":"abcd1234","state":"held"}]}'; else echo '{"sessions":[]}'; fi
  exit
fi
if [[ "$*" == "--json reboot status" ]]; then echo "$report"; exit; fi
if [[ "$*" == "--json sessions get abcd1234" ]]; then echo "$current" | sed 's/}$/,"resumeId":"'"$conversation"'"}/'; exit; fi
[[ "$*" == "--json sessions list" ]] || exit 2
if [[ -f "$HOME/pane" && ! -f "$HOME/busy" ]]; then
  printf '{"items":[%s]}' "$current"
  exit
fi
if [[ -f "$HOME/busy" ]]; then echo '{"items":[{}]}'; else echo '{"items":[{"host":"peer","status":"running"},{"host":null,"status":"ended"}]}'; fi`
  put(join(home, '.local/bin/tether'), tether, 0o755)
  const src = (name, body, mode) => put(join(repo, name), body, mode)
  for (const name of [
    'docs/collab/lima-collab.yaml',
    'scripts/collab-join.sh',
    'scripts/collab-guest.sh',
    'native/lima-host/aico-vm.5s.sh',
    'native/lima-host/com.aico.lima-host.plist.example',
    'native/lima-host/lima-host.mjs',
    'native/lima-host/server.mjs',
    'native/host-steward/aico_cli/bundle.py',
    'native/hook/main.go',
    'packages/cli/scripts/aico',
    'packages/tether/scripts/install-release.sh',
    'packages/tether/integrations/pi/model-guard.ts',
    'packages/tether/deploy/tether@.service',
    'packages/web-frontend/scripts/ui-kit-assets.mjs',
    'scripts/systemd/aico-jobs.service',
    'scripts/systemd/aico-web.service',
    'scripts/collab-toolkit.py',
    'scripts/collab-toolkit.json',
    'scripts/collab-adapters.sh',
  ])
    src(name, 'placeholder')
  for (const name of ['native/lima-host/AicoMenu.swift', 'native/lima-host/install-menu.sh'])
    src(name, read(join(import.meta.dirname, '..', name)), name.endsWith('.sh') ? 0o755 : 0o644)
  src('packages/fleet/src/secrets.ts', 'source code')
  src('package.json', '{}')
  src('package-lock.json', '{"packages":{}}')
  src('scripts/collab-release.py', read(updater))
  if (hasImporter)
    src('scripts/collab_primer.py', read(join(import.meta.dirname, 'collab_primer.py')))
  if (reviewed) {
    src(
      'docs/desktop-recovery/approved.json',
      JSON.stringify({
        project: 'site',
        files: { 'PROJECT-PRIMER.md': createHash('sha256').update(reviewed).digest('hex') },
      }),
    )
  }
  src('native/hook/go.mod', 'module aico/hook\n\ngo 1.26\n')
  src('native/st-sdk/tools_run.py', 'import os,sys\nos.execvp(sys.argv[4],sys.argv[4:])')
  src('packages/tether/bin/tether', tether, 0o755)
  src('packages/jobs/data/jobs.json', '{"jobs":["workstation"]}')
  src(
    'packages/cli/data/extensions.json',
    '{"bindings":[{"namespace":"browser"},{"namespace":"other"}]}',
  )
  for (const name of ['private.db', '.env', 'credentials.json', 'id_ed25519', 'test.test.ts'])
    src('packages/demo/' + name, 'excluded')
  src(
    'scripts/install.sh',
    `set -eu
[[ "$1" == --skip-systemd && "$HOME" != "$PWD"/* && "$(dirname "$HOME")" == "$(dirname "$PWD")" ]]
mkdir -p "$HOME/.local/lib/tether/"{bin,dist} packages/web-frontend/out
cp packages/tether/bin/tether "$HOME/.local/lib/tether/bin"
touch "$HOME/.local/lib/tether/dist/tether.mjs" packages/web-frontend/out/index.html
for name in cli jobs ops web-server; do
  mkdir -p "packages/$name/dist"
  touch "packages/$name/dist/aico-\${name%-server}.mjs"
done
touch packages/web-server/dist/aico-web-cli.mjs packages/web-server/dist/aico-caretaker.mjs
${omitBundle ? `rm -f "packages/web-server/dist/${omitBundle}"` : ''}`,
  )
  src(
    'native/hook/install.sh',
    `set -eu
[[ "$1" == --binary-only && "$HOME" != "$PWD"/* && "$(dirname "$HOME")" == "$(dirname "$PWD")" ]]
mkdir -p "$HOME/.local/lib/aico/hook/current" "$HOME/.local/bin"
guard="$HOME/.local/lib/aico/hook/current/aico-hook"
cat > "$guard" <<'GUARD'
#!/bin/bash
if grep -q "git push"; then echo '{"hookSpecificOutput":{"permissionDecision":"deny"}}'; else echo '{}'; fi
GUARD
chmod +x "$guard"
ln -s "$guard" "$HOME/.local/bin/aico-hook"`,
  )
  src(
    'scripts/collab-team.sh',
    `[[ "$2" == "$PWD/team" && "$3" == --root && "$4" == "$PWD" ]] || exit 1
echo "$1" >> "$HOME/calls"
if [[ "$1" == --preflight && -f "$HOME/waiting-id" ]]; then rm "$HOME/waiting-id"; fi
if [[ "$1" == --preflight && -f "$HOME/race" ]]; then touch "$HOME/busy"; fi
if [[ "$1" == --preflight && -f "$HOME/no-snap" ]]; then exit 1; fi
if [[ "$1" == --apply && -f "$HOME/fail-team" ]]; then exit 1; fi`,
  )
  const env = {
    HOME: home,
    PATH: [tools, dirname(process.execPath), '/usr/bin', '/bin'].join(':'),
    GIT_CONFIG_GLOBAL: '/dev/null',
    GIT_CONFIG_NOSYSTEM: '1',
    GH_TOKEN: 'unrelated-project-login',
  }
  const git = (...args) => execFileSync('git', args, { cwd: repo, env, encoding: 'utf8' }).trim()
  git('init', '--quiet', '--template=')
  git('add', '.')
  git('-c', 'user.name=Fixture', '-c', 'user.email=fixture@example.org', 'commit', '-qm', 'fixture')
  const commit = git('rev-parse', 'HEAD')
  src('packages/demo/untracked', 'not committed')
  const run = (...args) => {
    const r = spawnSync('python3', [updater, ...args], { cwd: repo, env, encoding: 'utf8' })
    expect(r.stderr + r.stdout).not.toContain(env.GH_TOKEN)
    const result = JSON.parse(r.stdout)
    expect(r.status, r.stderr + r.stdout).toBe(
      result.state === 'Fault' && args[0] !== 'status' && !result.canceled ? 1 : 0,
    )
    return result
  }
  const pack = (seq) =>
    run(
      'pack',
      '--sequence',
      String(seq),
      '--commit',
      commit,
      '--out',
      channel,
      '--signing-key',
      key,
      '--team',
      team,
    )
  const enable = (mode = 'auto') => run('enable', '--config', config, '--mode', mode)
  const enableDefault = () => run('enable', '--config', config)
  const resign = (fields) => {
    const payload = JSON.stringify({ ...JSON.parse(json(manifest).payload), ...fields })
    const signature = sign(null, Buffer.from('aico-collab-release-v1\n' + payload), privateKey)
    put(manifest, JSON.stringify({ payload, signature: signature.toString('base64') }))
  }
  return {
    home,
    repo,
    env,
    pack,
    enable,
    enableDefault,
    run,
    team,
    channel,
    manifest,
    config,
    keys,
    state,
    original,
    current,
    log,
    stub,
    resign,
    commit,
  }
}

const primer = (text) =>
  JSON.stringify({
    project: 'site',
    sha256: createHash('sha256').update(text).digest('hex'),
    text,
  }) + '\n'

it('skips a pre-importer commit before reading its pinned project but rejects invalid revisions', () => {
  const { pack, team, repo, commit, env } = fixture('', 'Public summary', false)
  put(join(team, 'context.json'), JSON.stringify({ project: 'site' }))
  const importer = join(import.meta.dirname, 'collab_primer.py')
  put(join(repo, 'scripts/collab_primer.py'), read(importer))
  const prepare = (revision) =>
    spawnSync('python3', ['-I', importer, '--pack', team, repo, revision], { env })
  const tree = execFileSync('git', ['rev-parse', 'HEAD^{tree}'], {
    cwd: repo,
    env,
    encoding: 'utf8',
  }).trim()
  for (const revision of [tree, 'f'.repeat(40), 'malformed']) {
    expect(prepare(revision).status).not.toBe(0)
  }
  expect(prepare(commit).status).toBe(0)
  expect(existsSync(join(team, 'primer.json'))).toBe(false)
  expect(pack(12).sha256).toMatch(/^[0-9a-f]{64}$/)
  put(join(team, 'primer.json'), primer('Public summary'))
  expect(pack(12).state).toBe('Fault')
})

it('rejects a primer-aware release missing its approval file', () => {
  const { pack, team } = fixture('', '', true)
  put(join(team, 'context.json'), JSON.stringify({ project: 'site' }))
  expect(pack(13).state).toBe('Fault')
})

it('requires the exact public primer pinned in the signed source commit', () => {
  const { pack, team, repo, enable, current } = fixture('', 'Public summary')
  put(join(team, 'context.json'), JSON.stringify({ project: 'site' }))
  const file = join(team, 'primer.json')
  expect(pack(12).state).toBe('Fault')
  put(join(repo, 'docs/desktop-recovery/approved.json'), '{}')
  put(file, primer('Unreviewed replacement'))
  expect(pack(12).state).toBe('Fault')
  put(file, primer('Public summary'))
  put(join(team, 'context.json'), JSON.stringify({ project: 'other' }))
  expect(pack(12).state).toBe('Fault')
  put(join(team, 'context.json'), JSON.stringify({ project: 'site' }))
  expect(pack(13).sha256).toMatch(/^[0-9a-f]{64}$/)
  enable()
  expect(read(join(current, 'team/primer.json'))).toBe(primer('Public summary'))
  expect(existsSync(join(current, 'docs/desktop-recovery/approved.json'))).toBe(false)
})

it('includes the optional menu sources and selected Team settings in the Mac bootstrap bundle', () => {
  const { home, repo, team, env, commit } = fixture('', 'Public summary')
  const drive = { projects: { site: { folderId: '1folder-A' } } }
  const relay = { projects: { site: { repoId: 123, origin: 'https://relay.example.org' } } }
  put(join(team, 'context.json'), JSON.stringify({ project: 'site' }))
  put(join(team, 'team-drive.json'), JSON.stringify(drive))
  put(join(team, 'team-relay.json'), JSON.stringify(relay))
  put(join(team, 'primer.json'), primer('Public summary'))
  const bundle = join(home, 'Aico.bundle')
  const packer = join(import.meta.dirname, 'collab-bundle.py')
  execFileSync('python3', ['-B', packer, '--commit', commit, '--team', team, '--out', bundle], {
    cwd: repo,
    env,
  })
  const checkout = join(home, 'checkout')
  execFileSync('git', ['clone', '--quiet', '--template=', bundle, checkout], { env })
  expect(json(join(checkout, 'team/team-drive.json'))).toEqual(drive)
  expect(json(join(checkout, 'team/team-relay.json'))).toEqual(relay)
  expect(read(join(checkout, 'team/primer.json'))).toBe(primer('Public summary'))
  expect(existsSync(join(checkout, 'docs/desktop-recovery'))).toBe(false)
  for (const name of ['AicoMenu.swift', 'install-menu.sh']) {
    expect(read(join(checkout, 'native/lima-host', name))).toBe(
      read(join(import.meta.dirname, '../native/lima-host', name)),
    )
  }
  execFileSync('bash', ['-n', join(checkout, 'native/lima-host/install-menu.sh')])
})

it('rechecks the project, folder and relay before signing a prepared Team export', () => {
  const { pack, team } = fixture()
  put(join(team, 'context.json'), JSON.stringify({ project: 'site' }))
  const drive = { folderId: '1folder-A' }
  const relay = { repoId: 123, origin: 'https://relay.example.org' }
  for (const [name, valid, invalid] of [
    [
      'team-drive.json',
      drive,
      [
        { ...drive, token: 'fixture-private' },
        { folderId: `ghp_${'x'.repeat(35)}` },
        { folderId: 'root' },
        { folderId: 'https://drive.google.com/drive/folders/example' },
        { folderId: '1folder?resourcekey=fixture-private' },
        { folderId: '../fixture-private' },
      ],
    ],
    [
      'team-relay.json',
      relay,
      [
        { ...relay, token: 'fixture-private' },
        { ...relay, origin: 'http://relay.example.org' },
        { ...relay, origin: 'https://relay.internal' },
        { ...relay, origin: 'https://127.0.0.1' },
        { ...relay, origin: 'https://fixture:fixture-private@example.org' },
        { ...relay, origin: 'https://relay.example.org/?key=fixture-private' },
        { ...relay, repoId: true },
        { ...relay, repoId: 0 },
        { ...relay, repoId: Number.MAX_SAFE_INTEGER + 1 },
      ],
    ],
  ]) {
    const path = join(team, name)
    for (const projects of [
      { site: valid, other: valid },
      { other: valid },
      ...invalid.map((site) => ({ site })),
    ]) {
      put(path, JSON.stringify({ projects }))
      const result = pack(1)
      expect(result.state).toBe('Fault')
      expect(result.detail).not.toContain('fixture-private')
    }
    rmSync(path)
  }
})

it('switches Team settings with the signed release and leaves guest overrides untouched', () => {
  const { pack, enable, run, team, current, home } = fixture()
  put(join(team, 'context.json'), JSON.stringify({ project: 'site' }))
  const drive = { projects: { site: { folderId: '1folder-A' } } }
  const relay = { projects: { site: { repoId: 123, origin: 'https://relay.example.org' } } }
  const settings = { 'team-drive.json': drive, 'team-relay.json': relay }
  for (const [name, data] of Object.entries(settings)) {
    put(join(team, name), JSON.stringify(data))
    put(join(home, '.config/aico', name), 'guest override')
  }
  expect(pack(1).sha256).toMatch(/^[0-9a-f]{64}$/)
  expect(enable().state).toBe('Current')
  for (const [name, data] of Object.entries(settings)) {
    expect(json(join(current, 'team', name))).toEqual(data)
    expect(read(join(home, '.config/aico', name))).toBe('guest override')
    rmSync(join(team, name))
  }
  expect(pack(2).sha256).toMatch(/^[0-9a-f]{64}$/)
  expect(run('update').installedSequence).toBe(2)
  for (const name of Object.keys(settings))
    expect(existsSync(join(current, 'team', name))).toBe(false)
  expect(run('rollback').installedSequence).toBe(1)
  for (const [name, data] of Object.entries(settings)) {
    expect(json(join(current, 'team', name))).toEqual(data)
    expect(read(join(home, '.config/aico', name))).toBe('guest override')
  }
})

it('includes only valid selected-project preview presets in the signed guest release', () => {
  const { pack, enable, team, current } = fixture()
  put(join(team, 'context.json'), JSON.stringify({ project: 'site' }))
  const path = join(team, 'review-sites.json')
  const site = { name: 'Preview', origin: 'https://preview.example.org', branch: 'review/landing' }
  for (const projects of [
    { site: [site], other: [site] },
    { other: [site] },
    { site: [{ ...site, origin: 'https://fixture:private@example.org' }] },
    { site: [{ ...site, origin: 'https://preview.example.org?a=b' }] },
    { site: [{ ...site, origin: 'https://preview.internal' }] },
    { site: [{ ...site, name: 'Authorization: fixture-private' }] },
    { site: [{ ...site, token: 'fixture-private' }] },
  ]) {
    put(path, JSON.stringify({ projects }))
    const result = pack(1)
    expect(result.state).toBe('Fault')
    expect(result.detail).not.toContain('fixture-private')
  }

  const presets = { projects: { site: [site] } }
  put(path, JSON.stringify(presets))
  expect(pack(1).sha256).toMatch(/^[0-9a-f]{64}$/)
  expect(enable().state).toBe('Current')
  expect(json(join(current, 'team/review-sites.json'))).toEqual(presets)
})

it('keeps a hosted takeover separate from the old signed receipt and queued install', () => {
  const { run, pack, enable, home, state, log, current } = fixture()
  const root = join(home, '.local/lib/aico')
  const ops = join(root, 'ops')
  const hosted = 'b'.repeat(40)
  const release = join(root, 'releases', hosted)
  mkdirSync(release, { recursive: true })
  // A pre-enrollment standalone install is a valid first migration.
  symlinkSync(release, ops)
  pack(1)
  expect(enable().state).toBe('Current')
  const original = realpathSync(current)
  pack(2)
  const { availableDigest } = run('check')
  put(join(home, 'busy'), '')
  expect(run('install-when-idle', '--digest', availableDigest).state).toBe('Deferred')
  rmSync(join(home, 'busy'))
  const receipt = read(join(state, 'active.json'))
  const calls = read(log)
  rmSync(ops)
  symlinkSync(release, ops)
  for (const action of ['status', 'check', 'timer']) {
    expect(run(action)).toMatchObject({
      managedByWorkstation: true,
      state: 'Disabled',
      enabled: false,
      installed: null,
      installedSequence: null,
      installedCommit: hosted,
      available: null,
      availableDigest: null,
      queuedInstall: null,
      canRollback: false,
    })
  }
  for (const action of ['update', 'install-when-idle', 'rollback']) {
    expect(run(action)).toMatchObject({
      state: 'Fault',
      detail: expect.stringMatching(/workstation/i),
    })
  }
  expect(enable().state).toBe('Fault')
  expect(read(log)).toBe(calls)
  expect(realpathSync(ops)).toBe(release)
  expect(realpathSync(current)).toBe(original)
  expect(read(join(state, 'active.json'))).toBe(receipt)
  expect(run('mode', 'auto').state).toBe('Fault')
  expect(run('mode', 'pinned')).toMatchObject({ state: 'Pinned', pinnedVersion: hosted })
  expect(run('timer')).toMatchObject({ state: 'Pinned', installedCommit: hosted })
  expect(run('mode', 'manual')).toMatchObject({ state: 'Disabled', installedCommit: hosted })
  expect(json(join(state, 'queued-install.json')).digest).toBe(availableDigest)
})

it('signs a portable commit, switches the guest once, rolls back and disables the triggers', () => {
  const { run, pack, enable, home, channel, current, state, log, original, commit } = fixture()
  expect(run('status')).toMatchObject({ state: 'Disabled', enabled: false, mode: 'disabled' })
  const first = pack(1)
  expect(first.sha256, first.detail).toMatch(/^[0-9a-f]{64}$/)
  expect(pack(1)).toEqual(first)
  const result = enable()
  expect(result.state, result.detail).toBe('Current')
  expect(result.mode).toBe('auto')
  expect(result.installedCommit).toBe(commit)
  expect(result.installedSequence).toBe(1)
  expect(json(join(current, 'release-meta.json'))).toEqual({ sourceCommit: commit, team: true })
  expect(json(join(state, 'active.json')).current).toMatchObject({ commit, sequence: 1 })
  expect(read(join(home, '.config/systemd/user/aico-collab-release.service'))).toContain(
    'updater.py timer',
  )
  expect(read(log)).toContain('enable --now aico-collab-release.timer aico-collab-release.path')
  expect(read(log)).toContain('--apply')
  for (const unit of ['tether@default.service', 'aico-web.service']) {
    const service = read(join(current, 'units', unit))
    expect(service).toContain('Environment=ST_BROWSER_DISABLE_DEFAULT_VM_HOST=1')
    expect(service).toContain('Environment=ST_BROWSER_LOCAL_CHROME=/snap/bin/chromium')
  }
  expect(result).not.toHaveProperty('sourceDigest')
  expect(json(join(state, 'status.json'))).toEqual({
    ...result,
    sourceDigest: createHash('sha256')
      .update(read(join(home, '.config/aico/collab-release.json')))
      .digest('hex'),
  })
  expect(json(join(current, 'packages/jobs/data/jobs.json'))).toEqual({ jobs: [] })
  expect(json(join(current, 'packages/cli/data/extensions.json')).bindings).toEqual([
    { namespace: 'browser' },
  ])
  expect(existsSync(join(current, 'scripts/collab-toolkit.py'))).toBe(true)
  expect(existsSync(join(current, 'native/lima-host'))).toBe(false)
  expect(existsSync(join(current, 'packages/demo'))).toBe(false)
  expect(read(join(current, 'packages/fleet/src/secrets.ts'))).toBe('source code')
  expect(realpathSync(join(home, '.local/bin/st'))).toBe(
    realpathSync(join(current, 'packages/cli/scripts/aico')),
  )
  expect(read(join(current, 'team/toolkit/skills/project/SKILL.md'))).toBe('reviewed team standard')
  const calls = read(log)
  rmSync(join(channel, first.sha256 + '.tar.gz'))
  expect(run('update').state).toBe('Current')
  expect(read(log)).toBe(calls)
  expect(run('rollback').installed).toBe(null)
  expect(read(log).slice(calls.length).trim().split('\n')[0]).toBe('--rollback')
  expect(read(original)).toBe('old')
  expect(run('update').detail).toContain('Rolled back')
  expect(run('disable').enabled).toBe(false)
  expect(json(join(state, 'status.json')).enabled).toBe(false)
  expect(run('update').state).toBe('Disabled')
  expect(read(log)).toContain('disable --now')
})

it('defers both before and after building and recovers on failed health without accepting an older release', () => {
  const { run, pack, enable, home, log, current, channel } = fixture()
  pack(1)
  put(join(home, 'busy'), '')
  expect(enable().state).toBe('Deferred')
  expect(read(log)).not.toContain('--preflight')
  rmSync(join(home, 'busy'))
  put(join(home, 'no-snap'), '')
  expect(run('update').detail).toContain('Chromium Snap')
  expect(read(log)).not.toContain('restart')
  rmSync(join(home, 'no-snap'))
  put(join(home, 'race'), '')
  expect(run('update').detail).toContain('during the build')
  expect(existsSync(current)).toBe(false)
  rmSync(join(home, 'race'))
  rmSync(join(home, 'busy'))
  const first = run('update').installed
  expect(first).toBeTruthy()
  const path = realpathSync(current)
  pack(2)
  expect(run('check').state).toBe('Ready to update')
  put(join(home, 'fail'), '')
  const failure = run('update')
  expect(failure.detail).toContain('Restored')
  expect(failure.installed).toBe(first)
  expect(realpathSync(current)).toBe(path)
  expect(run('update').installed).not.toBe(first)
  expect(run('rollback').installed).toBe(first)
  expect(realpathSync(current)).toBe(path)
  pack(1)
  expect(run('update').detail).toContain('Stale')
  renameSync(channel, channel + '-offline')
  expect(run('update')).toMatchObject({ state: 'Offline', installed: first })
}, 15000)

const independent = 'tmux-spawn-01234567-89ab-4cde-9012-bcdef0123456.scope'

function pane(home, scopeUnit = independent) {
  put(
    join(home, 'pane'),
    JSON.stringify({
      supervisor: 'python',
      ownership: {
        launchState: 'dispatched',
        scopeUnit,
        scopeInvocationId: '1'.repeat(32),
        widgetId: 'abcd1234',
        sessionId: 'actor',
        lifecycleVersion: 1,
        paneId: '%1',
      },
      tmux: {
        session: '$1',
        state: 'present',
        pid: 41,
        paneCount: 1,
        server: {
          id: 'abcd5678',
          pid: 40,
          phase: 'active',
          invocationId: '2'.repeat(32),
          kind: 'managed',
          runtimeState: 'reachable',
          scopeUnit: 'aico-tmux-server-abcd5678.service',
        },
      },
    }),
  )
}

it('keeps a verified bootstrap pane through first activation without sending or resuming work twice', () => {
  const { run, pack, enable, home, log, state } = fixture()
  pack(1)
  enable('manual')
  pane(home, 'tether@default.service')
  expect(run('update').state).toBe('Deferred')
  pane(home)
  const { availableDigest } = run('check')
  expect(run('install-when-idle', '--digest', availableDigest).state).toBe('Deferred')
  expect(run('timer').state).toBe('Deferred')
  run('cancel-install', '--digest', availableDigest)
  expect(run('update', '--digest', availableDigest).state).toBe('Current')
  expect(read(log)).not.toContain('stop ')
  expect(read(join(state, 'active.json'))).not.toContain('panes')
  expect(existsSync(join(state, 'pending.json'))).toBe(false)
}, 15000)

it.each([false, true])(
  'requires a matching native session after Tether recovers a lost pane (wrong conversation %s)',
  (wrong) => {
    const { run, pack, enable, home, state, current, log } = fixture()
    pack(1)
    enable('manual')
    pane(home)
    put(join(home, 'resumed'), '')
    if (wrong) put(join(home, 'wrong-session'), '')
    const result = run('update')
    expect(result.state).toBe(wrong ? 'Fault' : 'Current')
    if (wrong) {
      expect(result.detail).toContain('recovery status')
      expect(existsSync(current)).toBe(true)
      expect(existsSync(join(state, 'pending.json'))).toBe(true)
      expect(run('timer').state).toBe('Fault')
      expect(read(log).match(/restart tether@default.service/g)).toHaveLength(1)
      rmSync(join(home, 'wrong-session'))
      expect(run('timer').state).toBe('Current')
      expect(read(log).match(/restart tether@default.service/g)).toHaveLength(1)
    }
    expect(existsSync(join(state, 'pending.json'))).toBe(false)
  },
  15000,
)

it('updates over independent tmux panes, rechecks before switching and respects explicit idle installs', () => {
  const { run, pack, enable, home, log } = fixture()
  pack(1)
  const first = enable().installed
  pack(2)
  const { availableDigest } = run('check')
  pane(home, 'tether@default.service')
  expect(run('update')).toMatchObject({ state: 'Deferred', installed: first })
  pane(home)
  put(join(home, 'race'), '')
  expect(run('update').detail).toContain('during the build')
  rmSync(join(home, 'race'))
  rmSync(join(home, 'busy'))
  expect(run('install-when-idle', '--digest', availableDigest).state).toBe('Deferred')
  expect(run('timer').state).toBe('Deferred')
  run('cancel-install', '--digest', availableDigest)
  const live = run('update', '--digest', availableDigest)
  expect(live.state).toBe('Current')
  expect(live.installed).not.toBe(first)
  expect(read(log)).not.toContain('stop ')
  expect(run('rollback').state).toBe('Deferred')
}, 15000)

it('finishes only the selected signed switch after interruption with independent tmux panes', () => {
  const { run, pack, enable, home, state, log, current } = fixture()
  pack(1)
  const first = enable().installed
  const active = join(state, 'active.json')
  const previous = read(active)
  pack(2)
  const { availableDigest } = run('check')
  const next = run('update').installed
  // The CLI died after switching the current link but before recording activation.
  const pending = join(state, 'pending.json')
  put(pending, read(active))
  put(active, previous)
  const before = read(log)
  pane(home)
  expect(run('timer').detail).toContain('deferred')
  expect(run('update', '--digest', '0'.repeat(64)).state).toBe('Fault')
  const manifest = join(current, 'collab-release.json')
  const original = read(manifest)
  put(manifest, '{}')
  expect(run('update', '--digest', availableDigest).state).toBe('Fault')
  put(manifest, original)
  pane(home, 'tether@default.service')
  expect(run('update', '--digest', availableDigest)).toMatchObject({
    state: 'Deferred',
    installed: first,
  })
  expect(read(log).slice(before.length)).not.toContain('restart')
  expect(existsSync(pending)).toBe(true)
  pane(home)
  expect(run('update', '--digest', availableDigest)).toMatchObject({
    state: 'Current',
    installed: next,
  })
  expect(existsSync(pending)).toBe(false)
  expect(read(log).slice(before.length)).toContain('restart tether@default.service')
  expect(read(log).slice(before.length)).toContain('--apply')
  expect(read(log).slice(before.length)).not.toContain('--rollback')
}, 15000)

it('runs a Fleet CLI update outside the Tether service it restarts, with no inline fallback', () => {
  const { home, repo, env, stub, log, pack, enableDefault, config } = fixture()
  const cgroup = join(home, 'cgroup')
  const digest = 'd'.repeat(64)
  const invoke = (...args) =>
    spawnSync(
      'python3',
      [
        '-c',
        'from pathlib import Path; import runpy, sys; main = runpy.run_path(sys.argv.pop(1))["main"]; sys.exit(main(Path(sys.argv.pop(1))))',
        updater,
        cgroup,
        ...(args.length ? args : ['update', '--digest', digest]),
      ],
      { cwd: repo, env, encoding: 'utf8' },
    )
  put(cgroup, '0::/user.slice/app.slice/tether@default.service\n')
  stub('systemd-run', 'printf "%s\\n" "$@" > "$HOME/calls"')
  const started = invoke()
  expect(started.status, started.stderr).toBe(0)
  expect(JSON.parse(started.stdout).state).toBe('Started')
  expect(read(log).trim().split('\n')).toEqual([
    '--user',
    '--no-ask-password',
    '--collect',
    '--service-type=exec',
    '--',
    '/usr/bin/python3',
    realpathSync(updater),
    'update',
    '--digest',
    digest,
  ])
  pack(1)
  put(cgroup, '0::/user.slice/app.slice/run-example.service\n')
  expect(JSON.parse(invoke().stdout).state).toBe('Disabled')
  put(cgroup, '0::/user.slice/app.slice/tether@default.service\n')
  const { availableDigest } = enableDefault()
  expect(JSON.parse(invoke('install-when-idle').stdout).state).toBe('Started')
  expect(read(log).trim().split('\n').slice(-3)).toEqual([
    'install-when-idle',
    '--digest',
    availableDigest,
  ])
  expect(JSON.parse(invoke('enable', '--config', config, '--mode', 'auto').stdout).state).toBe(
    'Started',
  )
  expect(read(log).trim().split('\n').slice(-5)).toEqual([
    'enable',
    '--mode',
    'auto',
    '--config',
    config,
  ])
  stub('systemd-run', 'exit 1')
  expect(JSON.parse(invoke().stdout).state).toBe('Fault')
})

it('names the inactive unit after healthy web and Tether checks and restores the original install', () => {
  const { pack, enableDefault, run, home, current, original, state, log } = fixture()
  pack(1)
  enableDefault()
  put(join(home, 'inactive-jobs'), '')
  expect(run('update')).toMatchObject({
    state: 'Fault',
    detail:
      'User systemd is-active failed for aico-jobs.service. Restored the previous installation.',
    installed: null,
  })
  expect(read(log).match(/is-active --quiet aico-jobs\.service/g)).toHaveLength(2)
  expect(read(original)).toBe('old')
  expect(existsSync(current)).toBe(false)
  expect(existsSync(join(state, 'pending.json'))).toBe(false)
})

it('undoes only the outgoing release and re-applies it if the prior service cannot restart', () => {
  const { run, pack, enable, home, log, state } = fixture()
  const actions = () =>
    read(log)
      .split('\n')
      .filter((line) => /^--(rollback|apply)$/.test(line))
  pack(1)
  const first = enable().installed
  expect(first).toBeTruthy()
  pack(2)
  put(join(home, 'fail-team'), '')
  expect(run('update').detail).toContain('Restored')
  expect(actions()).toEqual(['--apply', '--apply', '--rollback'])
  rmSync(join(home, 'fail-team'))
  const second = run('update').installed
  expect(second).not.toBe(first)
  put(join(home, 'fail'), '')
  expect(run('rollback')).toMatchObject({ state: 'Fault', installed: second })
  expect(actions().slice(-2)).toEqual(['--rollback', '--apply'])
  // Model a loss of power after applying team changes but before active.json.
  const installed = json(join(state, 'active.json'))
  put(join(state, 'pending.json'), JSON.stringify(installed))
  put(join(state, 'active.json'), JSON.stringify({ current: installed.previous }))
  expect(run('update').detail).toContain('Recovered')
  expect(actions().slice(-2)).toEqual(['--apply', '--rollback'])
  expect(run('status').installed).toBe(first)
}, 15000)

it('pins independent signing keys, verifies architecture and digest, and never executes corrupted inputs', () => {
  const { pack, run, enable, team, current, channel, manifest, resign, log, config } = fixture()
  const release = pack(1)
  const trusted = read(config)
  const other = generateKeyPairSync('ed25519')
    .publicKey.export({ format: 'der', type: 'spki' })
    .toString('base64')
  put(config, JSON.stringify({ keys: [other], directory: channel }))
  expect(enable().detail).toContain('signature')
  put(config, trusted)
  const original = read(manifest)
  resign({ platforms: ['unsupported'] })
  expect(enable().detail).toContain('platform')
  put(manifest, original.replace('22.19', '22.18'))
  expect(run('update').detail).toContain('signature')
  put(manifest, original)
  appendFileSync(join(channel, release.sha256 + '.tar.gz'), 'bad')
  expect(run('update').detail).toContain('SHA-256')
  expect(read(log)).not.toContain('restart')
  expect(existsSync(current)).toBe(false)
  symlinkSync(config, join(team, 'other'))
  expect(pack(2).detail).toContain('links')
})

it('uses only the scoped private GitHub release and rejects public repository redirects', () => {
  const { home, pack, config, channel, keys, enable, run, stub } = fixture()
  const asset = pack(1).sha256 + '.tar.gz'
  put(config, JSON.stringify({ keys, repository: 'org/releases', ghConfigDir: channel }))
  stub(
    'gh',
    `[[ -z "\${GH_TOKEN:-}" && "$1 $2 $3" == "api --hostname github.com" ]] || exit 1
case "$4" in
repos/org/releases)
  if [[ -e "$HOME/public" ]]; then echo '{"private":false}'; else echo '{"private":true,"full_name":"org/releases"}'; fi ;;
repos/org/releases/releases/latest)
  echo '{"draft":false,"prerelease":false,"assets":[{"name":"collab-release.json","id":1},{"name":"${asset}","id":2}]}' ;;
repos/org/releases/releases/assets/1) cat "$GH_CONFIG_DIR/collab-release.json" ;;
repos/org/releases/releases/assets/2) cat "$GH_CONFIG_DIR/${asset}" ;;
*) exit 1 ;;
esac`,
  )
  expect(enable().state).toBe('Current')
  put(join(home, 'public'), '')
  expect(run('update').detail).toContain('public')
})

it('restores the original install on first failure and recovers interrupted activation before fetching', () => {
  const { pack, enable, run, home, current, original, state, channel } = fixture()
  pack(1)
  put(join(home, 'fail'), '')
  expect(enable().detail).toContain('Restored')
  expect(read(original)).toBe('old')
  expect(existsSync(current)).toBe(false)
  const installed = run('update').installed
  const pending = join(state, 'pending.json')
  put(pending, '{"current":{"id":"interrupted"}}')
  renameSync(channel, channel + '-offline')
  put(join(home, 'busy'), '')
  expect(run('update').detail).toContain('deferred')
  expect(existsSync(pending)).toBe(true)
  rmSync(join(home, 'busy'))
  expect(run('update').detail).toContain('Recovered')
  expect(existsSync(pending)).toBe(false)
  expect(run('update')).toMatchObject({ state: 'Offline', installed })
})

it('refuses a portable build missing aico-web-cli.mjs or aico-caretaker.mjs', () => {
  for (const missing of ['aico-web-cli.mjs', 'aico-caretaker.mjs']) {
    const { pack, enable } = fixture(missing)
    pack(1)
    const result = enable()
    expect(result.state).toBe('Fault')
    expect(result.detail).toContain(`packages/web-server/dist/${missing}`)
  }
})

it('identifies only the source type and never promotes a failed check to Current on mode change', () => {
  const { run, pack, enable, manifest } = fixture()
  expect(run('status')).toMatchObject({ state: 'Disabled', source: 'unconfigured' })
  pack(1)
  expect(enable()).toMatchObject({ state: 'Current', source: 'directory' })
  put(manifest, '{}')
  expect(run('check').state).toBe('Fault')
  expect(run('mode', 'manual')).toMatchObject({ state: 'Fault', mode: 'manual' })
  expect(run('status')).toMatchObject({ state: 'Fault', available: null })
})

it('invalidates an old release on swapped channels and malformed configurations', () => {
  const { home, keys, pack, enable, run, state } = fixture()
  const config = join(home, '.config/aico/collab-release.json')
  pack(1)
  expect(enable().state).toBe('Current')
  const previous = read(config)
  put(config, JSON.stringify({ keys, directory: '/other' }))
  expect(run('status')).toMatchObject({ source: 'directory', state: 'Fault', available: null })
  put(config, JSON.stringify({ keys, repository: 'test/releases', ghConfigDir: '/other' }))
  expect(run('status')).toMatchObject({ source: 'github', state: 'Fault', checkedAt: null })
  put(config, previous)
  expect(run('status').state).toBe('Current')
  const cache = join(state, 'status.json')
  for (const label of ['Ready to update', 'Deferred']) {
    put(
      cache,
      JSON.stringify({
        ...json(cache),
        state: label,
        available: 'next',
        availableDigest: 'a'.repeat(64),
      }),
    )
    put(config, JSON.stringify({ keys, repository: 'test/releases' }))
    expect(run('status')).toMatchObject({
      source: 'unknown',
      state: 'Fault',
      available: null,
      availableDigest: null,
    })
  }
})

it('defaults enable to manual mode without installing, and migrates + obeys timer across all 4 modes', () => {
  const { run, pack, enableDefault, home, current, state, log, commit } = fixture()
  pack(1)
  const enrolled = enableDefault()
  expect(enrolled).toMatchObject({
    enabled: true,
    mode: 'manual',
    state: 'Ready to update',
    installed: null,
    availableCommit: commit,
  })
  expect(existsSync(current)).toBe(false)
  expect(read(log)).not.toContain('--apply')
  expect(read(log)).not.toContain('restart')
  const unitPath = join(home, '.config/systemd/user/aico-collab-release.service')
  expect(read(unitPath)).toContain('updater.py timer')
  expect(read(unitPath)).not.toContain('updater.py update')
  expect(json(join(state, 'mode.json'))).toMatchObject({ mode: 'manual' })

  // Manual timer checks only; never installs.
  expect(run('timer')).toMatchObject({ mode: 'manual', state: 'Ready to update', installed: null })
  expect(existsSync(current)).toBe(false)

  // Explicit update in manual mode installs seq 1.
  const installed1 = run('update')
  expect(installed1).toMatchObject({
    mode: 'manual',
    state: 'Current',
    installedCommit: commit,
    installedSequence: 1,
  })

  // Manual mode holds seq 2 on timer (check only).
  pack(2)
  expect(run('timer')).toMatchObject({
    mode: 'manual',
    state: 'Ready to update',
    installedSequence: 1,
  })

  // Switch to pinned mode with reason: writes release-pin.json (0600) and blocks timer, update, and rollback.
  const pinned = run('mode', 'pinned', '--reason', 'Holding for demo')
  expect(pinned).toMatchObject({
    mode: 'pinned',
    state: 'Pinned',
    pinReason: 'Holding for demo',
  })
  const pinFile = join(home, '.config/aico/release-pin.json')
  expect(json(pinFile)).toMatchObject({ pinned: true, reason: 'Holding for demo' })
  const callsBeforePin = read(log)
  expect(run('timer')).toMatchObject({ mode: 'pinned', state: 'Pinned', installedSequence: 1 })
  expect(read(log)).toBe(callsBeforePin)
  expect(run('update')).toMatchObject({ mode: 'pinned', state: 'Pinned', installedSequence: 1 })
  expect(run('rollback')).toMatchObject({ state: 'Fault' })
  // Refused rollback must not overwrite status.json out of Pinned.
  expect(run('status')).toMatchObject({ mode: 'pinned', state: 'Pinned', installedSequence: 1 })

  // Bad pin reasons (multiline, secret, >160 chars) are rejected without clobbering status.
  expect(run('mode', 'pinned', '--reason', 'bad\nline').state).toBe('Fault')
  expect(run('mode', 'pinned', '--reason', 'ghp_1234567890abcdef').state).toBe('Fault')
  expect(run('mode', 'pinned', '--reason', 'x'.repeat(161)).state).toBe('Fault')
  expect(run('status')).toMatchObject({ mode: 'pinned', state: 'Pinned' })

  // Switch to auto mode: removes release-pin.json; timer installs seq 2!
  const autoMode = run('mode', 'auto')
  expect(autoMode).toMatchObject({ mode: 'auto', pinReason: null })
  expect(existsSync(pinFile)).toBe(false)
  const installed2 = run('timer')
  expect(installed2).toMatchObject({ mode: 'auto', state: 'Current', installedSequence: 2 })

  // Disabled mode: timer is a no-op.
  expect(run('disable')).toMatchObject({ enabled: false, mode: 'disabled', state: 'Disabled' })
  pack(3)
  expect(run('timer')).toMatchObject({ enabled: false, mode: 'disabled', state: 'Disabled' })
}, 20000)

it('installs only the selected release after local sessions end, even after the channel changes', () => {
  const { run, pack, enableDefault, home, commit, state, channel, log } = fixture()
  pack(1)
  const { availableDigest } = enableDefault()
  const selection = { id: `1-${commit.slice(0, 12)}`, digest: availableDigest }
  put(join(home, 'busy'), '')
  expect(run('install-when-idle', '--digest', availableDigest)).toMatchObject({
    state: 'Deferred',
    queuedInstall: selection,
    installed: null,
  })
  expect(statSync(join(state, 'queued-install.json')).mode & 0o777).toBe(0o600)
  expect(run('status').queuedInstall).toEqual(selection)
  expect(read(log)).not.toContain('restart')

  pack(2)
  expect(run('check')).toMatchObject({
    state: 'Ready to update',
    available: `2-${commit.slice(0, 12)}`,
    queuedInstall: selection,
  })
  expect(run('timer')).toMatchObject({
    state: 'Deferred',
    queuedInstall: selection,
    installed: null,
  })
  renameSync(channel, channel + '-offline')
  rmSync(join(home, 'busy'))

  // A session appearing during the build still wins over the queued activation.
  put(join(home, 'race'), '')
  expect(run('timer')).toMatchObject({
    state: 'Deferred',
    queuedInstall: selection,
    installed: null,
  })
  expect(read(log)).not.toContain('restart')
  rmSync(join(home, 'busy'))
  rmSync(join(home, 'race'))
  expect(run('timer')).toMatchObject({
    state: 'Current',
    mode: 'manual',
    installedSequence: 1,
    queuedInstall: null,
  })
  expect(existsSync(join(state, 'queued-install.tar.gz'))).toBe(false)
})

it('rejects a changed selection and allows canceling a paused install', () => {
  const { run, pack, enableDefault, home, state, log } = fixture()
  pack(1)
  const first = enableDefault().availableDigest
  pack(2)
  put(join(home, 'busy'), '')
  expect(run('install-when-idle', '--digest', first)).toMatchObject({
    state: 'Fault',
    queuedInstall: null,
  })
  const { availableDigest } = run('check')
  expect(run('install-when-idle', '--digest', availableDigest).state).toBe('Deferred')
  expect(run('mode', 'pinned').queuedInstall.digest).toBe(availableDigest)
  rmSync(join(home, 'busy'))
  expect(run('timer')).toMatchObject({ state: 'Pinned', installed: null })
  expect(run('cancel-install', '--digest', first).state).toBe('Fault')
  expect(run('cancel-install', '--digest', availableDigest)).toMatchObject({
    state: 'Pinned',
    queuedInstall: null,
  })
  expect(existsSync(join(state, 'queued-install.tar.gz'))).toBe(false)
  run('mode', 'manual')
  expect(run('timer')).toMatchObject({
    state: 'Ready to update',
    installed: null,
    queuedInstall: null,
  })
  expect(read(log)).not.toContain('restart')
})

it('rejects a changed saved archive and keeps the install cancelable', () => {
  const { run, pack, enableDefault, home, state, log } = fixture()
  pack(1)
  const { availableDigest } = enableDefault()
  put(join(home, 'busy'), '')
  expect(run('install-when-idle').state).toBe('Deferred')
  put(join(state, 'queued-install.tar.gz'), 'corrupt release')
  rmSync(join(home, 'busy'))
  expect(run('timer')).toMatchObject({
    state: 'Fault',
    installed: null,
    queuedInstall: { digest: availableDigest },
    detail: expect.stringContaining('size or SHA-256 check'),
  })
  expect(run('cancel-install')).toMatchObject({ canceled: true, queuedInstall: null })
  expect(read(log)).not.toContain('restart')
})

it('keeps the local pin when re-enabling or switching channels until an explicit mode change', () => {
  const { run, pack, enable, enableDefault, home, state, channel, config, keys } = fixture()
  pack(1)
  const first = enable().installed
  run('mode', 'pinned', '--reason', 'Demo')
  const pinFile = join(home, '.config/aico/release-pin.json')
  const modeFile = join(state, 'mode.json')
  const pin = read(pinFile)
  const mode = read(modeFile)
  const pinned = {
    enabled: true,
    state: 'Pinned',
    mode: 'pinned',
    pinReason: 'Demo',
    pinnedVersion: first,
    installedSequence: 1,
  }
  pack(2)
  run('disable')
  expect(enableDefault()).toMatchObject(pinned)
  expect(read(pinFile)).toBe(pin)
  expect(read(modeFile)).toBe(mode)

  const directory = channel + '-new'
  renameSync(channel, directory)
  put(config, JSON.stringify({ keys, directory }))
  expect(enable('auto')).toMatchObject(pinned)
  expect(json(join(home, '.config/aico/collab-release.json')).directory).toBe(directory)
  expect(read(pinFile)).toBe(pin)
  expect(read(modeFile)).toBe(mode)
  expect(run('timer')).toMatchObject(pinned)
  expect(run('update')).toMatchObject(pinned)

  expect(run('mode', 'manual')).toMatchObject({ mode: 'manual', pinReason: null })
  expect(run('timer')).toMatchObject({ state: 'Ready to update', installedSequence: 1 })
  expect(run('update')).toMatchObject({ state: 'Current', installedSequence: 2 })
}, 15000)

it('preserves auto behavior for migrated guests without mode.json and rewrites legacy update unit on activate', () => {
  const { run, pack, enable, home, state } = fixture()
  pack(1)
  expect(enable('auto').state).toBe('Current')
  // Simulate pre-Wave-2 guest: no mode.json and legacy unit invoking `updater.py update`.
  rmSync(join(state, 'mode.json'))
  const unitPath = join(home, '.config/systemd/user/aico-collab-release.service')
  put(
    unitPath,
    '[Unit]\nDescription=Legacy\n[Service]\nType=oneshot\nExecStart=/usr/bin/python3 %h/.local/lib/aico/collab/updater.py update\n',
    0o644,
  )
  expect(run('status')).toMatchObject({ enabled: true, mode: 'auto', state: 'Current' })
  pack(2)
  const migrated = run('timer')
  expect(migrated).toMatchObject({ mode: 'auto', state: 'Current', installedSequence: 2 })
  expect(read(unitPath)).toContain('updater.py timer')
}, 15000)

it('fails closed on corrupt release-pin.json, keeps rollback held separate from pin, and writes --op-file', () => {
  const { run, pack, enable, home, state } = fixture()
  pack(1)
  expect(enable('auto').state).toBe('Current')
  const pinFile = join(home, '.config/aico/release-pin.json')
  put(pinFile, '{not valid json')
  pack(2)
  expect(enable('auto')).toMatchObject({ state: 'Fault', installedSequence: 1 })
  expect(read(pinFile)).toBe('{not valid json')
  expect(run('update')).toMatchObject({ state: 'Fault', installedSequence: 1 })
  expect(run('timer')).toMatchObject({ state: 'Fault', installedSequence: 1 })
  expect(run('rollback')).toMatchObject({ state: 'Fault' })
  expect(run('status')).toMatchObject({ mode: 'pinned', state: 'Fault', installedSequence: 1 })

  // Explicit unpin clears the corrupt pin file cleanly.
  expect(run('mode', 'auto')).toMatchObject({ mode: 'auto', pinReason: null })
  expect(existsSync(pinFile)).toBe(false)

  // --op-file persists sanitized state inside ~/.local/state/aico/collab-release/op.json and rejects outside paths.
  expect(run('check', '--op-file', join(home, 'escape.json')).state).toBe('Fault')
  const opFile = join(state, 'op.json')
  put(
    opFile,
    JSON.stringify({
      id: 'op-test-1',
      action: 'update',
      startedAt: '2026-12-16T00:00:00Z',
      finishedAt: null,
      status: 'running',
    }),
  )
  expect(run('update', '--op-file', opFile)).toMatchObject({
    state: 'Current',
    installedSequence: 2,
  })
  expect(json(opFile)).toMatchObject({
    id: 'op-test-1',
    action: 'update',
    status: 'done',
    finishedAt: expect.any(String),
  })

  // Rollback sets active.json.held without creating release-pin.json or changing mode to pinned.
  expect(run('rollback')).toMatchObject({ installedSequence: 1 })
  expect(existsSync(pinFile)).toBe(false)
  expect(run('status').mode).toBe('auto')
  expect(json(join(state, 'active.json')).held).toBeTruthy()
  // Newer seq 3 still updates cleanly despite held seq 2.
  pack(3)
  expect(run('update')).toMatchObject({ state: 'Current', installedSequence: 3 })
}, 20000)

it('waits for actual Tether recovery and verifies the same switch without a second restart', () => {
  const { run, pack, enableDefault, home, log, state, current } = fixture()
  pack(1)
  enableDefault()
  pane(home)
  put(join(home, 'waiting-id'), '')
  put(join(home, 'resumed'), '')
  put(join(home, 'recovering'), '')
  const pending = join(state, 'pending.json')
  expect(run('update').state).toBe('Deferred')
  expect(json(pending).checkingPanes).toBe(true)
  expect(read(pending)).not.toContain('example')
  expect(run('timer').state).toBe('Deferred')
  rmSync(join(home, 'recovering'))
  put(join(home, 'stale'), '')
  expect(run('update').state).toBe('Fault')
  rmSync(join(home, 'stale'))
  put(join(home, 'held'), '')
  expect(run('timer').state).toBe('Deferred')
  rmSync(join(home, 'held'))
  const manifest = join(current, 'collab-release.json')
  const saved = read(manifest)
  put(manifest, '{}')
  expect(run('timer').state).toBe('Fault')
  expect(existsSync(pending)).toBe(true)
  put(manifest, saved)
  expect(run('timer')).toMatchObject({ state: 'Current', installedSequence: 1 })
  expect(existsSync(pending)).toBe(false)
  expect(read(log).match(/restart tether@default.service/g)).toHaveLength(1)
}, 15000)

it('will not activate on a fallback shell or unverified pane and scope identities', () => {
  const { run, pack, enableDefault, home, log } = fixture()
  pack(1)
  enableDefault()
  pane(home)
  const file = join(home, 'pane')
  const valid = json(file)
  for (const change of [
    { supervisor: 'shell' },
    { ownership: { ...valid.ownership, scopeUnit: 'other.service' } },
    { tmux: { ...valid.tmux, paneCount: 2 } },
    { tmux: { ...valid.tmux, pid: null } },
    { tmux: { ...valid.tmux, server: { ...valid.tmux.server, invocationId: null } } },
    { tmux: { ...valid.tmux, server: { ...valid.tmux.server, phase: 'dead' } } },
  ]) {
    put(file, JSON.stringify({ ...valid, ...change }))
    expect(run('update').state).toBe('Deferred')
  }
  expect(read(log)).not.toContain('restart')
})

it('retires a committed receipt even when earlier sessions have since ended', () => {
  const { pack, enable, run, state, log } = fixture()
  pack(1)
  enable()
  const pending = join(state, 'pending.json')
  put(pending, JSON.stringify({ ...json(join(state, 'active.json')), panes: { ended: {} } }))
  const before = read(log)
  expect(run('check').state).toBe('Current')
  expect(existsSync(pending)).toBe(false)
  expect(read(log)).toBe(before)
})

it('recovers an interrupted bootstrap with a missing CLI and obsolete panes before parsing a broken queue', () => {
  const { pack, enableDefault, run, home, state } = fixture()
  pack(1)
  enableDefault()
  const cli = join(home, '.local/bin/tether')
  const backup = join(home, '.local/lib/aico/collab/original/.local/bin/tether')
  mkdirSync(dirname(backup), { recursive: true })
  renameSync(cli, backup)
  const pending = join(state, 'pending.json')
  put(pending, JSON.stringify({ current: { id: 'interrupted' }, panes: { ended: {} } }))
  put(join(state, 'queued-install.json'), '{')
  expect(run('timer').detail).toContain('Recovered the previous installation')
  expect(existsSync(cli)).toBe(true)
  expect(existsSync(pending)).toBe(false)
  expect(run('cancel-install').canceled).toBe(true)
  expect(run('check').state).toBe('Ready to update')
})

it('respects a session appearing during a failed switch and rolls back once idle', () => {
  const { pack, enableDefault, run, home, state, log } = fixture()
  pack(1)
  enableDefault()
  put(join(home, 'start-on-restart'), '')
  put(join(home, 'fail-team'), '')
  expect(run('update').state).toBe('Fault')
  expect(run('timer').detail).toContain('deferred')
  expect(read(log).match(/restart tether@default.service/g)).toHaveLength(1)
  expect(existsSync(join(state, 'pending.json'))).toBe(true)
  rmSync(join(home, 'start-on-restart'))
  rmSync(join(home, 'busy'))
  expect(run('timer').detail).toContain('Recovered')
  expect(existsSync(join(state, 'pending.json'))).toBe(false)
  expect(read(log).match(/restart tether@default.service/g)).toHaveLength(2)
})

it('retains an idle selection through build or rollback failure, clearing it after successful rollback', () => {
  const { pack, enable, run, home } = fixture()
  pack(1)
  enable()
  pack(2)
  run('update')
  pack(3)
  const { availableDigest } = run('check')
  put(join(home, 'no-snap'), '')
  const expected = {
    state: 'Fault',
    installedSequence: 2,
    queuedInstall: { digest: availableDigest },
  }
  expect(run('install-when-idle', '--digest', availableDigest)).toMatchObject(expected)
  rmSync(join(home, 'no-snap'))
  put(join(home, 'fail'), '')
  expect(run('rollback')).toMatchObject(expected)
  expect(run('rollback')).toMatchObject({ installedSequence: 1, queuedInstall: null })
}, 15000)
