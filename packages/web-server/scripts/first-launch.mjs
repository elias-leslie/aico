// Node 24. No routing or deployment. Share claim checks with the installed hub.
import { createPublicKey } from 'node:crypto'
import { existsSync, fstatSync, readFileSync } from 'node:fs'
import { isAbsolute, join } from 'node:path'
import { actual, candidate, claim, decision } from '../src/first-launch-record.ts'

function check(ok) {
  if (!ok) throw new Error('Invalid decision')
}

function run() {
  const [, , action, dataDir, intent] = process.argv
  check(process.argv.length === (action === 'proof' ? 5 : 4) && isAbsolute(dataDir))
  check(['inspect', 'verify', 'consume', 'proof'].includes(action))
  const folder = join(dataDir, 'first-launch', 'seeyousunday')
  const key = createPublicKey(readFileSync(join(dataDir, 'fleet-cert.pem')))
  if (action !== 'inspect') {
    const expected = JSON.parse(readFileSync(0, 'utf8'))
    if (action === 'proof') {
      const sink = fstatSync(1)
      check((sink.isFIFO() || sink.isSocket()) && ['launch', 'rollback'].includes(intent))
      return claim(folder, key, expected, intent)
    }
    claim(folder, key, expected, action)
  }
  const spec = candidate(folder)
  const vote = decision(folder, spec, key)
  return {
    actual: vote?.actual ?? actual(spec),
    candidate: spec.details,
    choice: vote?.choice ?? 'pending',
    by: vote?.by,
    at: vote?.at,
    consumed: existsSync(join(folder, 'consumed.json')),
  }
}
try {
  process.stdout.write(JSON.stringify(run()) + '\n')
} catch {
  console.error('Launch decision unavailable, changed, expired, held or already used.')
  process.exitCode = 1
}
