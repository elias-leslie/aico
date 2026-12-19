import type {
  MachineHealth,
  ProjectCopy,
  ProjectHealth,
} from '@aico/shared/backup-targets'
import {
  type PeerReleaseSnapshot,
  updateModeLabel,
} from '@/lib/api/aico-release'
import styles from './MachineHealthDetails.module.css'

type Report = MachineHealth<PeerReleaseSnapshot>

const launchers: Record<string, string> = {
  claude: 'Claude Code',
  codex: 'Codex',
  gemini: 'Gemini CLI',
  agy: 'Antigravity',
  pi: 'Pi',
}
const advice = {
  mac: 'Use encrypted Time Machine on a separate disk. Check that it includes your project export.',
  lima: 'On a Mac, include the encrypted project export in Time Machine on a separate disk. Files inside Ubuntu need a separate export to the Mac.',
  windows:
    'Back up the encrypted project export to another drive. Verify you can restore it.',
  wsl: 'Keep an encrypted copy on another drive. Use WSL export to save the Ubuntu installation.',
  linux:
    'Keep an encrypted project copy on separate storage. Test restoring it to a new folder.',
}
const date = (ms: number) =>
  new Date(ms).toLocaleString(undefined, {
    month: 'short',
    day: 'numeric',
    year: 'numeric',
    hour: 'numeric',
    minute: '2-digit',
  })

// Use the machine's own observation time. A sleeping guest's evidence never
// ages into an incident while the owner is looking at a cached receipt.
function delayed({ backup, observedAt }: ProjectHealth) {
  if (!backup) return
  const { intervalMinutes, checkedAt, oldestPendingAt, targetMinutes } = backup
  if (
    oldestPendingAt &&
    targetMinutes &&
    observedAt - oldestPendingAt > targetMinutes * 60_000
  )
    return 'Backup past target'
  if (
    checkedAt &&
    intervalMinutes &&
    observedAt - checkedAt >
      Math.max(intervalMinutes, targetMinutes ?? 0) * 60_000
  )
    return 'Check backup schedule'
}

function summary(report: Report, offline: boolean) {
  const copies = report.projects.map((p) => p.backup)
  if (copies.some((c) => c?.state === 'failed'))
    return offline
      ? 'Last report · Backup needed attention'
      : 'Backup needs attention'
  if (offline) return 'Last backup and sync report'
  const late = report.projects.map(delayed).find(Boolean)
  if (late) return late
  if (copies.some((c) => c?.state === 'pending' || c?.pending))
    return 'Backup pending'
  if (copies.some((c) => c?.state === 'local')) return 'Local copy only'
  if (
    copies.some(
      (c) =>
        c?.state === 'replicated' || (c?.state === 'protected' && !c.replicaAt),
    )
  )
    return 'Second copy · Off-site unconfirmed'
  if (copies.includes(null)) return 'Project backup unconfirmed'
  if (report.projects.some((p) => p.pending)) return 'Project sync pending'
  return 'Backup and sync details'
}

function offSite(copy: ProjectCopy | null, offline: boolean) {
  if (!copy) return 'No project backup report'
  // Older signed receipts used uploadedAt for snapshot coverage and didn't
  // distinguish a remote server from a verified off-site destination.
  const prior =
    copy.replicaAt && copy.uploadedAt
      ? ` · Last upload ${date(copy.uploadedAt)}`
      : ''
  if (copy.state === 'failed')
    return (offline ? 'Last check unsuccessful' : 'Check failed') + prior
  if (copy.state === 'local') return 'Stored locally' + prior
  if (copy.state === 'pending' || copy.pending)
    return (copy.pending ? `${copy.pending} pending` : 'Pending') + prior
  return copy.replicaAt && copy.uploadedAt
    ? `Uploaded ${date(copy.uploadedAt)}`
    : 'Location unconfirmed'
}

function projectSync(p: ProjectHealth) {
  if (p.pending === null) return 'No records report'
  return [
    p.pending ? `${p.pending} unpublished` : '',
    p.lastSyncAt ? date(p.lastSyncAt) : 'No confirmed sync',
  ]
    .filter(Boolean)
    .join(' · ')
}

export function MachineHealthDetails({
  health,
  offline = false,
  name,
  local = false,
}: {
  health?: Report
  offline?: boolean
  name: string
  local?: boolean
}) {
  if (!health)
    return (
      <p className={styles.missing}>No project backup or sync report yet</p>
    )
  const { release, projects } = health
  const title = summary(health, offline)
  return (
    <details className={styles.report}>
      <summary aria-label={`${title} for ${name}`}>{title}</summary>
      <div className={styles.content}>
        <p>
          {offline ? 'Offline · Last report' : 'Reported'}{' '}
          {date(health.observedAt)}
        </p>
        {projects.map((p) => (
          <section key={p.project}>
            <h5>{p.project}</h5>
            {p.observedAt !== health.observedAt && (
              <p>Reported {date(p.observedAt)}</p>
            )}
            <dl>
              <dt>Project sync</dt>
              <dd>{projectSync(p)}</dd>
              {p.lastPublishedAt && (
                <>
                  <dt>Last sent record</dt>
                  <dd>{date(p.lastPublishedAt)}</dd>
                </>
              )}
              {p.lastReceivedAt && (
                <>
                  <dt>Last received record</dt>
                  <dd>{date(p.lastReceivedAt)}</dd>
                </>
              )}
              <dt>Off-site backup</dt>
              <dd>{offSite(p.backup, offline)}</dd>
              {p.backup && (p.backup.replicaAt || p.backup.uploadedAt) && (
                <>
                  <dt>Second copy through</dt>
                  <dd>{date(p.backup.replicaAt ?? p.backup.uploadedAt!)}</dd>
                </>
              )}
              {p.backup?.oldestPendingAt && (
                <>
                  <dt>Waiting since</dt>
                  <dd>
                    {date(p.backup.oldestPendingAt)}
                    {p.backup.targetMinutes
                      ? ` · ${p.backup.targetMinutes} min target`
                      : ''}
                  </dd>
                </>
              )}
              {p.backup?.checkedAt && (
                <>
                  <dt>Last check</dt>
                  <dd>
                    {date(p.backup.checkedAt)}
                    {p.backup.intervalMinutes
                      ? ` · Every ${p.backup.intervalMinutes} min`
                      : ''}
                  </dd>
                </>
              )}
              {!offline && delayed(p) && (
                <>
                  <dt>Attention</dt>
                  <dd>{delayed(p)}</dd>
                </>
              )}
              <dt>Local export</dt>
              <dd>
                {p.backup?.capturedAt
                  ? date(p.backup.capturedAt)
                  : 'Unconfirmed'}
              </dd>
              <dt>
                {p.backup?.verifiedTarget === 'local'
                  ? 'Local restore test'
                  : p.backup?.verifiedTarget === 'replica'
                    ? 'Replica restore test'
                    : 'Restore test'}
              </dt>
              <dd>
                {p.backup?.verifiedAt
                  ? date(p.backup.verifiedAt)
                  : 'Unconfirmed'}
              </dd>
            </dl>
          </section>
        ))}
        {!projects.length && <p>No project copies reported.</p>}
        <section>
          <h5>Tools and context</h5>
          <p>
            {release.sequence
              ? `Aico ${release.sequence}`
              : (release.commit?.slice(0, 8) ?? 'Version unknown')}
            {release.available &&
              release.state !== 'Current' &&
              ` · Offered ${release.available}`}
            {' · '}
            {updateModeLabel[release.mode]}
            {' · '}
            {release.teamVersion !== null
              ? `Team rules v${release.teamVersion}`
              : 'No team rules reported'}
          </p>
          {health.agents.length ? (
            <p>
              Executables found ·{' '}
              {health.agents.map((a) => launchers[a]).join(', ')}
            </p>
          ) : (
            <p>No coding tools found on the server path.</p>
          )}
          {health.toolkit && (
            <p>
              Linked team skills ·{' '}
              {Object.entries(health.skills)
                .map(([agent, count]) => `${launchers[agent]} ${count}`)
                .join(', ') || 'Not verified'}
            </p>
          )}
        </section>
        <section>
          <h5>{local ? 'Local backup' : `Local backup on ${name}`}</h5>
          <p>Separate disk unverified. {advice[health.platform]}</p>
        </section>
      </div>
    </details>
  )
}
