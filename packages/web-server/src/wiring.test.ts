import { readdirSync, readFileSync } from 'node:fs'
import { join } from 'node:path'
import { expect, it } from 'vitest'

const here = import.meta.dirname
const sources = (readdirSync(here, { recursive: true }) as string[]).filter(
  (file) => file.endsWith('.ts') && !file.endsWith('.test.ts'),
)
const read = (file: string) => readFileSync(join(here, file), 'utf8')

// Memory and the morning digest each shipped with passing tests and no route.
// Follow registrations from actual entry points, including nested route sets.
// A disconnected file calling its own registrar must not count as wiring.
function registeredFrom(entry: string, modules: string[]) {
  const declarations = new Map<string, string>()
  for (const source of modules) {
    for (const match of source.matchAll(/^export (?:async )?function (register\w+)/gm))
      declarations.set(match[1], source)
  }
  const reached = new Set<string>()
  const pending = [entry]
  while (pending.length) {
    const source = pending.pop()!
    for (const match of source.matchAll(/(?<!function )\b(register\w+)\(/g)) {
      const name = match[1]
      const module = declarations.get(name)
      if (!module || reached.has(name)) continue
      reached.add(name)
      pending.push(module)
    }
  }
  return {
    total: declarations.size,
    missing: [...declarations.keys()].filter((name) => !reached.has(name)),
  }
}

it('every set of routes is wired into the server', () => {
  const result = registeredFrom(read('main.ts') + read('api.ts'), sources.map(read))
  expect(result.total).toBeGreaterThan(20)
  expect(result.missing).toEqual([])
})

it('follows nested routes only when their parent is registered', () => {
  const modules = [
    'export function registerChat() { registerFiles() }',
    'export function registerFiles() {}',
    'export function registerUnused() { registerUnused() }',
  ]
  expect(registeredFrom('registerChat()', modules).missing).toEqual(['registerUnused'])
  expect(registeredFrom('', modules).missing).toEqual([
    'registerChat',
    'registerFiles',
    'registerUnused',
  ])
})
