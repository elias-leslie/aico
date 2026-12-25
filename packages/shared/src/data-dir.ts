import { existsSync, lstatSync, readFileSync } from 'node:fs'
import { homedir } from 'node:os'
import { dirname, join, resolve } from 'node:path'
import { fileURLToPath } from 'node:url'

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

/** Web service on this machine, even when AICO_WEB_URL points at another hub. */
export function localWebUrl(env: NodeJS.ProcessEnv) {
  let port = localBackendPort(env)
  if (!port) {
    let dir = dirname(fileURLToPath(import.meta.url))
    for (;;) {
      const file = join(dir, 'project.identity.json')
      if (existsSync(file)) {
        port = localBackendPort(env, file)
        break
      }
      if (dirname(dir) === dir) break
      dir = resolve(dir, '..')
    }
  }
  return port ? `http://127.0.0.1:${port}` : null
}

/** Hub data follows the web database's parent unless explicitly set. */
export function dataDirPath(env: NodeJS.ProcessEnv = process.env): string {
  return resolve(
    env.AICO_DATA_DIR?.trim() || (env.AICO_WEB_DB ? dirname(env.AICO_WEB_DB) : defaultHubDir(env)),
  )
}

export function defaultHubDir(env: NodeJS.ProcessEnv): string {
  return join(env.XDG_STATE_HOME || join(env.HOME || homedir(), '.local', 'state'), 'aico')
}

/** Host-bound inbox, deliberately outside snapshots of the hub data folder. */
export const coordinationDir = (dataDir: string) => dataDir + '-coordination'

export function recordConfigPath(env = process.env) {
  return (
    env.AICO_PROJECT_RECORDS_CONFIG ||
    join(
      env.XDG_CONFIG_HOME || join(env.HOME || homedir(), '.config'),
      'aico',
      'project-records.json',
    )
  )
}

export function recordConfigContents(path: string) {
  const info = lstatSync(path, { throwIfNoEntry: false })
  if (!info) return
  if (!info.isFile() || info.uid !== process.getuid?.() || info.mode & 0o022)
    throw new Error('Check the project records configuration.')
  return readFileSync(path, 'utf8')
}
