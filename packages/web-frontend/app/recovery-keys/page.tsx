'use client'

import { useEffect, useState } from 'react'
import { api } from '@/lib/logins'
import { BackupReaders } from './BackupReaders'
import styles from './page.module.css'

const endpoint = '/api/logins/recovery'
type Key = {
  project: string
  revision: string
  label: string
  granted?: string
  recipients?: string[]
  people?: { name: string; email: string }[]
}

function ProjectKey({ item }: { item: Key }) {
  const { project, label, revision, people } = item
  const multiple = item.recipients !== undefined
  const [granted, setGranted] = useState(
    item.recipients ?? (item.granted ? [item.granted] : []),
  )
  const [selected, setSelected] = useState('')
  const [busy, setBusy] = useState(false)
  const [error, setError] = useState('')
  const available =
    multiple || !granted.length
      ? people?.filter((p) => !granted.includes(p.email))
      : []
  async function save(email: string, action: 'allow' | 'revoke') {
    setBusy(true)
    setError('')
    try {
      await api(endpoint + '/grant', {
        action,
        project,
        revision,
        email,
      })
      setGranted(
        action === 'allow'
          ? [...granted, email]
          : granted.filter((person) => person !== email),
      )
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
          <div role="status">
            {granted.length === 0 && <p>Only the owner has access.</p>}
            {granted.map((email) => (
              <div key={email}>
                <p>
                  {email}{' '}
                  {people.some((p) => p.email === email)
                    ? 'can download this key.'
                    : 'no longer has project access.'}
                </p>
                <button
                  type="button"
                  className="lantern-btn"
                  disabled={busy}
                  aria-label={
                    multiple ? 'Revoke access for ' + email : undefined
                  }
                  onClick={() => void save(email, 'revoke')}
                >
                  Revoke download access
                </button>
              </div>
            ))}
          </div>
          {!!granted.length && (
            <p>
              Revoking access stops future downloads. Anyone who saved a copy
              can still use it.
            </p>
          )}
          {!!available?.length && (
            <>
              <label>
                Project collaborator
                <select
                  value={selected}
                  onChange={(e) => setSelected(e.currentTarget.value)}
                  disabled={busy}
                >
                  <option value="">Choose a person</option>
                  {available.map((person) => (
                    <option key={person.email} value={person.email}>
                      {person.name} ({person.email})
                    </option>
                  ))}
                </select>
              </label>
              <button
                type="button"
                className="lantern-btn"
                disabled={!selected || busy}
                onClick={() => void save(selected, 'allow')}
              >
                Allow download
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
  const [readerProject, setReaderProject] = useState<string>()
  const [error, setError] = useState('')
  useEffect(() => {
    let current = true
    api<{ keys: Key[]; readerProject?: string }>(endpoint)
      .then((data) => {
        if (!current) return
        setKeys(data.keys)
        setReaderProject(data.readerProject)
      })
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
        <h1>{readerProject ? 'Backup access' : 'Backup recovery keys'}</h1>
        {readerProject && <BackupReaders project={readerProject} />}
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
