import { randomUUID } from 'node:crypto'
import {
  closeSync,
  fsyncSync,
  lstatSync,
  openSync,
  readFileSync,
  renameSync,
  unlinkSync,
  writeFileSync,
} from 'node:fs'
import { homedir } from 'node:os'
import { isAbsolute, join } from 'node:path'
import type { DeployExecutor } from './delivery-types'

// Capture the entire owner policy. If any concurrent edit occurred during
// the first launch, retain it and refuse to change the production switch.
export function firstLaunchPolicy(home = homedir()) {
  const folder = join(home, '.config/aico')
  const path = join(folder, 'delivery.json')
  const policy = deliveryPolicy('seeyousunday', home)
  const executor = policy.executor
  if (
    policy.actor !== 'elias' ||
    policy.productionGate ||
    !executor ||
    executor.sourceGithubCli ||
    executor.production?.live !== false ||
    [...executor.production.actors].sort().join(',') !== 'elias,hunt,nate'
  )
    throw new Error('Expected the inactive first launch policy.')
  const original = readFileSync(path, 'utf8')
  const data = JSON.parse(original)
  const target = data.projects.seeyousunday.executor
  if (JSON.stringify(target) !== JSON.stringify(executor))
    throw new Error('Production policy changed.')
  return () => {
    const temporary = join(folder, '.delivery-' + randomUUID())
    target.production.live = true
    writeFileSync(temporary, JSON.stringify(data, null, 2) + '\n', {
      flag: 'wx',
      mode: 0o600,
      flush: true,
    })
    try {
      deliveryPolicy('seeyousunday', home)
      if (readFileSync(path, 'utf8') !== original) throw new Error('Production policy changed.')
      renameSync(temporary, path)
    } catch (error) {
      unlinkSync(temporary)
      throw error
    }
    const fd = openSync(folder, 'r')
    try {
      fsyncSync(fd)
    } finally {
      closeSync(fd)
    }
  }
}
export function deliveryPolicy(project: string, home = homedir()) {
  const file = join(home, '.config/aico/delivery.json')
  const info = lstatSync(file)
  if (!info.isFile() || info.uid !== process.getuid?.() || info.mode & 0o022)
    throw new Error('Invalid policy')
  const { projects } = JSON.parse(readFileSync(file, 'utf8'))
  const row = Object.hasOwn(projects, project) && projects[project]
  if (!row || typeof row.actor !== 'string' || (!row.executor && !row.reviewHub))
    throw new Error('Missing policy')
  const gate: unknown = row.productionGate
  if (gate !== undefined && gate !== 'nominate' && gate !== 'worker')
    throw new Error('Unknown production gate')
  return {
    actor: row.actor as string,
    executor: row.executor as DeployExecutor | undefined,
    reviewHub: row.reviewHub as
      | { source: string; checkout?: string; development?: boolean }
      | undefined,
    productionCheckout:
      typeof row.productionCheckout === 'string' && isAbsolute(row.productionCheckout)
        ? row.productionCheckout
        : undefined,
    productionGate: gate,
  }
}
