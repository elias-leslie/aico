import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { expect, it } from 'vitest'
import { collabReleaseStatus } from './collab-release'

it('reports the local verified installation, excluding config and obsolete check results', () => {
  const home = mkdtempSync(join(tmpdir(), 'release-state-'))
  try {
    expect(collabReleaseStatus(home).state).toBe('Disabled')
    const dir = join(home, '.local/state/aico/collab-release')
    mkdirSync(dir, { recursive: true })
    mkdirSync(join(home, '.config/aico'), { recursive: true })
    writeFileSync(join(home, '.config/aico/collab-release.json'), 'not for the UI')
    expect(collabReleaseStatus(home).state).toBe('Fault')
    writeFileSync(join(dir, 'active.json'), '{"current":{"id":"one"}}')
    const cached = { installed: 'one', state: 'Ready to update', available: 'two' }
    writeFileSync(join(dir, 'status.json'), JSON.stringify({ ...cached, config: 'private' }))
    expect(collabReleaseStatus(home)).toMatchObject({ ...cached, enabled: true })
    expect(collabReleaseStatus(home)).not.toHaveProperty('config')
    writeFileSync(join(dir, 'active.json'), '{"current":{"id":"two"}}')
    expect(collabReleaseStatus(home).state).toBe('Fault')
    writeFileSync(join(dir, 'disabled'), '')
    expect(collabReleaseStatus(home)).toMatchObject({
      state: 'Disabled',
      installed: 'two',
      available: null,
    })
  } finally {
    rmSync(home, { recursive: true, force: true })
  }
})
