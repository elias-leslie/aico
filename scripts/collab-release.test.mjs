// st check vitest -- --config scripts/vitest.config.mjs scripts/collab-release.test.mjs
import { execFileSync, spawnSync } from 'node:child_process'
import { generateKeyPairSync, sign } from 'node:crypto'
import {
  appendFileSync,
  existsSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  realpathSync,
  renameSync,
  rmSync,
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

function fixture(omitBundle = '') {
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
  stub('systemctl', '[[ "$1 $2" == "--user --no-ask-password" ]]\necho "$*" >> "$HOME/calls"')
  stub('gitleaks', '[[ "$1" == dir ]]')
  stub('go', 'echo go1.26.1')
  stub(
    'curl',
    `[[ "$*" == *"127.0.0.1:3012/health" ]]
if [[ -f "$HOME/fail" ]]; then rm "$HOME/fail"; exit 1; fi
echo '{"service":"aico-web","status":"healthy","tether":{"status":"healthy"}}'`,
  )
  const tether = `#!/bin/bash
[[ "$*" == "--json sessions list" ]] || exit 2
if [[ -f "$HOME/busy" ]]; then echo '{"items":[{}]}'; else echo '{"items":[{"host":"peer","status":"running"},{"host":null,"status":"ended"}]}'; fi`
  put(join(home, '.local/bin/tether'), tether, 0o755)
  const src = (name, body, mode) => put(join(repo, name), body, mode)
  for (const name of [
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
  src('packages/fleet/src/secrets.ts', 'source code')
  src('package.json', '{}')
  src('package-lock.json', '{"packages":{}}')
  src('scripts/collab-release.py', read(updater))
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
      result.state === 'Fault' && args[0] !== 'status' ? 1 : 0,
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
  const enable = () => run('enable', '--config', config)
  const resign = (fields) => {
    const payload = JSON.stringify({ ...JSON.parse(json(manifest).payload), ...fields })
    const signature = sign(null, Buffer.from('aico-collab-release-v1\n' + payload), privateKey)
    put(manifest, JSON.stringify({ payload, signature: signature.toString('base64') }))
  }
  return {
    home,
    pack,
    enable,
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
  }
}

it('signs a portable commit, switches the guest once, rolls back and disables the triggers', () => {
  const { run, pack, enable, home, channel, current, state, log, original } = fixture()
  expect(run('status')).toMatchObject({ state: 'Disabled', enabled: false })
  const first = pack(1)
  expect(first.sha256, first.detail).toMatch(/^[0-9a-f]{64}$/)
  expect(pack(1)).toEqual(first)
  const result = enable()
  expect(result.state, result.detail).toBe('Current')
  expect(read(log)).toContain('enable --now aico-collab-release.timer aico-collab-release.path')
  expect(read(log)).toContain('--apply')
  for (const unit of ['tether@default.service', 'aico-web.service']) {
    const service = read(join(current, 'units', unit))
    expect(service).toContain('Environment=ST_BROWSER_DISABLE_DEFAULT_VM_HOST=1')
    expect(service).toContain('Environment=ST_BROWSER_LOCAL_CHROME=/snap/bin/chromium')
  }
  expect(json(join(state, 'status.json'))).toEqual(result)
  expect(json(join(current, 'packages/jobs/data/jobs.json'))).toEqual({ jobs: [] })
  expect(json(join(current, 'packages/cli/data/extensions.json')).bindings).toEqual([
    { namespace: 'browser' },
  ])
  expect(existsSync(join(current, 'scripts/collab-toolkit.py'))).toBe(true)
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
  expect(enable().state).toBe('Ready to update')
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
