// Node 24. Consumption creates one durable marker. A proof is only for piping
// directly into the authenticated delivery workflow. No routing or deployment.
import { createPublicKey } from 'node:crypto'
import {
  closeSync,
  existsSync,
  fstatSync,
  fsyncSync,
  linkSync,
  lstatSync,
  openSync,
  readFileSync,
} from 'node:fs'
import { isAbsolute, join } from 'node:path'
import { actual, candidate, decision, launchMinutes } from '../src/first-launch-record.ts'

function check(ok) {
  if (!ok) throw new Error('Invalid decision')
}

function mark(folder, file, marker) {
  linkSync(file, marker)
  const fd = openSync(folder, 'r')
  try {
    fsyncSync(fd)
  } finally {
    closeSync(fd)
  }
}

function run() {
  const [, , action, dataDir, intent] = process.argv
  check(process.argv.length === (action === 'proof' ? 5 : 4) && isAbsolute(dataDir))
  check(['inspect', 'verify', 'consume', 'proof'].includes(action))
  const folder = join(dataDir, 'first-launch', 'seeyousunday')
  const file = join(folder, 'decision.json')
  const used = join(folder, 'consumed.json')
  const key = createPublicKey(readFileSync(join(dataDir, 'fleet-cert.pem')))
  const expected = action === 'inspect' ? null : JSON.parse(readFileSync(0, 'utf8'))
  const spec = candidate(folder)
  const vote = decision(folder, spec, key)
  const reference = vote?.actual ?? actual(spec)
  if (action !== 'inspect') {
    check(vote?.choice === 'approve')
    // The delivery workflow separately checks rollback against the actual
    // launch start, which only that workflow can attest to.
    const elapsed = Date.now() - Date.parse(vote.at)
    const latestMinute = launchMinutes + (intent === 'rollback' ? 60 : 0)
    check(elapsed >= 0 && elapsed <= latestMinute * 60_000)
    check(Object.keys(expected).length === Object.keys(reference).length)
    check(Object.entries(reference).every(([name, value]) => expected[name] === value))
    if (action === 'proof') {
      const sink = fstatSync(1)
      check((sink.isFIFO() || sink.isSocket()) && ['launch', 'rollback'].includes(intent))
      const receipt = lstatSync(file)
      const prior = intent === 'launch' ? [used] : [used, join(folder, 'issued-launch.json')]
      for (const path of prior) {
        const marker = lstatSync(path)
        check(receipt.dev === marker.dev && receipt.ino === marker.ino)
      }
      mark(folder, file, join(folder, 'issued-' + intent + '.json'))
      return vote.proofs[intent]
    }
    check(!existsSync(used))
    if (action === 'consume') mark(folder, file, used)
  }
  return {
    actual: reference,
    candidate: spec.details,
    choice: vote?.choice ?? 'pending',
    by: vote?.by,
    at: vote?.at,
    consumed: existsSync(used),
  }
}

try {
  process.stdout.write(JSON.stringify(run()) + '\n')
} catch {
  console.error('Launch decision unavailable, changed, expired, held or already used.')
  process.exitCode = 1
}
