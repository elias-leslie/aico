'use client'

import { useMutation, useQuery, useQueryClient } from '@tanstack/react-query'
import { ChevronDown, Users } from 'lucide-react'
import { useId, useState } from 'react'
import { apiFetch } from '@/lib/api-fetch'
import { useAuthSession } from '@/lib/hooks/use-auth-session'
import { useClock } from '@/lib/hooks/use-clock'
import type { SessionMachine } from '@/lib/hooks/use-session-machines'
import kit from './settings/kit.module.css'

const endpoint = '/api/collab/machine-sharing'
const access = new Map([
  ['join', 'Join my sessions'],
  ['work', 'Join and start sessions'],
])
const durations = new Map([
  ['15', '15 minutes'],
  ['60', '1 hour'],
  ['480', '8 hours'],
  ['1440', '24 hours'],
  ['10080', '7 days'],
  ['standing', 'Until revoked'],
])

type Scope = { host: string; project: string; email: string }
type Grant = Scope & {
  id: string
  hostname: string
  expiresAt: number | null
  scope: 'join' | 'work'
}
type Sharing = {
  standby?: boolean
  choices: (Scope & {
    hostname: string
    name: string
    choiceId?: string
    alreadyLaunches?: boolean
  })[]
  grants: Grant[]
}
type Change =
  | (Scope & {
      minutes: number | null
      scope?: 'work' | 'join'
      choiceId?: string
    })
  | { revoke: string }

function pick(options: Map<string, string>, value?: string) {
  if (value) return options.has(value) ? value : ''
  return options.size === 1 ? (options.keys().next().value ?? '') : ''
}

function expires(at: number | null) {
  return at === null
    ? 'Until revoked'
    : 'Until ' +
        new Date(at).toLocaleString(undefined, {
          dateStyle: 'medium',
          timeStyle: 'short',
        })
}

/** Owner session access is independent of the personal launch order above it. */
export function MachineSharing({ machines }: { machines: SessionMachine[] }) {
  const auth = useAuthSession()
  const owner = auth.status === 'ready' && !auth.isCollaborator
  const client = useQueryClient()
  const key = ['machine-sharing', auth.email]
  const [expanded, setExpanded] = useState(false)
  const panel = useId()
  const [picked, setPicked] = useState<Partial<Scope>>({})
  const [pickedAccess, setPickedAccess] = useState<{
    id: string
    scope: 'join' | 'work'
  }>()
  const [duration, setDuration] = useState('60')
  const active = owner && expanded
  const sharing = useQuery({
    queryKey: key,
    enabled: active,
    queryFn: ({ signal }) =>
      apiFetch<Sharing>(endpoint, { signal }, 'Couldn’t load session sharing.'),
    retry: false,
    gcTime: 0,
  })
  const change = useMutation({
    mutationFn: (body: Change) =>
      apiFetch<Sharing>(
        endpoint,
        {
          method: 'PUT',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify(body),
        },
        'Couldn’t confirm the change. Refresh to check who can join.',
      ),
    networkMode: 'always',
    retry: false,
    async onSuccess(next) {
      await client.cancelQueries({ queryKey: key })
      client.setQueryData(key, next)
      setPickedAccess(undefined)
    },
    onError: () => void client.invalidateQueries({ queryKey: key }),
  })
  const now = useClock(
    active && sharing.data?.grants.some((g) => g.expiresAt !== null)
      ? undefined
      : false,
  )
  if (!owner) return null
  const current = expanded ? sharing.data : undefined
  const choices = current?.choices ?? []
  const grants = (current?.grants ?? []).filter(
    (g) => g.expiresAt === null || g.expiresAt > now,
  )
  const hosts = new Map(
    choices.map((c) => [
      c.host,
      machines.find((m) => m.name === c.host)?.label || c.hostname || c.host,
    ]),
  )
  const host = pick(hosts, picked.host)
  const projects = new Map(
    choices.filter((c) => c.host === host).map((c) => [c.project, c.project]),
  )
  const project = pick(projects, picked.project)
  const people = new Map(
    choices
      .filter((c) => c.host === host && c.project === project)
      .map((c) => [c.email, c.name ? c.name + ' · ' + c.email : c.email]),
  )
  const email = pick(people, picked.email)
  const choice = choices.find(
    (c) => c.host === host && c.project === project && c.email === email,
  )
  const choiceId = choice?.choiceId
  const previous = grants.find(
    (g) => g.host === host && g.project === project && g.email === email,
  )
  const minutes = duration === 'standing' ? null : Number(duration)
  const scope =
    pickedAccess && pickedAccess.id === choiceId
      ? pickedAccess.scope
      : (previous?.scope ?? 'join')
  const sameScope = (previous?.scope ?? 'join') === scope
  const busy = change.isPending || sharing.isFetching
  function field(
    label: string,
    options: Map<string, string>,
    value: string,
    set: (value: string) => void,
  ) {
    return (
      <label>
        {label}
        <select
          value={value}
          disabled={busy || !options.size}
          onChange={(event) => {
            change.reset()
            if (options !== durations && options !== access) {
              setDuration('60')
              setPickedAccess(undefined)
            }
            set(event.target.value)
          }}
        >
          {!value && <option value="">Choose {label.toLowerCase()}</option>}
          {Array.from(options, ([id, text]) => (
            <option key={id} value={id}>
              {text}
            </option>
          ))}
        </select>
      </label>
    )
  }
  return (
    <section className="mt-4 border-t border-(--paper-veil) text-sm">
      <button
        type="button"
        className="flex min-h-11 w-full items-center gap-2 rounded-lg text-left"
        aria-expanded={expanded}
        aria-controls={panel}
        onClick={() => setExpanded(!expanded)}
      >
        <Users size={17} aria-hidden="true" />
        <span className="flex-1 font-medium">
          Session sharing
          {!expanded && (
            <span className="block text-xs font-normal text-(--mist)">
              Let someone join or start sessions for a set time or until
              revoked.
            </span>
          )}
        </span>
        {!!grants.length && (
          <span className="status-chip">{grants.length} active</span>
        )}
        <ChevronDown
          aria-hidden="true"
          size={16}
          className={expanded ? 'rotate-180' : ''}
        />
      </button>
      <div id={panel} hidden={!expanded}>
        <p className="mb-2 text-[13px] text-(--mist)">
          Changes here take effect immediately. Each person shares their own
          machines separately.
        </p>
        {sharing.isLoading && <p>Checking who can join…</p>}
        {sharing.isError && (
          <p role="alert" className="text-(--mist)">
            Couldn’t load session sharing.
          </p>
        )}
        {grants.map((g) => (
          <div
            key={g.id}
            className="flex flex-wrap items-center gap-2 border-b border-(--paper-veil) py-2"
          >
            <div className="min-w-0 flex-1 basis-48 wrap-anywhere">
              <p>{g.email}</p>
              <p className="text-xs text-(--mist)">
                {g.project} · {g.hostname || g.host}
              </p>
              <p className="text-xs text-(--mist)">
                {g.scope === 'work'
                  ? 'Can join and start sessions'
                  : 'Can join your sessions'}
              </p>
              <p className="text-xs text-(--lantern)">{expires(g.expiresAt)}</p>
            </div>
            <button
              type="button"
              className="lantern-btn small"
              disabled={busy}
              aria-label={
                'Stop sharing ' +
                g.project +
                ' on ' +
                g.host +
                ' with ' +
                g.email
              }
              onClick={() => change.mutate({ revoke: g.id })}
            >
              Stop sharing
            </button>
          </div>
        ))}
        {!!grants.length && (
          <p className="mt-2 text-xs text-(--mist)">
            Stopping sharing removes this access. Work already running
            continues.
          </p>
        )}
        {current &&
          !sharing.isError &&
          (choices.length ? (
            <div className={kit.form + ' mt-3'}>
              {field('Machine', hosts, host, (value) =>
                setPicked({ host: value }),
              )}
              {field('Project', projects, project, (value) =>
                setPicked({ host, project: value }),
              )}
              {field('Collaborator', people, email, (value) =>
                setPicked({ host, project, email: value }),
              )}
              {choiceId &&
                !choice.alreadyLaunches &&
                field('Access', access, scope, (value) =>
                  setPickedAccess({
                    id: choiceId,
                    scope: value === 'work' ? 'work' : 'join',
                  }),
                )}
              {field('Duration', durations, duration, setDuration)}
              <p className="wrap-anywhere text-[13px]">
                {email ? (
                  <>
                    Sharing lets <strong>{email}</strong> control your current
                    and future {project} sessions on {host}.
                  </>
                ) : (
                  'Share control of your current and future project sessions on one VM.'
                )}
              </p>
              {scope === 'work' && (
                <p className="text-[13px]">
                  They can also start agents and shells for this project and
                  send tasks under their own Aico name. Provider sign-in stays
                  manual.
                </p>
              )}
              {choice?.alreadyLaunches && (
                <p className="text-[13px]">
                  They already have permission to start sessions. Stopping
                  sharing here won’t remove that permission.
                </p>
              )}
              <p className="text-[13px] text-(--mist)">
                They can run commands as the VM user and use that account’s
                files and sign-ins, even outside the project.
              </p>
              <button
                type="button"
                className="lantern-btn primary"
                disabled={
                  busy ||
                  !email ||
                  (sameScope &&
                    previous?.expiresAt === null &&
                    minutes === null)
                }
                onClick={() =>
                  change.mutate({
                    host,
                    project,
                    email,
                    minutes,
                    ...(choiceId && { choiceId, scope }),
                  })
                }
              >
                {previous
                  ? sameScope
                    ? 'Update duration'
                    : 'Update access'
                  : 'Share sessions'}
              </button>
            </div>
          ) : (
            <p className="mt-2 text-(--mist)">
              {current.standby
                ? 'Manage session sharing on the primary hub.'
                : 'No new access to share here. Check project and machine permissions in Collaborators. For a separate Aico site, manage sharing there.'}
            </p>
          ))}
        {change.isError && (
          <p role="alert" className="mt-2">
            {change.error.message ||
              'Couldn’t confirm the change. Refresh to check access.'}
          </p>
        )}
        {change.isSuccess && (
          <p role="status" className="mt-2 text-(--jade)">
            {'revoke' in change.variables
              ? 'Sharing stopped.'
              : 'Session access updated.'}
          </p>
        )}
        <button
          type="button"
          className="lantern-btn small ghost mt-2"
          disabled={busy}
          onClick={() => {
            change.reset()
            void sharing.refetch()
          }}
        >
          Refresh sharing
        </button>
      </div>
    </section>
  )
}
