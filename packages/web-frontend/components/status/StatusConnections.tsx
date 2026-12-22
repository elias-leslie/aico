'use client'

import type {
  AssetHistory,
  StatusAsset,
  StatusAssets,
} from '@aico/shared/status-assets'
import { useQuery } from '@tanstack/react-query'
import {
  ArrowLeftRight,
  ChevronRight,
  Globe,
  Grid2X2,
  Laptop,
  LockKeyhole,
  Radio,
  Server,
} from 'lucide-react'
import Link from 'next/link'
import {
  type ReactNode,
  type RefObject,
  useLayoutEffect,
  useRef,
  useState,
} from 'react'
import { apiFetch, isPermanentRefusal } from '@/lib/api-fetch'
import styles from './StatusOverview.module.css'
import {
  assetState,
  type EvidenceState,
  milliseconds,
  projectLabel,
  retryStatus,
  Signal,
  STATUS_REFRESH_MS,
  StateName,
  StatusTime,
  statusHref,
  statusTime,
} from './status-overview'

const VISIBLE_ENDPOINTS = 5
const DAY_SECONDS = 86_400

type Wire = {
  id: string
  path: string
  endX: number
  endY: number
  state: string
  dashed: boolean
}

function useNetworkWires(
  map: RefObject<HTMLDivElement | null>,
  nodeKey: string,
  selected: string,
) {
  const [wires, setWires] = useState<Wire[]>([])

  useLayoutEffect(() => {
    if (!nodeKey) {
      setWires([])
      return
    }
    const area = map.current
    const hub = area?.querySelector('[data-status-hub]')
    if (!area || !hub) return
    const nodes = Array.from(
      area.querySelectorAll<HTMLElement>('[data-status-node]'),
    )
    const measure = () => {
      const bounds = area.getBoundingClientRect()
      const center = hub.getBoundingClientRect()
      setWires(
        nodes.map((node) => {
          const rect = node.getBoundingClientRect()
          const fleet = node.dataset.side === 'fleet'
          const x = (fleet ? rect.right : rect.left) - bounds.left
          const y = rect.top + rect.height / 2 - bounds.top
          const hubX = (fleet ? center.left : center.right) - bounds.left
          const hubY = center.top + center.height / 2 - bounds.top
          const offset = (hubX - x) * 0.57
          const id = node.dataset.statusNode ?? ''
          return {
            id,
            endX: x,
            endY: y,
            path: `M${x} ${y} C${x + offset} ${y} ${hubX - offset} ${hubY} ${hubX} ${hubY}`,
            state:
              id === selected ? 'selected' : (node.dataset.state ?? 'unknown'),
            dashed:
              !fleet ||
              ['off', 'unknown', 'uncovered'].includes(
                node.dataset.state ?? '',
              ),
          }
        }),
      )
    }
    measure()
    if (typeof ResizeObserver === 'undefined') return
    const observer = new ResizeObserver(measure)
    for (const item of [area, hub, ...nodes]) observer.observe(item)
    return () => observer.disconnect()
  }, [map, nodeKey, selected])

  return wires
}

function NetworkWires({ wires }: { wires: Wire[] }) {
  return (
    <svg className={styles.wires} aria-hidden="true">
      {wires.map((wire) => (
        <g key={wire.id} data-state={wire.state}>
          <path
            d={wire.path}
            strokeDasharray={wire.dashed ? '3 4' : undefined}
          />
          <circle cx={wire.endX} cy={wire.endY} r={2.25} />
        </g>
      ))}
    </svg>
  )
}

function NetworkNode({
  asset,
  fleet,
  commandTime,
  active,
  onSelect,
}: {
  asset: StatusAsset
  fleet?: boolean
  commandTime: boolean
  active: boolean
  onSelect: () => void
}) {
  const network = asset.network
  const state = assetState(asset)
  const Icon = fleet
    ? /mac|laptop/i.test(asset.label)
      ? Laptop
      : Server
    : network?.type === 'access' || network?.type === 'unmonitored'
      ? LockKeyhole
      : network?.type === 'public'
        ? Globe
        : Radio
  const timing = fleet && !commandTime ? network?.rttMs : network?.responseMs
  let value = milliseconds(timing)
  if (asset.state === 'off') value = 'Off'
  else if (network?.type === 'unmonitored') value = 'No check'
  else if (fleet && timing == null && asset.state === 'ok') value = 'Up · —'

  return (
    <button
      className={styles.node}
      type="button"
      data-status-node={asset.id}
      data-side={fleet ? 'fleet' : 'endpoint'}
      data-state={state}
      aria-pressed={active}
      onClick={onSelect}
    >
      <span className={styles.nodeIcon}>
        <Icon size={17} aria-hidden="true" />
        <i aria-hidden="true" />
      </span>
      <span className={styles.nodeLabel}>{asset.label}</span>
      <StateName state={state} />
      <span className={styles.nodeValue}>{value}</span>
    </button>
  )
}

function Facts({ items }: { items: { label: string; value: ReactNode }[] }) {
  return (
    <dl className={styles.facts}>
      {items.map(({ label, value }) => (
        <div key={label}>
          <dt>{label}</dt>
          <dd>{value}</dd>
        </div>
      ))}
    </dl>
  )
}

function ResponseChart({
  asset,
  actor,
  owner,
  project,
  generatedAt,
}: {
  asset: StatusAsset
  actor: string
  owner: boolean
  project: string
  generatedAt: string
}) {
  const history = useQuery({
    queryKey: ['status-asset-history', owner, actor, project, asset.id],
    queryFn: ({ signal }) => {
      const params = new URLSearchParams({ id: asset.id })
      if (project) params.set('project', project)
      return apiFetch<AssetHistory>(
        `/api/status/assets/history?${params}`,
        { signal },
        'Couldn’t load response history',
      )
    },
    refetchInterval: (query) =>
      isPermanentRefusal(query.state.error) ? false : STATUS_REFRESH_MS,
    staleTime: STATUS_REFRESH_MS,
    refetchOnWindowFocus: true,
    retry: retryStatus,
  })
  const refused = isPermanentRefusal(history.error)
  const series = refused ? undefined : history.data
  const points = series?.points ?? []
  const latest = Math.max(
    Date.parse(generatedAt) / 1000 || 0,
    ...points.map(({ at }) => at),
  )
  const peak = series?.peakMs ?? Math.max(0, ...points.map(({ ms }) => ms ?? 0))
  const width = 600
  const height = 58
  const barWidth = Math.min(6, width / Math.max(points.length, 1))

  return (
    <div className={styles.chartArea}>
      <div className={styles.chartStats}>
        <span>
          Last <strong>{milliseconds(asset.network?.responseMs)}</strong>
        </span>
        <span>
          Median <strong>{milliseconds(series?.medianMs)}</strong>
        </span>
        <span title="95% of measured responses were this fast or faster">
          p95 <strong>{milliseconds(series?.p95Ms)}</strong>
        </span>
        {typeof series?.uptime === 'number' && (
          <span title="Successful checks during the displayed window">
            24h {asset.network?.type === 'access' ? 'sign-in' : 'availability'}{' '}
            <strong>{Math.round(series.uptime * 100) / 100}%</strong>
          </span>
        )}
      </div>
      {!!points.length && (
        <>
          <svg
            className={styles.chart}
            role="img"
            aria-label="Response time over 24 hours. Amber marks slow or warning checks. Red marks failed checks."
            viewBox={`0 0 ${width} 60`}
            preserveAspectRatio="none"
          >
            <path d="M0 59H600M0 31H600M0 3H600" />
            {points.map((point) => {
              const barHeight =
                point.ms == null
                  ? 3
                  : Math.max(2, (height * point.ms) / Math.max(peak, 1))
              const x =
                ((point.at - latest + DAY_SECONDS) / DAY_SECONDS) *
                (width - barWidth)
              const state =
                point.state === 'ok' &&
                series?.p95Ms != null &&
                (point.ms ?? 0) > series.p95Ms
                  ? 'warn'
                  : point.state
              return (
                <rect
                  key={point.at}
                  x={Math.max(0, Math.min(width - barWidth, x))}
                  y={59 - barHeight}
                  height={barHeight}
                  width={barWidth}
                  data-state={state}
                >
                  <title>
                    {statusTime(point.at * 1000, true)} ·{' '}
                    {point.ms == null ? state : milliseconds(point.ms)}
                  </title>
                </rect>
              )
            })}
          </svg>
          <div className={styles.chartAxis}>
            <span>24h ago</span>
            {peak > 0 && <span>Peak {milliseconds(peak)}</span>}
            <span>Latest</span>
          </div>
          <small>
            {series?.count} {series?.count === 1 ? 'check' : 'checks'} in 24
            hours
          </small>
        </>
      )}
      {!points.length && !history.isError && (
        <p className={styles.muted}>
          {history.isPending
            ? 'Loading 24-hour history…'
            : 'No checks in the last 24 hours.'}
        </p>
      )}
      {history.isError && (
        <p className={styles.muted} role="status">
          {points.length
            ? 'Couldn’t refresh response history.'
            : 'Response history is unavailable.'}{' '}
          {!refused && (
            <button
              className={styles.textLink}
              type="button"
              onClick={() => void history.refetch()}
            >
              Try again
            </button>
          )}
        </p>
      )}
    </div>
  )
}

export function StatusConnections({
  actor,
  data,
  owner,
  project,
  selected,
  stale,
}: {
  actor: string
  data: StatusAssets
  owner: boolean
  project: string
  selected: string
  stale: boolean
}) {
  const [activeId, setActiveId] = useState(selected)
  const [showOff, setShowOff] = useState(() =>
    data.assets.some(
      (asset) =>
        asset.id === selected &&
        asset.network?.type === 'fleet' &&
        asset.state === 'off',
    ),
  )
  const [showSites, setShowSites] = useState<boolean | null>(null)
  const [commandTime, setCommandTime] = useState(false)
  const readout = useRef<HTMLDivElement>(null)
  const map = useRef<HTMLDivElement>(null)
  const fleet = data.assets.filter((asset) => asset.network?.type === 'fleet')
  const sites = data.assets.filter(
    (asset) => asset.network && asset.network.type !== 'fleet',
  )
  const up = fleet.filter(({ state }) => state === 'ok').length
  const hasCommandTiming = fleet.some(
    (asset) => asset.network?.responseMs != null,
  )
  const off = fleet.filter(({ state }) => state === 'off').length
  const publicSites = sites.filter((asset) => asset.network?.type === 'public')
  const accessSites = sites.filter((asset) => asset.network?.type === 'access')
  const visibleFleet = fleet.filter(({ state }) => showOff || state !== 'off')
  const expanded =
    showSites ??
    sites.slice(VISIBLE_ENDPOINTS).some(({ id }) => id === activeId)
  const visibleSites = expanded ? sites : sites.slice(0, VISIBLE_ENDPOINTS)
  const picked =
    activeId === 'hub'
      ? undefined
      : ([...visibleFleet, ...visibleSites].find(
          (asset) => asset.id === activeId,
        ) ??
        visibleSites[0] ??
        visibleFleet[0])
  const pickedId = picked?.id ?? 'hub'
  const projectName = projectLabel(project, data.assets)
  const hub = data.assets.find(
    (asset) =>
      asset.kind === 'machine' && !asset.network && asset.label === data.hub,
  )
  const hubState = stale ? 'unknown' : 'ok'
  const hubTitle = project ? 'Project hub' : 'Aico hub'
  const infrastructure = owner
    ? [
        ...data.assets.filter((asset) => asset.kind === 'service'),
        ...data.assets.filter(
          (asset) => !asset.network && asset.kind === 'link',
        ),
        ...data.assets.filter((asset) => asset.kind === 'machine'),
      ].slice(0, 4)
    : []
  const nodeKey = [...visibleFleet, ...visibleSites]
    .map((asset) => `${asset.id}:${assetState(asset)}`)
    .join(',')
  const wires = useNetworkWires(map, nodeKey, pickedId)

  function pick(id: string) {
    setActiveId(id)
    if (map.current && map.current.clientWidth <= 720)
      readout.current?.scrollIntoView?.({ block: 'nearest' })
  }

  let details: ReactNode
  if (!picked) {
    details = (
      <Facts
        items={[
          { label: 'Fleet links', value: `${up} of ${fleet.length}` },
          { label: 'Powered off', value: off },
          {
            label: 'Public sites',
            value: `${publicSites.filter(({ state }) => state === 'ok').length} of ${publicSites.length}`,
          },
        ]}
      />
    )
  } else if (picked.network?.type === 'fleet') {
    details = (
      <Facts
        items={[
          {
            label: 'TCP round trip',
            value: milliseconds(picked.network.rttMs),
          },
          {
            label: 'Fleet command',
            value: milliseconds(picked.network.responseMs),
          },
          {
            label: 'Last confirmed restore',
            value: <StatusTime value={picked.lastRestore} />,
          },
        ]}
      />
    )
  } else if (picked.network?.type === 'unmonitored') {
    details = (
      <Facts
        items={[
          { label: 'HTTP', value: '—' },
          { label: 'Last check', value: '—' },
          { label: 'Latency', value: '—' },
        ]}
      />
    )
  } else {
    details = (
      <ResponseChart
        key={picked.id}
        asset={picked}
        actor={actor}
        owner={owner}
        project={project}
        generatedAt={data.generatedAt}
      />
    )
  }

  const pickedState: EvidenceState = picked ? assetState(picked) : hubState
  const pickedLabel =
    picked?.network?.type === 'unmonitored'
      ? 'Unmonitored'
      : pickedState === 'ok'
        ? picked
          ? picked.network?.type === 'fleet'
            ? 'Link up'
            : 'Up'
          : 'Online'
        : undefined

  return (
    <>
      <section className={styles.panel} aria-labelledby="status-network">
        <header className={styles.caption}>
          <h2 id="status-network">{projectName || 'Network health'}</h2>
          <div className={styles.keys}>
            {fleet.length > 0 && (
              <Signal
                state={up ? 'ok' : 'unknown'}
                label={`${up} ${up === 1 ? 'link' : 'links'} up`}
              />
            )}
            {off > 0 && <Signal state="off" label={`${off} off`} />}
            {publicSites.length > 0 && (
              <Signal
                state={
                  publicSites.every(({ state }) => state === 'ok')
                    ? 'ok'
                    : 'warn'
                }
                label={`${publicSites.filter(({ state }) => state === 'ok').length}/${publicSites.length} public up`}
              />
            )}
            {accessSites.length > 0 && (
              <Signal
                state={
                  accessSites.every(({ state }) => state === 'ok')
                    ? 'signin'
                    : 'warn'
                }
                label={`${accessSites.filter(({ state }) => state === 'ok').length}/${accessSites.length} sign-ins`}
              />
            )}
          </div>
        </header>
        {fleet.length || sites.length ? (
          <>
            <div className={styles.network} ref={map}>
              <NetworkWires wires={wires} />
              <section
                className={`${styles.networkColumn} ${styles.fleet}`}
                aria-label="Fleet"
              >
                <div className={styles.columnHead}>
                  <h3>Fleet</h3>
                  {hasCommandTiming ? (
                    <button
                      className={styles.metricToggle}
                      type="button"
                      aria-pressed={commandTime}
                      aria-label="Show Fleet command time"
                      onClick={() => setCommandTime(!commandTime)}
                    >
                      {commandTime ? 'Command time' : 'TCP round trip'}{' '}
                      <ArrowLeftRight size={11} aria-hidden="true" />
                    </button>
                  ) : (
                    <span>TCP round trip</span>
                  )}
                </div>
                {visibleFleet.map((asset) => (
                  <NetworkNode
                    key={asset.id}
                    asset={asset}
                    fleet
                    commandTime={commandTime}
                    active={asset.id === pickedId}
                    onSelect={() => pick(asset.id)}
                  />
                ))}
                {off > 0 && (
                  <button
                    className={styles.more}
                    type="button"
                    aria-expanded={showOff}
                    onClick={() => setShowOff(!showOff)}
                  >
                    {showOff
                      ? 'Hide powered-off machines'
                      : `${off} powered off`}
                  </button>
                )}
                {!fleet.length && (
                  <p className={styles.muted}>No Fleet links reported.</p>
                )}
              </section>
              <div className={styles.hubSpace}>
                <button
                  data-status-hub=""
                  type="button"
                  className={styles.hub}
                  aria-pressed={pickedId === 'hub'}
                  onClick={() => pick('hub')}
                >
                  <span className={styles.hubIcon}>
                    <Grid2X2 size={21} aria-hidden="true" />
                  </span>
                  <strong>{hubTitle}</strong>
                  <span className={styles.hubName}>
                    {projectName || data.hub}
                  </span>
                  <Signal
                    state={hubState}
                    label={hubState === 'ok' ? 'Online' : undefined}
                  />
                </button>
                <small className={styles.hubCaption}>
                  Hub links &amp; site checks
                </small>
              </div>
              <section
                className={`${styles.networkColumn} ${styles.endpoints}`}
                aria-label="Endpoints"
              >
                <div className={styles.columnHead}>
                  <h3>Endpoints</h3>
                  <span>
                    {sites.some(
                      (asset) =>
                        asset.network?.type === 'tcp' ||
                        asset.network?.type === 'tls',
                    )
                      ? 'Response time'
                      : 'HTTP time'}
                  </span>
                </div>
                {visibleSites.map((asset) => (
                  <NetworkNode
                    key={asset.id}
                    asset={asset}
                    commandTime={false}
                    active={asset.id === pickedId}
                    onSelect={() => pick(asset.id)}
                  />
                ))}
                {sites.length > VISIBLE_ENDPOINTS && (
                  <button
                    className={styles.more}
                    type="button"
                    aria-expanded={expanded}
                    onClick={() => setShowSites(!expanded)}
                  >
                    {expanded
                      ? 'Show fewer endpoints'
                      : `All endpoints · ${sites.length}`}
                    <ChevronRight size={14} aria-hidden="true" />
                  </button>
                )}
                {!sites.length && (
                  <p className={styles.muted}>No endpoint checks reported.</p>
                )}
              </section>
            </div>
            <div className={styles.readout} ref={readout}>
              <div aria-live="polite">
                <div className={styles.readoutTitle}>
                  <h3>{picked?.label ?? hubTitle}</h3>
                  <Signal state={pickedState} label={pickedLabel} />
                </div>
                <p>
                  {picked?.detail ||
                    hub?.detail ||
                    'The hub receives Fleet links and collects site checks.'}
                </p>
                {picked?.network?.type === 'unmonitored' ? (
                  <small>No uptime calculation</small>
                ) : (
                  picked?.reportedAt && (
                    <small>Checked {statusTime(picked.reportedAt, true)}</small>
                  )
                )}
              </div>
              {details}
            </div>
          </>
        ) : (
          <p className={styles.empty}>
            No Fleet links or endpoint checks have reported.
          </p>
        )}
      </section>
      <footer className={styles.foot}>
        {(fleet.length > 0 || sites.length > 0) && (
          <span>
            A dash means no timing sample.
            {accessSites.length > 0 && ' Blue marks a sign-in check.'}
          </span>
        )}
        <Link
          className={styles.textLink}
          href={statusHref(project, 'recovery')}
        >
          See recovery paths →
        </Link>
      </footer>
      {infrastructure.length > 0 && (
        <section
          className={styles.panel}
          aria-labelledby="status-infrastructure"
        >
          <header className={styles.caption}>
            <h2 id="status-infrastructure">Services &amp; infrastructure</h2>
            <Link
              className={styles.textLink}
              href={statusHref(project, 'assets')}
            >
              Browse assets →
            </Link>
          </header>
          <div className={styles.infrastructure}>
            {infrastructure.map((asset) => (
              <Link
                key={asset.id}
                href={statusHref(project, 'assets', { asset: asset.id })}
              >
                <Signal state={asset.state} label={asset.label} />
                <StateName state={asset.state} />
              </Link>
            ))}
          </div>
        </section>
      )}
      {(fleet.length > 0 || sites.length > 0) && (
        <p className={styles.foot}>
          Solid lines show Fleet links. Dashed lines show site checks.
          {hasCommandTiming && ' Fleet command time includes processing.'}
        </p>
      )}
    </>
  )
}
