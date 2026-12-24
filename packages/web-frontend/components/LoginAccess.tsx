'use client'

import { DEFAULT_LOGIN_ROLE } from '@aico/shared/tool-login'
import { useState } from 'react'
import { machineLabel } from '@/lib/machine-name'
import { Quiet } from './settings/kit'
import kit from './settings/kit.module.css'

/** The grants a login carries, as the server lists them. */
export interface Grants {
  machines: string[]
  roles: string[]
  deniedRoles?: string[]
}
// Keep the saved rules, never a snapshot of the roles that happened to load.
export interface Access {
  machines: string[]
  all: boolean
  named: string[]
  blocked: string[]
  sessions: string[]
}
/** One grant or revoke the server needs to turn the current access into the chosen one. */
export interface GrantOp {
  type: 'machine' | 'role'
  value: string
  granted: boolean
}
/** Another login the form can copy access from. */
export interface AccessSource extends Grants {
  name: string
  label: string
  /** A lab login's target; its session assignments copy with it. */
  target?: string
}
/** What the checklists are built from. */
export interface AccessChoices {
  sources: AccessSource[]
  /** Linked machines the page loaded. */
  hosts: string[]
  hostsStatus: 'loading' | 'error' | 'ready'
  /** Work roles the server registers. */
  registered: string[]
  restricted?: string[]
  registeredFailed: boolean
  /** This computer's name: where a new login is allowed until changed. */
  machine: string
  /** Sessions a lab target can be assigned to, and who has which target now. */
  sessions: { id: string; label: string }[]
  sessionsFailed: boolean
  assignments: Record<string, string[]>
}

const ALL = '*'
const unique = (items: string[]) => [...new Set(items)]
const NAME = /^[A-Za-z0-9_.-]{1,128}$/

export function accessOf(grants: Grants, sessions: string[] = []): Access {
  return {
    machines: grants.machines,
    all: grants.roles.includes(ALL),
    named: grants.roles.filter((r) => r !== ALL),
    blocked: grants.deniedRoles ?? [],
    sessions,
  }
}

const ticked = (value: Access, role: string) =>
  value.named.includes(role) || (value.all && !value.blocked.includes(role))

/** The sessions whose assignments include this lab target. */
export const sessionsOf = (choices: AccessChoices, target?: string) =>
  target
    ? choices.sessions
        .filter((s) => choices.assignments[s.id]?.includes(target))
        .map((s) => s.id)
    : []

/** One session's new target list, where its membership of `target` has to change. */
export interface AssignOp {
  session: string
  label: string
  targets: string[]
  granted: boolean
}
export function planSessions(
  choices: AccessChoices,
  target: string,
  wanted: string[],
): AssignOp[] {
  const ops: AssignOp[] = []
  for (const s of choices.sessions) {
    const targets = choices.assignments[s.id] ?? [],
      has = targets.includes(target),
      want = wanted.includes(s.id)
    if (has !== want)
      ops.push({
        session: s.id,
        label: s.label,
        granted: want,
        targets: want
          ? [...targets, target]
          : targets.filter((t) => t !== target),
      })
  }
  return ops
}

/** Runs the assignments through the owner-only assign endpoint; returns what failed and why. */
export async function applySessions(
  ops: AssignOp[],
  send: (path: string, body: unknown) => Promise<{ warning?: string }>,
): Promise<string[]> {
  const failed: string[] = []
  for (const op of ops)
    try {
      const response = await send('/api/logins/assign', {
        session: op.session,
        targets: op.targets,
      })
      if (response?.warning) failed.push(response.warning)
    } catch (error) {
      failed.push(
        `Could not ${op.granted ? 'give' : 'take away'} access for ${op.label} (session): ${(error as Error).message}`,
      )
    }
  return failed
}

/** The grants and revokes that turn `current` into `wanted`, following the server's own rules for "All roles". */
export function planAccess(current: Grants, wanted: Access): GrantOp[] {
  const ops: GrantOp[] = []
  const machines = new Set(current.machines)
  const roles = new Set(current.roles)
  const denied = new Set(current.deniedRoles ?? [])
  const role = (value: string, granted: boolean) => {
    ops.push({ type: 'role', value, granted })
    roles.delete(value)
    if (value !== ALL) denied.delete(value)
    if (granted) roles.add(value)
    else if (value !== ALL && roles.has(ALL)) denied.add(value)
  }
  const allowed = (value: string) =>
    !denied.has(value) && (roles.has(value) || roles.has(ALL))
  for (const value of current.machines)
    if (!wanted.machines.includes(value)) {
      ops.push({ type: 'machine', value, granted: false })
      machines.delete(value)
    }
  if (wanted.all !== roles.has(ALL)) role(ALL, wanted.all)
  const names = unique([
    ...current.roles,
    ...(current.deniedRoles ?? []),
    ...wanted.named,
    ...wanted.blocked,
  ]).filter((r) => r !== ALL)
  const named = new Set(wanted.named)
  for (const value of names) {
    const want = ticked(wanted, value)
    if (want && !allowed(value)) role(value, true)
    // A named role stays named next to "All roles": a lab login is opened by it, not by "*".
    else if (want && wanted.all && named.has(value) && !roles.has(value))
      role(value, true)
    else if (!want && allowed(value)) role(value, false)
  }
  // Exact copy: a role named here but not on the wanted login goes back to counting through "All roles".
  const drop = [...roles].filter(
    (r) => r !== ALL && wanted.all && ticked(wanted, r) && !named.has(r),
  )
  if (drop.length) {
    role(ALL, false)
    for (const value of drop) role(value, false)
    role(ALL, true)
  }
  // A newly selected machine must not receive the old, broader role grants.
  for (const value of wanted.machines)
    if (!machines.has(value))
      ops.push({ type: 'machine', value, granted: true })
  return ops
}

/** Every role the checklist can offer: the registered ones, then any already on a login. */
const knownRoles = (choices: AccessChoices) =>
  unique([
    DEFAULT_LOGIN_ROLE,
    ...choices.registered,
    ...choices.sources.flatMap((s) => [...s.roles, ...(s.deniedRoles ?? [])]),
  ]).filter((r) => r !== ALL)

/** A new login starts where the server puts it: this computer, every role. */
export const defaultAccess = (choices: AccessChoices): Access =>
  accessOf({
    machines: choices.machine ? [choices.machine] : [],
    roles: [ALL],
  })

const describe = (op: GrantOp) =>
  `${op.granted ? 'allow' : 'remove'} ${op.value === ALL ? 'all roles' : op.value}`

/** Runs the plan through the grants endpoint one item at a time; returns what failed and why. */
export async function applyAccess(
  path: string,
  ops: GrantOp[],
  send: (path: string, body: unknown) => Promise<{ warning?: string }>,
): Promise<string[]> {
  const failed: string[] = []
  let incomplete = false
  for (const op of ops)
    try {
      if (incomplete && op.granted) {
        failed.push(
          'Some grants were skipped because an earlier change failed.',
        )
        continue
      }
      const response = await send(`${path}/grants`, {
        type: op.type,
        value: op.value,
        granted: op.granted,
      })
      if (response?.warning) failed.push(response.warning)
    } catch (error) {
      incomplete = true
      failed.push(
        `Could not ${describe(op)} (${op.type}): ${(error as Error).message}`,
      )
    }
  return failed
}

const roleLabel = (role: string) =>
  role === DEFAULT_LOGIN_ROLE ? 'Default agents' : role

/** The store accepts the initial grants as part of creation. No temporary wildcard. */
export function grantsFor(access: Access): Grants {
  return {
    machines: access.machines,
    roles: access.all ? [ALL, ...access.named] : access.named,
    deniedRoles: access.all ? access.blocked : [],
  }
}

export function accessSummary(value: Access, assignedOnly: boolean) {
  if (!value.machines.length) return 'No agent access. No machines selected.'
  const where = value.machines.map(machineLabel).join(', ')
  const except = value.blocked
  const named = value.named.map(roleLabel)
  if (value.all) {
    const scope = assignedOnly
      ? [...named, 'Assigned sessions'].join(', ')
      : 'All roles'
    return (
      scope +
      (except.length ? ' except ' + except.map(roleLabel).join(', ') : '') +
      ' on ' +
      where
    )
  }
  if (!named.length) return 'No agent access. The login stays saved.'
  return named.join(', ') + ' on ' + where
}

/** A grant is a role across the selected machines. A site assignment is a separate rule. */
export function AccessChecklist({
  choices,
  value,
  onChange,
  exclude,
  disabled,
  lab,
  account,
  expires,
  localOnly,
  huntersOk,
}: {
  choices: AccessChoices
  value: Access
  onChange(next: Access): void
  lab?: boolean
  account?: boolean
  exclude?: string
  disabled?: boolean
  expires?: string | null
  localOnly?: boolean
  huntersOk?: boolean
}) {
  const [other, setOther] = useState('')
  const [extra, setExtra] = useState<string[]>([])
  const { sources, machine } = choices
  const machines = unique([
    ...(machine ? [machine] : []),
    ...(localOnly
      ? (sources.find((s) => s.name === exclude)?.machines ?? [])
      : [...choices.hosts, ...sources.flatMap((s) => s.machines)]),
    ...value.machines,
  ])
  const roles = unique([...knownRoles(choices), ...extra, ...value.named])
  const assignedOnly = !!lab && !account
  const copyFrom = (name: string) => {
    const source = sources.find((s) => s.name === name)
    if (!source) return
    const copied = accessOf(
      source,
      lab && source.target
        ? sessionsOf(choices, source.target)
        : value.sessions,
    )
    if (localOnly) copied.machines = value.machines
    onChange(copied)
  }
  const toggle = (list: string[], item: string, on: boolean) =>
    on ? unique([...list, item]) : list.filter((v) => v !== item)
  function toggleRole(role: string, on: boolean) {
    onChange({
      ...value,
      named: toggle(value.named, role, on),
      blocked: toggle(value.blocked, role, value.all && !on),
    })
  }
  function addOther() {
    const name = other.trim()
    if (!NAME.test(name)) return
    setExtra(unique([...extra, name]))
    toggleRole(name, true)
    setOther('')
  }
  function roleOption(r: string) {
    const named = value.named.includes(r)
    const restricted = !!choices.restricted?.includes(r)
    const closed = restricted && (!lab || (account && !huntersOk))
    const checked = assignedOnly ? named : ticked(value, r)
    return (
      <label className={kit.check} key={r}>
        <input
          type="checkbox"
          checked={checked}
          aria-label={roleLabel(r)}
          onChange={(e) => toggleRole(r, e.target.checked)}
        />
        {roleLabel(r)}
        {closed && <span className={kit.restricted}>Restricted</span>}
        {!assignedOnly && value.all && named && (
          <span
            className={kit.named}
            role="img"
            aria-label="Explicit role"
            title="Stays selected when you turn off All roles."
          />
        )}
      </label>
    )
  }
  const hasRoles = value.all || value.named.length > 0
  const scope = accessSummary(value, assignedOnly)
  return (
    <>
      <fieldset disabled={disabled}>
        <legend>Machines</legend>
        {!localOnly && choices.hostsStatus === 'loading' && (
          <Quiet role="status">Checking machines…</Quiet>
        )}
        {!localOnly && choices.hostsStatus === 'error' && (
          <Quiet role="alert">Machines could not load.</Quiet>
        )}
        {choices.hostsStatus === 'ready' && !machines.length && (
          <Quiet>No linked machines are available.</Quiet>
        )}
        <div className={kit.checks}>
          {machines.map((m) => (
            <label className={kit.check} key={m}>
              <input
                type="checkbox"
                checked={value.machines.includes(m)}
                onChange={(e) =>
                  onChange({
                    ...value,
                    machines: toggle(value.machines, m, e.target.checked),
                  })
                }
              />
              {machineLabel(m)}
            </label>
          ))}
        </div>
      </fieldset>
      <fieldset disabled={disabled}>
        <legend>{lab ? 'Roles and sessions' : 'Roles'}</legend>
        <div className={kit.checks}>
          {roleOption(DEFAULT_LOGIN_ROLE)}
          <label className={kit.check}>
            <input
              type="checkbox"
              checked={value.all}
              onChange={(e) =>
                onChange({
                  ...value,
                  all: e.target.checked,
                })
              }
            />
            {assignedOnly ? 'Allow assigned sessions' : 'All roles'}
          </label>
        </div>
        <Quiet>
          All sessions and jobs without a work role use the “agent” role.
        </Quiet>
        {value.all && !assignedOnly && (
          <Quiet>
            All current and future roles are included.{' '}
            {value.named.length
              ? 'Turning it off keeps ' +
                value.named.map(roleLabel).join(', ') +
                '.'
              : 'Turning it off clears the selection.'}
          </Quiet>
        )}
        {assignedOnly && (
          <Quiet>Named roles can use this login without an assignment.</Quiet>
        )}
        {choices.registeredFailed && (
          <Quiet role="alert">Roles could not load.</Quiet>
        )}
        <details className={kit.roleOptions}>
          <summary>Other roles</summary>
          {!!choices.restricted?.length && !assignedOnly && (
            <Quiet>
              {account
                ? huntersOk
                  ? 'Restricted roles also need a site assignment or an explicit grant.'
                  : 'Restricted roles need Allow assigned hunters turned on.'
                : 'Restricted roles cannot read saved keys or passwords.'}
            </Quiet>
          )}
          <div className={kit.checks}>
            {roles.filter((r) => r !== DEFAULT_LOGIN_ROLE).map(roleOption)}
          </div>
          <div className={kit.customRole}>
            <label>
              Custom role
              <input
                value={other}
                autoComplete="off"
                autoCapitalize="none"
                spellCheck={false}
                placeholder="Role name"
                onChange={(e) => setOther(e.target.value)}
                onKeyDown={(e) => {
                  if (e.key === 'Enter') {
                    e.preventDefault()
                    addOther()
                  }
                }}
              />
            </label>
            <button
              type="button"
              className="lantern-btn small"
              disabled={!NAME.test(other.trim())}
              onClick={addOther}
            >
              Add role
            </button>
          </div>
        </details>
        {lab && (
          <>
            {choices.sessionsFailed && (
              <Quiet role="alert">Sessions could not load.</Quiet>
            )}
            <details className={kit.roleOptions}>
              <summary>
                Sessions for this site ({value.sessions.length})
              </summary>
              <Quiet>
                Assignments apply to every login for this site. The machine and
                role must also be allowed. Removing an assignment leaves role
                access in place.
              </Quiet>
              <div className={kit.scroll}>
                {choices.sessions.map((s) => (
                  <label className={kit.check} key={s.id}>
                    <input
                      type="checkbox"
                      checked={value.sessions.includes(s.id)}
                      onChange={(e) =>
                        onChange({
                          ...value,
                          sessions: toggle(
                            value.sessions,
                            s.id,
                            e.target.checked,
                          ),
                        })
                      }
                    />
                    Session · {s.label}
                  </label>
                ))}
                {!choices.sessions.length && !choices.sessionsFailed && (
                  <Quiet>No sessions available.</Quiet>
                )}
              </div>
            </details>
          </>
        )}
      </fieldset>
      {sources.some((s) => s.name !== exclude) && (
        <details>
          <summary>Copy access from another login</summary>
          <label>
            Copy access from
            <select
              value=""
              disabled={disabled}
              onChange={(e) => copyFrom(e.target.value)}
            >
              <option value="">Choose a login</option>
              {sources
                .filter((s) => s.name !== exclude)
                .map((s) => (
                  <option key={s.name} value={s.name}>
                    {s.label}
                  </option>
                ))}
            </select>
          </label>
          <Quiet>
            Copies {localOnly ? 'roles' : 'machines and roles'}
            {lab ? ' and any site assignments' : ''} once. Check your choices
            before saving.
          </Quiet>
        </details>
      )}
      <div className={kit.grantSummary}>
        <p role="status">
          {scope}
          {hasRoles &&
            value.machines.length > 0 &&
            (expires
              ? (Date.parse(expires) <= Date.now()
                  ? ' · Login expired '
                  : ' · Login expires ') + new Date(expires).toLocaleString()
              : ' · until removed')}
        </p>
        {hasRoles && (
          <button
            type="button"
            className="lantern-btn small"
            disabled={disabled}
            onClick={() => onChange({ ...value, all: false, named: [] })}
          >
            Remove agent access
          </button>
        )}
      </div>
    </>
  )
}
