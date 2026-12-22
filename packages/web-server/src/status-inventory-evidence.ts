import type { AssetState } from '@aico/shared/status-assets'
import type { ShownRow } from '@aico/status'

/** Writer-supplied names can contain path-like labels. Source details and actions stay with All checks. */
export function assetLabel(value: string | undefined, fallback: string): string {
  return value && !/(?:^|[\s('"=])(?:~?\/|[A-Za-z][A-Za-z0-9+.-]*:\/\/)|[\p{Cc}\p{Cf}]/u.test(value)
    ? value
    : fallback
}

export function statusAssetState(row: ShownRow, running: ReadonlySet<string>): AssetState {
  if (row.shown === 'off') return 'off'
  if (running.has(row.id)) return 'running'
  return row.kind === 'job' && row.shown === 'ok' && !row.last_run ? 'pending' : row.shown
}

export const stateDetail: Record<AssetState, string> = {
  ok: 'The latest report passed.',
  off: 'Off or paused.',
  late: 'An expected report is overdue.',
  unknown: 'There is no current report.',
  warn: 'The latest report raised a warning.',
  failed: 'The latest report failed.',
  running: 'Running now.',
  pending: 'Waiting for the first report.',
  uncovered: 'No backup coverage is declared.',
}
