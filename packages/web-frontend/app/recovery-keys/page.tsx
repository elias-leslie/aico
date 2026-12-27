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

function recipients(item: Key) {
  return item.recipients ?? (item.granted ? [item.granted] : [])
}

const loadKeys = () => api<{ keys: Key[]; readerProject?: string }>(endpoint)

function ProjectKey({
  item,
  refresh,
}: {
  item: Key
  refresh: () => Promise<Key[]>
}) {
  const { project, label, revision, people } = item
  const granted = recipients(item)
  const [busy, setBusy] = useState('')
  const [error, setError] = useState('')
  const members = new Map(people?.map((person) => [person.email, person.name]))
  const listed = new Set([...members.keys(), ...granted])
  async function save(email: string, action: 'allow' | 'revoke') {
    setBusy(email)
    setError('')
    let failure = ''
    try {
      await api(endpoint + '/grant', { action, project, revision, email })
    } catch (e) {
      failure =
        e instanceof Error ? e.message : 'Could not save recovery access.'
    }
    // A second owner tab can change access or rotate the key during a save.
    // Only the current recipient list can confirm who can download it.
    const keys = await refresh()
    const updated = keys.find(
      (key) => key.project === project && key.revision === revision,
    )
    if (failure) setError(failure)
    else if (
      !updated ||
      recipients(updated).includes(email) !== (action === 'allow')
    )
      setError(
        'Could not confirm the change. Check the current access shown here.',
      )
    setBusy('')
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
          <h3>Recovery key access</h3>
          <div role="status">
            {listed.size === 0 && <p>Only the owner can download this key.</p>}
            {[...listed].map((email) => {
              const name = members.get(email) || email
              const member = members.has(email)
              const allowed = granted.includes(email)
              if (!allowed && !item.recipients && granted.length) return null
              return (
                <div key={email} className={styles.person}>
                  <div>
                    <strong>{name}</strong>
                    {name !== email && <span>{email}</span>}
                    <span
                      className={allowed && member ? styles.active : undefined}
                    >
                      {!member
                        ? 'No project access'
                        : allowed
                          ? 'Can download'
                          : 'Cannot download'}
                    </span>
                  </div>
                  <button
                    type="button"
                    className="lantern-btn"
                    disabled={!!busy}
                    aria-label={
                      (allowed ? 'Revoke access for ' : 'Allow download for ') +
                      name
                    }
                    onClick={() =>
                      void save(email, allowed ? 'revoke' : 'allow')
                    }
                  >
                    {busy === email
                      ? 'Checking…'
                      : allowed
                        ? 'Revoke access'
                        : 'Allow download'}
                  </button>
                </div>
              )
            })}
          </div>
          {!!granted.length && (
            <p>
              Revoking access stops future downloads. Anyone who saved a copy
              can still use it.
            </p>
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
  async function refresh() {
    try {
      const data = await loadKeys()
      setKeys(data.keys)
      setReaderProject(data.readerProject)
      return data.keys
    } catch {
      setError(
        'Could not verify access. Reload this page to check who can download the key.',
      )
      return []
    }
  }
  useEffect(() => {
    let current = true
    loadKeys()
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
              <ProjectKey key={item.project} item={item} refresh={refresh} />
            ))}
          </>
        )}
      </div>
    </main>
  )
}
