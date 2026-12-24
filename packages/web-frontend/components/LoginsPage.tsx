'use client'

import Link from 'next/link'
import { type ReactNode, useCallback, useEffect, useRef, useState } from 'react'
import { fetchPreviews } from '@/lib/api/previews'
import { useHosts } from '@/lib/hooks/use-hosts'
import {
  api,
  type Checked,
  type Data,
  type Event,
  eventLine,
  groupOf,
  groups,
  type Probe,
  sourceLabel,
  title,
  type Who,
} from '@/lib/logins'
import { machineLabel } from '@/lib/machine-name'
import { AddLogin } from './AddLogin'
import type { AccessChoices } from './LoginAccess'
import { LoginActions } from './LoginActions'
import { LoginRow } from './LoginRow'
import {
  Find,
  Form,
  Group,
  Notice,
  Quiet,
  Row,
  SectionHead,
} from './settings/kit'
import kit from './settings/kit.module.css'

/** A titled block that holds a form or free content, not rows. */
function Block({
  title,
  label,
  children,
}: {
  title: string
  label?: string
  children: ReactNode
}) {
  return (
    <section className={kit.group} aria-label={label ?? title}>
      <h3 className="lantern-sec">{title}</h3>
      {children}
    </section>
  )
}

/** Same owner-only destination as Preview. A missing viewer never blocks saved accounts. */
function BrowserSessions() {
  const [destination, setDestination] = useState('')
  useEffect(() => {
    const controller = new AbortController()
    void fetchPreviews({}, controller.signal)
      .then(({ agentBrowserUrl }) => {
        if (!agentBrowserUrl || controller.signal.aborted) return
        const url = new URL(agentBrowserUrl)
        if (!url.username && !url.password) setDestination(url.href)
      })
      .catch(() => {}) // Optional on this hub.
    return () => controller.abort()
  }, [])
  if (!destination) return null
  const profiles = new URL(destination)
  profiles.hash = 'profiles'
  return (
    <Block title="Agent browsers">
      <div className="flex flex-wrap items-center justify-between gap-2">
        <Quiet>
          Save a website under Add login → Account login. Use a separate profile
          for each account. A signed-in page can still show personal
          information.
        </Quiet>
        <a
          href={profiles.href}
          target="_blank"
          rel="noopener noreferrer"
          className="lantern-btn small"
        >
          Login profiles
        </a>
        <a
          href={destination}
          target="_blank"
          rel="noopener noreferrer"
          className="lantern-btn small"
        >
          Watch agent browser
        </a>
      </div>
    </Block>
  )
}

export function LoginsPage() {
  const [data, setData] = useState<Data | null>(null),
    [error, setError] = useState(''),
    [message, setMessage] = useState('')
  const [search, setSearch] = useState(''),
    [adding, setAdding] = useState(false)
  const [sessions, setSessions] = useState<{ id: string; label: string }[]>([]),
    [sessionError, setSessionError] = useState('')
  const { hosts, ...hostState } = useHosts()
  const [registered, setRegistered] = useState<string[]>([]),
    [registeredFailed, setRegisteredFailed] = useState(false)
  const [events, setEvents] = useState<Event[] | null>(null),
    [eventsFailed, setEventsFailed] = useState(false),
    [checked, setChecked] = useState<Checked | null>(null)
  const load = useCallback(async () => {
    api<{ events: Event[] }>('/api/logins/audit')
      .then((r) => {
        setEvents(r.events)
        setEventsFailed(false)
      })
      .catch(() => setEventsFailed(true))
    try {
      setData(await api<Data>('/api/logins'))
      setError('')
    } catch (error) {
      setError((error as Error).message)
    }
  }, [])
  /** A login page check after a save: kept only when it found something to say. */
  const check = (name: string, probe?: Probe, inRow = false) =>
    setChecked(probe?.warning ? { name, ...probe, inRow } : null)
  const pageCheck = (c: Checked) => (
    <PageCheck
      checked={c}
      onFixed={(text) => {
        setChecked(null)
        void changed(text)
      }}
    />
  )
  useEffect(() => {
    void load()
    api<{ sessions: typeof sessions }>('/api/logins/sessions')
      .then((r) => setSessions(r.sessions))
      .catch(() =>
        setSessionError('Sessions could not load. Try reloading the page.'),
      )
    api<{ roles: string[] }>('/api/logins/roles')
      .then((r) => setRegistered(r.roles ?? []))
      .catch(() => setRegisteredFailed(true))
  }, [load])
  const changed = async (text: string) => {
    setMessage(text)
    await load()
  }
  const targets = [
    ...new Set([
      ...(data?.entries.flatMap((e) => (e.lab ? [e.lab.target] : [])) ?? []),
      ...Object.values(data?.assignments ?? {}).flat(),
    ]),
  ]
  const choices: AccessChoices = {
    sources: (data?.entries ?? []).map((e) => ({
      name: e.name,
      label: sourceLabel(e, data?.entries ?? []),
      machines: e.machines,
      roles: e.roles,
      deniedRoles: e.deniedRoles,
      target: e.lab?.target,
    })),
    hosts: hosts.map((h) => h.name),
    hostsStatus: hostState.isLoading
      ? 'loading'
      : hostState.isError
        ? 'error'
        : 'ready',
    registered,
    restricted: data?.restrictedRoles,
    registeredFailed,
    machine: data?.machine ?? '',
    sessions,
    sessionsFailed: !!sessionError,
    assignments: data?.assignments ?? {},
  }
  const query = search.trim().toLowerCase()
  const shown = (data?.entries ?? []).filter(
    (e) =>
      !query ||
      [
        e.name,
        e.kind,
        title(groupOf(e)),
        e.notes,
        e.state,
        e.lab?.username,
        e.lab?.login_url,
        ...e.machines,
        ...e.machines.map(machineLabel),
        ...e.roles,
        ...(e.projects ?? []),
      ]
        .join(' ')
        .toLowerCase()
        .includes(query),
  )
  return (
    // A notice about the last change stays until the next thing the owner does on the page.
    <section
      aria-label="Logins"
      onPointerDownCapture={() => message && setMessage('')}
      onKeyDownCapture={() => message && setMessage('')}
    >
      <SectionHead title="Logins" sub="Saved accounts and who can use them.">
        <Link
          className="lantern-btn small"
          href="/recovery-keys"
          target="_blank"
          rel="noopener noreferrer"
        >
          Recovery keys
        </Link>
        <button
          type="button"
          className="lantern-btn small"
          onClick={() => void load()}
        >
          Refresh
        </button>
        <button
          type="button"
          className="lantern-btn small"
          disabled={!data || data.readOnly}
          onClick={() => setAdding(!adding)}
        >
          {adding ? 'Close' : 'Add login'}
        </button>
      </SectionHead>
      {error && (
        <Notice
          failed
          actions={
            <button
              type="button"
              className="lantern-btn small"
              onClick={() => void load()}
            >
              Try again
            </button>
          }
        >
          {data
            ? 'The list could not refresh. Showing the last loaded list.'
            : error}
        </Notice>
      )}
      {!data && !error && <Quiet role="status">Loading logins…</Quiet>}
      {data && !data.readOnly && <LoginActions />}
      {data?.warning && <Notice>{data.warning}</Notice>}
      {message && <Notice>{message}</Notice>}
      {checked && !checked.inRow && pageCheck(checked)}
      {adding && !data?.readOnly && (
        <AddLogin
          choices={choices}
          onCancel={() => setAdding(false)}
          onSaved={(saved, warning, probe) => {
            setAdding(false)
            if (probe) check(probe.name, probe)
            void changed(warning ? `${saved}. ${warning}` : saved)
          }}
        />
      )}
      {data && (
        <>
          {data.entries.length > 0 && (
            <Find
              value={search}
              onChange={setSearch}
              label="Find a login"
              placeholder="Find by name, email, site or machine"
            />
          )}
          {data.entries.length === 0 && (
            <Quiet>No logins saved yet. Add one to get started.</Quiet>
          )}
          {search && shown.length === 0 && (
            <Quiet>No logins match your search.</Quiet>
          )}
          {groups.map((kind) => {
            const entries = shown.filter((e) => groupOf(e) === kind)
            return (
              entries.length > 0 && (
                <Group
                  key={kind}
                  title={title(kind)}
                  count={entries.length}
                  label={title(kind)}
                >
                  {entries.map((entry) => (
                    <LoginRow
                      key={entry.name}
                      entry={entry}
                      choices={choices}
                      onChanged={changed}
                      onChecked={(name, probe) => check(name, probe, true)}
                      check={
                        checked?.inRow && checked.name === entry.name
                          ? pageCheck(checked)
                          : undefined
                      }
                      events={(events ?? []).filter(
                        (e) => e.name === entry.name,
                      )}
                      revealSeconds={data.revealSeconds}
                      readOnly={data.readOnly}
                    />
                  ))}
                </Group>
              )
            )
          })}
          {targets.length > 0 && (
            <Block title="Site assignments">
              <details>
                <summary className="lantern-btn small">
                  Manage sites by session
                </summary>
                <Quiet>
                  Assign sites to a session. Each login’s machine and role rules
                  still apply. Removing a site leaves other role access in
                  place.
                </Quiet>
                {sessionError ? (
                  <Quiet role="alert">{sessionError}</Quiet>
                ) : sessions.length === 0 ? (
                  <Quiet>No sessions are available to assign.</Quiet>
                ) : (
                  <Assignment
                    key={JSON.stringify([
                      data.assignments,
                      sessions.map((s) => s.id),
                    ])}
                    readOnly={data.readOnly}
                    sessions={sessions}
                    targets={targets}
                    assignments={data.assignments}
                    onSaved={(warning) =>
                      void changed(warning || 'Site assignments saved.')
                    }
                  />
                )}
              </details>
            </Block>
          )}
        </>
      )}
      {data && !data.readOnly && <BrowserSessions />}
      <Block title="Coding agents">
        <div className="flex flex-wrap items-center justify-between gap-2">
          <Quiet>Coding-agent sign-ins live in Settings → AI providers.</Quiet>
          <Link href="/ai-providers" className="lantern-btn small">
            Open AI providers
          </Link>
        </div>
      </Block>
      <Group title="Activity" label="Activity">
        <Row name="Recent activity" meta="The last 30 changes to logins">
          <Audit events={events} failed={eventsFailed} who={choices.sessions} />
        </Row>
      </Group>
    </section>
  )
}

function Assignment({
  readOnly,
  sessions,
  targets,
  assignments,
  onSaved,
}: {
  readOnly?: boolean
  sessions: { id: string; label: string }[]
  targets: string[]
  assignments: Record<string, string[]>
  onSaved(warning?: string): void
}) {
  const [session, setSession] = useState(sessions[0]?.id || ''),
    [selected, setSelected] = useState<string[]>(
      assignments[sessions[0]?.id] || [],
    ),
    [error, setError] = useState(''),
    [busy, setBusy] = useState(false)
  return (
    <Form
      onSubmit={async (event) => {
        event.preventDefault()
        setBusy(true)
        setError('')
        try {
          const result = await api('/api/logins/assign', {
            session,
            targets: selected,
          })
          onSaved(result.warning)
        } catch (error) {
          setError((error as Error).message)
        } finally {
          setBusy(false)
        }
      }}
    >
      <label>
        Session
        <select
          disabled={busy || readOnly}
          value={session}
          onChange={(e) => {
            setSession(e.target.value)
            setSelected(assignments[e.target.value] || [])
          }}
        >
          {sessions.map((s) => (
            <option key={s.id} value={s.id}>
              {s.label}
            </option>
          ))}
        </select>
      </label>
      <fieldset disabled={readOnly || busy}>
        <legend>Sites</legend>
        {targets.map((t) => (
          <label className={kit.check} key={t}>
            <input
              type="checkbox"
              checked={selected.includes(t)}
              onChange={(e) =>
                setSelected(
                  e.target.checked
                    ? [...selected, t]
                    : selected.filter((v) => v !== t),
                )
              }
            />
            {t}
          </label>
        ))}
      </fieldset>
      {error && <Quiet role="alert">{error}</Quiet>}
      <button
        type="submit"
        className="lantern-btn small"
        disabled={
          busy ||
          readOnly ||
          JSON.stringify(selected) ===
            JSON.stringify(assignments[session] ?? [])
        }
      >
        Save assignments
      </button>
    </Form>
  )
}

function Audit({
  events,
  failed,
  who,
}: {
  events: Event[] | null
  failed: boolean
  who: Who
}) {
  const recent = events ? events.slice(-30).reverse() : null
  return failed && !recent ? (
    <Quiet role="alert">Activity could not load.</Quiet>
  ) : !recent ? (
    <Quiet role="status">Loading activity…</Quiet>
  ) : recent.length === 0 ? (
    <Quiet>No activity recorded yet.</Quiet>
  ) : (
    <ul className={kit.activity}>
      {recent.map((e) => (
        <li key={`${e.at}-${e.action}-${e.name}-${e.actor}`}>
          {eventLine(e, true, who)}
        </li>
      ))}
    </ul>
  )
}

/** A saved login page with no password field: what was found, and one tap to save the page that has one. */
function PageCheck({
  checked,
  onFixed,
}: {
  checked: Checked
  onFixed(text: string): void
}) {
  const [busy, setBusy] = useState(false),
    [error, setError] = useState(''),
    at = useRef<HTMLDivElement>(null)
  const suggestion = checked.suggestion
  // On a phone the saved panel closes and the list moves; bring the check into view.
  useEffect(() => {
    at.current?.scrollIntoView?.({ block: 'nearest', behavior: 'smooth' })
  }, [])
  return (
    <div ref={at}>
      <Notice
        failed={!!error}
        actions={
          suggestion && (
            <button
              type="button"
              className="lantern-btn small"
              disabled={busy}
              title={suggestion}
              onClick={() => {
                setBusy(true)
                api(`/api/logins/${encodeURIComponent(checked.name)}/edit`, {
                  login_url: suggestion,
                })
                  .then((r) => onFixed(r.warning || 'Login page saved.'))
                  .catch((e) => setError((e as Error).message))
                  .finally(() => setBusy(false))
              }}
            >
              Use this page
            </button>
          )
        }
      >
        {error || checked.warning}
      </Notice>
    </div>
  )
}
