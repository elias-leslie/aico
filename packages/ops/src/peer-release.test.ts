import { execFileSync, spawnSync } from 'node:child_process'
import { createHash } from 'node:crypto'
import {
  chmodSync,
  existsSync,
  linkSync,
  mkdirSync,
  mkdtempSync,
  readdirSync,
  readFileSync,
  rmSync,
  statSync,
  symlinkSync,
  utimesSync,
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

it('keeps peer releases referenced by units, links and processes even with a large unit listing', () => {
  const home = mkdtempSync(join(tmpdir(), 'peer-prune-'))
  dirs.push(home)
  const releases = join(home, '.local/lib/aico/releases')
  const units = join(home, '.config/systemd/user')
  const dropIns = join(units, 'worker.service.d')
  mkdirSync(dropIns, { recursive: true })
  const sha = (digit: string) => digit.repeat(40)
  const active = `.${sha('a')}.partial`
  const stale = `.${sha('b')}.partial`
  const kept = ['1', '2', '3', '4', '5', '6', '8'].map(sha)
  for (const name of [...kept, active, stale, sha('7')]) {
    mkdirSync(join(releases, name, 'packages'), { recursive: true })
    utimesSync(join(releases, name), 1, 1)
  }
  utimesSync(join(releases, sha('6')), 10, 10)
  // A match near the start used to close grep's input early, tripping pipefail on printf.
  writeFileSync(
    join(units, 'worker.service'),
    `WorkingDirectory=${releases}/${sha('1')}/packages\n` + '# padding\n'.repeat(120_000),
  )
  writeFileSync(join(dropIns, 'cwd.conf'), `WorkingDirectory=${releases}/${sha('2')}\n`)
  symlinkSync(join(releases, sha('3')), join(releases, '../ops'))
  symlinkSync(sha('8'), join(releases, 'current'))
  const openFile = join(releases, active, 'upload')
  writeFileSync(openFile, 'transferring')
  const deploy = readFileSync(new URL('../../../scripts/deploy-remote.sh', import.meta.url), 'utf8')
  const prune = deploy.split("<<'PRUNE'\n")[1]?.split('\nPRUNE\n')[0]
  if (!prune) throw new Error('Missing peer cleanup script')
  // The parent shell stays in a release root and holds a partial transfer open.
  const result = spawnSync('bash', ['-c', 'exec 9<"$UPLOAD"; bash -s; exit $?'], {
    cwd: join(releases, sha('4')),
    env: { PATH: process.env.PATH, HOME: home, UPLOAD: openFile, KEEP: '1', RUNNING: sha('5') },
    encoding: 'utf8',
    input: prune,
  })
  expect(result.status, result.stderr).toBe(0)
  expect(readdirSync(releases).sort()).toEqual([active, ...kept, 'current'])
  expect(result.stdout.trim()).toBe('2')
})

it('skips deploy calmly (exit 0) when receiver release-pin.json is pinned or malformed', () => {
  const dir = mkdtempSync(join(tmpdir(), 'peer-pin-'))
  dirs.push(dir)
  const sha = 'd'.repeat(40)
  const bin = join(dir, 'bin')
  const releases = join(dir, 'releases')
  const peerHome = join(dir, 'peer-home')
  const workDir = join(dir, 'scripts')
  const marker = join(dir, 'called')
  mkdirSync(bin, { recursive: true })
  mkdirSync(releases, { recursive: true })
  mkdirSync(join(peerHome, '.config/aico'), { recursive: true })
  mkdirSync(workDir, { recursive: true })
  writeFileSync(join(releases, '.accepted'), `${sha}\n`)
  writeFileSync(join(workDir, 'peer-release.sh'), readFileSync(script))
  chmodSync(join(workDir, 'peer-release.sh'), 0o755)
  writeFileSync(join(workDir, 'deploy-remote.sh'), `#!/bin/sh\necho deploy >> "${marker}"\n`, {
    mode: 0o755,
  })
  writeFileSync(join(workDir, 'peer-tools.sh'), `#!/bin/sh\necho tools >> "${marker}"\n`, {
    mode: 0o755,
  })
  writeFileSync(
    join(bin, 'ssh'),
    `#!/bin/sh
shift 5
HOME="${peerHome}" XDG_CONFIG_HOME="${peerHome}/.config" exec bash -c "$1"
`,
    { mode: 0o755 },
  )
  writeFileSync(join(bin, 'tether'), `#!/bin/sh\necho tether >> "${marker}"\n`, { mode: 0o755 })

  // 1. Valid pin with reason => calm skip, exit 0, zero deploy/tether/tools calls.
  writeFileSync(
    join(peerHome, '.config/aico/release-pin.json'),
    JSON.stringify({ pinned: true, reason: 'client demo' }),
  )
  const pinned = spawnSync('bash', [join(workDir, 'peer-release.sh'), 'aico-gem', 'aico'], {
    encoding: 'utf8',
    env: {
      ...process.env,
      PATH: `${bin}:${process.env.PATH}`,
      AICO_RELEASES_DIR: releases,
      TETHER_BIN: join(bin, 'tether'),
    },
  })
  expect(pinned.status, pinned.stderr).toBe(0)
  expect(pinned.stdout).toContain('aico is pinned (client demo); skipping release.')
  expect(existsSync(marker)).toBe(false)

  // 2. Malformed release-pin.json => fail-closed calm skip, exit 0.
  writeFileSync(join(peerHome, '.config/aico/release-pin.json'), '{not-json')
  const corrupt = spawnSync('bash', [join(workDir, 'peer-release.sh'), 'aico-gem', 'aico'], {
    encoding: 'utf8',
    env: {
      ...process.env,
      PATH: `${bin}:${process.env.PATH}`,
      AICO_RELEASES_DIR: releases,
      TETHER_BIN: join(bin, 'tether'),
    },
  })
  expect(corrupt.status, corrupt.stderr).toBe(0)
  expect(corrupt.stdout).toContain('unreadable release pin; skipping release')
  expect(existsSync(marker)).toBe(false)
})

it('uses Fleet transport only in --collab-build mode, skips peer-tools/SSH, honors off-machine exit 0 and writes --op-file', () => {
  const dir = mkdtempSync(join(tmpdir(), 'peer-collab-'))
  dirs.push(dir)
  const sha = 'e'.repeat(40)
  const bin = join(dir, 'bin')
  const releases = join(dir, 'releases')
  const peerHome = join(dir, 'peer-home')
  const localHome = join(dir, 'local-home')
  const workDir = join(dir, 'scripts')
  const collabBuild = join(dir, 'portable-build')
  const log = join(dir, 'log')
  const socket = join(dir, 'collab-kasadis-gem/exec.sock')
  const opFile = join(
    localHome,
    '.local/state/aico/collab-release/peer-ops/collab-kasadis-gem.json',
  )
  mkdirSync(bin, { recursive: true })
  mkdirSync(releases, { recursive: true })
  mkdirSync(peerHome, { recursive: true })
  mkdirSync(join(localHome, '.local/state/aico/collab-release/peer-ops'), { recursive: true })
  mkdirSync(workDir, { recursive: true })
  mkdirSync(collabBuild, { recursive: true })
  writeFileSync(join(releases, '.accepted'), `${sha}\n`)
  writeFileSync(join(workDir, 'peer-release.sh'), readFileSync(script))
  chmodSync(join(workDir, 'peer-release.sh'), 0o755)
  writeFileSync(join(workDir, 'deploy-remote.sh'), `#!/bin/sh\necho "deploy:$*" >> "${log}"\n`, {
    mode: 0o755,
  })
  writeFileSync(
    join(workDir, 'peer-tools.sh'),
    `#!/bin/sh\necho "tools:$*" >> "${log}"\nexit 99\n`,
    {
      mode: 0o755,
    },
  )
  // Fail loudly if ssh is ever invoked in --collab-build mode.
  writeFileSync(join(bin, 'ssh'), `#!/bin/sh\necho "ssh-forbidden" >> "${log}"\nexit 98\n`, {
    mode: 0o755,
  })
  writeFileSync(
    join(bin, 'tether'),
    `#!/bin/sh
set -eu
if [ "$1 $2" = "fleet push-update" ]; then
  echo "push:$3" >> "${log}"
  echo "Tether up to date"
  echo
  exit 0
fi
[ "$1 $2 $3 $4" = "fleet exec ${socket} --" ] || exit 90
shift 4
if [ "\${AWAY:-0}" = "1" ]; then
  exit 255
fi
if [ "$1" = "true" ]; then
  exit 0
fi
if [ "$1" = "bash" ] && [ "$2" = "-c" ]; then
  case "$3" in
    *readlink*) echo "0000000000000000000000000000000000000000"; exit 0 ;;
    *) HOME="${peerHome}" XDG_CONFIG_HOME="${peerHome}/.config" exec bash -c "$3" ;;
  esac
fi
exit 91
`,
    { mode: 0o755 },
  )

  const runCollab = (extraEnv: Record<string, string> = {}, busy = false) =>
    spawnSync(
      busy ? 'flock' : 'bash',
      [
        ...(busy ? [join(releases, '.peer-collab-kasadis-gem.flock'), 'bash'] : []),
        join(workDir, 'peer-release.sh'),
        '--collab-build',
        'collab-kasadis-gem',
        '--fleet-socket',
        socket,
        '--collab-dir',
        collabBuild,
        '--op-file',
        opFile,
      ],
      {
        encoding: 'utf8',
        env: {
          ...process.env,
          HOME: localHome,
          XDG_STATE_HOME: join(localHome, '.local/state'),
          PATH: `${bin}:${process.env.PATH}`,
          AICO_RELEASES_DIR: releases,
          TETHER_BIN: join(bin, 'tether'),
          ...extraEnv,
        },
      },
    )

  const busy = runCollab({}, true)
  expect(busy.status, busy.stderr).toBe(0)
  expect(busy.stdout).toContain('already running on collab-kasadis-gem')
  expect(JSON.parse(readFileSync(opFile, 'utf8')).status).toBe('skipped')
  expect(existsSync(log)).toBe(false)

  // 1. Powered off / away guest exits 0 calmly.
  const away = runCollab({ AWAY: '1' })
  expect(away.status, away.stderr).toBe(0)
  expect(away.stdout).toContain("collab-kasadis-gem isn't answering")
  expect(JSON.parse(readFileSync(opFile, 'utf8')).status).toBe('skipped')
  expect(existsSync(log)).toBe(false)

  // 2. Online unpinned guest deploys via deploy-remote.sh --fleet-socket --collab-build (no SSH, no peer-tools) and records opFile.
  writeFileSync(
    opFile,
    JSON.stringify({ id: 'peer-op-1', startedAt: '2026-12-16T00:00:00Z', status: 'running' }),
  )
  const ok = runCollab()
  expect(ok.status, ok.stderr).toBe(0)
  const calls = readFileSync(log, 'utf8')
  expect(calls).toContain(
    `deploy:collab-kasadis-gem --sha ${sha} --fleet-socket ${socket} --collab-build ${collabBuild}`,
  )
  expect(calls).toContain('push:collab-kasadis-gem')
  expect(calls).not.toContain('ssh-forbidden')
  expect(calls).not.toContain('tools:')
  const opDoc = JSON.parse(readFileSync(opFile, 'utf8'))
  expect(opDoc).toMatchObject({
    id: 'peer-op-1',
    status: 'done',
    detail: expect.stringContaining('Tether up to date'),
  })
})

it('schedules peer-release-collab-kasadis-gem in jobs.json and strips jobs.json in portable builds', () => {
  const jobsPath = new URL('../../jobs/data/jobs.json', import.meta.url).pathname
  const jobsDoc = JSON.parse(readFileSync(jobsPath, 'utf8')) as {
    jobs: { kind: string; run: { command?: string[] } }[]
  }
  const job = jobsDoc.jobs.find((entry) => entry.kind === 'peer-release-collab-kasadis-gem')
  expect(job).toBeDefined()
  expect(job?.run.command).toEqual([
    '../../../scripts/peer-release.sh',
    '--collab-build',
    'collab-kasadis-gem',
  ])
  const packDir = new URL('../../../scripts', import.meta.url).pathname
  const stripped = execFileSync(
    'python3',
    [
      '-c',
      'import sys; sys.path.insert(0, sys.argv[1]); import collab_release_pack as p; from pathlib import Path; sys.stdout.buffer.write(p.portable("packages/jobs/data/jobs.json", Path(sys.argv[2]).read_bytes()))',
      packDir,
      jobsPath,
    ],
    { encoding: 'utf8' },
  )
  expect(JSON.parse(stripped)).toEqual({ jobs: [] })
})

// Stand in for the guest's own checked Team installer. Only the active release
// may provide its instructions, skills and adapters.
const guestInstaller = `set -eu
active=$(readlink -f "$HOME/.local/lib/aico/ops")
[[ $0 == "$active/scripts/collab-team.sh" && $* == "--apply $active/team --root $active" ]]
[[ -f $active/team/context.json ]]
echo "guest-only details"
echo "$active" >> "$HOME/applies"
[[ ! -f $HOME/fail-apply ]]
`

function autoGuest(installed = false, managed = false) {
  const dir = mkdtempSync(join(tmpdir(), 'peer-cache-'))
  dirs.push(dir)
  const sha = 'f'.repeat(40)
  const bin = join(dir, 'bin')
  const releases = join(dir, 'releases')
  const peerHome = join(dir, 'peer-home')
  const workDir = join(dir, 'scripts')
  const log = join(dir, 'log')
  const socket = join(dir, 'collab-kasadis-gem/exec.sock')
  mkdirSync(bin, { recursive: true })
  mkdirSync(releases, { recursive: true })
  mkdirSync(peerHome, { recursive: true })
  mkdirSync(workDir, { recursive: true })
  if (!installed) mkdirSync(join(dir, '.git'))
  const serviceRoot = installed ? dir : join(releases, sha)
  mkdirSync(serviceRoot, { recursive: true })
  writeFileSync(join(releases, '.accepted'), `${sha}\n`)
  writeFileSync(join(workDir, 'peer-release.sh'), readFileSync(script))
  chmodSync(join(workDir, 'peer-release.sh'), 0o755)
  writeFileSync(join(bin, 'guest-installer'), guestInstaller)
  // Like deploy-remote.sh, reactivating an installed SHA keeps its directory.
  writeFileSync(
    join(workDir, 'deploy-remote.sh'),
    `#!/bin/sh
set -eu
echo "deploy:$*" >> "${log}"
base="${peerHome}/.local/lib/aico"
release="$base/releases/$3"
if [ ! -d "$release" ]; then
  mkdir -p "$release"
  cp -R "$7/team" "$release/team"
fi
mkdir -p "$release/scripts"
cp "${bin}/guest-installer" "$release/scripts/collab-team.sh"
ln -sfn "$release" "$base/ops"
`,
    { mode: 0o755 },
  )
  // Exercise the real Team selector with a synthetic approved project and toolkit.
  const config = join(dir, '.config/aico')
  mkdirSync(config, { recursive: true })
  for (const rel of [
    'scripts/collab-team.sh',
    'scripts/collab_release_pack.py',
    'scripts/collab_primer.py',
    'packages/shared/data/secret-shapes.json',
  ]) {
    mkdirSync(join(dir, rel, '..'), { recursive: true })
    writeFileSync(join(dir, rel), readFileSync(new URL(`../../../${rel}`, import.meta.url)))
  }
  const checkout = join(dir, 'projects/aico')
  mkdirSync(join(checkout, '.git'), { recursive: true })
  mkdirSync(join(dir, 'packages/web-server/scripts'), { recursive: true })
  writeFileSync(
    join(dir, 'packages/web-server/scripts/aico'),
    `#!/bin/sh
if [ "$*" = "projects show aico" ]; then echo '{"id":"aico","root_path":"${checkout}"}'; fi
if [ "$3" = export ]; then printf '{"project":"%s"}\\n' "$5"; fi
`,
    { mode: 0o755 },
  )
  writeFileSync(
    join(workDir, 'collab-toolkit.py'),
    `import os,pathlib,sys
assert os.environ["AICO_REPO_ROOT"] == "${installed ? checkout : dir}"
p=pathlib.Path(sys.argv[-1]); p.mkdir(); (p/"manifest.json").write_text("{}")
`,
  )
  writeFileSync(
    join(workDir, 'collab-bundle.py'),
    `#!/usr/bin/env python3
import os, shutil, subprocess, sys, tempfile
from pathlib import Path
assert Path.cwd() == Path("${installed ? checkout : dir}")
out = Path(sys.argv[sys.argv.index("--out") + 1])
with tempfile.TemporaryDirectory() as tmp:
    src = Path(tmp) / "src"
    shutil.copytree(sys.argv[sys.argv.index("--team") + 1], src / "team")
    for rel, body in [
        ("scripts/install.sh", """#!/bin/sh
mkdir -p node_modules
for app in cli ops jobs; do mkdir -p packages/$app/dist; touch packages/$app/dist/aico-$app.mjs; done
mkdir -p packages/web-server/dist packages/web-frontend/out
touch packages/web-server/dist/aico-web.mjs packages/web-server/dist/aico-web-cli.mjs packages/web-server/dist/aico-caretaker.mjs packages/web-frontend/out/index.html
"""),
        ("native/hook/install.sh", """#!/bin/sh
mkdir -p "$HOME/.local/lib/aico/hook/releases/$AICO_HOOK_REL"
printf '#!/bin/sh\\n' > "$HOME/.local/lib/aico/hook/releases/$AICO_HOOK_REL/aico-hook"
chmod +x "$HOME/.local/lib/aico/hook/releases/$AICO_HOOK_REL/aico-hook"
"""),
    ]:
        p = src / rel
        p.parent.mkdir(parents=True, exist_ok=True)
        p.write_text(body)
        if rel.endswith(".sh"):
            p.chmod(0o755)
    env = {"PATH": os.environ["PATH"], "HOME": tmp, "GIT_CONFIG_NOSYSTEM": "1", "GIT_CONFIG_GLOBAL": "/dev/null"}
    subprocess.run(["git", "init", "-q", "-b", "main"], cwd=src, env=env, check=True)
    subprocess.run(["git", "add", "."], cwd=src, env=env, check=True)
    subprocess.run(["git", "-c", "user.name=T", "-c", "user.email=t@e.org", "commit", "-qm", "Portable Aico from ${sha}"], cwd=src, env=env, check=True)
    subprocess.run(["git", "bundle", "create", str(out), "HEAD", "refs/heads/main"], cwd=src, env=env, check=True)
`,
    { mode: 0o755 },
  )
  writeFileSync(
    join(bin, 'tether'),
    `#!/bin/sh
set -eu
if [ "$1 $2" = "fleet push-update" ]; then echo "ok"; exit 0; fi
[ "$1 $2 $3 $4" = "fleet exec ${socket} --" ] || exit 90
shift 4
if [ "$1" = "true" ]; then exit 0; fi
HOME="${peerHome}" XDG_CONFIG_HOME="${peerHome}/.config" exec "$@"
`,
    { mode: 0o755 },
  )
  writeFileSync(join(bin, 'hostname'), '#!/bin/sh\necho collab-kasadis-gem\n', { mode: 0o755 })
  writeFileSync(join(bin, 'nightshift'), '#!/bin/sh\nexit 0\n', { mode: 0o755 })
  writeFileSync(
    join(bin, 'systemctl'),
    `#!/bin/sh
set -eu
case "$*" in
  *aico-web.service) pkg=web-server; pid=101 ;;
  *aico-jobs.service) pkg=jobs; pid=102 ;;
  *) exit 97 ;;
esac
state=active
if [ -f "$HOME/state-$pkg" ]; then state=$(cat "$HOME/state-$pkg"); fi
[ "$state" != unreadable ] || exit 1
echo "ActiveState=$state"
echo "MainPID=$pid"
echo "WorkingDirectory=$HOME/.local/lib/aico/releases/${sha}/packages/$pkg"
`,
    { mode: 0o755 },
  )
  writeFileSync(
    join(bin, 'readlink'),
    `#!/bin/sh
set -eu
case "$*" in
  */proc/101/cwd) pkg=web-server ;;
  */proc/102/cwd) pkg=jobs ;;
  */proc/*) exit 98 ;;
  *) exec /usr/bin/readlink "$@" ;;
esac
release=${sha}
if [ -f "$HOME/previous-$pkg" ]; then release=${'a'.repeat(40)}; fi
echo "$HOME/.local/lib/aico/releases/$release/packages/$pkg"
`,
    { mode: 0o755 },
  )

  const run = (project: string) =>
    spawnSync(
      'bash',
      [
        join(workDir, 'peer-release.sh'),
        '--collab-build',
        'collab-kasadis-gem',
        '--fleet-socket',
        socket,
      ],
      {
        encoding: 'utf8',
        env: {
          HOME: dir,
          PATH: `${bin}:/usr/bin:/bin`,
          AICO_RELEASES_DIR: releases,
          AICO_REPO_ROOT: managed ? serviceRoot : installed ? undefined : dir,
          AICO_COLLAB_TEAM_PROJECT: project,
          TETHER_BIN: join(bin, 'tether'),
        },
      },
    )
  const build = (project: string) => {
    // Each build test sends to a fresh guest while retaining the publisher cache.
    rmSync(join(peerHome, '.local/lib/aico'), { recursive: true, force: true })
    const res = run(project)
    expect(res.status, res.stderr).toBe(0)
    const cache = readFileSync(log, 'utf8').trim().split('--collab-build ').at(-1)
    if (!cache) throw new Error('Missing guest build in deployment call')
    return cache
  }
  return { build, run, config, log, peerHome, workDir, sha }
}

it.each(['web-server', 'jobs'])('repairs a stale %s process behind a current ops link', (pkg) => {
  const { build, run, peerHome, log } = autoGuest(true)
  build('site')
  // Even the unit files can already be current if the restart failed.
  const previous = join(peerHome, `previous-${pkg}`)
  writeFileSync(previous, '')
  const repair = run('site')
  expect(repair.status, repair.stderr).toBe(0)
  expect(repair.stdout).toContain('repaired an incomplete install')
  expect(readFileSync(log, 'utf8').trim().split('\n')).toHaveLength(2)
  rmSync(previous)
  const current = run('site')
  expect(current.status, current.stderr).toBe(0)
  expect(readFileSync(log, 'utf8').trim().split('\n')).toHaveLength(2)
})

it('leaves a changing or uninspectable service alone and repairs a confirmed failure', () => {
  const { build, run, peerHome, log } = autoGuest(true)
  build('site')
  const deployed = readFileSync(log, 'utf8')
  const state = join(peerHome, 'state-jobs')
  writeFileSync(state, 'activating')
  expect(run('site').status).toBe(0)
  writeFileSync(state, 'unreadable')
  expect(run('site').status).toBe(1)
  expect(readFileSync(log, 'utf8')).toBe(deployed)
  writeFileSync(state, 'failed')
  const repair = run('site')
  expect(repair.status, repair.stderr).toBe(0)
  expect(readFileSync(log, 'utf8').trim().split('\n')).toHaveLength(2)
})

it('packs the selected release’s reviewed primer from the real checkout, including a managed launch', () => {
  const { workDir, build, peerHome } = autoGuest(true, true)
  const base = join(workDir, '..')
  const commit = (project: string, filename: string, body: string) => {
    const cwd = join(base, 'projects', project)
    const git = (...args: string[]) =>
      execFileSync('git', args, {
        cwd,
        env: { PATH: '/usr/bin:/bin', GIT_CONFIG_GLOBAL: '/dev/null', GIT_CONFIG_NOSYSTEM: '1' },
        encoding: 'utf8',
      }).trim()
    mkdirSync(join(cwd, filename, '..'), { recursive: true })
    git('init', '--quiet', '--template=')
    writeFileSync(join(cwd, filename), body)
    git('add', '.')
    git('-c', 'user.name=Test', '-c', 'user.email=t@example.org', 'commit', '-qm', 'fixture')
    return git('rev-parse', 'HEAD')
  }
  const text = 'Only this reviewed file'
  const sha256 = createHash('sha256').update(text).digest('hex')
  commit('site', 'docs/PROJECT-PRIMER.md', text)
  const policy = 'docs/desktop-recovery/approved.json'
  const legacy = commit(
    'aico',
    policy,
    JSON.stringify({ project: 'site', files: { 'PROJECT-PRIMER.md': sha256 } }),
  )
  const accepted = commit('aico', 'scripts/collab_primer.py', 'importer')
  commit('aico', policy, '{}')
  writeFileSync(join(base, 'releases/.accepted'), legacy)
  expect(existsSync(join(build('site'), 'team/primer.json'))).toBe(false)
  writeFileSync(join(base, 'releases/.accepted'), accepted)
  const cache = build('site')
  for (const dir of [cache, join(peerHome, '.local/lib/aico/releases', accepted)]) {
    const file = join(dir, 'team/primer.json')
    expect(statSync(file).mode & 0o777).toBe(0o600)
    expect(JSON.parse(readFileSync(file, 'utf8'))).toEqual({ project: 'site', sha256, text })
  }
})

it('reconciles a reactivated release’s stale Team settings in the same deployment job', () => {
  const { run, config, peerHome, sha } = autoGuest(true)
  const base = join(peerHome, '.local/lib/aico')
  const release = join(base, 'releases', sha)
  const overlay = join(release, '.hosted-team.json')
  const drive = { projects: { site: { folderId: 'old-drive' } } }
  const relay = { projects: { site: { origin: 'https://relay.example.org', repoId: 42 } } }
  writeFileSync(join(config, 'team-relay.json'), JSON.stringify(relay), { mode: 0o600 })
  mkdirSync(join(release, 'team'), { recursive: true })
  writeFileSync(join(release, 'team/context.json'), '{"project":"site"}\n')
  chmodSync(join(release, 'team/context.json'), 0o664)
  writeFileSync(join(release, 'team/team-drive.json'), JSON.stringify(drive))
  writeFileSync(overlay, JSON.stringify({ project: 'site', presets: { 'team-drive': drive } }), {
    mode: 0o600,
  })
  const prior = join(base, 'releases', 'c'.repeat(40))
  mkdirSync(prior)
  symlinkSync(prior, join(base, 'ops'))
  const result = run('site')
  expect(result.status, result.stderr).toBe(0)
  expect(result.stdout).toContain('now runs')
  expect(statSync(join(release, 'team/context.json')).mode & 0o777).toBe(0o600)
  expect(JSON.parse(readFileSync(overlay, 'utf8'))).toEqual({
    project: 'site',
    presets: { 'team-relay': relay },
  })
  expect(readFileSync(join(release, 'team/team-drive.json'), 'utf8')).toBe(JSON.stringify(drive))
  expect(existsSync(join(prior, '.hosted-team.json'))).toBe(false)
  expect(readFileSync(join(peerHome, 'applies'), 'utf8')).toBe(`${release}\n`)
})

function currentGuest() {
  const guest = autoGuest(true)
  const { peerHome, sha, workDir } = guest
  const release = join(peerHome, '.local/lib/aico/releases', sha)
  const ops = join(peerHome, '.local/lib/aico/ops')
  const context = join(release, 'team/context.json')
  const overlay = join(release, '.hosted-team.json')
  mkdirSync(join(release, 'team'), { recursive: true })
  mkdirSync(join(release, 'scripts'))
  writeFileSync(join(release, 'scripts/collab-team.sh'), guestInstaller)
  symlinkSync(release, ops)
  writeFileSync(context, '{"project":"site"}', { mode: 0o600 })
  // A settings-only refresh needs neither a toolkit export nor a build.
  rmSync(join(workDir, 'collab-toolkit.py'))
  rmSync(join(workDir, 'collab-bundle.py'))
  return { ...guest, ops, release, context, overlay }
}

it('reconciles the bundled baseline after deployment and with unchanged settings, without rebuilding', () => {
  const { run, build, log, peerHome, sha } = autoGuest(true)
  build('site')
  const deploy = readFileSync(log, 'utf8')
  const release = join(peerHome, '.local/lib/aico/releases', sha)
  const result = run('site')
  expect(result.status, result.stderr).toBe(0)
  expect(readFileSync(join(peerHome, 'applies'), 'utf8')).toBe(`${release}\n${release}\n`)
  expect(readFileSync(log, 'utf8')).toBe(deploy)
  expect(result.stdout + result.stderr).not.toContain('guest-only details')
  writeFileSync(join(peerHome, 'fail-apply'), '')
  const failure = run('site')
  expect(failure.status).toBe(1)
  expect(failure.stdout + failure.stderr).toContain('Team baseline')
  expect(failure.stdout + failure.stderr).not.toContain('guest-only details')
})

it('refreshes and removes only the current guest project’s presets over Fleet without a rebuild', () => {
  const { run, config, peerHome, release, overlay, log } = currentGuest()
  const save = (name: string, projects: object) =>
    writeFileSync(join(config, name), JSON.stringify({ projects }), { mode: 0o600 })
  const refresh = () => {
    const result = run('site')
    expect(result.status, result.stderr).toBe(0)
    expect(statSync(overlay).mode & 0o777).toBe(0o600)
    return JSON.parse(readFileSync(overlay, 'utf8'))
  }
  const folder = { folderId: '1project-A' }
  const relay = { origin: 'https://relay.example.org', repoId: 123 }
  const sites = [{ name: 'Preview', origin: 'https://preview.example.org' }]
  const bundled = join(release, 'team/team-drive.json')
  const override = join(peerHome, '.config/aico/team-drive.json')
  mkdirSync(join(override, '..'), { recursive: true })
  writeFileSync(bundled, 'bundled')
  writeFileSync(override, 'operator')
  save('team-drive.json', { site: folder, other: { folderId: 'private' } })
  save('team-relay.json', { site: relay })
  save('team-review-sites.json', { site: sites })
  expect(refresh()).toEqual({
    project: 'site',
    presets: {
      'team-drive': { projects: { site: folder } },
      'team-relay': { projects: { site: relay } },
      'review-sites': { projects: { site: sites } },
    },
  })
  const inode = statSync(overlay).ino
  refresh()
  expect(statSync(overlay).ino).toBe(inode)
  save('team-drive.json', { other: folder })
  rmSync(join(config, 'team-review-sites.json'))
  const changed = { ...relay, repoId: 456 }
  save('team-relay.json', { site: changed })
  expect(refresh()).toEqual({
    project: 'site',
    presets: { 'team-relay': { projects: { site: changed } } },
  })
  expect(statSync(overlay).ino).not.toBe(inode)
  const before = readFileSync(overlay, 'utf8')
  save('team-relay.json', { site: { ...changed, extra: 'fixture-private' } })
  const invalid = run('site')
  expect(invalid.status).not.toBe(0)
  expect(invalid.stderr + invalid.stdout).not.toContain('fixture-private')
  expect(readFileSync(overlay, 'utf8')).toBe(before)
  rmSync(join(config, 'team-relay.json'))
  expect(refresh()).toEqual({ project: 'site', presets: {} })
  expect(readFileSync(bundled, 'utf8')).toBe('bundled')
  expect(readFileSync(override, 'utf8')).toBe('operator')
  expect(existsSync(log)).toBe(false)
})

it('refuses a different project, a linked destination or a lookalike guest release', () => {
  const { run, overlay, context, peerHome, ops, sha, release } = currentGuest()
  expect(run('other').status).not.toBe(0)
  expect(existsSync(overlay)).toBe(false)
  symlinkSync(context, overlay)
  expect(run('site').status).not.toBe(0)
  expect(readFileSync(context, 'utf8')).toBe('{"project":"site"}')
  rmSync(overlay)
  const installer = join(release, 'scripts/collab-team.sh')
  rmSync(installer)
  const foreign = join(peerHome, 'other-installer')
  writeFileSync(foreign, 'touch "$HOME/unexpected"')
  symlinkSync(foreign, installer)
  expect(run('site').status).not.toBe(0)
  expect(existsSync(join(peerHome, 'unexpected'))).toBe(false)
  expect(existsSync(overlay)).toBe(false)
  rmSync(installer)
  writeFileSync(installer, guestInstaller)
  const alternate = join(peerHome, 'other', sha)
  mkdirSync(join(alternate, 'team'), { recursive: true })
  writeFileSync(join(alternate, 'team/context.json'), '{"project":"site"}')
  rmSync(ops)
  symlinkSync(alternate, ops)
  expect(run('site').status).not.toBe(0)
  expect(existsSync(overlay)).toBe(false)
  expect(existsSync(join(alternate, '.hosted-team.json'))).toBe(false)
  expect(existsSync(join(peerHome, 'applies'))).toBe(false)
})

it('runs installed packers with the registered source checkout when the job has no Git tree', () => {
  const { build } = autoGuest(true)
  expect(existsSync(join(build('site'), 'team/toolkit/manifest.json'))).toBe(true)
})

it.each([true, false])(
  'ignores the CLI installation root when packing Team tools (installed=%s)',
  (installed) => {
    const { build } = autoGuest(installed, true)
    expect(existsSync(join(build('site'), 'team/toolkit/manifest.json'))).toBe(true)
  },
)

it('keeps Team files private after checkout and cache hits without chmod on other links', () => {
  const { build, config, peerHome, run } = autoGuest(true)
  const presets = {
    'team-drive': { folderId: 'project-folder' },
    'team-relay': { origin: 'https://relay.example.org', repoId: 42 },
    'team-review-sites': [{ name: 'Preview', origin: 'https://preview.example.org' }],
  }
  for (const [name, site] of Object.entries(presets))
    writeFileSync(join(config, name + '.json'), JSON.stringify({ projects: { site } }), {
      mode: 0o600,
    })
  const cache = build('site')
  const files = ['context', 'team-drive', 'team-relay', 'review-sites'].map((name) =>
    join(cache, 'team', name + '.json'),
  )
  const original = files.map((file) => readFileSync(file))
  for (const file of files) {
    expect(statSync(file).mode & 0o777).toBe(0o600)
    chmodSync(file, 0o664)
  }
  const linked = join(config, 'unrelated')
  linkSync(files[0], linked)
  expect(build('site')).toBe(cache)
  expect(files.map((file) => readFileSync(file))).toEqual(original)
  for (const file of files) expect(statSync(file).mode & 0o777).toBe(0o600)
  expect(statSync(linked).mode & 0o777).toBe(0o664)
  rmSync(files[0])
  symlinkSync(linked, files[0])
  rmSync(join(peerHome, '.local/lib/aico/ops'))
  expect(run('site').status).not.toBe(0)
  expect(statSync(linked).mode & 0o777).toBe(0o664)
})

it('repairs a writable guest context only with matching accepted build evidence', () => {
  const { build, run, peerHome, sha } = autoGuest(true)
  const cache = build('site')
  const context = join(peerHome, '.local/lib/aico/releases', sha, 'team/context.json')
  const other = join(peerHome, 'other.json')
  const original = readFileSync(context)
  chmodSync(context, 0o664)
  linkSync(context, other)
  const refresh = run('site')
  expect(refresh.status, refresh.stderr).toBe(0)
  expect(refresh.stdout).toContain('already ran')
  expect(statSync(context).mode & 0o777).toBe(0o600)
  expect(statSync(other).mode & 0o777).toBe(0o664)
  expect(readFileSync(context)).toEqual(original)
  expect(readFileSync(other)).toEqual(original)
  chmodSync(context, 0o664)
  writeFileSync(context, '{"project":"site","extra":"changed"}')
  writeFileSync(join(cache, 'team/context.json'), readFileSync(context))
  expect(run('site').status).not.toBe(0)
  expect(statSync(context).mode & 0o777).toBe(0o664)
  writeFileSync(context, original)
  rmSync(cache, { recursive: true })
  expect(run('site').status).not.toBe(0)
  expect(statSync(context).mode & 0o777).toBe(0o664)
})

it('rebuilds and replaces an incomplete cached collab build missing CLI bundles or portable hook', () => {
  const { build, log } = autoGuest()
  const cached = build('site')
  rmSync(join(cached, 'packages/web-server/dist/aico-web-cli.mjs'))
  rmSync(join(cached, 'packages/web-server/dist/aico-caretaker.mjs'))
  rmSync(join(cached, '.home/.local/lib/aico/hook/releases'), { recursive: true })
  expect(build('site')).toBe(cached)
  expect(existsSync(join(cached, 'packages/web-server/dist/aico-web-cli.mjs'))).toBe(true)
  expect(existsSync(join(cached, 'packages/web-server/dist/aico-caretaker.mjs'))).toBe(true)
  rmSync(join(cached, 'packages/ops/dist/aico-ops.mjs'))
  expect(build('site')).toBe(cached)
  expect(existsSync(join(cached, 'packages/ops/dist/aico-ops.mjs'))).toBe(true)
  const hookId = execFileSync('git', ['-C', cached, 'rev-parse', 'HEAD'], {
    encoding: 'utf8',
  }).trim()
  expect(existsSync(join(cached, '.home/.local/lib/aico/hook/releases', hookId, 'aico-hook'))).toBe(
    true,
  )
  expect(readFileSync(log, 'utf8')).toContain(`--collab-build ${cached}`)
})

it('separates cached guest builds by project and only its configured Team settings', () => {
  const { build, config, log, run } = autoGuest()
  expect(build('site')).not.toBe(build('other'))
  const save = (name: string, projects: object) =>
    writeFileSync(join(config, name), JSON.stringify({ projects }), { mode: 0o600 })
  const preset = (cache: string, name: string) =>
    JSON.parse(readFileSync(join(cache, 'team', name), 'utf8'))
  const folder = { folderId: '1project-A' }
  const relay = { origin: 'https://relay.example.org', repoId: 123 }
  const sites = [{ name: 'Preview', origin: 'https://preview.example.org' }]
  save('team-drive.json', { site: folder, other: { folderId: '1project-B' } })
  save('team-relay.json', { site: relay })
  save('team-review-sites.json', { site: sites })
  const first = build('site')
  expect(preset(first, 'team-drive.json')).toEqual({ projects: { site: folder } })
  expect(preset(first, 'team-relay.json')).toEqual({ projects: { site: relay } })
  expect(preset(first, 'review-sites.json')).toEqual({ projects: { site: sites } })
  const other = build('other')
  expect(other).not.toBe(first)
  expect(preset(other, 'context.json').project).toBe('other')
  expect(preset(other, 'team-drive.json')).toEqual({
    projects: { other: { folderId: '1project-B' } },
  })
  for (const name of ['team-relay.json', 'review-sites.json'])
    expect(existsSync(join(other, 'team', name))).toBe(false)
  save('team-drive.json', { site: folder })
  expect(build('site')).toBe(first)
  save('team-drive.json', {})
  const withoutDrive = build('site')
  expect(withoutDrive).not.toBe(first)
  expect(existsSync(join(withoutDrive, 'team/team-drive.json'))).toBe(false)
  const before = readFileSync(log, 'utf8')
  save('team-relay.json', { site: { ...relay, extra: 'fixture-private' } })
  const bad = run('site')
  expect(bad.status).not.toBe(0)
  expect(bad.stderr + bad.stdout).not.toContain('fixture-private')
  expect(readFileSync(log, 'utf8')).toBe(before)
})

it('starts the standby health watch only after a verified remote activation', () => {
  const dir = mkdtempSync(join(tmpdir(), 'peer-watch-'))
  dirs.push(dir)
  const sha = 'a'.repeat(40)
  mkdirSync(join(dir, sha, 'packages/ops/data'), { recursive: true })
  writeFileSync(join(dir, sha, 'packages/ops/data/ops.json'), JSON.stringify({ keepReleases: 3 }))
  writeFileSync(
    join(dir, sha, '.aico-release.json'),
    JSON.stringify(['web-server', 'web-frontend', 'jobs', 'ops', 'cli', 'tether']),
  )
  writeFileSync(
    join(dir, 'ssh'),
    `#!/bin/sh
case "$4" in
  printf*) echo /home/peer ;;
  test*|cd*) exit 0 ;;
  for*) exit "$HEALTH" ;;
  basename*) echo "$RUNNING" ;;
  *"deploy watch"*) echo "$4" >> "$WATCHES" ;;
  KEEP*) cat >/dev/null; echo 0 ;;
  *) exit 94 ;;
esac
`,
    { mode: 0o755 },
  )
  const watches = join(dir, 'watches')
  const deploy = (running: string, health: number, ...args: string[]) =>
    spawnSync('bash', [join(script, '..', 'deploy-remote.sh'), 'peer', '--sha', sha, ...args], {
      encoding: 'utf8',
      env: {
        ...process.env,
        PATH: `${dir}:${process.env.PATH}`,
        AICO_RELEASES_DIR: dir,
        RUNNING: running,
        HEALTH: String(health),
        WATCHES: watches,
      },
    })
  expect(deploy(sha, 0, '--dry-run').status).toBe(0)
  expect(deploy(sha, 1).status).toBe(1)
  expect(deploy('b'.repeat(40), 0).status).toBe(1)
  expect(existsSync(watches)).toBe(false)
  const success = deploy(sha, 0)
  expect(success.status, success.stderr).toBe(0)
  expect(readFileSync(watches, 'utf8').trim().split('\n')).toEqual([
    `AICO_BIN='/home/peer/.local/bin/aico' '/home/peer/.local/bin/aico' deploy watch aico --sha '${sha}' --detach`,
  ])
})
