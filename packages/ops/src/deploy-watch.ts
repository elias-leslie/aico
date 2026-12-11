// Bounded post-deploy health watch: checks a deployed project's health endpoint a few times over a
// fixed window and writes its `deploy:<project>` Status row. Respects "off is just off": if the
// host or user manager is shutting down mid-watch (or SIGTERM/SIGINT arrives), records `off` and
// stops cleanly — never `failed` or `late`.

import { existsSync, readFileSync } from 'node:fs'
import { join } from 'node:path'
import { machineId, postStatusRows, type StatusRow } from '@aico/status'
import ops from '../data/ops.json' with { type: 'json' }
import { Refusal } from './deploy-model'
import { type Runner, run as realRun } from './sh'

export interface WatchConfig {
  checks: number
  intervalSeconds: number
  timeoutSeconds: number
  failThreshold: number
}

const DEFAULT_WATCH_CONFIG: WatchConfig = ops.deploy.watch

export interface WatchProjectRecord {
  id: string
  root_path?: string | null
  base_url?: string | null
  health_endpoint?: string | null
  backend_port?: number | null
  frontend_port?: number | null
}

export interface WatchTarget {
  label: 'health' | 'page'
  url: string
  /** HTTP statuses treated as healthy for this target. */
  ok: (status: number) => boolean
}

export interface WatchResult {
  outcome: 'ok' | 'failed' | 'cut' | 'skipped'
  checksRun: number
  passed: number
  failed: number
  meaning: string
}

export interface WatchDeps {
  run: Runner
  env: NodeJS.ProcessEnv
  now: () => number
  out: (line: string) => void
  /** Read a project's registry record (from `aico projects show <id> --json`). */
  projectRecord: (projectId: string) => WatchProjectRecord | null
  /** Read project.identity.json from a root path when present. */
  readIdentity: (rootPath: string) => {
    runtime?: {
      backend_port?: number
      frontend_port?: number
      health_endpoint?: string
      base_url?: string
    }
  } | null
  /** HTTP GET status for a URL, or 0 when unreachable/timed out. */
  probe: (url: string, timeoutMs: number) => Promise<number>
  /** True when this host or its user systemd manager is shutting down ("off is just off"). */
  stopping: () => Promise<boolean>
  /** Abort-aware sleep so shutdown interrupts cleanly. */
  sleep: (ms: number, signal?: AbortSignal) => Promise<void>
  /** Post the `deploy:<project>` Status row. */
  report: (row: StatusRow) => Promise<void>
  /** Self bundle path for detached systemd-run invocations. */
  self: string
}

const PROJECT_ID = /^[a-z0-9][a-z0-9_-]{0,99}$/

function isLoopbackUrl(raw: string): boolean {
  try {
    const parsed = new URL(raw)
    return ['127.0.0.1', 'localhost', '::1'].includes(parsed.hostname)
  } catch {
    return false
  }
}

function normalizePath(path: string | null | undefined): string {
  const trimmed = (path ?? '').trim()
  if (!trimmed) return '/health'
  return trimmed.startsWith('/') ? trimmed : `/${trimmed}`
}

/**
 * Resolves the local HTTP target(s) to probe for a deployed project using the project registry
 * (`health_endpoint`, `base_url`, `backend_port`, `frontend_port`) and `project.identity.json`.
 */
export function resolveWatchTargets(
  record: WatchProjectRecord | null,
  identity: {
    runtime?: {
      backend_port?: number
      frontend_port?: number
      health_endpoint?: string
      base_url?: string
    }
  } | null,
): WatchTarget[] {
  const runtime = identity?.runtime
  const healthPath = normalizePath(record?.health_endpoint ?? runtime?.health_endpoint)
  const backendPort = Number(record?.backend_port || runtime?.backend_port || 0)
  const frontendPort = Number(record?.frontend_port || runtime?.frontend_port || 0)
  const baseUrl = (record?.base_url || runtime?.base_url || '').trim()

  const targets: WatchTarget[] = []
  const seen = new Set<string>()
  const add = (label: WatchTarget['label'], url: string, ok: (status: number) => boolean) => {
    if (seen.has(url)) return
    seen.add(url)
    targets.push({ label, url, ok })
  }

  const healthOk = (status: number) => status >= 200 && status < 400
  const pageOk = (status: number) => status > 0 && status !== 404 && status < 500

  if (baseUrl && isLoopbackUrl(baseUrl)) {
    try {
      add('health', new URL(healthPath, baseUrl).toString(), healthOk)
    } catch {}
  } else if (backendPort > 0) {
    add('health', `http://127.0.0.1:${backendPort}${healthPath}`, healthOk)
  } else if (baseUrl) {
    try {
      add('health', new URL(healthPath, baseUrl).toString(), healthOk)
    } catch {}
  }

  if (frontendPort > 0 && frontendPort !== backendPort) {
    add('page', `http://127.0.0.1:${frontendPort}/`, pageOk)
  }

  return targets
}

/** True when systemd reports the host or user manager is shutting down. */
export function isHostStopping(run: Runner, env: NodeJS.ProcessEnv): boolean {
  for (const args of [['is-system-running'], ['--user', 'is-system-running']]) {
    const res = run('systemctl', args, { env })
    const state = res.out.trim().toLowerCase()
    if (state === 'stopping' || state === 'offline' || state === 'maintenance') return true
  }
  return false
}

function deployStatusRow(
  projectId: string,
  state: StatusRow['state'],
  meaning: string,
  nowMs: number,
  machine = machineId(),
): StatusRow {
  return {
    id: `deploy:${projectId}`,
    what: `${projectId} deploy`,
    kind: 'service',
    machine,
    project: projectId,
    state,
    meaning: meaning.replace(/\n\s*/g, ' ').slice(0, 300),
    last_run: new Date(nowMs).toISOString(),
    actions: [{ kind: 'log', ref: `aico logs ${projectId}` }],
  }
}

function abortableSleep(ms: number, signal?: AbortSignal): Promise<void> {
  if (ms <= 0 || signal?.aborted) return Promise.resolve()
  return new Promise((resolve) => {
    const timer = setTimeout(() => {
      signal?.removeEventListener('abort', onAbort)
      resolve()
    }, ms)
    const onAbort = () => {
      clearTimeout(timer)
      resolve()
    }
    signal?.addEventListener('abort', onAbort, { once: true })
  })
}

export function watchUnitName(projectId: string): string {
  return `aico-deploy-watch-${projectId}`
}

/**
 * Runs a bounded post-deploy health watch for `projectId`.
 * Checks `cfg.checks` times spaced by `cfg.intervalSeconds`.
 * Never writes `failed` or `late` if the host is shutting down or the watch is signalled to stop.
 */
export async function runDeployWatch(
  projectId: string,
  options: {
    sha?: string
    config?: Partial<WatchConfig>
    signal?: AbortSignal
    machine?: string
  },
  deps: WatchDeps,
): Promise<WatchResult> {
  if (!PROJECT_ID.test(projectId))
    throw new Refusal(`Invalid project id for deploy watch: ${projectId}`, 2)

  const cfg: WatchConfig = {
    checks: Math.max(1, options.config?.checks ?? DEFAULT_WATCH_CONFIG.checks),
    intervalSeconds: Math.max(
      0,
      options.config?.intervalSeconds ?? DEFAULT_WATCH_CONFIG.intervalSeconds,
    ),
    timeoutSeconds: Math.max(
      1,
      options.config?.timeoutSeconds ?? DEFAULT_WATCH_CONFIG.timeoutSeconds,
    ),
    failThreshold: Math.max(1, options.config?.failThreshold ?? DEFAULT_WATCH_CONFIG.failThreshold),
  }
  const shortSha = options.sha ? options.sha.slice(0, 10) : ''
  const tag = shortSha ? ` (${shortSha})` : ''
  const machine = options.machine ?? machineId()

  const record = deps.projectRecord(projectId)
  const identity = record?.root_path ? deps.readIdentity(record.root_path) : null
  const targets = resolveWatchTargets(record, identity)

  if (targets.length === 0) {
    const meaning = `Deployed${tag}: no HTTP health target configured to watch.`
    await deps.report(deployStatusRow(projectId, 'ok', meaning, deps.now(), machine))
    deps.out(`[deploy-watch] ${projectId}: ${meaning}`)
    return { outcome: 'skipped', checksRun: 0, passed: 0, failed: 0, meaning }
  }

  const cut = async (checksRun: number, passed: number, failed: number): Promise<WatchResult> => {
    const meaning = `Post-deploy watch${tag} stopped during host shutdown; not a failure.`
    await deps.report(deployStatusRow(projectId, 'off', meaning, deps.now(), machine))
    deps.out(`[deploy-watch] ${projectId}: ${meaning}`)
    return { outcome: 'cut', checksRun, passed, failed, meaning }
  }

  let passed = 0
  let failed = 0
  let lastFailure = ''

  for (let check = 1; check <= cfg.checks; check++) {
    if (options.signal?.aborted || (await deps.stopping())) return cut(check - 1, passed, failed)

    const failures: string[] = []
    for (const target of targets) {
      const status = await deps.probe(target.url, cfg.timeoutSeconds * 1000)
      if (!target.ok(status)) {
        failures.push(`${target.url} answered ${status || 'nothing'}`)
      }
    }

    if (options.signal?.aborted || (await deps.stopping())) return cut(check - 1, passed, failed)

    if (failures.length === 0) {
      passed += 1
      const done = check === cfg.checks
      const meaning = done
        ? `Deployed${tag}: post-deploy health OK (${passed}/${cfg.checks} checks passed).`
        : `Deployed${tag}: watching health (${check}/${cfg.checks} OK).`
      await deps.report(deployStatusRow(projectId, 'ok', meaning, deps.now(), machine))
      deps.out(`[deploy-watch] ${projectId}: ${meaning}`)
    } else {
      failed += 1
      lastFailure = failures.join('; ')
      const reachedLimit = failed >= cfg.failThreshold || check === cfg.checks
      if (reachedLimit) {
        const meaning = `Post-deploy health failed${tag}: ${lastFailure} (${failed}/${check} checks failed).`
        await deps.report(deployStatusRow(projectId, 'failed', meaning, deps.now(), machine))
        deps.out(`[deploy-watch] ${projectId}: ${meaning}`)
        return { outcome: 'failed', checksRun: check, passed, failed, meaning }
      }
      deps.out(
        `[deploy-watch] ${projectId}: check ${check}/${cfg.checks} unhealthy (${lastFailure}); rechecking`,
      )
    }

    if (check < cfg.checks) {
      await deps.sleep(cfg.intervalSeconds * 1000, options.signal)
      if (options.signal?.aborted || (await deps.stopping())) return cut(check, passed, failed)
    }
  }

  const meaning = `Deployed${tag}: post-deploy health OK (${passed}/${cfg.checks} checks passed).`
  return { outcome: 'ok', checksRun: cfg.checks, passed, failed, meaning }
}

/**
 * Starts a detached transient systemd user unit for `aico deploy watch <project>`.
 * Stops any earlier watch unit for the same project so a newer deploy supersedes it.
 */
export function queueDeployWatch(
  projectId: string,
  sha: string | undefined,
  env: NodeJS.ProcessEnv,
  self: string,
  run: Runner = realRun,
): boolean {
  if (!PROJECT_ID.test(projectId) || !self) return false
  if (env.AICO_SKIP_DEPLOY_WATCH === '1') return false
  const unit = watchUnitName(projectId)
  // Best-effort stop any earlier watch for this project so only the latest deploy watches.
  run('systemctl', ['--user', 'stop', `${unit}.service`], { env })
  run('systemctl', ['--user', 'reset-failed', `${unit}.service`], { env })
  const setenv = [
    'PATH',
    'HOME',
    'XDG_RUNTIME_DIR',
    'DBUS_SESSION_BUS_ADDRESS',
    'AICO_WEB_URL',
    'AICO_BIN',
    'AICO_DATA_DIR',
  ]
    .filter((key) => env[key])
    .map((key) => `--setenv=${key}=${env[key]}`)
  const argv = ['deploy', 'watch', projectId, ...(sha ? ['--sha', sha] : [])]
  const started = run(
    'systemd-run',
    [
      '--user',
      '--no-ask-password',
      '--unit',
      unit,
      '--collect',
      `--description=Aico post-deploy watch for ${projectId}`,
      ...setenv,
      process.execPath,
      '--disable-warning=ExperimentalWarning',
      self,
      ...argv,
    ],
    { env },
  )
  return started.code === 0
}

function defaultWebUrl(env: NodeJS.ProcessEnv): string {
  const fromEnv = env.AICO_WEB_URL?.trim()
  if (fromEnv) return fromEnv
  const root = env.AICO_REPO_ROOT?.trim()
  if (root) {
    try {
      const identity = JSON.parse(readFileSync(join(root, 'project.identity.json'), 'utf8'))
      const port = Number(identity?.runtime?.backend_port)
      if (port > 0) return `http://127.0.0.1:${port}`
    } catch {}
  }
  return 'http://127.0.0.1:3002'
}

export function defaultWatchDeps(env: NodeJS.ProcessEnv = process.env): WatchDeps {
  const runtime = env.XDG_RUNTIME_DIR || `/run/user/${process.getuid?.() ?? 0}`
  const busEnv: NodeJS.ProcessEnv = {
    ...env,
    XDG_RUNTIME_DIR: runtime,
    DBUS_SESSION_BUS_ADDRESS: env.DBUS_SESSION_BUS_ADDRESS || `unix:path=${runtime}/bus`,
  }
  const webUrl = defaultWebUrl(busEnv)
  const aicoBin = busEnv.AICO_BIN || 'aico'

  return {
    run: realRun,
    env: busEnv,
    now: Date.now,
    out: (line) => console.log(line),
    projectRecord: (projectId) => {
      const shown = realRun(aicoBin, ['projects', 'show', projectId, '--json'], { env: busEnv })
      if (shown.code !== 0) return null
      try {
        const parsed = JSON.parse(shown.out) as WatchProjectRecord
        return parsed && typeof parsed.id === 'string' ? parsed : null
      } catch {
        return null
      }
    },
    readIdentity: (rootPath) => {
      const file = join(rootPath, 'project.identity.json')
      if (!existsSync(file)) return null
      try {
        return JSON.parse(readFileSync(file, 'utf8'))
      } catch {
        return null
      }
    },
    probe: async (url, timeoutMs) => {
      try {
        return (await fetch(url, { signal: AbortSignal.timeout(timeoutMs) })).status
      } catch {
        return 0
      }
    },
    stopping: async () => isHostStopping(realRun, busEnv),
    sleep: abortableSleep,
    report: async (row) => {
      try {
        await postStatusRows(webUrl, [row], { timeoutMs: 3_000 })
      } catch {}
    },
    self: process.argv[1] ?? '',
  }
}

/** CLI handler for `aico deploy watch <project> [--sha SHA] [--detach] [--failed --meaning TEXT]`. */
export async function deployWatchCommand(
  args: readonly string[],
  deps: WatchDeps,
): Promise<number> {
  const projectId = args[0]
  if (!projectId || projectId.startsWith('-'))
    throw new Refusal('aico deploy watch needs a project id', 2)
  if (!PROJECT_ID.test(projectId)) throw new Refusal(`Invalid project id: ${projectId}`, 2)

  let sha: string | undefined
  let detach = false
  let failed = false
  let meaning: string | undefined
  let checks: number | undefined
  let intervalSeconds: number | undefined

  for (let i = 1; i < args.length; i++) {
    const flag = args[i]
    if (flag === '--detach') detach = true
    else if (flag === '--failed') failed = true
    else if (flag === '--sha' && args[i + 1]) sha = args[++i]
    else if (flag === '--meaning' && args[i + 1]) meaning = args[++i]
    else if (flag === '--checks' && args[i + 1]) checks = Number(args[++i])
    else if (flag === '--interval' && args[i + 1]) intervalSeconds = Number(args[++i])
    else throw new Refusal(`aico deploy watch: unknown option '${flag}'`, 2)
  }

  if (failed) {
    const shortSha = sha ? ` (${sha.slice(0, 10)})` : ''
    const text = meaning || `Deploy${shortSha} failed.`
    await deps.report(deployStatusRow(projectId, 'failed', text, deps.now()))
    deps.out(`[deploy-watch] ${projectId}: recorded failed deploy row`)
    return 0
  }

  if (detach) {
    const ok = queueDeployWatch(projectId, sha, deps.env, deps.self, deps.run)
    if (!ok) {
      deps.out(`[deploy-watch] ${projectId}: could not queue detached watch unit`)
      return 1
    }
    deps.out(`[deploy-watch] queued ${watchUnitName(projectId)} for ${projectId}`)
    return 0
  }

  const controller = new AbortController()
  const onSignal = () => controller.abort()
  process.once('SIGTERM', onSignal)
  process.once('SIGINT', onSignal)
  try {
    const result = await runDeployWatch(
      projectId,
      {
        sha,
        signal: controller.signal,
        config: {
          ...(checks !== undefined && Number.isFinite(checks) ? { checks } : {}),
          ...(intervalSeconds !== undefined && Number.isFinite(intervalSeconds)
            ? { intervalSeconds }
            : {}),
        },
      },
      deps,
    )
    return result.outcome === 'failed' ? 1 : 0
  } finally {
    process.off('SIGTERM', onSignal)
    process.off('SIGINT', onSignal)
  }
}
