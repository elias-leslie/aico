import { existsSync, readFileSync } from 'node:fs'
import { homedir } from 'node:os'
import { join, resolve } from 'node:path'

/** Aico's data folder on this machine: `AICO_DATA_DIR`, else `aico` under the XDG state folder
 * (`~/.local/state`). The Status outbox, job runs, secrets and Aico's own databases live here,
 * so a writer and the job that drains what it leaves must agree on it. */
export function aicoDataDir(env: NodeJS.ProcessEnv = process.env): string {
  return resolve(
    env.AICO_DATA_DIR?.trim() ||
      join(env.XDG_STATE_HOME?.trim() || join(env.HOME || homedir(), '.local', 'state'), 'aico'),
  )
}

/** Local services can run on a different port in an enrolled guest. Never
 * use a public host from an identity file for a private CLI request. */
export function localBackendPort(env: NodeJS.ProcessEnv, fallback?: string): number | null {
  const local = join(env.HOME || homedir(), '.config/aico/identity.json')
  const file = env.AICO_IDENTITY_FILE || (existsSync(local) ? local : fallback)
  try {
    const port = Number(
      env.AICO_WEB_PORT || (file && JSON.parse(readFileSync(file, 'utf8')).runtime?.backend_port),
    )
    return Number.isInteger(port) && port > 0 && port <= 65535 ? port : null
  } catch {
    return null
  }
}
