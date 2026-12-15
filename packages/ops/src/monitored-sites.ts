import { siteChecks } from '@aico/shared/site-checks'
import settings from '../data/cloudflare-guard.json' with { type: 'json' }

/** The same SummitFlow inventory powers the scheduled probes and the owner's monitor list. */
export interface MonitoredSite {
  id: string
  target: string
  title: string
  public: boolean
}

const titles: Record<string, string> = siteChecks.titles
export const monitoredSites: readonly MonitoredSite[] = settings.tls.hosts.flatMap((target) => {
  const label = target.split('.')[0]
  const homepage = settings.publicPages.includes(target)
  if (!homepage && !siteChecks.accessLabels.includes(label)) return []
  return [{ id: `site:${label}`, target, title: titles[label] ?? target, public: homepage }]
})
