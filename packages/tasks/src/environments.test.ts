import { describe, expect, it } from 'vitest'
import { openTasksDb, Registry } from './index'

const guest = { kind: 'ct', id: 150, label: 'Sunday demo', intent: 'on-demand', power: true }
const host = { kind: 'host', label: 'Local', intent: 'always', power: false }
const site = { id: 'site', name: 'Sunday', tier: 'test', url: 'https://example.org/menu' }

function registry() {
  const db = openTasksDb(':memory:')
  const registry = new Registry(db)
  registry.register({ id: 'one', root: '/one' })
  return registry
}

describe('project environments', () => {
  it('backfills legacy machines, preserves links across reorder and rename, and unlinks without discarding workers', () => {
    const r = registry()
    r.db
      .prepare(
        "UPDATE projects SET agent_configs = json_object('runtime',json(?)) WHERE id = 'one'",
      )
      .run(JSON.stringify([guest, host]))
    expect(r.get('one')?.runtime[0].key).toBeUndefined()
    const [a, b] = r.setRuntime('one', [guest, host]).runtime
    expect(a.key).toBeTruthy()
    expect(b.key).not.toBe(a.key)
    const envs = [
      { ...site, machineKey: a.key },
      { id: 'worker', name: 'Worker', tier: 'test', machineKey: a.key },
    ]
    r.setRuntime('one', undefined, envs)
    const updated = r.setRuntime('one', [b, { ...a, label: 'Renamed' }])
    expect(updated.environments).toEqual(envs)
    expect(updated.runtime[1].key).toBe(a.key)
    expect(() => r.setRuntime('one', [b])).toThrow(/Worker/)
    expect(r.get('one')?.runtime).toHaveLength(2)
    r.setRuntime('one', undefined, [envs[0]])
    expect(r.setRuntime('one', [b]).environments).toEqual([site])
    r.db.close()
  })

  it('rejects ambiguous IDs and retargeting an existing guest key', () => {
    const r = registry()
    const keyed = { ...guest, key: 'demo' }
    r.setRuntime('one', [keyed])
    expect(() => r.setRuntime('one', [{ ...keyed, id: 155 }])).toThrow(/new key/)
    expect(() => r.setRuntime('one', [keyed, keyed])).toThrow(/unique machine/)
    expect(() => r.setRuntime('one', undefined, [site, site])).toThrow(/unique ID/)
    r.db.close()
  })

  it.each([
    { name: ' ' },
    { tier: 'qa' },
    { url: undefined },
    { url: '//example.org' },
    { url: 'javascript:alert(1)' },
    { url: 'data:text/plain,hello' },
    { url: 'https://me:pass@example.org' },
    { url: 'http://me@example.org' },
    { machineKey: 'other' },
    { machineKey: null },
    { ssh: 'private' },
  ])('refuses invalid environment %j', (patch) => {
    const r = registry()
    expect(() => r.setRuntime('one', [guest], [{ ...site, ...patch }])).toThrow()
    expect(r.get('one')?.runtime).toEqual([])
    r.db.close()
  })
})
