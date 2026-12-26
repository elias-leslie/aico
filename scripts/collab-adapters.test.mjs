// st check vitest -- --config scripts/vitest.config.mjs scripts/collab-adapters.test.mjs
import { spawnSync } from 'node:child_process'
import {
  existsSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  realpathSync,
  rmSync,
  statSync,
  symlinkSync,
  writeFileSync,
} from 'node:fs'
import { tmpdir } from 'node:os'
import { dirname, join } from 'node:path'
import { afterEach, expect, it } from 'vitest'

const script = join(import.meta.dirname, 'collab-adapters.sh')
const claude = '.claude/settings.json'
const codex = '.codex/hooks.json'
const agy = '.gemini/config/hooks.json'
const extensions = '.pi/agent/extensions/'
const hook = '.local/bin/aico-hook'
const push = '.config/git/hooks/pre-push'
const outgoing = 'native/git-outgoing'
const read = (file) => readFileSync(file, 'utf8')
const put = (file, body, mode = 0o600) => {
  mkdirSync(dirname(file), { recursive: true })
  writeFileSync(file, body, { mode })
}
const roots = []
afterEach(() => {
  for (const dir of roots.splice(0)) rmSync(dir, { recursive: true, force: true })
})

function guest(staged = false) {
  const dir = mkdtempSync(join(tmpdir(), 'adapters-'))
  roots.push(dir)
  const root = join(dir, 'release')
  const home = join(dir, 'guest & user')
  const path = (name) => join(home, name)
  const binaryHome = staged ? join(root, '.home') : home
  const native = join(binaryHome, '.local/lib/aico/hook/current')
  const json = (name) => JSON.parse(read(path(name)))
  const local = (name, body) => put(path(name), JSON.stringify(body))
  mkdirSync(home)
  for (const name of [
    'packages/cli/scripts/aico',
    'packages/web-server/scripts/aico',
    'native/host-steward/aico-due.py',
    'packages/tether/integrations/pi/aico-due.ts',
    'packages/tether/integrations/pi/model-guard.ts',
  ])
    put(join(root, name), 'fixture', 0o755)
  put(join(native, 'pi/aico-hook.ts'), 'Pi hook')
  put(join(native, 'data/hook.json'), '{}')
  put(join(native, 'data/guard.json'), '{}')
  put(join(root, outgoing, 'publication-pre-push'), '#!/bin/bash\necho "verified $1"\n', 0o755)
  for (const list of ['allowlist', 'denylist'])
    put(join(root, outgoing, 'secretguard', list + '.txt'), list)
  // Render from the binary so the installer cannot silently drift from agy.go.
  const events = ['SessionStart', 'PreInvocation', 'PreToolUse', 'PostToolUse']
  const profile = Object.fromEntries(
    events.map((event) => [event, [{ command: `~/.local/bin/aico-hook agy ${event}` }]]),
  )
  put(
    join(native, 'aico-hook'),
    `#!/bin/bash
set -eu
case "$1" in
  agy-install)
    mkdir -p "$HOME/.gemini/config"
    echo '${JSON.stringify({ aico: profile })}' > "$HOME/${agy}" ;;
  codex-trust)
    echo "$*" >> "$HOME/trust-log"
    echo "sessionStart     trusted   entry" ;;
  *) exit 99 ;;
esac`,
    0o755,
  )
  // The updater stages only .local/lib. The guest bin link arrives at activation.
  if (!staged) {
    mkdirSync(path('.local/bin'), { recursive: true })
    symlinkSync(join(native, 'aico-hook'), path(hook))
  }
  const run = (action, target = root) => {
    const result = spawnSync('/bin/bash', [script, action, '--root', target], {
      cwd: dir,
      encoding: 'utf8',
      env: {
        HOME: home,
        PATH: '/usr/bin:/bin',
        CODEX_HOME: join(dir, 'other'),
        CLAUDE_CONFIG_DIR: join(dir, 'other'),
      },
    })
    return { code: result.status, text: result.stdout + result.stderr }
  }
  return { dir, path, json, local, run, root, profile, native }
}

it('adds only startup hooks on a full peer that already has Claude', () => {
  const { run, path, root, json, local } = guest()
  symlinkSync(root, path('.local/lib/aico/ops'), 'dir')
  symlinkSync(join(root, 'packages/cli/scripts/aico'), path('.local/bin/aico'))
  expect(run('--claude-startup').code).toBe(0)
  expect(existsSync(path(claude))).toBe(false)
  put(path('.local/bin/claude'), '#!/bin/sh\nexit 99\n', 0o755)
  local(claude, { theme: 'dark' })
  const applied = run('--claude-startup')
  expect(applied.code, applied.text).toBe(0)
  const entry = [
    { hooks: [{ type: 'command', command: '"$HOME"/.local/bin/aico-hook claude', timeout: 30 }] },
  ]
  expect(json(claude)).toEqual({
    theme: 'dark',
    hooks: { SessionStart: entry, SubagentStart: entry },
  })
  const before = read(path(claude))
  expect(run('--claude-startup').code).toBe(0)
  expect(read(path(claude))).toBe(before)
  for (const name of [codex, agy, extensions, push, 'bin/aico', 'trust-log', '.gitconfig'])
    expect(existsSync(path(name))).toBe(false)
})

it('preflights the staged binary before the release switches, without configuring the guest', () => {
  const { run, path, root, native } = guest(true)
  expect(run('--check').code).toBe(0)
  expect(existsSync(path('.gemini'))).toBe(false)
  expect(existsSync(path('.local'))).toBe(false)
  expect(existsSync(path('.config/git'))).toBe(false)
  expect(existsSync(path('.gitconfig'))).toBe(false)
  expect(run('--apply').code).toBe(1)
  expect(existsSync(path(claude))).toBe(false)
  mkdirSync(path('.local/bin'), { recursive: true })
  mkdirSync(path('.local/lib/aico/hook'), { recursive: true })
  symlinkSync(join(native, 'aico-hook'), path(hook))
  symlinkSync(native, path('.local/lib/aico/hook/current'), 'dir')
  symlinkSync(root, path('.local/lib/aico/ops'), 'dir')
  expect(run('--apply').code).toBe(0)
  expect(realpathSync(path(`${extensions}aico-hook.ts`))).toBe(join(native, 'pi/aico-hook.ts'))
})

it('activates the signed outgoing verifier and policy once, preserving existing Git settings', () => {
  const { run, root, path } = guest()
  const identity = '[user]\n\tname = Guest\n'
  put(path('.gitconfig'), identity)
  expect(run('--check').code).toBe(0)
  expect(read(path('.gitconfig'))).toBe(identity)
  expect(existsSync(path(push))).toBe(false)
  const applied = run('--apply')
  expect(applied.code, applied.text).toBe(0)
  const config = read(path('.gitconfig'))
  expect(config).toContain(identity)
  expect(config).toContain('hooksPath')
  expect(read(path(push))).toContain('git-outgoing/publication-pre-push')
  expect(realpathSync(path('.config/git/secretguard'))).toBe(join(root, outgoing, 'secretguard'))
  const result = spawnSync(path(push), ['origin'], { env: { HOME: path('') }, encoding: 'utf8' })
  expect(result.stdout).toBe('verified origin\n')
  expect(run('--apply').code).toBe(0)
  expect(run('--status').code).toBe(0)
  expect(read(path('.gitconfig'))).toBe(config)
})

it.each([
  ['.gitconfig', '[core]\n\thooksPath = /another/hooks\n'],
  [push, 'personal push hook'],
  ['.config/git/hooks/pre-commit', 'inactive local hook'],
])('leaves pre-existing %s alone without changing which Git hooks run', (name, body) => {
  const { run, path } = guest()
  put(path(name), body)
  const result = run('--apply')
  expect(result.code, result.text).toBe(0)
  expect(result.text).toContain('Git hooks preserved')
  expect(read(path(name))).toBe(body)
  expect(existsSync(path('.gitconfig'))).toBe(name === '.gitconfig')
  expect(existsSync(path(push))).toBe(name === push)
  expect(existsSync(path('.config/git/secretguard'))).toBe(false)
})

it('sets up the four native integrations and ST even before optional CLIs are installed', () => {
  const { run, root, path, profile, json, dir } = guest()
  expect(run('--status').code).toBe(1)
  expect(existsSync(path(claude))).toBe(false)
  const applied = run('--apply')
  expect(applied.code, applied.text).toBe(0)
  for (const cli of ['claude', 'codex', 'pi', 'agy'])
    expect(applied.text).toMatch(new RegExp(`${cli}.*missing`, 'i'))
  expect(existsSync(join(dir, 'other'))).toBe(false)
  expect(existsSync(path('.codex/config.toml'))).toBe(false)
  expect(existsSync(path('trust-log'))).toBe(false)
  for (const cmd of ['.local/bin/aico', '.local/bin/st', 'bin/aico'])
    expect(realpathSync(path(cmd))).toBe(join(root, 'packages/cli/scripts/aico'))
  for (const name of ['aico-due.ts', 'model-guard.ts'])
    expect(realpathSync(path(extensions + name))).toBe(
      join(root, 'packages/tether/integrations/pi', name),
    )
  expect(json(agy)).toEqual({ aico: profile })
  const cc = json(claude).hooks
  const cx = json(codex).hooks
  for (const [hooks, provider] of [
    [cc, 'claude'],
    [cx, 'codex'],
  ]) {
    for (const event of [
      'SessionStart',
      'SubagentStart',
      'SubagentStop',
      'PreToolUse',
      'PostToolUse',
    ])
      expect(hooks[event][0].hooks[0].command).toContain(`aico-hook ${provider}`)
    expect(JSON.stringify(hooks.UserPromptSubmit)).toContain('inbox turn')
    expect(JSON.stringify(hooks.Stop)).toContain('inbox stop')
  }
  expect(cc.PreToolUse[0].hooks[0].onFailure).toBe('block')
  expect(cx.PreToolUse[0].matcher).toContain('apply_patch')
  expect(JSON.stringify(cc.SessionStart)).toContain('aico-due.py')
  expect(JSON.stringify(cc.Notification)).toContain('agent-state.sh')
  expect(read(path('.claude/hooks/agent-state.sh'))).toContain('agent-event')
  const status = run('--status')
  expect(status.code, status.text).toBe(0)
  expect(status.text).toMatch(/codex.*missing/i)
  expect(statSync(path(claude)).mode & 0o777).toBe(0o600)
})

it('accepts direct links from a standalone install before its ops link exists', () => {
  const { run, path, root } = guest()
  const model = 'packages/tether/integrations/pi/model-guard.ts'
  mkdirSync(path(extensions), { recursive: true })
  symlinkSync(join(root, model), path(`${extensions}model-guard.ts`))
  for (const name of ['aico', 'st'])
    symlinkSync(join(root, 'packages/cli/scripts/aico'), path(`.local/bin/${name}`))
  const result = run('--apply')
  expect(result.code, result.text).toBe(0)
  expect(realpathSync(path('.local/lib/aico/ops'))).toBe(root)
  expect(run('--status').code).toBe(0)
})

it('keeps existing hook positions, accounts, permissions and unrelated settings across reruns', () => {
  const { run, local, json, path } = guest()
  const mine = { hooks: [{ type: 'command', command: 'local-task' }] }
  const settings = { env: { LOCAL: 'private-marker' }, hooks: { SessionStart: [mine] } }
  local(claude, settings)
  local(codex, { hooks: { Stop: [mine] } })
  local(agy, { other: { Stop: [] } })
  put(path('.local/bin/codex'), '#!/bin/bash\nexit 1', 0o755)
  put(path('.codex/config.toml'), '# local options\n')
  for (const file of [
    '.claude/.credentials.json',
    '.codex/auth.json',
    '.pi/agent/auth.json',
    '.config/aico/accounts.json',
  ])
    local(file, { fixture: 'account-marker' })
  const first = run('--apply')
  expect(first.code, first.text).toBe(0)
  expect(first.text).not.toMatch(/private-marker|account-marker/)
  expect(json(claude).env).toEqual(settings.env)
  expect(json(claude).hooks.SessionStart[0]).toEqual(mine)
  expect(json(codex).hooks.Stop[0]).toEqual(mine)
  expect(json(agy).other).toEqual({ Stop: [] })
  const snapshot = () =>
    [claude, codex, agy].map((file) => [statSync(path(file)).ino, read(path(file))])
  const before = snapshot()
  expect(run('--apply').code).toBe(0)
  expect(snapshot()).toEqual(before)
  expect(read(path('.codex/config.toml'))).toBe('# local options\n')
  expect(read(path('.codex/auth.json'))).toBe('{"fixture":"account-marker"}')
  expect(existsSync(path('trust-log'))).toBe(false)
})

it('uses native Codex review only on the Aico-only hooks file, never on preflight', () => {
  const { path, run } = guest()
  put(path('.local/bin/codex'), '#!/bin/bash\nexit 1', 0o755)
  expect(run('--check').code).toBe(0)
  expect(existsSync(path('trust-log'))).toBe(false)
  expect(run('--apply').code).toBe(0)
  expect(read(path('trust-log'))).toContain('codex-trust --cwd')
  expect(run('--status').text).toContain('codex Aico hooks trusted')
  expect(read(path('trust-log')).trim().split('\n').at(-1)).toContain('codex-trust --check')
  put(path('.codex/config.toml'), '[hooks.state]\n')
  expect(run('--apply').code).toBe(0)
  expect(read(path('trust-log'))).toContain('codex-trust --check')
  expect(read(path('.codex/config.toml'))).toBe('[hooks.state]\n')
})

it('fills in missing events without duplicating existing Aico entries or overriding a local opt-out', () => {
  const { local, run, json } = guest()
  const entry = { type: 'command', command: '$HOME/.local/bin/aico-hook claude', timeout: 30 }
  local(claude, { disableAllHooks: true, hooks: { SessionStart: [{ hooks: [entry] }] } })
  expect(run('--apply').code).toBe(0)
  const config = json(claude)
  expect(config.disableAllHooks).toBe(true)
  expect(config.hooks.SessionStart[0].hooks).toEqual([entry])
  expect(JSON.stringify(config.hooks.SessionStart).match(/aico-hook claude/g)).toHaveLength(1)
  expect(config.hooks.SubagentStart).toBeDefined()
  expect(run('--status').text).toContain('disabled')
})

it('reports an omitted Claude puller and configures it once the next release supplies it', () => {
  const { root, run, json } = guest()
  const helper = join(root, 'native/host-steward/aico-due.py')
  rmSync(helper)
  const applied = run('--apply')
  expect(applied.code).toBe(0)
  expect(applied.text).toContain('wake helper missing')
  expect(JSON.stringify(json(claude))).not.toContain('aico-due.py')
  put(helper, 'fixture')
  expect(run('--status').code).toBe(1)
  expect(run('--apply').code).toBe(0)
  expect(JSON.stringify(json(claude).hooks.Stop)).toContain('aico-due.py')
})

it.each([
  [codex, '{"hooks": {"Stop": "private-marker"}}'],
  [claude, '{"hooks":{}, "hooks":{}}'],
  [agy, '{"aico":{"mine":"private-marker"}}'],
  [agy, 'private-marker'],
  [`${extensions}aico-hook.ts`, 'private-marker'],
  ['.local/bin/st', 'private-marker'],
])('refuses conflicting or invalid %s before writing other files', (file, original) => {
  const { run, path } = guest()
  put(path(file), original)
  for (const action of ['--check', '--apply']) {
    const result = run(action)
    expect(result.code).toBe(1)
    expect(result.text).toContain(file)
    expect(result.text).not.toContain('private-marker')
    expect(read(path(file))).toBe(original)
    expect(existsSync(path('.local/bin/aico'))).toBe(false)
    expect(existsSync(path('.claude/hooks/agent-state.sh'))).toBe(false)
  }
})

it('leaves redirected config paths and their targets alone', () => {
  const { run, path, dir } = guest()
  const outside = join(dir, 'elsewhere')
  put(join(outside, 'settings.json'), '{}')
  symlinkSync(outside, path('.claude'))
  expect(run('--apply').code).toBe(1)
  expect(read(join(outside, 'settings.json'))).toBe('{}')
  expect(existsSync(path(codex))).toBe(false)
})

it('rejects a relative root, unknown actions, missing assets and a missing hook', () => {
  const { run, path, root } = guest()
  expect(run('--apply', 'release').code).toBe(2)
  expect(run('--install').code).toBe(2)
  rmSync(join(root, 'packages/tether/integrations/pi/aico-due.ts'))
  expect(run('--check').code).toBe(1)
  rmSync(path(hook))
  expect(run('--status').text).toMatch(/missing.*aico-hook|aico-hook.*missing/i)
  expect(run('--apply').code).toBe(1)
  expect(existsSync(path(claude))).toBe(false)
})
