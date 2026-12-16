'use client'

import { useMutation, useQuery, useQueryClient } from '@tanstack/react-query'
import { useState } from 'react'
import {
  type PairingAction,
  pairingInfo,
  pairRecords,
  type RecordsSnapshot,
} from '@/lib/api/project-records'
import css from './ProjectRecords.module.css'
import shared from './ProjectsPage.module.css'

function download(file: object) {
  return (
    'data:application/json;charset=utf-8,' +
    encodeURIComponent(JSON.stringify(file, null, 2))
  )
}

async function readFile(form: FormData) {
  const file = form.get('file')
  if (!(file instanceof File) || !file.size || file.size > 256 * 1024)
    throw new Error('Choose an Aico device file or invitation up to 256 KB.')
  return file.text()
}

function AuthorField() {
  return (
    <label>
      Author name
      <input
        name="author"
        className={shared.input}
        required
        pattern="[a-z0-9][a-z0-9_\-]{0,62}"
        autoCapitalize="none"
      />
      <small>
        Use lowercase letters, numbers, hyphens or underscores. Start with a
        letter or number.
      </small>
    </label>
  )
}

export function RecordPairing({
  project,
  enabled,
  connected,
}: {
  project: string
  enabled: boolean
  connected: (snapshot: RecordsSnapshot) => Promise<void>
}) {
  const client = useQueryClient()
  const [open, setOpen] = useState(false)
  const [starting, setStarting] = useState(false)
  const [githubCli, setGitHubCli] = useState(false)
  const [email, setEmail] = useState<string>()
  const info = useQuery({
    queryKey: ['record-pairing', project, enabled],
    queryFn: () => pairingInfo(project),
    enabled: open,
    retry: false,
    gcTime: 0,
  })
  const data = info.data
  const editor = data?.editors.find((row) => row.email === email)
  const action = enabled ? 'invite' : starting ? 'start' : 'enroll'
  const submit = useMutation({
    mutationFn: async (form: FormData) => {
      const field = (name: string) => String(form.get(name) ?? '').trim()
      const author = editor?.author || field('author')
      const auth = githubCli
        ? { githubCli: true as const }
        : { login: field('login') }
      const code = field('code')
      let input: PairingAction
      if (action === 'start')
        input = {
          action,
          author,
          ...auth,
          repoUrl: field('repo'),
          hubUrl: field('hub'),
        }
      else {
        const file = await readFile(form)
        input =
          action === 'invite'
            ? { action, author, email: editor?.email ?? '', file, code }
            : { action, file, code, ...auth }
      }
      return pairRecords(project, input)
    },
    retry: false,
    onSuccess: async (result) => {
      if ('records' in result) {
        setOpen(false)
        setStarting(false)
        await connected(result)
      }
      await Promise.all(
        [['team-projects'], ['project-team'], ['record-pairing', project]].map(
          (queryKey) => client.invalidateQueries({ queryKey }),
        ),
      )
    },
  })
  const busy = submit.isPending
  const invite = submit.data && 'file' in submit.data ? submit.data : undefined
  if (!open)
    return (
      <div>
        <button
          type="button"
          className="lantern-btn"
          onClick={() => setOpen(true)}
        >
          {enabled ? 'Pair another device' : 'Connect shared records'}
        </button>
      </div>
    )
  return (
    <section className={css.version} aria-label="Connect shared records">
      <div className={css.row}>
        <h3>
          {enabled
            ? 'Pair another device'
            : starting
              ? 'Start sharing'
              : 'Join this project'}
        </h3>
        <button
          type="button"
          className="lantern-btn small"
          disabled={busy}
          onClick={() => {
            setOpen(false)
            submit.reset()
            setEmail(undefined)
            setGitHubCli(false)
            setStarting(false)
          }}
        >
          Close
        </button>
      </div>
      {info.isPending && <p role="status">Checking this device…</p>}
      {info.isError && <p role="alert">{info.error.message}</p>}
      {invite ? (
        <>
          <p role="status">
            Device added. Send the invitation to the device owner and confirm
            this code separately.
          </p>
          <strong>{invite.code}</strong>
          <div>
            <a
              className="lantern-btn primary"
              download="project-records.json"
              href={download(invite.file)}
            >
              Download invitation
            </a>
          </div>
        </>
      ) : (
        data &&
        !info.isError && (
          <form
            className={css.section}
            onSubmit={(e) => {
              e.preventDefault()
              submit.mutate(new FormData(e.currentTarget))
            }}
          >
            {action === 'enroll' && (
              <>
                <p>
                  Send the project owner your public device file. Confirm your
                  device code with them separately.
                </p>
                <div className={css.row}>
                  <a
                    className="lantern-btn"
                    href={download(data.device)}
                    download={data.device.name + '-device.json'}
                  >
                    Download device file
                  </a>
                  <strong>
                    {data.device.name} · {data.code}
                  </strong>
                </div>
              </>
            )}
            {action === 'invite' ? (
              <>
                <p>
                  The new device can read project history and post records and
                  Team messages as the selected author.
                </p>
                <div className={css.grid}>
                  <label>
                    Device owner
                    <select
                      name="email"
                      className={shared.input}
                      required
                      value={email === undefined ? '' : email || 'self'}
                      onChange={(event) =>
                        setEmail(
                          event.target.value === 'self'
                            ? ''
                            : event.target.value,
                        )
                      }
                    >
                      <option value="" disabled>
                        Choose an editor
                      </option>
                      {data.editors.map((person) => (
                        <option
                          value={person.email || 'self'}
                          key={person.email}
                        >
                          {person.name}
                          {person.email && ' · ' + person.email}
                        </option>
                      ))}
                    </select>
                  </label>
                  {editor?.author ? (
                    <p>
                      Posts as <strong>{editor.author}</strong>
                    </p>
                  ) : (
                    editor && <AuthorField />
                  )}
                </div>
              </>
            ) : (
              <>
                {starting && (
                  <div className={css.grid}>
                    <label>
                      Empty private GitHub repository
                      <input
                        type="url"
                        required
                        name="repo"
                        className={shared.input}
                        placeholder="https://github.com/team/site-records"
                      />
                    </label>
                    <AuthorField />
                    <label>
                      Shared Aico address (optional)
                      <input
                        type="url"
                        name="hub"
                        className={shared.input}
                        placeholder="https://aico.example.org"
                      />
                      <small>
                        Use the HTTPS address teammates open to download
                        attachments.
                      </small>
                    </label>
                  </div>
                )}
                <label className={css.row}>
                  <input
                    type="checkbox"
                    checked={githubCli}
                    onChange={(event) => setGitHubCli(event.target.checked)}
                  />
                  Use my GitHub CLI sign-in
                </label>
                {githubCli ? (
                  <small>
                    Aico will use the GitHub account signed in on{' '}
                    {data.device.name} for this records repository. Switching
                    accounts pauses sync.
                  </small>
                ) : (
                  <div className={css.grid}>
                    <label>
                      Local GitHub login name
                      <input
                        name="login"
                        className={shared.input}
                        required
                        defaultValue={data.login}
                        autoCapitalize="none"
                      />
                    </label>
                    <small>
                      Save your own fine-grained token in{' '}
                      <a href="/logins" target="_blank" rel="noreferrer">
                        Logins
                      </a>
                      . Give it Contents read and write for the private records
                      repository only.
                    </small>
                  </div>
                )}
              </>
            )}
            {action !== 'start' && (
              <div className={css.grid}>
                <label>
                  {enabled ? 'Public device file' : 'Invitation file'}
                  <input type="file" name="file" required accept=".json,.txt" />
                </label>
                <label>
                  {enabled ? 'Device code' : 'Invitation code'}
                  <input
                    name="code"
                    className={shared.input}
                    required
                    autoComplete="off"
                    spellCheck={false}
                  />
                  <small>
                    Use the code confirmed separately with the{' '}
                    {enabled ? 'device' : 'project'} owner.
                  </small>
                </label>
              </div>
            )}
            {submit.error && <p role="alert">{submit.error.message}</p>}
            <div className={css.row}>
              <button
                type="submit"
                disabled={busy || (enabled && !editor)}
                className="lantern-btn primary"
              >
                {busy
                  ? 'Checking…'
                  : enabled
                    ? 'Add editor device'
                    : starting
                      ? 'Start sharing'
                      : 'Connect and sync'}
              </button>
              {!enabled && (
                <button
                  type="button"
                  disabled={busy}
                  className="lantern-btn"
                  onClick={() => {
                    setStarting(!starting)
                    submit.reset()
                  }}
                >
                  {starting
                    ? 'Use an invitation'
                    : 'Start a new shared project'}
                </button>
              )}
            </div>
          </form>
        )
      )}
    </section>
  )
}
