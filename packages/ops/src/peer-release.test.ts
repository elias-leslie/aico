import { spawnSync } from 'node:child_process'
import { chmodSync, mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs'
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
