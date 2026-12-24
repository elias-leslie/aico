'use client'

import { useState } from 'react'
import {
  ACCOUNT,
  api,
  type Checked,
  type Choice,
  type Entry,
  kinds,
  type Probe,
  savedChars,
} from '@/lib/logins'
import {
  type Access,
  AccessChecklist,
  type AccessChoices,
  applySessions,
  defaultAccess,
  grantsFor,
  planSessions,
  sessionsOf,
} from './LoginAccess'
import { SecretField } from './LoginSecretField'
import { Actions, Form, Quiet } from './settings/kit'
import kit from './settings/kit.module.css'

export function AddLogin({
  choices,
  onSaved,
  onCancel,
}: {
  onCancel(): void
  choices: AccessChoices
  onSaved(saved: string, warning?: string, probe?: Checked): void
}) {
  const [kind, setKind] = useState<Choice>('API key'),
    [error, setError] = useState(''),
    [busy, setBusy] = useState(false),
    [edited, setEdited] = useState<Access | null>(null)
  const [labKind, setLabKind] = useState('synthetic')
  const [target, setTarget] = useState('')
  const [expiry, setExpiry] = useState('')
  const site = kind === ACCOUNT || kind === 'lab login'
  const access = edited ?? {
    ...defaultAccess(choices),
    sessions: site ? sessionsOf(choices, target) : [],
  }
  const expires = site && expiry ? new Date(expiry).toISOString() : null
  const plain = {
    autoCapitalize: 'none',
    autoCorrect: 'off',
    spellCheck: false,
    autoComplete: 'off',
  } as const
  function changeSite(next: string) {
    setTarget(next)
    setEdited({ ...access, sessions: sessionsOf(choices, next) })
  }
  return (
    <div className={kit.panel}>
      <Form
        onSubmit={async (event) => {
          event.preventDefault()
          const form = event.currentTarget,
            f = new FormData(form)
          setBusy(true)
          setError('')
          try {
            let result: { warning?: string; entry?: Entry; probe?: Probe }
            const initial = grantsFor(access)
            const secret = String(f.get('value') ?? '')
            if (kind === ACCOUNT)
              result = await api('/api/logins/lab', {
                target: f.get('target'),
                actor: 'default',
                kind: 'account',
                expires_at: expires,
                values: {
                  username: f.get('username'),
                  password: secret,
                  login_url: f.get('loginUrl'),
                },
                notes: f.get('notes'),
                access: initial,
              })
            else if (kind === 'lab login')
              result = await api('/api/logins/lab', {
                target: f.get('target'),
                actor: f.get('actor'),
                kind: f.get('labKind'),
                expires_at: expires,
                values: JSON.parse(String(f.get('value'))),
                notes: f.get('notes'),
                access: initial,
              })
            else
              result = await api('/api/logins', {
                name: f.get('name'),
                kind,
                value: f.get('value'),
                notes: f.get('notes'),
                access: initial,
              })
            form.reset()
            const made = result.entry
            const failed = made?.lab
              ? await applySessions(
                  planSessions(choices, made.lab.target, access.sessions),
                  api,
                )
              : []
            onSaved(
              savedChars(secret),
              [result.warning, ...failed].filter(Boolean).join('. ') ||
                undefined,
              made && result.probe
                ? { name: made.name, ...result.probe }
                : undefined,
            )
          } catch (error) {
            setError(
              error instanceof SyntaxError
                ? 'Lab fields need a JSON object.'
                : (error as Error).message,
            )
          } finally {
            setBusy(false)
          }
        }}
      >
        <h3 className="lantern-sec">Add login</h3>
        <label>
          Kind
          <select
            value={kind}
            onChange={(e) => {
              setKind(e.target.value as Choice)
              setTarget('')
              setExpiry('')
              setEdited(null)
              setError('')
            }}
          >
            {[ACCOUNT, ...kinds].map((k) => (
              <option key={k}>{k}</option>
            ))}
          </select>
        </label>
        {kind === ACCOUNT ? (
          <>
            <Quiet>
              Aico fills these details for the agent. The signed-in site may
              still show your name or email. Use a test account for shared
              reviews.
            </Quiet>
            <label>
              Site name
              <input
                name="target"
                value={target}
                onChange={(e) => changeSite(e.target.value)}
                required
                {...plain}
                pattern="[a-z0-9][a-z0-9._\-]*"
              />
            </label>
            <label>
              Username or email
              <input name="username" required {...plain} />
            </label>
            <label>
              Login page
              <input
                name="loginUrl"
                type="url"
                required
                {...plain}
                placeholder="https://example.com/login"
              />
            </label>
          </>
        ) : kind === 'lab login' ? (
          <>
            <label>
              Target
              <input
                name="target"
                value={target}
                onChange={(e) => changeSite(e.target.value)}
                required
                {...plain}
              />
            </label>
            <label>
              Actor
              <input name="actor" defaultValue="default" required {...plain} />
            </label>
            <label>
              Lab kind
              <select
                name="labKind"
                value={labKind}
                onChange={(e) => {
                  setLabKind(e.target.value)
                  setEdited(null)
                }}
              >
                <option value="account">Account</option>
                <option value="synthetic">Synthetic</option>
                <option value="temporary">Temporary</option>
              </select>
            </label>
          </>
        ) : (
          <label>
            Name
            <input
              name="name"
              required
              {...plain}
              pattern="[a-z0-9_][a-z0-9_.-]*"
            />
          </label>
        )}
        <SecretField
          label={
            kind === ACCOUNT
              ? 'Password (hidden)'
              : kind === 'lab login'
                ? 'Fields (JSON, hidden)'
                : 'Value (hidden)'
          }
        />
        <label>
          Notes
          <input name="notes" autoComplete="off" />
        </label>
        {site && (
          <label>
            {kind === 'lab login' && labKind === 'temporary'
              ? 'Login expires'
              : 'Login expires (optional)'}
            <input
              type="datetime-local"
              value={expiry}
              onChange={(e) => setExpiry(e.target.value)}
              required={kind === 'lab login' && labKind === 'temporary'}
            />
          </label>
        )}
        <AccessChecklist
          choices={choices}
          value={access}
          onChange={setEdited}
          disabled={busy}
          lab={site}
          expires={expires}
          account={
            kind === ACCOUNT || (kind === 'lab login' && labKind === 'account')
          }
        />
        {error && <Quiet role="alert">{error}</Quiet>}
        <Actions>
          <button
            type="button"
            disabled={busy}
            className="lantern-btn small"
            onClick={onCancel}
          >
            Cancel
          </button>
          <button type="submit" disabled={busy} className="lantern-btn small">
            {busy ? 'Saving…' : 'Save login'}
          </button>
        </Actions>
      </Form>
    </div>
  )
}
