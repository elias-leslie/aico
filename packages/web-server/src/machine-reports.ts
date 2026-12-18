// Owner inventory. The Fleet Team channel carries one scoped and signed
// receipt only to its opted-in recipient. Never put this on the Team relay,
// in Git records, /health or the general peer greeting.
import { createHash, type KeyObject, sign, verify } from 'node:crypto'
import {
  accessSync,
  constants,
  existsSync,
  lstatSync,
  mkdirSync,
  readdirSync,
  readlinkSync,
  realpathSync,
  statSync,
} from 'node:fs'
import { release } from 'node:os'
import { join } from 'node:path'
import type { MachineHealth, ProjectCopy, ProjectHealth } from '@aico/shared/backup-targets'
import { writeFileDurable } from '@aico/shared/durable-file'
import { type PeerReleaseSnapshot, sanitizePeerReleaseSnapshot } from './collab-release'
import type { WebStore } from './db'
import { active, configContents, type RecordProject } from './project-record-config'

export type Report = MachineHealth<PeerReleaseSnapshot>
type Device = RecordProject['devices'] extends Map<string, infer D> ? D : never
type Envelope = { report: Report; signature: string }
const DOMAIN = 'aico.project.health.v1'
const MAX_SKEW_MS = 60_000
const MAX_BYTES = 8192
const launchers = {
  claude: '.claude/skills',
  codex: '.codex/skills',
  gemini: '.gemini/config/skills',
  agy: '.gemini/antigravity-cli/skills',
  pi: '.pi/agent/skills',
}
const validId = /^[a-z0-9][a-z0-9._-]{0,79}$/
const count = (v: unknown): v is number =>
  typeof v === 'number' && Number.isSafeInteger(v) && v >= 0
const time = (v: unknown): v is number => count(v) && v > 0 && v <= 8.64e15
const optionalTime = (v: unknown) => v === null || time(v)

function json(path: string) {
  try {
    const info = lstatSync(path, { throwIfNoEntry: false })
    if (!info || info.mode & 0o077 || info.size > MAX_BYTES || realpathSync(path) !== path) return
    const value = configContents(path)
    if (value) return JSON.parse(value)
  } catch {
    /* Missing or malformed optional inventory never blocks a session. */
  }
}

function copy(value: ProjectCopy | null, observed: number): ProjectCopy | null {
  if (
    !value ||
    !['local', 'protected', 'failed', 'pending'].includes(value.state) ||
    !count(value.pending) ||
    ![value.capturedAt, value.uploadedAt, value.verifiedAt].every(
      (v) => optionalTime(v) && (!v || v <= observed),
    ) ||
    (value.state === 'protected' && (!value.uploadedAt || value.pending))
  )
    return null
  const { state, capturedAt, uploadedAt, verifiedAt, pending } = value
  const { verifiedTarget, checkedAt, intervalMinutes, targetMinutes, oldestPendingAt } = value
  return {
    state,
    capturedAt,
    uploadedAt,
    verifiedAt,
    pending,
    ...(verifiedAt && (verifiedTarget === 'local' || verifiedTarget === 'replica')
      ? { verifiedTarget }
      : {}),
    ...(time(checkedAt) && checkedAt <= observed ? { checkedAt } : {}),
    ...(count(intervalMinutes) && intervalMinutes ? { intervalMinutes } : {}),
    ...(count(targetMinutes) && targetMinutes ? { targetMinutes } : {}),
    ...(pending && time(oldestPendingAt) && oldestPendingAt <= observed ? { oldestPendingAt } : {}),
  }
}

function platform(): Report['platform'] {
  if (process.platform === 'darwin') return 'mac'
  if (process.platform === 'win32') return 'windows'
  if (/microsoft/i.test(release())) return 'wsl'
  if (
    existsSync('/run/lima-guestagent.sock') ||
    existsSync('/etc/systemd/system/lima-guestagent.service')
  )
    return 'lima'
  return 'linux'
}

function launchersAt(home: string, path: string) {
  const bins = [join(home, '.local/bin'), ...path.split(':').filter((dir) => dir.startsWith('/'))]
  const canon = join(home, '.local/share/aico/collab-toolkit/current/agent-skills/skills')
  const agents: string[] = []
  const skills: Record<string, number> = {}
  // Only count active managed links. Never read private skill content, custom
  // command names, subscription state or login material.
  for (const [name, dir] of Object.entries(launchers)) {
    const installed = bins.some((bin) => {
      const file = join(bin, name)
      try {
        accessSync(file, constants.X_OK)
        return statSync(file).isFile()
      } catch {
        return false
      }
    })
    if (!installed) continue
    agents.push(name)
    const root = join(home, dir)
    try {
      skills[name] = readdirSync(root, { withFileTypes: true }).filter((item) => {
        if (!item.isSymbolicLink() || item.name === '_shared') return false
        const link = join(root, item.name)
        return readlinkSync(link) === join(canon, item.name) && existsSync(join(link, 'SKILL.md'))
      }).length
    } catch {
      /* Distinguish an unreadable directory from zero managed links. */
    }
  }
  return { agents, skills }
}

function input(scope: string, sender: string, recipient: string, report: Report) {
  return Buffer.from(JSON.stringify([DOMAIN, scope, sender, recipient, report]))
}

// Enforce an exact, narrow shape even for a valid signer. This also prevents
// stale or unexpected fields from crossing the owner API via a cached file.
function validate(
  raw: unknown,
  cfg: RecordProject,
  sender: Device,
  recipient: Device,
): Envelope | null {
  try {
    const { report: r, signature } = raw as Envelope
    if (
      typeof signature !== 'string' ||
      !/^[a-zA-Z0-9_-]{86}$/.test(signature) ||
      !time(r.observedAt) ||
      !['mac', 'windows', 'linux', 'lima', 'wsl'].includes(r.platform) ||
      !Array.isArray(r.agents) ||
      r.agents.length > Object.keys(launchers).length ||
      !r.agents.every((a) => typeof a === 'string' && Object.hasOwn(launchers, a)) ||
      !Object.entries(r.skills).every(([k, v]) => r.agents.includes(k) && count(v)) ||
      typeof r.toolkit !== 'boolean' ||
      !Array.isArray(r.projects) ||
      r.projects.length !== 1
    )
      return null
    const release = sanitizePeerReleaseSnapshot(r.release)
    const p = r.projects[0]
    if (
      !release ||
      p.project !== cfg.id ||
      p.observedAt !== r.observedAt ||
      !count(p.pending) ||
      ![p.lastSyncAt, p.lastPublishedAt, p.lastReceivedAt].every(optionalTime)
    )
      return null
    const { project, observedAt, pending, lastSyncAt, lastPublishedAt, lastReceivedAt } = p
    const report: Report = {
      observedAt,
      release,
      platform: r.platform,
      agents: r.agents,
      skills: r.skills,
      toolkit: r.toolkit,
      projects: [
        {
          project,
          observedAt,
          pending,
          lastSyncAt,
          lastPublishedAt,
          lastReceivedAt,
          backup: copy(p.backup, observedAt),
        },
      ],
    }
    const message = input(cfg.scope, sender.id, recipient.id, report)
    if (
      message.length > MAX_BYTES ||
      JSON.stringify(r) !== JSON.stringify(report) ||
      !verify(null, message, sender.key, Buffer.from(signature, 'base64url'))
    )
      return null
    return { report, signature }
  } catch {
    return null
  }
}

interface Options {
  home: string
  dataDir: string
  hostName: string
  now(): number
  store: WebStore
  release(): { snapshot: PeerReleaseSnapshot; toolkit: boolean }
  path?: string
}

export class MachineReports {
  constructor(private readonly options: Options) {}

  local(projects: { id: string; config?: RecordProject }[]): Report {
    const { home, dataDir, now } = this.options
    const observedAt = now()
    const { snapshot, toolkit } = this.options.release()
    const release = sanitizePeerReleaseSnapshot(snapshot)
    if (!release) throw new Error('Invalid release')
    return {
      observedAt,
      release,
      platform: platform(),
      ...launchersAt(home, this.options.path ?? process.env.PATH ?? ''),
      toolkit,
      projects: projects.flatMap(({ id: project, config }): ProjectHealth[] => {
        if (!validId.test(project)) return []
        const status = json(join(dataDir, 'project-protection', project, 'status.json'))
        if (!config && !status) return []
        const activity = config ? this.options.store.projectRecordActivity(config.scope) : null
        return [
          {
            project,
            observedAt,
            pending: activity?.pending ?? null,
            lastSyncAt: activity?.lastSyncAt ?? null,
            lastPublishedAt: activity?.lastPublishedAt ?? null,
            lastReceivedAt: activity?.lastReceivedAt ?? null,
            backup:
              status?.schema === 1 && status.project === project ? copy(status, observedAt) : null,
          },
        ]
      }),
    }
  }

  outgoing(
    cfg: RecordProject,
    recipient: Device,
    signingKey: () => KeyObject,
  ): Envelope | undefined {
    const { home, hostName, now } = this.options
    const sender = cfg.devices.get(hostName)
    if (!validId.test(cfg.id) || !active(sender, now()) || !active(recipient, now())) return
    const profile = json(join(home, '.config/aico/project-protection', cfg.id + '.json'))
    if (
      profile?.schema !== 1 ||
      profile.project !== cfg.id ||
      profile.device !== hostName ||
      profile.reportTo?.repoId !== cfg.repoId ||
      profile.reportTo.recipient !== recipient.id
    )
      return
    try {
      const report = this.local([{ id: cfg.id, config: cfg }])
      const signature = sign(
        null,
        input(cfg.scope, sender.id, recipient.id, report),
        signingKey(),
      ).toString('base64url')
      return { report, signature }
    } catch {
      return
    }
  }

  // The caller checks Fleet's current project authorization and pinned key
  // again for every cache read. A replacement key never inherits a report.
  receipt(cfg: RecordProject, peer: string, pin: string, packet?: unknown): Report | undefined {
    const { dataDir, hostName, now } = this.options
    const recipient = cfg.devices.get(hostName)
    const sender = cfg.devices.get(peer)
    if (!active(recipient, now()) || !active(sender, now()) || sender.id !== pin) return
    const dir = join(dataDir, 'machine-reports')
    const key = createHash('sha256')
      .update(JSON.stringify([cfg.scope, pin, recipient.id]))
      .digest('hex')
    const path = join(dir, key + '.json')
    const prior = validate(json(path), cfg, sender, recipient)
    if (packet === undefined) return prior?.report
    const next = validate(packet, cfg, sender, recipient)
    if (
      !next ||
      Math.abs(now() - next.report.observedAt) > MAX_SKEW_MS ||
      next.report.observedAt <= (prior?.report.observedAt ?? 0)
    )
      return prior?.report
    // Presence may refresh every few seconds. A receipt shows minute
    // precision. Persist any changed fact immediately, but avoid repeated
    // durable writes just to move its timestamp within that same minute.
    if (
      prior &&
      Math.floor(prior.report.observedAt / 60_000) === Math.floor(next.report.observedAt / 60_000)
    ) {
      const { observedAt } = prior.report
      const comparable = {
        ...next.report,
        observedAt,
        projects: [{ ...next.report.projects[0], observedAt }],
      }
      if (JSON.stringify(comparable) === JSON.stringify(prior.report)) return prior.report
    }
    mkdirSync(dir, { mode: 0o700, recursive: true })
    writeFileDurable(path, JSON.stringify(next), { mode: 0o600 })
    return next.report
  }
}
