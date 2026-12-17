import { execFileSync } from 'node:child_process'
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { dirname, join } from 'node:path'
import { fileURLToPath } from 'node:url'
import { afterEach, expect, it } from 'vitest'

const scripts = fileURLToPath(new URL('../../../scripts/', import.meta.url))
const unit = 'tether@default.service'
const managed = readFileSync(join(scripts, 'systemd', unit), 'utf8')
const roots: string[] = []
afterEach(() => {
  for (const root of roots.splice(0)) rmSync(root, { recursive: true, force: true })
})

function setup(portable: boolean, existing = true) {
  const root = mkdtempSync(join(tmpdir(), 'peer-units-'))
  roots.push(root)
  function write(path: string, data: string) {
    mkdirSync(dirname(join(root, path)), { recursive: true })
    writeFileSync(join(root, path), data)
  }
  const installed = '.config/systemd/user/' + unit
  const old = join(root, '.local/lib/aico/releases', 'a'.repeat(40))
  if (existing) write(installed, managed.replaceAll('__PROJECT_ROOT__', old))
  if (!portable) write('scripts/systemd/' + unit, managed)
  write('packages/tether/deploy/tether@.service', 'template')
  // Exercise the installer's unit step without the build, prerequisites or a real manager.
  const installer = readFileSync(join(scripts, 'install.sh'), 'utf8')
  const end = installer.indexOf('\ncheck_prerequisites\n')
  expect(end).toBeGreaterThan(0)
  const definitions = installer.slice(0, end)
  write(
    'scripts/units.sh',
    definitions + '\nsystemctl() { [[ "$*" = "--user daemon-reload" ]]; }\ninstall_units\n',
  )
  return (keep: boolean) => {
    execFileSync('bash', ['scripts/units.sh', ...(keep ? ['--keep-tether'] : [])], {
      cwd: root,
      env: { PATH: '/usr/bin:/bin', HOME: root },
    })
    return readFileSync(join(root, installed), 'utf8')
  }
}

it('retains the hub environment when a signed daemon has no prior instance unit', () => {
  const result = setup(false, false)(true)
  expect(result).toContain('TETHER_AICO_URL')
  expect(result).not.toMatch(/^(WorkingDirectory|ExecStartPre)=/m)
})

it.each([true, false])(
  'keeps the signed daemon independent of rotating web releases (portable %s)',
  (portable) => {
    const install = setup(portable)
    const result = install(true)
    expect(result).not.toMatch(/^(WorkingDirectory|ExecStartPre)=.*packages\/tether/m)
    expect(result).toContain('ExecStart=%h/.local/lib/tether/bin/tether --instance default serve')
    expect(result).toContain('TETHER_AICO_URL')
    expect(install(true)).toBe(result)
    if (!portable) expect(install(false)).toMatch(/^WorkingDirectory=.*packages\/tether$/m)
  },
)
