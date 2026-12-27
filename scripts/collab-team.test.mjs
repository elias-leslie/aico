import { execFileSync, spawnSync } from 'node:child_process'
import { createHash } from 'node:crypto'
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
  copyFileSync(
    fileURLToPath(new URL('./collab_primer.py', import.meta.url)),
    join(root, 'scripts/collab_primer.py'),
  )
  writeFileSync(
    join(root, 'packages/web-server/scripts/aico'),
    `#!/bin/bash
set -eu
[ "$4" = --project ] && [ "$5" = site ] || exit 1
echo "$3" >> "$TRACE"
case $3 in
  export) echo '{"project":"site"}' ;;
  check) test -f "$7"
    if [[ "\${8:-}" == --installed && -n "\${CONFLICT:-}" ]]; then exit 1; fi ;;
  status)
    [ "$#" == 5 ] || exit 1
    echo "{\\"installedVersion\\":$INSTALLED,\\"version\\":2,\\"sha256\\":\\"candidate\\",\\"installedSha256\\":\\"\${HASH:-candidate}\\",\\"pending\\":[]}" ;;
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

function reviewedPrimer(text, project = 'site') {
  const checkout = join(root, 'projects/aico')
  const commit = (repo, file, body) => {
    mkdirSync(join(repo, file, '..'), { recursive: true })
    const git = (...args) =>
      execFileSync('git', args, {
        cwd: repo,
        env: { PATH: '/usr/bin:/bin', GIT_CONFIG_GLOBAL: '/dev/null', GIT_CONFIG_NOSYSTEM: '1' },
      })
    git('init', '--quiet', '--template=')
    writeFileSync(join(repo, file), body)
    git('add', '.')
    git('-c', 'user.name=Test', '-c', 'user.email=t@example.org', 'commit', '-qm', 'fixture')
  }
  mkdirSync(join(checkout, 'scripts'), { recursive: true })
  copyFileSync(join(root, 'scripts/collab_primer.py'), join(checkout, 'scripts/collab_primer.py'))
  commit(
    checkout,
    'docs/desktop-recovery/approved.json',
    JSON.stringify({
      project,
      files: { 'PROJECT-PRIMER.md': createHash('sha256').update(text).digest('hex') },
    }),
  )
  const site = join(root, 'projects/site')
  commit(site, 'docs/PROJECT-PRIMER.md', text)
  writeFileSync(join(site, 'docs/PROJECT-PRIMER.md'), 'never copy working changes')
  return { AICO_REPO_ROOT: checkout }
}

it('packs only reviewed committed text, installs privately and restores the prior managed copy', () => {
  const path = join(root, '.config/aico/team-primers/site.md')
  const first = reviewedPrimer('Shared one\n')
  const packed = run('--pack', first)
  expect(packed.status, packed.stderr).toBe(0)
  const file = join(team, 'primer.json')
  expect(statSync(file).mode & 0o777).toBe(0o600)
  // The receiving VM has only the signed release, without a project checkout.
  rmSync(join(root, 'projects'), { recursive: true })
  expect(run('--preflight').status).toBe(0)
  expect(existsSync(path)).toBe(false)
  expect(run('--apply').status).toBe(0)
  expect(readFileSync(path, 'utf8')).toBe('Shared one\n')
  expect(statSync(path).mode & 0o777).toBe(0o600)
  expect(statSync(join(path, '..')).mode & 0o777).toBe(0o700)
  expect(run('--apply').status).toBe(0)
  expect(run('--rollback').status).toBe(0)
  expect(existsSync(path)).toBe(false)
  // Recognize and adopt an identical copy already shared by hand.
  writeFileSync(path, 'Shared one\n', { mode: 0o600 })
  expect(run('--apply').status).toBe(0)
  rmSync(team, { recursive: true })
  expect(run('--pack', reviewedPrimer('Shared two\n')).status).toBe(0)
  expect(run('--apply').status).toBe(0)
  expect(readFileSync(path, 'utf8')).toBe('Shared two\n')
  expect(run('--rollback').status).toBe(0)
  expect(readFileSync(path, 'utf8')).toBe('Shared one\n')
  writeFileSync(path, 'Local edit')
  expect(run('--apply').status).toBe(0)
  expect(run('--rollback').status).toBe(0)
  expect(readFileSync(path, 'utf8')).toBe('Local edit')
})

it('never exports a different project, stale approval or edited payload', () => {
  expect(run('--pack', reviewedPrimer('Other\n', 'other')).status).toBe(0)
  expect(existsSync(join(team, 'primer.json'))).toBe(false)
  rmSync(team, { recursive: true })
  const env = reviewedPrimer('Reviewed\n')
  // Keep the policy pinned to the old commit even if the working tree changes.
  writeFileSync(join(env.AICO_REPO_ROOT, 'docs/desktop-recovery/approved.json'), '{}')
  expect(run('--pack', env).status).toBe(0)
  const file = join(team, 'primer.json')
  const bytes = readFileSync(file, 'utf8')
  writeFileSync(file, bytes.replace('Reviewed', 'changed'))
  const damaged = run('--preflight')
  expect(damaged.status).not.toBe(0)
  expect(damaged.stderr).toContain('team/primer.json')
  expect(damaged.stderr).not.toContain('checkout')
  writeFileSync(file, bytes)
  symlinkSync(join(root, 'projects'), join(root, '.config'))
  const redirected = run('--apply')
  expect(redirected.status).not.toBe(0)
  expect(redirected.stderr).toContain('guest')
  expect(redirected.stderr).not.toContain('checkout')
  expect(existsSync(join(root, 'projects/aico/team-primers'))).toBe(false)
  rmSync(team, { recursive: true })
  const site = join(root, 'projects/site')
  execFileSync('git', [
    '-C',
    site,
    '-c',
    'user.name=T',
    '-c',
    'user.email=t@example.org',
    'commit',
    '-qam',
    'new',
  ])
  const stale = run('--pack', env)
  expect(stale.status).not.toBe(0)
  expect(stale.stderr).toContain('project checkout')
  expect(existsSync(team)).toBe(false)
})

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

it('rejects a changed same-version Team before switching or applying adapters', () => {
  expect(run('--pack').status).toBe(0)
  for (const action of ['--preflight', '--apply']) {
    expect(run(action, { CONFLICT: '1', INSTALLED: '2', HASH: 'prior' }).status).not.toBe(0)
    expect(steps().at(-1)).toBe('check')
  }
})

it('does not roll back a different receipt at the same version after an interrupted apply', () => {
  expect(run('--pack').status).toBe(0)
  expect(run('--apply', { TOOLKIT: 'new' }).status).toBe(0)
  expect(run('--rollback', { INSTALLED: '2', HASH: 'prior' }).status).toBe(0)
  expect(steps().at(-1)).toBe('status')
  expect(steps()).not.toContain('rollback')
})

it('checks guest dependencies before mutating adapters or the team DB', () => {
  expect(run('--pack').status).toBe(0)
  expect(run('--preflight', { FAIL_PREFLIGHT: '1' }).status).not.toBe(0)
  expect(steps().slice(-2)).toEqual(['check', 'tools preflight'])
  expect(run('--rollback').status).toBe(0)
  expect(steps().at(-1)).toBe('tools preflight')
})
