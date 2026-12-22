'use client'

import { useEffect, useState } from 'react'
import { api } from '@/lib/logins'
import styles from './page.module.css'

const endpoint = '/api/logins/recovery'
type Key = {
  project: string
  revision: string
  label: string
  granted?: string
  people?: { name: string; email: string }[]
}

function ProjectKey({ item }: { item: Key }) {
  const { project, label, revision, people } = item
  const [granted, setGranted] = useState(item.granted)
  const [selected, setSelected] = useState('')
  const [busy, setBusy] = useState(false)
  const [error, setError] = useState('')
  const email = granted || selected
  async function save() {
    setBusy(true)
    setError('')
    try {
      await api(endpoint + '/grant', {
        action: granted ? 'revoke' : 'allow',
        project,
        revision,
        email,
      })
      setGranted(granted ? undefined : selected)
      setSelected('')
    } catch (e) {
      setError(
        e instanceof Error ? e.message : 'Could not save recovery access.',
      )
    } finally {
      setBusy(false)
    }
  }
  return (
    <section aria-label={label} className={styles.project}>
      <h2>{label}</h2>
      <form
        action={endpoint + '/download/' + project + '/' + revision}
        method="post"
      >
        <button className="lantern-btn primary" type="submit">
          Download recovery key
        </button>
      </form>
      {people && (
        <>
          <h3>Who else can download this key?</h3>
          <p role="status">
            {granted
              ? people.some((person) => person.email === granted)
                ? granted + ' can download this key.'
                : granted + ' no longer has project access.'
              : 'Only the owner has access.'}
          </p>
          {!granted && people.length > 0 && (
            <label>
              Project collaborator
              <select
                value={selected}
                onChange={(e) => setSelected(e.currentTarget.value)}
                disabled={busy}
              >
                <option value="">Choose a person</option>
                {people.map((person) => (
                  <option key={person.email} value={person.email}>
                    {person.name} ({person.email})
                  </option>
                ))}
              </select>
            </label>
          )}
          {(granted || people.length > 0) && (
            <>
              <p>
                Revoking access stops future downloads. Anyone who saved a copy
                can still use it.
              </p>
              <button
                type="button"
                className="lantern-btn"
                disabled={!email || busy}
                onClick={() => void save()}
              >
                {busy
                  ? 'Saving…'
                  : granted
                    ? 'Revoke download access'
                    : 'Allow download'}
              </button>
            </>
          )}
          {error && <p role="alert">{error}</p>}
        </>
      )}
    </section>
  )
}

export default function RecoveryKeys() {
  const [keys, setKeys] = useState<Key[]>()
  const [error, setError] = useState('')
  useEffect(() => {
    let current = true
    api<{ keys: Key[] }>(endpoint)
      .then((data) => current && setKeys(data.keys))
      .catch(
        (e) =>
          current &&
          setError(
            e instanceof Error ? e.message : 'Could not load recovery keys.',
          ),
      )
    return () => {
      current = false
    }
  }, [])
  return (
    <main className={styles.page}>
      <div className={styles.panel}>
        <h1>Backup recovery keys</h1>
        {error ? (
          <p role="alert">{error}</p>
        ) : !keys ? (
          <p role="status">Loading keys…</p>
        ) : keys.length === 0 ? (
          <p>No recovery keys are available for this account.</p>
        ) : (
          <>
            <p>
              Anyone with a key and a copy of the backup can read the project’s
              private data. Save the key in secure storage. Keep it out of chats
              and agent workspaces.
            </p>
            {keys.map((item) => (
              <ProjectKey key={item.project} item={item} />
            ))}
          </>
        )}
      </div>
    </main>
  )
}
