'use client'

import type { RecoveryStep, StatusAsset } from '@aico/shared/status-assets'
import { ArrowRight } from 'lucide-react'
import Link from 'next/link'
import { Fragment, useState } from 'react'
import styles from './StatusOverview.module.css'
import {
  ExpectedReport,
  projectLabel,
  Signal,
  StateName,
  StatusTime,
  stateRank,
  statusHref,
  statusTime,
} from './status-overview'

type RecoveryAsset = StatusAsset & {
  recovery: NonNullable<StatusAsset['recovery']>
}

type Path = {
  label: string
  description?: string
  assets: RecoveryAsset[]
}

function mergeSteps(assets: RecoveryAsset[]) {
  return assets[0].recovery.steps.map((step) => {
    const related = assets
      .slice(1)
      .flatMap((asset) =>
        asset.recovery.steps.filter(({ label }) => label === step.label),
      )
    return [step, ...related].reduce((worst, candidate) => {
      if (
        !candidate.state ||
        (worst.state &&
          stateRank.indexOf(worst.state) <= stateRank.indexOf(candidate.state))
      )
        return worst
      return candidate
    })
  })
}

function Steps({ steps }: { steps: RecoveryStep[] }) {
  return (
    <span className={styles.rail}>
      {steps.map((step, index) => {
        const state =
          step.earlier && step.state === 'ok' ? 'earlier' : step.state
        return (
          <Fragment key={step.label}>
            {index > 0 && <ArrowRight size={14} aria-hidden="true" />}
            <span
              title={step.at ? statusTime(step.at) : undefined}
              data-state={state}
            >
              {state && <i aria-hidden="true" />}
              {step.label}
              {state && <StateName state={state} />}
            </span>
          </Fragment>
        )
      })}
    </span>
  )
}

function RecoveryReadout({ path }: { path: Path }) {
  const readAt = path.assets
    .map(({ reportedAt }) => reportedAt)
    .filter((value) => !!value)
    .sort()
    .at(-1)
  const state = [...path.assets].sort(
    (a, b) => stateRank.indexOf(a.state) - stateRank.indexOf(b.state),
  )[0].state
  const expected = Array.from(
    new Set(path.assets.flatMap(({ expected }) => expected ?? [])),
  )
  const earlier = mergeSteps(path.assets).find(({ earlier }) => earlier)
  const verified = path.assets
    .map(({ lastRestore }) => lastRestore)
    .filter((value) => !!value)
    .sort()
    .at(-1)
  const capture = path.assets
    .map(({ lastCapture }) => lastCapture)
    .filter((value) => !!value)
    .sort()
    .at(-1)
  const hasEvidence = path.assets.some(
    (asset) => asset.recovery.evidence?.length,
  )
  return (
    <>
      <div className={styles.readout}>
        <div aria-live="polite">
          <div className={styles.readoutTitle}>
            <h3>{path.label}</h3>
            <Signal state={state} />
          </div>
          <p>{path.assets[0].recovery.description}</p>
          <small>
            Last report · <StatusTime value={readAt} />
          </small>
        </div>
        <dl className={styles.facts}>
          {expected.length > 0 && (
            <div>
              <dt>Expected</dt>
              <dd>
                {expected.map((value, index) => (
                  <Fragment key={value}>
                    {index > 0 && ' · '}
                    <ExpectedReport value={value} />
                  </Fragment>
                ))}
              </dd>
            </div>
          )}
          {capture && (
            <div>
              <dt>Last capture</dt>
              <dd>
                <StatusTime value={capture} />
              </dd>
            </div>
          )}
          {verified && (
            <div>
              <dt>Last confirmed restore</dt>
              <dd>
                <StatusTime value={verified} />
              </dd>
            </div>
          )}
          {earlier && (
            <div>
              <dt>Earlier copy tested</dt>
              <dd>
                <StatusTime value={earlier.at} />
              </dd>
            </div>
          )}
        </dl>
      </div>
      {hasEvidence && (
        <details className={styles.evidenceDetails} open>
          <summary>Verification evidence</summary>
          {path.assets.map((asset) => (
            <Fragment key={asset.id}>
              {path.assets.length > 1 && <h4>{asset.label}</h4>}
              {asset.recovery.evidence?.map((evidence) => (
                <div
                  className={styles.evidenceRow}
                  key={`${evidence.label}:${evidence.at ?? ''}`}
                >
                  <span>{evidence.label}</span>
                  <span>
                    <Signal state={evidence.state} />{' '}
                    {evidence.at && <StatusTime value={evidence.at} />}
                  </span>
                </div>
              ))}
            </Fragment>
          ))}
        </details>
      )}
    </>
  )
}

function RecoveryPanel({
  name,
  assets,
  selected,
}: {
  name: string
  assets: RecoveryAsset[]
  selected: string
}) {
  const [activeId, setActiveId] = useState(selected)
  const paths = new Map<string, Path>()
  const summaries = assets.filter(({ recovery }) => recovery.summary)
  for (const asset of assets) {
    if (asset.recovery.summary) continue
    const label = asset.recovery.path?.label ?? asset.label
    const current = paths.get(label)
    if (current) current.assets.push(asset)
    else
      paths.set(label, {
        label,
        description: asset.recovery.path?.description,
        assets: [asset],
      })
  }
  const rows = [...paths.values()]
  const earlier = summaries.filter((asset) =>
    asset.recovery.steps.some((step) => step.earlier),
  )
  const checkpoints = summaries.filter((asset) => !earlier.includes(asset))
  const hasEarlierCopy = assets.some((asset) =>
    asset.recovery.steps.some((step) => step.earlier),
  )
  const selectedSummary = summaries.find((asset) => asset.id === activeId)
  const active = selectedSummary
    ? { label: selectedSummary.label, assets: [selectedSummary] }
    : (rows.find((row) => row.assets.some(({ id }) => id === activeId)) ??
      rows[0] ?? { label: summaries[0].label, assets: [summaries[0]] })
  const retentions = assets.filter(({ retention }) => retention)

  function summary(asset: RecoveryAsset) {
    const tested = asset.recovery.steps.find((step) => step.earlier)
    return (
      <button
        className={styles.checkpoint}
        type="button"
        key={asset.id}
        aria-pressed={active.assets.includes(asset)}
        onClick={() => setActiveId(asset.id)}
      >
        <span>
          <strong>
            {asset.label}
            {tested?.at && ` · ${statusTime(tested.at, true)}`}
          </strong>
          <small>{asset.recovery.description}</small>
        </span>
        <Signal
          state={tested && asset.state === 'ok' ? 'earlier' : asset.state}
        />
      </button>
    )
  }

  return (
    <section className={styles.panel} aria-label={name}>
      <header className={styles.caption}>
        <div>
          <h2>{name}</h2>
          <small>Follow a copy from its source to its last check.</small>
        </div>
        <div className={styles.keys}>
          <Signal state="ok" label="Check passed" />
          {hasEarlierCopy && (
            <Signal state="earlier" label="Earlier copy tested" />
          )}
          {assets.some(
            ({ state }) => state === 'pending' || state === 'uncovered',
          ) && <Signal state="pending" label="Awaiting evidence" />}
        </div>
      </header>
      {earlier.map(summary)}
      {rows.map((row) => (
        <button
          className={styles.flow}
          type="button"
          key={row.label}
          aria-pressed={row === active}
          onClick={() => setActiveId(row.assets[0].id)}
        >
          <span>
            <strong>{row.label}</strong>
            {row.description && <small>{row.description}</small>}
          </span>
          <Steps steps={mergeSteps(row.assets)} />
        </button>
      ))}
      {checkpoints.map(summary)}
      <RecoveryReadout key={active.assets[0].id} path={active} />
      {retentions.length > 0 && (
        <details className={styles.evidenceDetails}>
          <summary>Retention</summary>
          {retentions.map(({ id, label, retention }) => (
            <div className={styles.evidenceRow} key={id}>
              <span>{label}</span>
              <span>{retention}</span>
            </div>
          ))}
        </details>
      )}
    </section>
  )
}

function FleetBackups({
  assets,
  project,
}: {
  assets: StatusAsset[]
  project: string
}) {
  const copies = assets.filter(({ backup }) => backup && !backup.retained)
  const retained = assets.filter(({ backup }) => backup?.retained)
  const destinations = [
    ...new Set(copies.flatMap(({ backup }) => backup?.destination ?? [])),
  ]
  const checks = assets.filter(
    (asset) => asset.kind === 'check' && asset.group === 'Backups',
  )
  return (
    <section className={styles.panel} aria-labelledby="status-fleet-backups">
      <header className={styles.caption}>
        <h2 id="status-fleet-backups">Fleet backups</h2>
        <Link
          className={styles.textLink}
          href={statusHref(project, 'assets', { kind: 'backup' })}
        >
          Browse backup assets →
        </Link>
      </header>
      {destinations.map((destination) => {
        const records = copies.filter(
          ({ backup }) => backup?.destination === destination,
        )
        const states = stateRank.filter((state) =>
          records.some((asset) => asset.state === state),
        )
        return (
          <div className={styles.evidenceRow} key={destination}>
            <strong>{destination}</strong>
            <div className={styles.keys}>
              {states.map((state) => (
                <span className={styles.backupCount} key={state}>
                  {records.filter((asset) => asset.state === state).length}{' '}
                  <Signal state={state} />
                </span>
              ))}
            </div>
          </div>
        )
      })}
      {checks.map((asset) => (
        <div className={styles.evidenceRow} key={asset.id}>
          <Link
            className={styles.textLink}
            href={statusHref(project, 'assets', { asset: asset.id })}
          >
            {asset.label}
          </Link>
          <span>
            <Signal state={asset.state} />{' '}
            {asset.reportedAt && <StatusTime value={asset.reportedAt} />}
          </span>
        </div>
      ))}
      {retained.length > 0 && (
        <details className={styles.evidenceDetails}>
          <summary>
            {retained.length} historical{' '}
            {retained.length === 1 ? 'entry' : 'entries'}
          </summary>
          {retained.map((asset) => (
            <div className={styles.evidenceRow} key={asset.id}>
              <Link
                className={styles.textLink}
                href={statusHref(project, 'assets', {
                  kind: 'backup',
                  asset: asset.id,
                })}
              >
                {asset.label}
              </Link>
              <StatusTime value={asset.lastCapture} />
            </div>
          ))}
        </details>
      )}
    </section>
  )
}

export function StatusRecovery({
  assets,
  project,
  selected,
}: {
  assets: StatusAsset[]
  project: string
  selected: string
}) {
  const groups = new Map<string, RecoveryAsset[]>()
  for (const asset of assets) {
    if (!asset.recovery || asset.backup) continue
    const key = asset.project ?? ''
    const item = { ...asset, recovery: asset.recovery }
    const group = groups.get(key)
    if (group) group.push(item)
    else groups.set(key, [item])
  }
  const hasFleetBackups = assets.some(({ backup }) => backup)
  if (!groups.size && !hasFleetBackups)
    return (
      <div className={styles.empty}>
        No recovery evidence has been registered.
      </div>
    )
  return (
    <div className={styles.panelStack}>
      {[...groups].map(([id, entries]) => (
        <RecoveryPanel
          key={id}
          name={id ? `${projectLabel(id, assets)} recovery` : 'Recovery'}
          assets={entries}
          selected={selected}
        />
      ))}
      {hasFleetBackups && <FleetBackups assets={assets} project={project} />}
    </div>
  )
}
