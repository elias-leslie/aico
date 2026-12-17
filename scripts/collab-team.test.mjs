import { spawnSync } from 'node:child_process'
import {
  copyFileSync,
  existsSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  rmSync,
  statSync,
  symlinkSync,
  writeFileSync,
} from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { fileURLToPath } from 'node:url'
import { afterEach, beforeEach, expect, it } from 'vitest'

const script = fileURLToPath(new URL('./collab-team.sh', import.meta.url))
let root
let team
let trace
beforeEach(() => {
  root = mkdtempSync(join(tmpdir(), 'collab team '))
  team = join(root, 'team')
  trace = join(root, 'trace')
  mkdirSync(join(root, 'packages/web-server/scripts'), { recursive: true })
  mkdirSync(join(root, 'packages/shared/data'), { recursive: true })
  copyFileSync(
    fileURLToPath(new URL('../packages/shared/data/secret-shapes.json', import.meta.url)),
    join(root, 'packages/shared/data/secret-shapes.json'),
  )
  mkdirSync(join(root, 'scripts'))
  copyFileSync(
    fileURLToPath(new URL('./collab_release_pack.py', import.meta.url)),
    join(root, 'scripts/collab_release_pack.py'),
  )
  writeFileSync(
    join(root, 'packages/web-server/scripts/aico'),
    `#!/bin/bash
set -eu
[ "$4" = --project ] && [ "$5" = site ] || exit 1
echo "$3" >> "$TRACE"
case $3 in
  export) echo '{"project":"site"}' ;;
  check) test -f "$7" ;;
  status)
    [ "$#" == 5 ] || exit 1
    echo "{\\"installedVersion\\":$INSTALLED,\\"version\\":2,\\"pending\\":[]}" ;;
  rollback) [ "$#" == 5 ] || exit 1 ;;
  apply) echo "{\\"changed\\":$CHANGED,\\"applied\\":[],\\"preserved\\":[]}" ;;
esac
`,
    { mode: 0o700 },
  )
  writeFileSync(
    join(root, 'scripts/collab-toolkit.py'),
    `
import json,os,sys
cmd, flag, folder = sys.argv[1:]
if cmd == 'pack':
    assert flag == '--out'
    os.mkdir(folder)
else:
    assert flag == '--source'
    assert os.path.isdir(folder)
with open(os.environ['TRACE'],'a') as f:
    print('tools',cmd,file=f)
if cmd == 'apply' and os.getenv('FAIL_TOOLS'):
    sys.exit(1)
if cmd == 'preflight' and os.getenv('FAIL_PREFLIGHT'):
    print('missing Chromium')
    sys.exit(1)
print(json.dumps({'id':'new','installed':os.getenv('TOOLKIT'),'changed':os.getenv('TOOLKIT')!='new'}))
`,
  )
  writeFileSync(join(root, 'scripts/collab-adapters.sh'), 'echo "adapters $1" >> "$TRACE"\n')
})
afterEach(() => rmSync(root, { recursive: true, force: true }))

function run(action, env = {}, extra = []) {
  const args = [script, action, team, '--root', root]
  if (action === '--pack') args.push('--project', 'site')
  return spawnSync('bash', [...args, ...extra], {
    env: {
      PATH: '/usr/bin:/bin',
      HOME: root,
      TRACE: trace,
      CHANGED: 'true',
      INSTALLED: '1',
      ...env,
    },
    encoding: 'utf8',
  })
}
function steps() {
  return readFileSync(trace, 'utf8').trim().split('\n')
}

it('packs without reading a personal profile and preflights without changing the guest', () => {
  const config = join(root, '.config/aico')
  mkdirSync(config, { recursive: true })
  for (const name of ['team-drive.json', 'team-relay.json'])
    writeFileSync(join(config, name), 'leave this alone', { mode: 0o600 })
  const packed = run('--pack')
  expect(packed.status, packed.stderr).toBe(0)
  for (const name of ['review-sites.json', 'team-drive.json', 'team-relay.json'])
    expect(existsSync(join(team, name))).toBe(false)
  expect(run('--pack').status).not.toBe(0)
  expect(run('--check').status).toBe(0)
  expect(steps()).toEqual([
    'export',
    'check',
    'tools pack',
    'check',
    'tools check',
    'adapters --check',
  ])
  expect(run('--apply').status).toBe(0)
  expect(steps().slice(-4)).toEqual(['adapters --apply', 'status', 'apply', 'tools apply'])
})

it('packs only the selected project from each explicitly supplied Team settings file', () => {
  const file = join(root, 'review sites.json')
  const sites = [
    { name: 'Shared preview', origin: 'https://preview.example.org', branch: 'review/landing' },
    { name: 'Personal preview', origin: 'https://personal.example.org' },
    { name: 'Live', origin: 'https://www.example.org', branch: 'main' },
  ]
  writeFileSync(
    file,
    JSON.stringify({ projects: { site: sites, other: [{ private: 'irrelevant' }] } }),
    { mode: 0o600 },
  )
  const drive = join(root, 'drive settings.json')
  const relay = join(root, 'relay settings.json')
  const folder = { folderId: '1folder-A' }
  const endpoint = { origin: 'https://relay.example.org', repoId: 128 }
  for (const [path, site] of [
    [drive, folder],
    [relay, endpoint],
  ])
    writeFileSync(path, JSON.stringify({ projects: { site, other: { private: 'irrelevant' } } }), {
      mode: 0o600,
    })
  // Inherited filesystem permissions can override the packer's umask.
  const acl = spawnSync('setfacl', ['-m', 'd:g::rwx,d:m::rwx', root])
  if (!acl.error) expect(acl.status).toBe(0)
  const result = run('--pack', {}, [
    '--team-relay',
    relay,
    '--review-sites',
    file,
    '--team-drive',
    drive,
  ])
  expect(result.status, result.stderr).toBe(0)
  for (const name of ['context.json', 'review-sites.json', 'team-drive.json', 'team-relay.json'])
    expect(statSync(join(team, name)).mode & 0o777).toBe(0o600)
  expect(JSON.parse(readFileSync(join(team, 'review-sites.json'), 'utf8'))).toEqual({
    projects: { site: sites },
  })
  expect(JSON.parse(readFileSync(join(team, 'team-drive.json'), 'utf8'))).toEqual({
    projects: { site: folder },
  })
  expect(JSON.parse(readFileSync(join(team, 'team-relay.json'), 'utf8'))).toEqual({
    projects: { site: endpoint },
  })
})

it('rejects ambiguous or unsafe inputs without publishing a partial Team export', () => {
  const drive = join(root, 'drive.json')
  const relay = join(root, 'relay.json')
  writeFileSync(drive, JSON.stringify({ projects: { site: { folderId: '1folder-A' } } }), {
    mode: 0o600,
  })
  writeFileSync(relay, JSON.stringify({ projects: { other: { repoId: 23 } } }), { mode: 0o600 })
  symlinkSync(drive, `${drive}.link`)
  for (const args of [
    ['--team-drive', drive, '--team-relay', relay],
    ['--team-drive', drive, '--team-drive', drive],
    ['--team-drive', `${drive}.link`],
    ['--team-drive'],
    ['--unknown', drive],
  ]) {
    expect(run('--pack', {}, args).status).not.toBe(0)
    expect(existsSync(team)).toBe(false)
  }
})

it('restores only a changed team transaction if toolkit activation fails', () => {
  expect(run('--pack').status).toBe(0)
  expect(run('--apply', { FAIL_TOOLS: '1' }).status).not.toBe(0)
  expect(steps().at(-1)).toBe('rollback')
  expect(run('--apply', { FAIL_TOOLS: '1', CHANGED: 'false', INSTALLED: '2' }).status).not.toBe(0)
  expect(steps().at(-1)).toBe('tools apply')
})

it('leaves prior undo points intact for identical releases and restores only changed components', () => {
  expect(run('--pack').status).toBe(0)
  const unchanged = { CHANGED: 'false', INSTALLED: '2', TOOLKIT: 'new' }
  expect(run('--apply', unchanged).status).toBe(0)
  const before = steps()
  expect(run('--rollback', unchanged).status).toBe(0)
  expect(steps()).toEqual(before)
  expect(run('--apply', { ...unchanged, TOOLKIT: 'old' }).status).toBe(0)
  expect(run('--rollback', unchanged).status).toBe(0)
  expect(steps().slice(-2)).toEqual(['tools apply', 'tools rollback'])
  expect(run('--apply', { TOOLKIT: 'new' }).status).toBe(0)
  expect(run('--rollback', unchanged).status).toBe(0)
  expect(steps().slice(-3)).toEqual(['tools apply', 'status', 'rollback'])
})

it('retains both original receipts after reapply, and rollback recovery is idempotent', () => {
  expect(run('--pack').status).toBe(0)
  expect(run('--apply').status).toBe(0)
  const active = { INSTALLED: '2', CHANGED: 'false', TOOLKIT: 'new' }
  expect(run('--apply', active).status).toBe(0)
  expect(run('--rollback', active).status).toBe(0)
  const restored = steps()
  expect(restored.slice(-3)).toEqual(['tools rollback', 'status', 'rollback'])
  expect(run('--rollback', active).status).toBe(0)
  expect(steps()).toEqual(restored)
})

it('checks guest dependencies before mutating adapters or the team DB', () => {
  expect(run('--pack').status).toBe(0)
  expect(run('--preflight', { FAIL_PREFLIGHT: '1' }).status).not.toBe(0)
  expect(steps().slice(-2)).toEqual(['check', 'tools preflight'])
  expect(run('--rollback').status).toBe(0)
  expect(steps().at(-1)).toBe('tools preflight')
})
