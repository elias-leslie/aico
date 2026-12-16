import { existsSync, readFileSync } from 'node:fs'
import { homedir } from 'node:os'
import { join } from 'node:path'

// The updater owns the channel. Opening Settings never starts a check, reads
// its credentials, or mistakes a stale result for an enabled subscription.
export function collabReleaseStatus(home = homedir()) {
  const dir = join(home, '.local/state/aico/collab-release')
  const enabled =
    existsSync(join(home, '.config/aico/collab-release.json')) && !existsSync(join(dir, 'disabled'))
  const platform = `${process.platform}-${process.arch}`
  const base = { platform, enabled, installed: null, available: null, checkedAt: null }
  const text = (value: unknown) => (typeof value === 'string' ? value : null)
  try {
    const active = join(dir, 'active.json')
    const installed = existsSync(active)
      ? text(JSON.parse(readFileSync(active, 'utf8')).current?.id)
      : null
    if (!enabled) {
      return { ...base, installed, state: 'Disabled', detail: 'Automatic updates are off.' }
    }
    const row = JSON.parse(readFileSync(join(dir, 'status.json'), 'utf8'))
    if (
      ['Current', 'Ready to update', 'Offline', 'Fault'].includes(row.state) &&
      text(row.installed) === installed &&
      (row.state !== 'Current' || installed) &&
      (row.state !== 'Ready to update' || text(row.available))
    ) {
      return {
        ...base,
        installed,
        state: row.state as string,
        detail: text(row.detail) ?? '',
        available: text(row.available),
        checkedAt: text(row.checkedAt),
      }
    }
  } catch {
    // A first check may still be running, or the state may have been interrupted.
  }
  return {
    ...base,
    state: 'Fault',
    detail: 'No verified update status. Run st collab-release check.',
  }
}
