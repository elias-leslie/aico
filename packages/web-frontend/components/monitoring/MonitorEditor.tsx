'use client'

import {
  homeMinutes,
  type MonitorConfig,
  phoneMinutes,
} from '@aico/shared/monitors'
import { useId, useState } from 'react'
import { Switch } from '@/components/settings/kit'
import { StatusSheet } from '@/components/status/StatusSheets'
import { useMediaQuery } from '@/lib/hooks/use-media-query'
import { useProjectSettings } from '@/lib/hooks/use-project-settings'
import styles from './Monitoring.module.css'

function Interval({
  label,
  options,
  value,
  onChange,
  disabled,
}: {
  label: string
  options: number[]
  value: number
  onChange: (minutes: number) => void
  disabled?: boolean
}) {
  return (
    <label className={styles.field}>
      {label}
      <select
        value={value}
        disabled={disabled}
        onChange={(event) => onChange(Number(event.target.value))}
      >
        {options.map((minutes) => (
          <option key={minutes} value={minutes}>
            {minutes ? `Every ${minutes} min` : 'Off'}
          </option>
        ))}
      </select>
    </label>
  )
}

export function MonitorEditor({
  initial,
  pending,
  error,
  close,
  save,
}: {
  initial: MonitorConfig
  pending: boolean
  error?: string
  close: () => void
  save: (monitor: MonitorConfig) => void
}) {
  const [draft, setDraft] = useState(initial)
  const patch = (change: Partial<MonitorConfig>) =>
    setDraft((prev) => ({ ...prev, ...change }))
  const phone = useMediaQuery('(max-width: 767px)')
  const form = useId()
  const projectList = useId()
  const { projects } = useProjectSettings()
  const web = draft.kind === 'web'
  const plainHttp = web && /^http:\/\//i.test(draft.target.trim())
  const certificate = draft.kind === 'tls' || (web && !plainHttp)
  const homeOnly = draft.private || plainHttp
  const changedTarget =
    initial.id &&
    (initial.kind !== draft.kind ||
      initial.target !== draft.target.trim() ||
      initial.private !== draft.private ||
      (!web && initial.port !== draft.port))

  return (
    <StatusSheet
      open
      title={initial.id ? 'Edit monitor' : 'Add monitor'}
      place={phone ? 'bottom' : 'side'}
      onOpenChange={(open) => {
        if (!open && !pending) close()
      }}
      foot={
        <div className={styles.foot}>
          {changedTarget && (
            <p role="status" className={styles.hint}>
              Changing the check type, address, port or network starts a new
              history. Add a separate monitor to keep the old history.
            </p>
          )}
          {error && (
            <p className={styles.error} role="alert">
              {error}
            </p>
          )}
          <button
            className="lantern-btn ghost"
            type="button"
            onClick={close}
            disabled={pending}
          >
            Cancel
          </button>
          <button
            className="lantern-btn primary"
            type="submit"
            form={form}
            disabled={pending}
          >
            {pending ? 'Saving…' : initial.id ? 'Save changes' : 'Save monitor'}
          </button>
        </div>
      }
    >
      <form
        id={form}
        onSubmit={(e) => {
          e.preventDefault()
          if (!pending)
            save({
              ...draft,
              target: draft.target.trim(),
              title: draft.title.trim(),
              project: draft.project.trim(),
              port: web ? null : draft.port,
              phoneMin: homeOnly ? 0 : draft.phoneMin,
              certDays: certificate ? draft.certDays : 0,
              contains: web ? draft.contains : '',
            })
        }}
      >
        <fieldset className={styles.editor} disabled={pending}>
          <div className={styles.pair}>
            <label className={styles.field}>
              Check
              <select
                value={draft.kind}
                onChange={(event) => {
                  const kind = event.target.value as MonitorConfig['kind']
                  patch({
                    kind,
                    port: kind === 'tls' ? (draft.port ?? 443) : draft.port,
                  })
                }}
              >
                <option value="web">Website</option>
                <option value="tcp">TCP port</option>
                <option value="tls">TLS certificate</option>
              </select>
            </label>
            <label className={styles.field}>
              Name (optional)
              <input
                maxLength={80}
                placeholder="Use the address"
                value={draft.title}
                onChange={(event) => patch({ title: event.target.value })}
              />
            </label>
          </div>
          <div className={web ? undefined : styles.address}>
            <label className={styles.field}>
              {web ? 'Website address' : 'Hostname or IP'}
              <input
                required
                type="text"
                maxLength={1024}
                autoCapitalize="none"
                spellCheck={false}
                inputMode="url"
                placeholder={web ? 'example.org/health' : 'example.org'}
                value={draft.target}
                onChange={(event) => patch({ target: event.target.value })}
              />
            </label>
            {!web && (
              <label className={styles.field}>
                Port
                <input
                  required
                  type="number"
                  min={1}
                  max={65535}
                  inputMode="numeric"
                  value={draft.port ?? ''}
                  onChange={(event) =>
                    patch({ port: Number(event.target.value) || null })
                  }
                />
              </label>
            )}
          </div>
          {web && (
            <p className={styles.hint}>
              HTTPS by default. Leave out passwords, query strings and
              fragments.
            </p>
          )}
          <Switch
            label="Private network"
            showLabel
            checked={draft.private}
            onChange={(value) => patch({ private: value })}
          />
          <div className={styles.pair}>
            <Interval
              label="At home"
              options={homeMinutes}
              value={draft.homeMin}
              onChange={(homeMin) => patch({ homeMin })}
            />
            <Interval
              label="Phone fallback"
              options={phoneMinutes}
              value={homeOnly ? 0 : draft.phoneMin}
              disabled={homeOnly}
              onChange={(phoneMin) => patch({ phoneMin })}
            />
          </div>
          <p className={styles.hint}>
            {homeOnly
              ? 'Only home systems check private addresses and plain HTTP.'
              : 'When home is unreachable, paired phones can take over. Battery saver checks less often.'}
          </p>
          <div className={styles.toggles}>
            <Switch
              label="Phone alerts"
              showLabel
              checked={draft.alerts}
              onChange={(alerts) => patch({ alerts })}
            />
            <Switch
              label="Notify on recovery"
              showLabel
              checked={draft.recovery}
              onChange={(recovery) => patch({ recovery })}
            />
          </div>
          <details className={styles.more}>
            <summary>Alert rules and project</summary>
            <div className={styles.options}>
              <div className={styles.pair}>
                <label className={styles.field}>
                  Consecutive failures
                  <input
                    type="number"
                    required
                    min={1}
                    max={10}
                    inputMode="numeric"
                    value={draft.failures || ''}
                    onChange={(event) =>
                      patch({ failures: Number(event.target.value) })
                    }
                  />
                </label>
                <label className={styles.field}>
                  Slow above (ms)
                  <input
                    type="number"
                    min={0}
                    max={60000}
                    inputMode="numeric"
                    placeholder="Off"
                    value={draft.slowMs || ''}
                    onChange={(event) =>
                      patch({ slowMs: Number(event.target.value) })
                    }
                  />
                </label>
              </div>
              {certificate && (
                <label className={styles.field}>
                  Days before certificate expires
                  <input
                    type="number"
                    min={0}
                    max={365}
                    inputMode="numeric"
                    placeholder="Off"
                    value={draft.certDays || ''}
                    onChange={(event) =>
                      patch({ certDays: Number(event.target.value) })
                    }
                  />
                </label>
              )}
              {web && (
                <label className={styles.field}>
                  Expected text
                  <input
                    maxLength={128}
                    value={draft.contains}
                    autoCapitalize="none"
                    placeholder="Optional"
                    onChange={(event) =>
                      patch({ contains: event.target.value })
                    }
                  />
                  <span className={styles.hint}>
                    Exact match in the first 64 KiB of page source, including
                    capitalization.
                  </span>
                </label>
              )}
              <label className={styles.field}>
                Project
                <input
                  maxLength={100}
                  value={draft.project}
                  list={projectList}
                  placeholder="Optional"
                  onChange={(event) => patch({ project: event.target.value })}
                />
                <datalist id={projectList}>
                  {projects.map(({ id, name }) => (
                    <option key={id} value={name} />
                  ))}
                </datalist>
              </label>
            </div>
          </details>
        </fieldset>
      </form>
    </StatusSheet>
  )
}
