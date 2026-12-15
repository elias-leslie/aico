// The launch job already sends this keyed notice when a check fails. Both the
// job and its Status report describe one incident, with one switch and recovery.
export const LAUNCH_SITE = {
  row: 'jobs/seeyousunday-launch-check',
  id: 'site:seeyousunday',
  source: 'seeyousunday',
  key: 'seeyousunday-launch',
  title: 'seeyousunday.com',
  detail: 'Homepage, signup form, www redirect and recent server errors.',
}

export const siteType = (id: string) => /^site:[a-z0-9][a-z0-9-]{0,62}$/.test(id)

/** A recovery uses a separate key. The original key gets an ok to retire queued alerts. */
export function siteNoticeType(notice: { source: string; key?: string | undefined }) {
  const key = notice.key?.replace(/:recovered$/, '')
  if (notice.source === LAUNCH_SITE.source && key === LAUNCH_SITE.key) return LAUNCH_SITE.id
  return notice.source === 'aico' && key && siteType(key) ? key : undefined
}
