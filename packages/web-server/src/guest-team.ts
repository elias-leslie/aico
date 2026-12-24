// Team requests return to the dispatching hub over the authenticated Fleet
// connection. No guest supplies a URL, an account, or a hub credential.
import { join } from 'node:path'
import type { PersonalPreviewRequest, ProductionRequest, ReviewRequest } from '@aico/checks/review'
import { peerRequest } from '@aico/fleet/peer-http'
import { type FleetSettings, readSettings } from '@aico/fleet/settings'
import {
  collabGuest,
  effectivePeerRole,
  type Pin,
  readPins,
  TEAM_AGENT_ROUTE,
} from '@aico/fleet/trust'
import type { WebConfig } from './config'
import { HttpError } from './tether'

export type GuestCall =
  | ReviewRequest
  | PersonalPreviewRequest
  | ProductionRequest
  | {
      op:
        | 'read'
        | 'threads'
        | 'requests'
        | 'work-list'
        | 'work-check'
        | 'work-delivery'
        | 'plan-list'
      project: string
      query?: string
    }
  | {
      op:
        | 'agent-read'
        | 'agent-reply'
        | 'agent-plan'
        | 'agent-post'
        | 'agent-thread'
        | 'agent-work'
        | 'coordinate'
        | 'login-action'
      project: string
      body: Record<string, unknown>
      generation: string
    }
export interface GuestTeamClient {
  hosted: boolean
  send(call: GuestCall): Promise<unknown>
}

export function teamHub(settings: FleetSettings, pins: Pin[], now: number) {
  const guest = collabGuest.test(settings.machine)
  if (guest && settings.mode !== 'worker') {
    const managers = settings.peers.filter((p) => {
      const grant = pins.find((pin) => pin.name === p.name && pin.role === 'collaborator')?.manage
      return (
        p.dial !== undefined &&
        p.wan &&
        p.peerHub &&
        !p.personal &&
        p.databases?.length === 0 &&
        p.tools?.length === 0 &&
        !p.syncUsers?.length &&
        grant?.guest === settings.machine &&
        (grant.expiresAt === null || grant.expiresAt > now)
      )
    })
    const manager = managers.length === 1 ? managers[0].name : undefined
    return settings.teamHub === undefined || settings.teamHub === manager ? manager : undefined
  }
  // Worker configuration lists the primary before its standby. Never
  // redeliver a write to a second machine after an ambiguous response.
  return settings.peers.find(
    (p) =>
      effectivePeerRole(
        pins.find((pin) => pin.name === p.name),
        settings,
      ) === 'full',
  )?.name
}

export function createGuestTeamClient(
  config: WebConfig,
  standby: boolean,
): GuestTeamClient | undefined {
  let initial: FleetSettings | null
  try {
    initial = readSettings(process.env, config.tetherSocket)
  } catch {
    return
  }
  if (!initial || (!standby && initial.mode !== 'worker' && !collabGuest.test(initial.machine)))
    return
  const machine = initial.machine
  // An inbound VM can also use its manager for Team. Independent signers
  // stay local unless explicitly configured to use their hub. Keep
  // forwarding to its hub even during an outage, never use local owner state.
  const hosted =
    collabGuest.test(machine) &&
    (initial.mode === 'worker' ||
      initial.teamHub !== undefined ||
      initial.peers.some(
        (p) => p.dial === true && p.peerHub && p.wan && !p.personal && p.databases?.length === 0,
      ))
  return {
    hosted,
    async send(call) {
      try {
        const settings = readSettings(process.env, config.tetherSocket)
        if (
          !settings ||
          settings.machine !== machine ||
          settings.mode !== initial.mode ||
          settings.teamHub !== initial.teamHub
        )
          throw new Error()
        const hub = teamHub(settings, readPins(settings.allowlist), Date.now())
        if (!hub) throw new Error()
        const response = await peerRequest(
          join(settings.peerRoot, hub, 'sync.sock'),
          'POST',
          TEAM_AGENT_ROUTE,
          call,
          // Checking a combined commit can outlast a sync metadata request.
          // Fleet owns connection liveness. Disconnects still close the pipe.
          (call.op === 'review-preview' && ['prepare', 'check', 'preview'].includes(call.action)) ||
            (call.op === 'personal-preview' &&
              ['check', 'preview', 'rollback'].includes(call.action))
            ? 0
            : config.sync.idleMs,
          { maxResponseBytes: config.uploads.maxBytes },
        )
        if (response.status === 200) return response.body
        if (call.op === 'login-action')
          throw new HttpError(
            response.status === 403 ? 403 : 503,
            'The hub could not confirm this login action. Check the session, login and sender.',
          )
        if (call.op === 'production-delivery')
          throw new HttpError(
            response.status === 403 || response.status === 409 ? response.status : 503,
            'The project hub could not confirm the production action.',
          )
        if (call.op === 'review-preview' || call.op === 'personal-preview')
          throw new HttpError(
            [403, 409, 422, 423].includes(response.status) ? response.status : 503,
            call.op === 'review-preview'
              ? 'Could not confirm the Review request with the project hub.'
              : 'Could not confirm the personal preview request with the project hub.',
          )
        if (response.status === 403)
          throw new HttpError(403, 'This agent cannot use that Team discussion.')
        if (response.status === 404)
          throw new HttpError(404, 'The hub could not find that Team discussion.')
        if (response.status === 409)
          throw new HttpError(409, 'The project changed. Check the current version before saving.')
        if (response.status === 422) throw new HttpError(422, 'Check the Team request and session.')
      } catch (error) {
        if (error instanceof HttpError) throw error
      }
      if (call.op === 'personal-preview')
        throw new HttpError(
          503,
          'Check personal preview status on the project hub before trying again.',
        )
      throw new HttpError(
        503,
        'Could not confirm this Team request with the hub. Check the connection and the thread before sending again.',
      )
    },
  }
}
