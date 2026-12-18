'use client'

import {
  environmentAddress,
  isLocalAddress,
} from '@aico/shared/project-environment'
import Link from 'next/link'
import { type MouseEvent, useState } from 'react'
import type {
  ServiceComponent,
  ServiceEntry,
  ServiceState,
  ServiceTier,
} from '@/lib/api/services'
import { openProjectWindow } from '@/lib/frame/project-window'
import { useServiceChange } from '@/lib/hooks/use-services'
import { ServiceActionDialog } from './ServiceActionDialog'
import styles from './ServicesDirectory.module.css'

function followProject(event: MouseEvent<HTMLAnchorElement>) {
  if (
    event.metaKey ||
    event.ctrlKey ||
    event.shiftKey ||
    event.altKey ||
    event.button !== 0
  )
    return
  if (openProjectWindow(event.currentTarget.href)) event.preventDefault()
}

export const tiers: Record<ServiceTier, string> = {
  live: 'Live',
  test: 'Test',
  dev: 'Dev',
  staging: 'Staging',
  unspecified: 'Unspecified',
}
export const states: Record<ServiceState, string> = {
  running: 'Running',
  partial: 'Partial',
  'on-demand': 'On demand',
  stopped: 'Stopped',
  'machine-off': 'Machine off',
  'setup-needed': 'Setup needed',
  failed: 'Failed',
  unknown: 'Unknown',
  stale: 'Stale',
  starting: 'Starting',
  stopping: 'Stopping',
  none: 'No managed service',
}
const labels = {
  ...states,
  listening: 'Listening',
  waiting: 'Waiting',
  idle: 'Idle',
  disabled: 'Disabled',
  unconfirmed: 'Unconfirmed',
}
const kinds = {
  web: 'Web',
  api: 'API',
  worker: 'Job worker',
  socket: 'Socket',
  schedule: 'Schedule',
  tunnel: 'Tunnel',
  supporting: 'Supporting',
  local: 'Local',
}

function State({ state }: { state: ServiceState | ServiceComponent['state'] }) {
  return (
    <span className={styles.state} data-state={state}>
      {labels[state]}
    </span>
  )
}

function OpenAddress({
  url,
  name,
  primary = false,
}: {
  url: string
  name: string
  primary?: boolean
}) {
  return (
    <a
      href={url}
      className={primary ? 'lantern-btn' : styles.link}
      target="_blank"
      rel="noopener noreferrer"
      aria-label={`Open ${name}`}
    >
      Open ↗
    </a>
  )
}

function Address({
  address,
  name,
  primary,
}: {
  address: NonNullable<ServiceEntry['address']>
  name: string
  primary: boolean
}) {
  const [feedback, setFeedback] = useState('')
  const url = environmentAddress(address.url)
  if (!url) return null
  async function copy() {
    try {
      await navigator.clipboard.writeText(address.url)
      setFeedback('Copied')
    } catch {
      setFeedback('Couldn’t copy the address.')
    }
  }
  return (
    <>
      <span className={styles.address}>
        {address.display}
        {(address.localOnly || isLocalAddress(url)) && (
          <span className={styles.local}>
            Local only · opens on this device
          </span>
        )}
      </span>
      <span className={styles.urlActions}>
        {!primary && <OpenAddress url={address.url} name={name} />}
        <button
          type="button"
          className={styles.link}
          onClick={copy}
          onBlur={() => setFeedback('')}
          aria-label={`Copy URL for ${name}`}
        >
          Copy
        </button>
        <span aria-live="polite">{feedback}</span>
      </span>
    </>
  )
}

function targetOf({ machine, unit, unitScope }: ServiceComponent) {
  if (machine && unit && unitScope) return { machine, unit, unitScope }
}

function ComponentRow({
  row,
  component,
  change,
  enabled,
}: {
  row: ServiceEntry
  component: ServiceComponent
  change: ReturnType<typeof useServiceChange>
  enabled: boolean
}) {
  const { state, controls, unit, kind, label, autostart, stateDetail } =
    component
  const target = enabled && targetOf(component)
  const busy = change.isPending
  return (
    <li className={styles.component}>
      <div className={styles.componentName}>
        <strong>{label}</strong>
        <div className={styles.sub}>
          {[
            kinds[kind] !== label && kinds[kind],
            unit,
            component.machine !== row.machine?.id && component.machine,
          ]
            .filter(Boolean)
            .join(' · ')}
        </div>
      </div>
      <div className={styles.reading}>
        <State state={state} />
        {stateDetail && <p>{stateDetail}</p>}
        {controls.reason && <p>{controls.reason}</p>}
      </div>
      {target && (
        <div className={styles.actions}>
          {controls.autostart && typeof autostart === 'boolean' && (
            <label>
              <input
                type="checkbox"
                checked={autostart}
                disabled={busy}
                aria-label={`Autostart ${label}`}
                onChange={(e) =>
                  change.mutate({ ...target, enabled: e.target.checked })
                }
              />
              Autostart
            </label>
          )}
          {controls.start && (
            <button
              type="button"
              className="lantern-btn primary"
              disabled={busy}
              onClick={() => change.mutate({ ...target, action: 'start' })}
            >
              Start
            </button>
          )}
          {(['restart', 'stop'] as const).map(
            (action) =>
              controls[action] && (
                <ServiceActionDialog
                  key={action}
                  row={row}
                  tier={tiers[row.tier]}
                  component={component}
                  action={action}
                  pending={busy}
                  onConfirm={() => change.mutate({ ...target, action })}
                />
              ),
          )}
        </div>
      )}
    </li>
  )
}

export function ServiceRow({
  row,
  owner,
  canControl,
  scoped,
  onEdit,
}: {
  row: ServiceEntry
  owner: boolean
  canControl: boolean
  scoped: boolean
  onEdit?: () => void
}) {
  const [expanded, setExpanded] = useState(false)
  const change = useServiceChange(row.projectId)
  const {
    address,
    projectName,
    environmentName,
    components,
    links,
    state,
    tier,
    machine,
  } = row
  const enabled =
    canControl &&
    row.canControl &&
    machine?.power !== 'off' &&
    state !== 'machine-off' &&
    state !== 'stale'
  const starters = enabled
    ? components.filter((c) => c.controls.start && targetOf(c))
    : []
  const settings = links.environments.replace(
    '#environments',
    '&settings=1&section=environments#environments',
  )
  const openPrimary = state === 'running' || state === 'on-demand'
  const name = environmentName || projectName
  function start() {
    const target = starters.length === 1 && targetOf(starters[0])
    if (target) change.mutate({ ...target, action: 'start' })
    else setExpanded(true)
  }
  return (
    <article
      className={styles.entry}
      data-expanded={expanded}
      aria-label={[projectName, environmentName].filter(Boolean).join(' · ')}
    >
      <div className={styles.line}>
        <div className={styles.identity}>
          <div className={styles.who}>
            <strong>{scoped ? name : projectName}</strong>
            {!scoped && environmentName && environmentName !== tiers[tier] && (
              <span>{environmentName}</span>
            )}
            {tier !== 'unspecified' &&
              !(scoped && environmentName === tiers[tier]) && (
                <span className={styles.tag} data-tier={tier}>
                  {tiers[tier]}
                </span>
              )}
          </div>
          {address && (
            <Address
              key={address.url}
              address={address}
              name={name}
              primary={openPrimary}
            />
          )}
        </div>
        <div className={styles.location}>
          {machine?.label}
          {address?.externallyManaged &&
            row.summary !== 'Externally managed' && (
              <p className={styles.sub}>Externally managed</p>
            )}
          {row.summary !== states[state] && (
            <p className={styles.sub}>{row.summary}</p>
          )}
        </div>
        <State state={state} />
        <div className={styles.actions}>
          {openPrimary && address && environmentAddress(address.url) && (
            <OpenAddress url={address.url} name={name} primary />
          )}
          {state === 'partial' && (
            <button
              type="button"
              className="lantern-btn"
              aria-expanded={expanded}
              onClick={() => setExpanded(!expanded)}
            >
              Manage
            </button>
          )}
          {state === 'stopped' && starters.length > 0 && !expanded && (
            <button
              type="button"
              className="lantern-btn primary"
              disabled={change.isPending}
              onClick={start}
            >
              Start
            </button>
          )}
          {owner && state === 'machine-off' && links.machine && (
            <Link className="lantern-btn" href={links.machine}>
              Machine
            </Link>
          )}
          {owner &&
            state === 'setup-needed' &&
            (scoped ? (
              <button type="button" className="lantern-btn" onClick={onEdit}>
                Set up
              </button>
            ) : (
              <Link
                className="lantern-btn"
                href={settings}
                onClick={followProject}
              >
                Set up
              </Link>
            ))}
          <button
            type="button"
            className="lantern-btn"
            aria-expanded={expanded}
            aria-label={`Services for ${[projectName, environmentName].filter(Boolean).join(' · ')}`}
            onClick={() => setExpanded(!expanded)}
          >
            {expanded ? '−' : '+'}
          </button>
        </div>
      </div>
      {change.isPending && (
        <p className={styles.notice} role="status">
          Checking the new state…
        </p>
      )}
      {change.isError && (
        <p className={styles.notice} role="alert">
          {change.error.message}
        </p>
      )}
      {change.isSuccess && (
        <p className={styles.notice} role="status">
          {change.data.message}
        </p>
      )}
      {expanded && (
        <div className={styles.expanded}>
          {row.note && <p>{row.note}</p>}
          {row.healthEndpoint && (
            <p className={styles.sub}>Health check · {row.healthEndpoint}</p>
          )}
          {components.length > 0 && (
            <ul>
              {components.map((component) => (
                <ComponentRow
                  key={component.id}
                  component={component}
                  row={row}
                  enabled={enabled}
                  change={change}
                />
              ))}
            </ul>
          )}
          {enabled && components.some((c) => c.controls.autostart) && (
            <p className={styles.sub}>
              Autostart starts a service when its machine starts. It leaves
              machine power unchanged.
            </p>
          )}
          <div className={styles.links}>
            {owner && (
              <>
                <Link href={links.status}>View status</Link>
                {machine && links.machine && (
                  <Link href={links.machine}>View machine</Link>
                )}
                {components.some(
                  (c) => c.kind === 'schedule' || c.unit?.endsWith('.timer'),
                ) && <Link href={links.routines}>Routines</Link>}
                {components.some((c) =>
                  /backup|restic|snapshot/i.test(`${c.label} ${c.unit}`),
                ) && <Link href={links.backups}>Backups</Link>}
              </>
            )}
            {!scoped && (
              <Link href={links.project} onClick={followProject}>
                Open project
              </Link>
            )}
            {!scoped && owner && (
              <Link href={settings} onClick={followProject}>
                Environment settings
              </Link>
            )}
          </div>
        </div>
      )}
    </article>
  )
}
