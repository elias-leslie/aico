import { spawnSync } from 'node:child_process'
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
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
  mkdirSync(join(root, 'scripts'))
  writeFileSync(
    join(root, 'packages/web-server/scripts/aico'),
    `#!/bin/bash
set -eu
[ "$4" = --project ] && [ "$5" = site ] || exit 1
echo "$3" >> "$TRACE"
case $3 in
  export) echo '{"project":"site"}' ;;
  check) test -f "$7" ;;
  apply) echo "{\\"changed\\":$CHANGED,\\"applied\\":[],\\"preserved\\":[]}" ;;
esac
`,
    { mode: 0o700 },
  )
  writeFileSync(
    join(root, 'scripts/collab-toolkit.py'),
    `
import os,sys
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
`,
  )
  writeFileSync(join(root, 'scripts/collab-adapters.sh'), 'echo "adapters $1" >> "$TRACE"\n')
})
afterEach(() => rmSync(root, { recursive: true, force: true }))

function run(action, env = {}) {
  const args = [script, action, team, '--root', root]
  if (action === '--pack') args.push('--project', 'site')
  return spawnSync('bash', args, {
    env: { PATH: process.env.PATH, HOME: root, TRACE: trace, CHANGED: 'true', ...env },
    encoding: 'utf8',
  })
}
function steps() {
  return readFileSync(trace, 'utf8').trim().split('\n')
}

it('packs without reading a personal profile and preflights without changing the guest', () => {
  const packed = run('--pack')
  expect(packed.status, packed.stderr).toBe(0)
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
  expect(steps().slice(-3)).toEqual(['adapters --apply', 'apply', 'tools apply'])
})
it('restores only a changed team transaction if toolkit activation fails', () => {
  expect(run('--pack').status).toBe(0)
  expect(run('--apply', { FAIL_TOOLS: '1' }).status).not.toBe(0)
  expect(steps().at(-1)).toBe('rollback')
  expect(run('--apply', { FAIL_TOOLS: '1', CHANGED: 'false' }).status).not.toBe(0)
  expect(steps().at(-1)).toBe('tools apply')
})
