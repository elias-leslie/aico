// Reconcile on read. Never store a second service registry or accept a control target from a cached page.
import type { ProjectEnvironment } from '@aico/shared/project-environment'
import type { ShownRow, StatusStore } from '@aico/status'
import type { Place, Project, Registry } from '@aico/tasks'
import { objectBody, type Router } from './http'
import type { MachinesService } from './machines'
import {
  addressOf,
  type Declaration,
  type Identity,
  identityOf,
  type Kind,
  kindOf,
  type Scope,
  UNIT,
} from './service-identity'
import type { Inventory, Observation, Operation, ServiceUnits } from './service-units'
import { HttpError } from './tether'
import { canAccessHost, canAccessProject, type RequestUser } from './users'

type State =
  | 'running'
  | 'partial'
  | 'on-demand'
  | 'stopped'
  | 'machine-off'
  | 'setup-needed'
  | 'failed'
  | 'unknown'
  | 'stale'
  | 'starting'
  | 'stopping'
  | 'none'
type ComponentState =
  | 'running'
  | 'listening'
  | 'waiting'
  | 'idle'
  | 'stopped'
  | 'disabled'
  | 'machine-off'
  | 'failed'
  | 'unconfirmed'
  | 'unknown'
  | 'starting'
  | 'stopping'
interface Machine {
  id: string
  label: string
  kind: Place['kind']
  guestId?: number
  power: 'on' | 'off' | 'unknown'
  machineLink: string
  autostart?: boolean | null
}
interface ServiceComponent {
  id: string
  label: string
  kind: Kind
  unit?: string
  unitScope?: Scope
  machine?: string
  state: ComponentState
  stateDetail?: string
  autostart?: boolean | null
  controls: { start: boolean; stop: boolean; restart: boolean; autostart: boolean; reason?: string }
}
interface Target {
  machine?: Machine
  env?: ProjectEnvironment
  linked: boolean
}
type Snapshot = Awaited<ReturnType<ServiceUnits['read']>>
interface Context {
  here: string
  inventory: Inventory
  machines: Machine[]
  units: Snapshot
  reports: ShownRow[]
  user?: RequestUser
}
const link = (name: string) => `/machines?machine=${encodeURIComponent(name)}`
function machinesOf(inventory: Inventory): Machine[] {
  const hosts = inventory.hosts.map(
    ({ machine, label, state }): Machine => ({
      id: machine,
      label,
      kind: 'host',
      machineLink: link(machine),
      power: state === 'running' ? 'on' : state === 'stopped' ? 'off' : 'unknown',
    }),
  )
  const guests = inventory.items.map(
    ({ machine, vmid, kind, state, busy, autostart }): Machine => ({
      id: machine,
      label: machine,
      kind,
      guestId: vmid,
      autostart,
      machineLink: link(machine),
      power: busy
        ? 'unknown'
        : state === 'running'
          ? 'on'
          : state === 'stopped' || state === 'down'
            ? 'off'
            : 'unknown',
    }),
  )
  return [...hosts, ...guests]
}

function targets(ctx: Context, p: Project, identity: Identity): Target[] {
  const { machines, here } = ctx
  const local = machines.find((m) => m.id === here)
  const locate = (place: Place) => {
    const found = machines.find((m) =>
      place.kind === 'host'
        ? m.id === (place.machine ?? here) && m.kind === 'host'
        : m.kind === place.kind && m.guestId === place.id,
    )
    if (found) return { ...found, label: place.label }
    const id = place.machine ?? place.key ?? place.label
    return {
      id,
      label: place.label,
      kind: place.kind,
      guestId: place.id,
      power: 'unknown' as const,
      machineLink: link(id),
    }
  }
  const { guestId, guestKind, declarations } = identity
  const deployment =
    guestId === undefined
      ? undefined
      : locate({
          id: guestId,
          kind: guestKind,
          label: `${guestKind.toUpperCase()} ${guestId}`,
          intent: 'on-demand',
          power: false,
        })
  const named = machines.find((m) => m.id === p.id)
  const socketHere =
    declarations.length > 0 &&
    declarations.every(
      (d) =>
        d.kind === 'socket' &&
        ctx.units.rows.some((u) => u.machine === here && u.unit === d.unit && u.scope === d.scope),
    )
  const defaults = () => {
    if (deployment) return [deployment]
    if (socketHere && !p.runtime.some((place) => place.kind === 'host')) return [local]
    if (p.runtime.length) return p.runtime.map(locate)
    if (declarations.length) return [local]
    const report = ctx.reports.find((r) => r.project === p.id)
    return [named ?? machines.find((m) => m.id === report?.machine)]
  }
  if (!p.environments?.length) return defaults().map((machine) => ({ machine, linked: true }))
  return p.environments.map((env) => {
    const place = env.machineKey && p.runtime.find((r) => r.key === env.machineKey)
    if (place)
      return { env, machine: locate(place), linked: !deployment || deployment.guestId === place.id }
    // An address alone never binds a test or preview to production controls.
    const inherit =
      !env.machineKey && (env.tier === 'prod' || (!env.tier && p.environments?.length === 1))
    return { env, machine: inherit ? defaults()[0] : undefined, linked: inherit }
  })
}

const disabled = (reason: string) => ({
  start: false,
  stop: false,
  restart: false,
  autostart: false,
  reason,
})
function stateOf(row: Observation): ComponentState {
  switch (row.state) {
    case 'failed':
      return 'failed'
    case 'activating':
      return 'starting'
    case 'deactivating':
      return 'stopping'
    case 'active':
      return row.sub === 'listening' ? 'listening' : row.sub === 'waiting' ? 'waiting' : 'running'
    case 'inactive':
      return row.fileState === 'disabled' ? 'disabled' : 'stopped'
    default:
      return 'unknown'
  }
}
function controls(
  row: Observation | undefined,
  state: ComponentState,
  reason?: string,
): ServiceComponent['controls'] {
  if (reason) return disabled(reason)
  if (!row?.adapter) return disabled('No service control is available on this machine.')
  if (['unknown', 'starting', 'stopping', 'machine-off', 'unconfirmed'].includes(state))
    return disabled('Wait for a confirmed service state.')
  const active = ['running', 'listening', 'waiting'].includes(state)
  return {
    start: !active,
    stop: active,
    restart: active,
    autostart: row.fileState === 'enabled' || row.fileState === 'disabled',
  }
}

function componentsOf(ctx: Context, p: Project, identity: Identity, target: Target) {
  const { machine, linked } = target
  const { here, units, user } = ctx
  const owner = !user?.multiUser || user.role === 'owner'
  const components: ServiceComponent[] = []
  const primary: ServiceComponent[] = []
  const add = (
    source: Machine,
    unit: string,
    scope: Scope,
    kind: Kind,
    row?: Observation,
    def?: Declaration,
  ) => {
    if (!canAccessHost(user, source.id)) return
    const id = `${source.id}:${scope}:${unit}`
    if (components.some((c) => c.id === id)) return
    const stale = units.stale.has(source.id)
    let state: ComponentState =
      source.power === 'off'
        ? 'machine-off'
        : source.power !== 'on' || stale
          ? 'unknown'
          : row
            ? stateOf(row)
            : 'unconfirmed'
    const forward = source.id !== machine?.id && kind === 'socket'
    const paired =
      unit.endsWith('.service') &&
      units.rows.some(
        (r) =>
          r.machine === source.id &&
          r.scope === scope &&
          r.unit === unit.replace(/\.service$/, '.socket') &&
          stateOf(r) === 'listening',
      )
    if ((paired || kind === 'tunnel') && (state === 'stopped' || state === 'disabled'))
      state = 'idle'
    function refusal() {
      if (!owner) return 'Only the owner can change services.'
      if (source.power !== 'on') return 'The machine is off or its power is unknown.'
      if (forward) return 'This socket only forwards requests.'
      if (!def) return 'No managed unit mapping for this component.'
      if (identity.invalid || identity.external || identity.retired || p.retired_at != null)
        return 'This service is not managed here.'
      if (stale) return 'The last reading is stale.'
      if (!row) return 'Installation is unconfirmed.'
    }
    const component: ServiceComponent = {
      id,
      unit,
      unitScope: scope,
      kind,
      machine: source.id,
      label: row?.label ?? unit.replace(/\.(service|timer|socket)$/, ''),
      state,
      autostart: row?.fileState === 'enabled' ? true : row?.fileState === 'disabled' ? false : null,
      stateDetail:
        state === 'unconfirmed'
          ? 'Declared · installation unconfirmed'
          : forward && state === 'listening'
            ? `Listening on ${source.label}`
            : row?.sub,
      controls: controls(row, state, refusal()),
    }
    components.push(component)
    if (
      (def && !def.optional) ||
      (state === 'failed' && (paired || def?.optional || kind === 'tunnel'))
    )
      primary.push(component)
    else if (
      !def &&
      !identity.declarations.length &&
      source.id === machine?.id &&
      kind !== 'tunnel' &&
      kind !== 'schedule'
    )
      primary.push(component)
  }
  if (machine && linked) {
    const hereRows =
      machine.power === 'on' ? units.rows.filter((r) => r.machine === machine.id) : []
    for (const d of identity.declarations) {
      add(
        machine,
        d.unit,
        d.scope,
        d.kind,
        hereRows.find((r) => r.unit === d.unit && r.scope === d.scope),
        d,
      )
    }
    // Supporting evidence can never authorize a write or make an off deployment look healthy.
    const prefixes = [
      p.id,
      ...identity.declarations.map((d) =>
        d.unit.split('.')[0].replace(/-(backend|frontend|web|api|worker|jobs)$/, ''),
      ),
    ]
    for (const row of units.rows) {
      const source = ctx.machines.find((m) => m.id === row.machine)
      if (source?.power !== 'on') continue
      const same = source.id === machine.id
      const kind = kindOf(row.unit)
      const matches = prefixes.some(
        (prefix) =>
          row.unit.startsWith(`${prefix}-`) ||
          row.unit === `cloudflared-${prefix}.service` ||
          row.unit === `${prefix}.service`,
      )
      if (!matches || (!owner && !same)) continue
      if (
        !same &&
        !(source.id === here && kind === 'socket') &&
        !(source.kind === 'host' && kind === 'schedule')
      )
        continue
      add(source, row.unit, row.scope, kind, row)
    }
  }
  return { components, primary }
}

function aggregate(
  machine: Machine | undefined,
  primary: ServiceComponent[],
  reports: ShownRow[],
  stale: boolean,
  setup: boolean,
): State {
  if (machine?.power === 'off' || (reports.some((r) => r.machine_off) && machine?.power !== 'on'))
    return 'machine-off'
  if (machine?.power === 'unknown') return stale ? 'stale' : 'unknown'
  const states = primary.map((c) => c.state)
  const live = states.some((s) => s === 'running' || s === 'listening' || s === 'waiting')
  const failed = states.includes('failed') || reports.some((r) => r.shown === 'failed')
  const stopped = states.some((s) => s === 'stopped' || s === 'disabled')
  if (failed) return live ? 'partial' : 'failed'
  if (stale) return 'stale'
  if (states.includes('starting')) return 'starting'
  if (states.includes('stopping')) return 'stopping'
  if (reports.some((r) => r.shown === 'late')) return 'stale'
  const warning = reports.some((r) => r.shown === 'warn')
  if (live && (stopped || warning)) return 'partial'
  if (states.includes('unknown') || states.includes('unconfirmed'))
    return live ? 'partial' : 'unknown'
  if (states.includes('listening') && !states.includes('running')) return 'on-demand'
  if (live) return 'running'
  if (stopped) return 'stopped'
  if (reports.some((r) => r.shown === 'ok')) return warning ? 'partial' : 'running'
  if (reports.length && reports.every((r) => r.shown === 'off')) return 'stopped'
  if (reports.length) return 'unknown'
  return setup ? 'setup-needed' : 'none'
}

function entry(ctx: Context, p: Project, identity: Identity, target: Target, multi: boolean) {
  const { env } = target
  const address = addressOf(p, env, identity)
  if (!target.machine && address?.localOnly)
    target.machine = ctx.machines.find((m) => m.id === ctx.here)
  const visible = !target.machine || canAccessHost(ctx.user, target.machine.id)
  const machine = visible ? target.machine : undefined
  const { components, primary } = componentsOf(ctx, p, identity, target)
  if (visible && address?.localOnly && !components.length && !identity.declarations.length) {
    components.push({
      id: `${p.id}:${env?.id ?? 'default'}:local`,
      label: 'Local build',
      kind: 'local',
      machine: machine?.id,
      state: machine?.power === 'off' ? 'machine-off' : 'unknown',
      controls: disabled('No managed unit is configured.'),
    })
  }
  const reports = ctx.reports.filter((r) => r.project === p.id && machine?.id === r.machine)
  const stale =
    !!machine &&
    (ctx.units.stale.has(machine.id) || (!!ctx.inventory.failure && machine.kind !== 'host'))
  const state = visible
    ? aggregate(
        machine,
        primary,
        reports,
        stale,
        !!env || !!address || identity.declarations.length > 0,
      )
    : 'unknown'
  const issue = reports.find(
    (r) => r.shown === 'failed' || r.shown === 'late' || r.shown === 'warn',
  )
  const forward = components.some((c) => c.machine !== machine?.id && c.state === 'listening')
  const idle = components.find((c) => c.kind === 'tunnel' && c.state === 'idle')
  const summary =
    state === 'on-demand'
      ? 'Socket listening'
      : primary.map((c) => c.label).join(', ') ||
        reports.map((r) => r.what).join(', ') ||
        (address?.localOnly
          ? 'Local build only'
          : identity.external
            ? 'Externally managed'
            : 'No managed service')
  function note() {
    if (state === 'machine-off')
      return forward
        ? 'A forwarding socket is listening, but the machine is off.'
        : 'The machine is off. Service health is unknown.'
    if (state === 'stale') return 'The last reading is out of date.'
    if (issue) return `${issue.what} reported ${issue.shown}. See Status for details.`
    if (state === 'partial')
      return 'Some components are unavailable. Check their individual states.'
    if (state === 'on-demand') return 'The service starts when a request arrives.'
    if (idle) return `The tunnel on ${idle.machine} is idle.`
    if (identity.external) return 'This app is managed elsewhere.'
    if (!identity.declarations.length && primary.length)
      return 'Observed on this machine. No managed unit is mapped.'
    if (state === 'setup-needed') return 'No managed service is configured.'
    if (state === 'unknown') return 'Service health is unconfirmed.'
    return address ? '' : 'No address is configured.'
  }
  const key = encodeURIComponent(p.id)
  const project = `/projects?id=${key}`
  return {
    id: `${p.id}:${env?.id ?? (multi ? machine?.id : 'default')}`,
    projectId: p.id,
    projectName: p.name,
    environmentId: env?.id,
    environmentName: env?.name,
    tier: env?.tier === 'prod' ? 'live' : (env?.tier ?? 'unspecified'),
    address,
    machine,
    state,
    summary,
    note: note(),
    components,
    ports: identity.ports,
    healthEndpoint: identity.healthEndpoint || undefined,
    canControl: components.some((c) => c.controls.start || c.controls.stop || c.controls.autostart),
    links: {
      status: `/status?project=${key}`,
      machine: machine?.machineLink,
      routines: `/routines?project=${key}`,
      backups: `/backups?project=${key}`,
      project,
      environments: `${project}#environments`,
    },
  }
}

function operation(endpoint: string, body: Record<string, unknown>): Operation {
  const { action, enabled } = body
  if (endpoint === 'action' && (action === 'start' || action === 'stop' || action === 'restart'))
    return action
  if (endpoint === 'autostart' && typeof enabled === 'boolean')
    return enabled ? 'enable' : 'disable'
  throw new HttpError(422, 'Choose a supported service action or autostart setting.')
}

function confirmed(component: ServiceComponent, operation: Operation) {
  switch (operation) {
    case 'enable':
      return component.autostart === true
    case 'disable':
      return component.autostart === false
    case 'stop':
      return ['stopped', 'disabled', 'idle'].includes(component.state)
    default:
      return ['running', 'listening', 'waiting'].includes(component.state)
  }
}

export type ServiceDirectoryEntry = ReturnType<typeof entry>

interface Sources {
  here: string
  registry: Pick<Registry, 'list'>
  status: Pick<StatusStore, 'read'>
  machines: Pick<MachinesService, 'guests' | 'guestsNow'>
  units: ServiceUnits
}

export function registerServiceRoutes(router: Router, sources: Sources) {
  async function directory(user?: RequestUser, id?: string, fresh = false, all = false) {
    if (id && !canAccessProject(user, id))
      throw new HttpError(403, 'Access to this project is not granted.')
    const inventory = fresh ? await sources.machines.guestsNow(true) : sources.machines.guests()
    const units = await sources.units.read(inventory, fresh)
    // Resolve bindings after the asynchronous reads, immediately before checking the requested unit.
    const selected = sources.registry
      .list({ all })
      .filter(
        (p) =>
          (!id || p.id === id) && canAccessProject(user, p.id) && (all || p.retired_at == null),
      )
      .map((p) => ({ p, identity: identityOf(p) }))
      .filter(({ identity }) => all || !identity.retired)
    if (id && !selected.length) throw new HttpError(404, 'Project not found.')
    const ctx: Context = {
      here: sources.here,
      user,
      inventory,
      units,
      machines: machinesOf(inventory),
      reports: sources.status.read({ kind: ['service'] }).rows,
    }
    const projects = selected.flatMap(({ p, identity }) => {
      const rows = targets(ctx, p, identity)
      return rows
        .filter(
          (t) => !t.machine || canAccessHost(user, t.machine.id) || !!t.env || rows.length === 1,
        )
        .map((target) => entry(ctx, p, identity, target, rows.length > 1))
    })
    const counts: Partial<Record<State, number>> = {}
    for (const row of projects) counts[row.state] = (counts[row.state] ?? 0) + 1
    const result = {
      updatedAt: new Date(units.at).toISOString(),
      stale: projects.some((r) => r.state === 'stale'),
      projects,
      summary: { total: projects.length, counts },
      canControl: projects.some((p) => p.canControl),
    }
    return { result, units }
  }
  for (const path of ['/api/services', '/api/projects/:id/services']) {
    router.on(
      'GET',
      path,
      async (ctx) =>
        (
          await directory(
            ctx.user,
            ctx.params.id ?? ctx.query.get('project') ?? undefined,
            ctx.query.get('fresh') === '1',
            ctx.query.get('all') === '1',
          )
        ).result,
      { collaborator: true },
    )
  }
  for (const endpoint of ['action', 'autostart']) {
    router.on(
      'POST',
      `/api/services/:projectId/${endpoint}`,
      async (ctx) => {
        const body = objectBody(await ctx.body())
        const { machine, unit, unitScope } = body
        const op = operation(endpoint, body)
        if (
          typeof machine !== 'string' ||
          !machine ||
          typeof unit !== 'string' ||
          !UNIT.test(unit) ||
          (unitScope !== 'user' && unitScope !== 'system')
        )
          throw new HttpError(422, 'Choose a machine, unit and scope.')
        const project = ctx.params.projectId
        const { result, units } = await directory(ctx.user, project, true)
        const target = result.projects
          .flatMap((r) => r.components)
          .find((c) => c.machine === machine && c.unit === unit && c.unitScope === unitScope)
        if (!target)
          throw new HttpError(404, 'This unit is not mapped to this project and machine.')
        const allowed = op === 'disable' || op === 'enable' ? 'autostart' : op
        const row = units.rows.find(
          (r) => r.machine === machine && r.unit === unit && r.scope === unitScope,
        )
        if (!row || !target.controls[allowed])
          throw new HttpError(
            409,
            target.controls.reason ?? 'This operation is unavailable in the current state.',
          )
        try {
          await sources.units.change(row, op)
        } catch {
          throw new HttpError(502, 'Could not confirm the change. Check the service state.')
        }
        const refreshed = await directory(ctx.user, project, true)
        const observed = refreshed.result.projects
          .flatMap((r) => r.components)
          .find((c) => c.id === target.id)
        if (!observed || !confirmed(observed, op))
          return {
            ...refreshed.result,
            message: `Sent the request for ${target.label} on ${machine}. The new state is unconfirmed.`,
          }
        const verb = {
          restart: 'Restarted',
          stop: 'Stopped',
          start: 'Started',
          enable: 'Enabled autostart for',
          disable: 'Disabled autostart for',
        }[op]
        const impact =
          allowed === 'autostart'
            ? 'No start or stop requested.'
            : `Current live release kept. ${machine} stayed on.`
        return { ...refreshed.result, message: `${verb} ${target.label} on ${machine}. ${impact}` }
      },
      { ownerOnly: true },
    )
  }
}
