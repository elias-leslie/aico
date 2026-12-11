'use client'

import {
  environmentAddress,
  isLocalAddress,
  type ProjectEnvironment,
  PURPOSES,
} from '@aico/shared/project-environment'
import { useState } from 'react'
import { type PlaceIntent, placeName, type RegistryPlace } from '@/lib/projects'
import styles from './ProjectsPage.module.css'

const availability: Record<PlaceIntent, string> = {
  always: 'Always on',
  'on-demand': 'On demand',
  off: 'Normally off',
}

type Machine = RegistryPlace & { key: string }

function MachineFields({
  place,
  change,
}: {
  place: Machine
  change: (patch: Partial<Machine>) => void
}) {
  return (
    <div className={styles.billingGrid}>
      <label className={styles.subField}>
        <span>Machine name</span>
        <input
          required
          className={styles.input}
          value={place.label}
          maxLength={80}
          pattern=".*\S.*"
          onChange={(event) => change({ label: event.target.value })}
        />
      </label>
      <label className={styles.subField}>
        <span>Name in Status (optional)</span>
        <input
          className={styles.input}
          value={place.machine ?? ''}
          pattern="[A-Za-z0-9][A-Za-z0-9._\-]*"
          onChange={(event) =>
            change({ machine: event.target.value || undefined })
          }
        />
      </label>
      <label className={styles.subField}>
        <span>Expected availability</span>
        <select
          className={styles.input}
          value={place.intent}
          onChange={(event) =>
            change({ intent: event.target.value as PlaceIntent })
          }
        >
          {Object.entries(availability).map(([id, label]) => (
            <option key={id} value={id}>
              {label}
            </option>
          ))}
        </select>
      </label>
      {place.kind !== 'host' && (
        <label className={styles.checkRow}>
          <input
            type="checkbox"
            checked={place.power}
            onChange={(event) => change({ power: event.target.checked })}
          />
          Allow power controls
        </label>
      )}
      <p className={styles.availabilityHint}>
        This changes when Status expects the machine to be on. Power is
        controlled separately.
      </p>
    </div>
  )
}

function EnvironmentFields({
  env,
  machines,
  change,
}: {
  env: ProjectEnvironment
  machines: Machine[]
  change: (patch: Partial<ProjectEnvironment>) => void
}) {
  const address = env.url && environmentAddress(env.url)
  return (
    <>
      <div className={styles.billingGrid}>
        <label className={styles.subField}>
          <span>Environment name</span>
          <input
            className={styles.input}
            required
            pattern=".*\S.*"
            value={env.name}
            onChange={(event) => change({ name: event.target.value })}
          />
        </label>
        <label className={styles.subField}>
          <span>Purpose (optional)</span>
          <select
            className={styles.input}
            value={env.tier ?? ''}
            onChange={(event) =>
              change({
                tier: (event.target.value ||
                  undefined) as ProjectEnvironment['tier'],
              })
            }
          >
            <option value="">None</option>
            {Object.entries(PURPOSES).map(([id, label]) => (
              <option key={id} value={id}>
                {label}
              </option>
            ))}
          </select>
        </label>
        <label className={styles.subField}>
          <span>Web address</span>
          <input
            className={styles.input}
            type="url"
            placeholder="https://example.org"
            value={env.url ?? ''}
            onChange={(event) =>
              change({ url: event.target.value.trim() || undefined })
            }
          />
        </label>
        <label className={styles.subField}>
          <span>Link a machine</span>
          <select
            className={styles.input}
            value={env.machineKey ?? ''}
            onChange={(event) =>
              change({ machineKey: event.target.value || undefined })
            }
          >
            <option value="">None</option>
            {machines.map((machine) => (
              <option key={machine.key} value={machine.key}>
                {placeName(machine)}
              </option>
            ))}
          </select>
        </label>
      </div>
      {address && isLocalAddress(address) && (
        <p className={styles.fieldHint}>
          Local only · opens on the reader’s device.
        </p>
      )}
    </>
  )
}

export function environmentError(env: ProjectEnvironment) {
  if (!env.name.trim()) return 'Enter an environment name.'
  if (!env.url && !env.machineKey)
    return 'Enter a web address or link a machine.'
  if (env.url && !environmentAddress(env.url))
    return 'Enter an HTTP or HTTPS address without a username or password.'
  return null
}

export function ProjectDestinations({
  machines,
  environments,
  setMachines,
  setEnvironments,
  pending,
  setPending,
}: {
  machines: Machine[]
  environments: ProjectEnvironment[]
  setMachines: (next: Machine[]) => void
  setEnvironments: (next: ProjectEnvironment[]) => void
  pending: { machines: boolean; environments: boolean }
  setPending: (next: typeof pending) => void
}) {
  const [draft, setDraft] = useState<ProjectEnvironment>({ id: '', name: '' })
  const [machine, setMachine] = useState<Machine>({
    key: '',
    kind: 'host',
    label: '',
    power: false,
    intent: 'always',
  })
  const [machineError, setMachineError] = useState<string | null>(null)
  const [envError, setEnvError] = useState<string | null>(null)
  const [removing, setRemoving] = useState<string | null>(null)
  const addEnvironment = () => {
    const problem = environmentError(draft)
    if (problem) return setEnvError(problem)
    setEnvironments([...environments, { ...draft, id: crypto.randomUUID() }])
    setPending({ ...pending, environments: false })
  }
  const addMachine = () => {
    if (!machine.label.trim()) return setMachineError('Enter a machine name.')
    if (
      machine.kind !== 'host' &&
      (!machine.id || !Number.isInteger(machine.id) || machine.id < 100)
    )
      return setMachineError('Enter a Proxmox ID of 100 or higher.')
    if (
      machine.machine &&
      !/^[A-Za-z0-9][A-Za-z0-9._-]*$/.test(machine.machine)
    )
      return setMachineError('Use a host name for the name in Status.')
    setMachines([...machines, { ...machine, key: crypto.randomUUID() }])
    setPending({ ...pending, machines: false })
  }
  const unlink = (key: string) => {
    setMachines(machines.filter((p) => p.key !== key))
    setEnvironments(
      environments.map((env) =>
        env.machineKey === key ? { ...env, machineKey: undefined } : env,
      ),
    )
    if (draft.machineKey === key) setDraft({ ...draft, machineKey: undefined })
    setRemoving(null)
  }
  const buttons = (
    section: keyof typeof pending,
    error: string | null,
    add: () => void,
  ) => (
    <>
      {error && (
        <p role="alert" className={styles.errorInline}>
          {error}
        </p>
      )}
      <div className={styles.fieldRow}>
        <button
          type="button"
          className="lantern-btn ghost small"
          onClick={() => setPending({ ...pending, [section]: false })}
        >
          Cancel
        </button>
        <button type="button" className="lantern-btn small" onClick={add}>
          Add
        </button>
      </div>
    </>
  )

  return (
    <>
      <details className={styles.disclosure} data-section="environments">
        <summary>
          Environments{' '}
          <span>
            {environments.map((e) => e.name).join(', ') || 'None added'}
          </span>
        </summary>
        <p className={styles.fieldHint}>
          Everyone who can view this project on this hub can see these
          addresses. Add a web address, a machine or both. This doesn’t deploy
          anything.
        </p>
        {environments.map((env) => (
          <div key={env.id} className={styles.addPlaceBox}>
            <EnvironmentFields
              env={env}
              machines={machines}
              change={(patch) =>
                setEnvironments(
                  environments.map((e) =>
                    e.id === env.id ? { ...e, ...patch } : e,
                  ),
                )
              }
            />
            <button
              type="button"
              className="lantern-btn small ghost"
              onClick={() =>
                setEnvironments(environments.filter((e) => e.id !== env.id))
              }
            >
              Remove {env.name}
            </button>
          </div>
        ))}
        {pending.environments ? (
          <div className={styles.addPlaceBox}>
            <EnvironmentFields
              env={draft}
              machines={machines}
              change={(patch) => setDraft({ ...draft, ...patch })}
            />
            {buttons('environments', envError, addEnvironment)}
          </div>
        ) : (
          <button
            type="button"
            className="lantern-btn small"
            onClick={() => {
              setEnvError(null)
              setDraft({ id: '', name: '' })
              setPending({ ...pending, environments: true })
            }}
          >
            Add environment
          </button>
        )}
      </details>

      <details className={styles.disclosure} data-section="machines">
        <summary>
          Project machines{' '}
          <span>
            Machine details ·{' '}
            {machines.map((p) => placeName(p)).join(', ') || 'None linked'}
          </span>
        </summary>
        {!machines.length && (
          <p className={styles.fieldHint}>
            No machines linked. You can still work on this project.
          </p>
        )}
        {machines.map((place) => {
          const affected = environments.filter(
            (env) => env.machineKey === place.key,
          )
          const dependent = affected.filter((env) => !env.url)
          return (
            <div className={styles.addPlaceBox} key={place.key}>
              <div className={styles.fieldRow}>
                <strong>{placeName(place)}</strong>
                <button
                  type="button"
                  className="lantern-btn small ghost"
                  onClick={() => setRemoving(place.key)}
                >
                  Unlink machine
                </button>
              </div>
              <MachineFields
                place={place}
                change={(patch) =>
                  setMachines(
                    machines.map((p) =>
                      p.key === place.key ? { ...p, ...patch } : p,
                    ),
                  )
                }
              />
              {removing === place.key && (
                <div role="alert">
                  <p>Unlink {placeName(place)}? This won’t shut it down.</p>
                  {affected.length > 0 && (
                    <p>
                      Linked environments ·{' '}
                      {affected.map((e) => e.name).join(', ')}
                    </p>
                  )}
                  {dependent.length > 0 && (
                    <p>
                      Reassign {dependent.map((e) => e.name).join(', ')}, add a
                      web address or remove the environment first.
                    </p>
                  )}
                  <div className={styles.fieldRow}>
                    <button
                      type="button"
                      className="lantern-btn ghost small"
                      onClick={() => setRemoving(null)}
                    >
                      Cancel
                    </button>
                    {!dependent.length && (
                      <button
                        type="button"
                        className={styles.dangerBtn}
                        onClick={() => unlink(place.key)}
                      >
                        Confirm unlink
                      </button>
                    )}
                  </div>
                </div>
              )}
            </div>
          )
        })}
        {pending.machines ? (
          <div className={styles.addPlaceBox}>
            <label className={styles.subField}>
              <span>Machine type</span>
              <select
                className={styles.input}
                value={machine.kind}
                onChange={(event) => {
                  const kind = event.target.value as Machine['kind']
                  setMachine({
                    ...machine,
                    kind,
                    id: undefined,
                    power: kind !== 'host',
                  })
                }}
              >
                <option value="host">Computer (host)</option>
                <option value="vm">Virtual machine (VM)</option>
                <option value="ct">Container (CT)</option>
              </select>
            </label>
            {machine.kind !== 'host' && (
              <label className={styles.subField}>
                <span>Proxmox ID</span>
                <input
                  type="number"
                  className={styles.input}
                  placeholder="For example, 150"
                  min={100}
                  value={machine.id ?? ''}
                  onChange={(event) =>
                    setMachine({
                      ...machine,
                      id: event.target.valueAsNumber || undefined,
                    })
                  }
                />
              </label>
            )}
            <MachineFields
              place={machine}
              change={(patch) => setMachine({ ...machine, ...patch })}
            />
            {buttons('machines', machineError, addMachine)}
          </div>
        ) : (
          <button
            type="button"
            className="lantern-btn small"
            onClick={() => {
              setMachineError(null)
              setMachine({
                key: '',
                kind: 'host',
                label: '',
                power: false,
                intent: 'always',
              })
              setPending({ ...pending, machines: true })
            }}
          >
            Link machine
          </button>
        )}
      </details>
    </>
  )
}
