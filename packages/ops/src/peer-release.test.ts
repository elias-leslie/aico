import { execFileSync, spawnSync } from 'node:child_process'
import {
  chmodSync,
  existsSync,
  mkdirSync,
  mkdtempSync,
  readdirSync,
  readFileSync,
  rmSync,
  writeFileSync,
} from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, expect, it } from 'vitest'

const script = new URL('../../../scripts/peer-release.sh', import.meta.url).pathname
const dirs: string[] = []
afterEach(() => {
  for (const dir of dirs.splice(0)) rmSync(dir, { recursive: true, force: true })
})

/** The job against a stand-in ssh that always exits `sshExit`. */
function run(sshExit: number) {
  const dir = mkdtempSync(join(tmpdir(), 'peer-release-'))
  dirs.push(dir)
  const bin = join(dir, 'bin')
  const releases = join(dir, 'releases')
  mkdirSync(bin)
  mkdirSync(releases)
  writeFileSync(join(releases, '.accepted'), `${'a'.repeat(40)}\n`)
  writeFileSync(join(bin, 'ssh'), `#!/bin/sh\nexit ${sshExit}\n`)
  chmodSync(join(bin, 'ssh'), 0o755)
  return spawnSync('bash', [script, 'peer-host', 'peer'], {
    encoding: 'utf8',
    env: { ...process.env, PATH: `${bin}:${process.env.PATH}`, AICO_RELEASES_DIR: releases },
  })
}

it('a peer that does not answer is left for the next run, not a failed job', () => {
  const result = run(255)
  expect(result.status).toBe(0)
  expect(result.stdout).toContain("peer isn't answering; the next run sends its release.")
})

it('a peer that answers with an error still fails the job', () => {
  expect(run(1).status).toBe(1)
})

it('sends a verified build through Fleet without restarting its transport or copying local files', () => {
  const dir = mkdtempSync(join(tmpdir(), 'fleet-release-'))
  dirs.push(dir)
  const sha = 'c'.repeat(40)
  const source = join(dir, sha)
  const home = join(dir, 'peer')
  const releases = join(home, '.local/lib/aico/releases')
  const socket = join(dir, 'example-peer/exec.sock')
  const target = join(releases, sha)
  const payload = Buffer.from([0, 0xff, 0x0a, 0x08])
  mkdirSync(join(source, 'scripts'), { recursive: true })
  mkdirSync(releases, { recursive: true })
  writeFileSync(
    join(source, '.aico-release.json'),
    JSON.stringify(['web-server', 'web-frontend', 'jobs', 'ops', 'cli', 'tether']),
  )
  writeFileSync(join(source, 'scripts/install.sh'), '# --keep-tether)\nexit 99\n')
  writeFileSync(join(source, 'bundle'), payload)
  for (const name of [
    '.env',
    '.env.local',
    '.npmrc',
    'aico-join-device.json',
    'local.db',
    'task.tmp',
  ])
    writeFileSync(join(source, 'scripts', name), 'fixture')
  // Real rsync and remote shell, local stand-in for Fleet. Halt at the installer.
  const tether = join(dir, 'mock-tether')
  writeFileSync(
    tether,
    `#!/bin/sh
set -eu
[ "$1 $2 $3 $4" = "fleet exec $SOCKET --" ] || exit 90
shift 4
case "$1" in
  rsync) [ "$2" = --server ] || exit 91 ;;
  bash)
    [ "$2" = -c ] || exit 92
    case "$3" in
      'hostname -s') echo example-peer; exit 0 ;;
      mkdir*) [ "$DRY" = no ] || exit 93 ;;
      cd*) echo "$3"; exit 42 ;;
      printf*|test*|readlink*|mv*) ;;
      *) exit 94 ;;
    esac ;;
  *) exit 95 ;;
esac
export HOME="$PEER"
exec "$@"
`,
    { mode: 0o755 },
  )
  const deploy = new URL('../../../scripts/deploy-remote.sh', import.meta.url).pathname
  const send = (dry: boolean, host = 'example-peer', extra: string[] = []) =>
    spawnSync(
      'bash',
      [
        deploy,
        host,
        '--sha',
        sha,
        '--fleet-socket',
        socket,
        ...extra,
        ...(dry ? ['--dry-run'] : []),
      ],
      {
        encoding: 'utf8',
        env: {
          ...process.env,
          AICO_RELEASES_DIR: dir,
          PEER: home,
          SOCKET: socket,
          TETHER_BIN: tether,
          DRY: dry ? 'yes' : 'no',
        },
      },
    )
  expect(send(true, 'wrong-host').status).not.toBe(0)
  const dry = send(true)
  expect(dry.status, dry.stderr).toBe(0)
  expect(readdirSync(releases)).toEqual([])
  const guest = join(dir, 'guest')
  const args = ['--collab-build', guest]
  expect(send(true, 'example-peer', args).status).not.toBe(0)
  mkdirSync(guest)
  const git = (...args: string[]) =>
    execFileSync('git', args, {
      cwd: guest,
      env: { HOME: dir, PATH: process.env.PATH, GIT_CONFIG_NOSYSTEM: '1' },
      stdio: 'pipe',
    })
  git('init', '-q', '--template=')
  for (const name of [
    'scripts/install.sh',
    'team/toolkit/manifest.json',
    'packages/web-server/dist/aico-web.mjs',
    'packages/web-frontend/out/index.html',
  ]) {
    mkdirSync(join(guest, name, '..'), { recursive: true })
    writeFileSync(join(guest, name), 'fixture')
  }
  git('add', '.')
  git(
    '-c',
    'user.name=Fixture',
    '-c',
    'user.email=test@example.org',
    'commit',
    '-qm',
    'Portable Aico from ' + sha,
  )
  writeFileSync(join(dir, '.accepted'), sha)
  expect(send(true, 'example-peer', args).stderr).toContain('portable aico-hook')
  const hook = join(
    guest,
    '.home/.local/lib/aico/hook/releases',
    git('rev-parse', 'HEAD').toString().trim(),
    'aico-hook',
  )
  mkdirSync(join(hook, '..'), { recursive: true })
  writeFileSync(hook, 'portable tool', { mode: 0o755 })
  expect(send(true, 'example-peer', args).status).toBe(0)
  writeFileSync(join(guest, 'personal.txt'), 'private')
  expect(send(true, 'example-peer', args).status).not.toBe(0)
  rmSync(join(guest, 'personal.txt'))
  writeFileSync(join(guest, 'scripts/install.sh'), 'changed')
  expect(send(true, 'example-peer', args).status).not.toBe(0)
  const result = send(false)
  expect(result.status, result.stderr).toBe(42)
  expect(result.stdout).toContain('Copy checked')
  expect(result.stdout).toContain('bash scripts/install.sh --prebuilt --start --keep-tether')
  expect(existsSync(join(target, '.aico-release.json'))).toBe(false)
  expect(readFileSync(join(target, 'bundle'))).toEqual(payload)
  expect(readdirSync(join(target, 'scripts'))).toEqual(['install.sh'])
})

it('verifies the release despite directory time changes but rejects changed bytes', () => {
  const dir = mkdtempSync(join(tmpdir(), 'peer-verify-'))
  dirs.push(dir)
  const sha = 'b'.repeat(40)
  const source = join(dir, sha)
  const target = join(dir, 'peer', '.local/lib/aico/releases', `.${sha}.partial`)
  mkdirSync(join(source, 'pkg'), { recursive: true })
  mkdirSync(join(dir, 'peer', '.local/lib/aico/releases'), { recursive: true })
  writeFileSync(
    join(source, '.aico-release.json'),
    JSON.stringify(['web-server', 'web-frontend', 'jobs', 'ops', 'cli', 'tether']),
  )
  writeFileSync(join(source, 'pkg/file'), 'good')
  // Use real rsync over a local transport. Stop at promotion, before any install.
  writeFileSync(
    join(dir, 'ssh'),
    `#!/bin/sh
shift 3
case "$1" in
  printf*) echo "$PEER" ;;
  test*) exit 1 ;;
  readlink*|mkdir*) exit 0 ;;
  rsync)
    if [ -f "$STAGING/pkg/file" ]; then
      if [ "$CORRUPT" = yes ]; then printf bad! > "$STAGING/pkg/file"; fi
      touch -d @1 "$STAGING/pkg"
    fi
    exec "$@" ;;
  mv*) echo "Ready to promote"; exit 42 ;;
  *) exit 99 ;;
esac
`,
    { mode: 0o755 },
  )
  const deploy = new URL('../../../scripts/deploy-remote.sh', import.meta.url).pathname
  const verify = (corrupt: string) =>
    spawnSync('bash', [deploy, 'peer-host', '--sha', sha], {
      encoding: 'utf8',
      env: {
        ...process.env,
        PATH: `${dir}:${process.env.PATH}`,
        AICO_RELEASES_DIR: dir,
        PEER: join(dir, 'peer'),
        STAGING: target,
        CORRUPT: corrupt,
      },
    })
  const clean = verify('no')
  expect(clean.stdout, clean.stderr).toContain('Ready to promote')
  const corrupt = verify('yes')
  expect(corrupt.stderr).toContain('pkg/file')
  expect(corrupt.stdout).not.toContain('Ready to promote')
})
