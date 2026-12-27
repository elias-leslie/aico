import { useEffect, useState } from 'react'
import { api } from '@/lib/logins'
import styles from './page.module.css'

const endpoint = '/api/logins/cloudflare/readers'
type Target = {
  project: string
  label: string
  databaseName: string
  account: string
  database: string
  changed?: boolean
}
type Reader = Target & { job: string; enabled: boolean; retired?: boolean }
type View = {
  readers: (Target & {
    metadata: boolean
    metadataReady: boolean
    d1: boolean
  })[]
  jobs?: Reader[]
}

export function BackupReaders({ project }: { project: string }) {
  const [choices, setChoices] = useState<Reader[]>()
  const [selected, select] = useState('')
  const [busy, setBusy] = useState(false)
  const [error, setError] = useState('')
  const [notice, setNotice] = useState('')
  useEffect(() => {
    let current = true
    const outcome = new URLSearchParams(window.location.search).get(
      'cloudflare',
    )
    if (outcome)
      setNotice(
        outcome === 'connected'
          ? 'Cloudflare connected.'
          : 'Cloudflare did not connect. Check the account and try again.',
      )
    api<View>(endpoint)
      .then(({ readers, jobs }) => {
        if (!current) return
        const options: Reader[] = []
        const hash = window.location.hash
        for (const t of readers) {
          if (t.project !== project) continue
          if (
            hash === '#reader-both' &&
            t.metadataReady &&
            !(t.metadata && t.d1)
          )
            options.push({ ...t, job: 'both', enabled: false })
          if (t.metadata || t.metadataReady)
            options.push({ ...t, job: 'metadata', enabled: t.metadata })
          options.push({ ...t, job: 'd1', enabled: t.d1 })
        }
        options.push(...(jobs ?? []).filter((j) => j.project === project))
        setChoices(options)
        const target = options.find((o) => '#reader-' + o.job === hash)
        if (target) select(target.job)
        else if (
          hash === '#reader-both' &&
          readers.some((t) => t.project === project && t.metadata && t.d1)
        )
          setNotice('Both readers already have access.')
        else if (hash.startsWith('#reader-'))
          setError(
            'This reader is unavailable. Check the latest backup inventory.',
          )
      })
      .catch(
        () =>
          current &&
          setError(
            'Could not load backup readers. Reload to check your access.',
          ),
      )
    return () => {
      current = false
    }
  }, [project])
  async function change(target: Reader) {
    setBusy(true)
    setError('')
    setNotice('')
    const { job: reader, account, database } = target
    const enabled = !target.enabled
    try {
      const reply = await api<{ ok?: boolean; authorize?: string }>(endpoint, {
        project,
        reader,
        account,
        database,
        enabled,
      })
      if (reply.authorize) {
        window.location.assign(reply.authorize)
        return
      }
      if (!reply.ok) throw new Error('Refresh to check the reader.')
      setChoices((old) =>
        old
          ?.filter((o) => o.job !== 'both')
          .map((o) =>
            o === target ||
            (reader === 'both' && ['metadata', 'd1'].includes(o.job))
              ? { ...o, enabled }
              : o,
          ),
      )
      if (reader === 'both') select('d1')
      setNotice(enabled ? 'Read access allowed.' : 'Read access stopped.')
    } catch (e) {
      setError(e instanceof Error ? e.message : 'Could not change read access.')
    } finally {
      setBusy(false)
    }
  }
  const item = choices?.find((o) => o.job === selected)
  const title = (o: Reader) =>
    o.job === 'metadata'
      ? 'Site settings'
      : o.job === 'both'
        ? 'Site settings and ' + o.databaseName
        : o.databaseName
  return (
    <section className={styles.project} aria-label="Backup readers">
      <h2>
        {choices?.[0] ? choices[0].label + ' backup readers' : 'Backup readers'}
      </h2>
      {choices?.length ? (
        <label>
          Reader
          <select
            value={selected}
            disabled={busy}
            onChange={(e) => {
              select(e.currentTarget.value)
              setError('')
              setNotice('')
            }}
          >
            <option value="">Choose a reader</option>
            {choices.map((o) => (
              <option key={o.job} value={o.job}>
                {title(o)} · {o.enabled ? 'On' : 'Off'}
              </option>
            ))}
          </select>
        </label>
      ) : (
        !error && (
          <p>{choices ? 'No readers available.' : 'Loading readers…'}</p>
        )
      )}
      {item && (
        <>
          {(item.job === 'metadata' || item.job === 'both') && (
            <p>Scheduled backups can read site settings.</p>
          )}
          {item.job !== 'metadata' && (
            <p>
              {item.job === 'd1' || item.job === 'both'
                ? 'Backups and verified local project agents can read this database.'
                : 'Only the scheduled backup job can read this database.'}
            </p>
          )}
          <p>
            Account {item.account}
            {item.job !== 'metadata' && (
              <>
                <br />
                {item.databaseName} · {item.database}
              </>
            )}
          </p>
          {item.changed && (
            <p>The target changed. Check the current backup configuration.</p>
          )}
          {item.enabled && (
            <p>Stopping access pauses future backups for this reader.</p>
          )}
          <button
            type="button"
            className="lantern-btn"
            disabled={
              busy || (!item.enabled && !!(item.retired || item.changed))
            }
            onClick={() => void change(item)}
          >
            {busy
              ? 'Saving…'
              : item.enabled
                ? 'Stop read access'
                : 'Allow read access'}
          </button>
        </>
      )}
      {notice && <p role="status">{notice}</p>}
      {error && <p role="alert">{error}</p>}
    </section>
  )
}
