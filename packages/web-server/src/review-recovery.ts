import { execFile } from 'node:child_process'
import { createHash } from 'node:crypto'
import { constants } from 'node:fs'
import { lstat, open, readdir } from 'node:fs/promises'
import { join } from 'node:path'
import { defaultRecoveryRoot, type RecoveryCheck, recoveryProject } from './status-recovery-config'

const database = `${recoveryProject}-review-directory`
const routine = `${recoveryProject}-review-d1`
const limits = [
  'DB is the encrypted Review database copy on the coordinator. A request covers only DB. Check the capture time again before relying on a new copy.',
  'NATIONAL is a pinned offline rebuild. Later live changes require separate recovery.',
  'Git checks cover shared source and managed changes. Settings cover DNS, Access rules, routes and Worker metadata.',
  'This does not verify deployed Worker code, live bindings, secrets, mail delivery settings or an independent restore.',
]

function command(args: string[]) {
  return new Promise<string | undefined>((resolve) => {
    execFile('aico', args, { encoding: 'utf8' }, (error, stdout) => {
      const text = stdout?.trim()
      if (!error) return resolve(text)
      resolve(error.code === 1 && text === 'inactive' ? 'inactive' : undefined)
    })
  })
}

function time(ms: unknown) {
  return typeof ms === 'number' && Number.isSafeInteger(ms) && ms > 0 && ms <= Date.now()
    ? new Date(ms).toISOString()
    : undefined
}

async function readJob(check: RecoveryCheck) {
  try {
    const kind = `${recoveryProject}-${check}`
    const raw = await command(['jobs', 'list', kind, '--json'])
    if (!raw) return
    // 'jobs list' matches substrings. Accept only the exact job and its own lease state.
    const matches = JSON.parse(raw).filter((row: { kind?: unknown }) => row?.kind === kind)
    const job = matches[0]?.state
    if (
      matches.length !== 1 ||
      job?.kind !== kind ||
      typeof job.paused !== 'boolean' ||
      typeof job.runNow !== 'boolean' ||
      !Number.isSafeInteger(job.nextRun) ||
      !(
        job.leaseId === null ||
        (typeof job.leaseId === 'string' && Number.isSafeInteger(job.leaseExpires))
      )
    )
      return
    const lastRunAt = time(job.lastRun)
    const last =
      ['ok', 'failed', 'warn', 'off'].includes(job.lastState) && lastRunAt
        ? String(job.lastState)
        : 'unknown'
    let state = last
    if (job.paused) state = 'paused'
    else if (job.leaseId && job.leaseExpires > Date.now()) state = 'running'
    else if (job.runNow || job.nextRun <= Date.now()) state = 'queued'
    return {
      summary: { state, ...(lastRunAt && { lastRunAt, lastResult: last }) },
      message: last === 'ok' && typeof job.lastMeaning === 'string' ? String(job.lastMeaning) : '',
    }
  } catch {
    return undefined
  }
}

// Match the archive installed last by directory.py. Its receipt is produced after decrypting,
// rebuilding and checking the snapshot. Check ciphertext integrity without opening the database.
async function capture() {
  try {
    const root = process.env.AICO_STATUS_SEEYOUSUNDAY_RECOVERY_ROOT?.trim() || defaultRecoveryRoot
    const folder = join(root, 'directory')
    if (!(await lstat(folder)).isDirectory()) return
    const archive = (await readdir(folder))
      .filter(
        (name) =>
          name.startsWith(`${database}-`) &&
          /^\d{8}T\d{6}\.\d{6}Z\.sqlite\.age$/.test(name.slice(database.length + 1)),
      )
      .sort()
      .at(-1)
    if (!archive) return
    const flags = constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK
    const file = await open(join(folder, archive.replace(/\.age$/, '.receipt.json')), flags)
    let proof: Record<string, unknown>
    try {
      if (!(await file.stat()).isFile()) return
      proof = JSON.parse(await file.readFile('utf8'))
    } finally {
      await file.close()
    }
    if (
      typeof proof.captured !== 'string' ||
      !proof.tables ||
      typeof proof.tables !== 'object' ||
      Array.isArray(proof.tables)
    )
      return
    const stamp = /^(\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2})(?:\.(\d{6}))?\+00:00$/.exec(
      proof.captured,
    )
    if (!stamp) return
    const capturedAt = time(Date.parse(proof.captured))
    const tables = Object.values(proof.tables)
    if (
      proof.version !== 1 ||
      proof.database !== database ||
      !capturedAt ||
      capturedAt.slice(0, 19) !== stamp[1] ||
      archive !==
        `${database}-${stamp[1].replace(/[:-]/g, '')}.${stamp[2] ?? '000000'}Z.sqlite.age` ||
      typeof proof.schemaSha256 !== 'string' ||
      !/^[0-9a-f]{64}$/.test(proof.schemaSha256) ||
      !tables.length ||
      tables.some((n) => typeof n !== 'number' || !Number.isSafeInteger(n) || n < 0)
    )
      return
    const sealed = await open(join(folder, archive), flags)
    try {
      const stat = await sealed.stat()
      if (!stat.isFile() || !stat.size) return
      const digest = createHash('sha256')
      for await (const block of sealed.createReadStream({ autoClose: false })) digest.update(block)
      if (proof.sha256 === digest.digest('hex')) return { capturedAt, tables: tables.length }
    } finally {
      await sealed.close()
    }
  } catch {
    return undefined
  }
}

async function requestBackup(state: string, recheck: () => Promise<void>) {
  if (state === 'paused') return 'inactive'
  if (state === 'running') return 'running'
  if (state === 'queued') return 'already-due'
  if (state === 'unavailable' || state === 'off') return 'unavailable'
  await recheck()
  // The scheduler checks pause and lease state atomically. Never fall back to a forced run.
  const outcome = await command(['routines', 'request', routine])
  switch (outcome) {
    case 'running':
    case 'already-due':
    case 'queued':
    case 'inactive':
      return outcome
    default:
      return 'unavailable'
  }
}

export async function reviewRecovery(
  project: string,
  request: boolean,
  recheck: () => Promise<void>,
): Promise<Record<string, unknown> | undefined> {
  if (project !== recoveryProject) return
  try {
    const [db, national, git, settings, copy] = await Promise.all([
      readJob('review-d1'),
      readJob('national-restore'),
      readJob('git-recovery'),
      readJob('sites'),
      capture(),
    ])
    if (!db && !national && !git && !settings && !copy) return
    // Accept only explicit aggregate evidence. No machine names, paths, raw logs or IDs.
    const rebuild =
      /^Rebuilt pinned search SQL byte-for-byte offline, (\d+) listings and (\d+) counties\.$/.exec(
        national?.message ?? '',
      )
    const changes =
      /^Verified private assets \(\d+\) and Review changes \((\d+)\) including (\d+) NATIONAL\. Unverified attempts \((\d+)\)\.$/.exec(
        git?.message ?? '',
      )
    const hosted =
      /^Verified \d+ branch archives and release ZIP, .* Cloudflare settings captured (\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}(?:\.\d+)?(?:Z|\+00:00))\.$/.exec(
        settings?.message ?? '',
      )
    const capturedAt = hosted && time(Date.parse(hosted[1]))
    const missing = { state: 'unavailable' }
    const outcome = request && (await requestBackup(db?.summary.state ?? missing.state, recheck))
    const status = {
      ...(db?.summary ?? missing),
      receipt: copy ? 'verified' : 'unavailable',
      ...copy,
    }
    if (outcome === 'queued' || outcome === 'already-due') status.state = 'queued'
    if (outcome === 'running') status.state = 'running'
    if (outcome === 'inactive') status.state = 'paused'
    return {
      ...(outcome && { request: outcome }),
      db: status,
      national: {
        ...(national?.summary ?? missing),
        ...(rebuild &&
          rebuild.slice(1).every((n) => Number.isSafeInteger(Number(n))) && {
            listings: Number(rebuild[1]),
            counties: Number(rebuild[2]),
          }),
      },
      git: {
        ...(git?.summary ?? missing),
        ...(changes &&
          changes.slice(1).every((n) => Number.isSafeInteger(Number(n))) && {
            changes: Number(changes[1]),
            nationalChanges: Number(changes[2]),
            unverified: Number(changes[3]),
          }),
      },
      settings: { ...(settings?.summary ?? missing), ...(capturedAt && { capturedAt }) },
      limits,
    }
  } catch {
    return undefined
  }
}
