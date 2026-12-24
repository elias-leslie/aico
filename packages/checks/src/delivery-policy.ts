import { lstatSync, readFileSync } from 'node:fs'
import { homedir } from 'node:os'
import { isAbsolute, join } from 'node:path'
import type { DeployExecutor } from './deploy'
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
    reviewHub: row.reviewHub as { source: string; checkout?: string } | undefined,
    productionCheckout:
      typeof row.productionCheckout === 'string' && isAbsolute(row.productionCheckout)
        ? row.productionCheckout
        : undefined,
    productionGate: gate,
  }
}
