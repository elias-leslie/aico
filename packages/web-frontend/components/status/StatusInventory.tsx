'use client'

import type { StatusAsset } from '@aico/shared/status-assets'
import { ChevronDown, ChevronRight } from 'lucide-react'
import Link from 'next/link'
import { Fragment, useState } from 'react'
import styles from './StatusOverview.module.css'
import {
  assetKindLabel,
  assetState,
  ExpectedReport,
  hasEvidenceGap,
  isAssetIssue,
  Signal,
  StatusTime,
  stateRank,
  statusHref,
} from './status-overview'

export function projectChecks(assets: StatusAsset[]) {
  return assets.filter(
    (asset) =>
      asset.kind === 'check' ||
      (asset.network && asset.network.type !== 'unmonitored'),
  )
}

function assetGroup(asset: StatusAsset) {
  return asset.group ?? assetKindLabel[asset.kind]
}

function connectionPath(asset: StatusAsset, names: Map<string, string>) {
  if (asset.recovery?.steps.length)
    return asset.recovery.steps.map(({ label }) => label).join(' → ')
  const dependencies = asset.dependsOn
    ?.map((id) => names.get(id))
    .filter(Boolean)
  if (dependencies?.length) return dependencies.join(' → ')
  if (asset.network?.type === 'fleet') return 'Fleet link'
  if (asset.network?.type === 'access') return 'Cloudflare sign-in'
  if (asset.network?.type === 'public') return 'Public site'
  return '—'
}

function evidenceLabel(asset: StatusAsset) {
  if (asset.network?.type === 'unmonitored') return 'No availability check'
  if (
    asset.recovery?.summary &&
    asset.recovery.steps.some(({ earlier }) => earlier)
  )
    return 'Earlier copy tested'
  if (asset.lastRestore) return 'Restore verified'
  if (asset.lastCapture) return 'Copy captured'
  if (asset.state !== 'ok' && asset.recovery?.summary) return asset.detail
  if (asset.state === 'uncovered') return 'No evidence linked'
  if (!asset.reportedAt) return 'No report'
  return asset.source
}

function EvidenceDetails({
  asset,
  project,
}: {
  asset: StatusAsset
  project: string
}) {
  return (
    <div className={styles.assetDetails}>
      <div>
        <strong>{asset.label}</strong>
        {asset.detail && <p>{asset.detail}</p>}
        <p>Source · {asset.source}</p>
        {asset.expected && (
          <p>
            Expected · <ExpectedReport value={asset.expected} />
          </p>
        )}
        {asset.retention && <p>{asset.retention}</p>}
        {asset.recovery && !asset.backup && (
          <Link
            className={styles.textLink}
            href={statusHref(project, 'recovery', { asset: asset.id })}
          >
            Trace recovery →
          </Link>
        )}
        {asset.network && (
          <Link
            className={styles.textLink}
            href={statusHref(project, 'connections', { asset: asset.id })}
          >
            View connection →
          </Link>
        )}
      </div>
      <div>
        <p>
          Last report · <StatusTime value={asset.reportedAt} />
        </p>
        {asset.recovery && (
          <p>
            Last confirmed restore · <StatusTime value={asset.lastRestore} />
          </p>
        )}
        {asset.lastCapture && (
          <p>
            Last capture · <StatusTime value={asset.lastCapture} />
          </p>
        )}
        {asset.lastFailure && (
          <p>
            Last failure · <StatusTime value={asset.lastFailure} />
          </p>
        )}
        {asset.recovery?.evidence?.map(({ label, state, at }) => (
          <p key={`${label}:${at ?? ''}`}>
            {label} · <Signal state={state} /> {at && <StatusTime value={at} />}
          </p>
        ))}
      </div>
    </div>
  )
}

export function StatusInventory({
  assets,
  project,
  selected,
  initialKind,
  initialSearch,
  initialIssues,
  checks,
}: {
  assets: StatusAsset[]
  project: string
  selected: string
  initialKind: string
  initialSearch: string
  initialIssues: boolean
  checks: boolean
}) {
  const [search, setSearch] = useState(initialSearch)
  const [group, setGroup] = useState('')
  const [kind, setKind] = useState(initialKind)
  const [onlyGaps, setOnlyGaps] = useState(false)
  const [onlyIssues, setOnlyIssues] = useState(initialIssues)
  const [open, setOpen] = useState(selected)
  const all = checks ? projectChecks(assets) : assets
  const byId = new Map(assets.map(({ id, label }) => [id, label]))
  const groups = [...new Set(all.map(assetGroup))].sort((a, b) =>
    a.localeCompare(b),
  )
  const gaps = all.filter(hasEvidenceGap).length
  const query = search.trim().toLowerCase()
  const shown = all.filter(
    (asset) =>
      (!group || assetGroup(asset) === group) &&
      (!kind || asset.kind === kind) &&
      (!onlyGaps || hasEvidenceGap(asset)) &&
      (!onlyIssues || isAssetIssue(asset)) &&
      (!query ||
        [
          asset.label,
          assetGroup(asset),
          asset.source,
          asset.detail,
          connectionPath(asset, byId),
        ].some((value) => value.toLowerCase().includes(query))),
  )
  if (checks)
    shown.sort(
      (a, b) =>
        stateRank.indexOf(a.state) - stateRank.indexOf(b.state) ||
        a.label.localeCompare(b.label),
    )
  const filtered = Boolean(search || group || kind || onlyGaps || onlyIssues)

  function reset() {
    setSearch('')
    setGroup('')
    setKind('')
    setOnlyGaps(false)
    setOnlyIssues(false)
  }

  return (
    <>
      <div className={styles.filters}>
        <input
          type="search"
          aria-label={checks ? 'Search checks' : 'Search assets'}
          placeholder={checks ? 'Find a check' : 'Find an asset or destination'}
          value={search}
          onChange={(e) => setSearch(e.target.value)}
        />
        {groups.length > 1 && (
          <select
            aria-label={checks ? 'Check group' : 'Asset group'}
            value={group}
            onChange={(e) => setGroup(e.target.value)}
          >
            <option value="">All groups</option>
            {groups.map((name) => (
              <option key={name} value={name}>
                {name}
              </option>
            ))}
          </select>
        )}
        {kind && (
          <span className={styles.filterTag}>
            {assetKindLabel[kind as keyof typeof assetKindLabel] ?? kind}
          </span>
        )}
        <button
          className={styles.gaps}
          type="button"
          aria-pressed={checks ? onlyIssues : onlyGaps}
          onClick={() =>
            checks ? setOnlyIssues(!onlyIssues) : setOnlyGaps(!onlyGaps)
          }
        >
          {checks
            ? `Issues · ${all.filter(isAssetIssue).length}`
            : `Evidence gaps · ${gaps}`}
        </button>
        {filtered && (
          <button type="button" onClick={reset}>
            Reset
          </button>
        )}
      </div>
      <section className={styles.panel} aria-labelledby="status-inventory">
        <header className={styles.caption}>
          <h2 id="status-inventory">
            {checks ? 'Project checks' : 'Asset inventory'}
          </h2>
          <span className={styles.muted} aria-live="polite">
            {shown.length} shown · {all.length} total
          </span>
        </header>
        {!!shown.length && (
          <div
            className={`${styles.assetRow} ${styles.tableHead}`}
            aria-hidden="true"
          >
            <span>{checks ? 'Check' : 'Asset'}</span>
            <span>State</span>
            <span>{checks ? 'Source' : 'Connection or path'}</span>
            <span>{checks ? 'Last report' : 'Evidence'}</span>
            <span />
          </div>
        )}
        {shown.map((asset) => {
          const expanded = open === asset.id
          const Icon = expanded ? ChevronDown : ChevronRight
          return (
            <Fragment key={asset.id}>
              <button
                className={styles.assetRow}
                type="button"
                aria-expanded={expanded}
                onClick={() => setOpen(expanded ? '' : asset.id)}
              >
                <span>
                  <strong>{asset.label}</strong>
                  <small>{assetGroup(asset)}</small>
                </span>
                <Signal state={assetState(asset)} />
                <span className={styles.assetPath}>
                  {checks ? asset.source : connectionPath(asset, byId)}
                </span>
                <span className={styles.assetEvidence}>
                  {checks ? (
                    <StatusTime value={asset.reportedAt} />
                  ) : (
                    <>
                      {evidenceLabel(asset)}
                      <small>
                        <StatusTime
                          value={
                            asset.lastRestore ??
                            asset.lastCapture ??
                            asset.reportedAt
                          }
                        />
                      </small>
                    </>
                  )}
                </span>
                <Icon size={15} aria-hidden="true" />
              </button>
              {expanded && <EvidenceDetails asset={asset} project={project} />}
            </Fragment>
          )
        })}
        {!shown.length && (
          <p className={styles.empty}>
            {all.length
              ? `No ${checks ? 'checks' : 'assets'} match these filters.`
              : checks
                ? 'No project checks have reported.'
                : 'No assets are registered here.'}{' '}
            {filtered && (
              <button className={styles.textLink} type="button" onClick={reset}>
                Clear filters
              </button>
            )}
          </p>
        )}
      </section>
      {!checks && (
        <footer className={styles.foot}>
          <Link
            className={styles.textLink}
            href={statusHref(project, 'recovery')}
          >
            View recovery paths →
          </Link>
        </footer>
      )}
    </>
  )
}
