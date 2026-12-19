import { expect, it } from 'vitest'
import { agentGuide, agentName, agentNameCount } from './agent-name'

it('maps every random slot to a distinct short name, without changing names on tool switches', () => {
  const names = Array.from(
    { length: agentNameCount },
    (_, i) => agentName(i.toString(16).padStart(8, '0'), 'codex') ?? '',
  )
  expect(new Set(names.map((n) => n.toLowerCase())).size).toBe(512)
  for (const n of names) {
    expect(n).toMatch(/^[A-Z][a-z]{1,7}$/)
    expect(n).not.toMatch(/^[a-f]+$/i)
  }
  expect(agentName('ffffff01', 'agy')).toBe(agentName('ffffff01', 'pi'))
  expect(agentName('00000000', 'shell')).toBeUndefined()
  expect(agentGuide('not-an-id')).toBe('')
  expect(agentGuide('abcd0000')).toContain('Nova')
})
