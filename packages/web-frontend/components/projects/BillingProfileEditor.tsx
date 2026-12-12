'use client'

import { useMutation, useQuery, useQueryClient } from '@tanstack/react-query'
import { useId, useState } from 'react'
import {
  type BillingProfile,
  fetchBillingProfile,
  saveBillingProfile,
} from '@/lib/api/time'
import styles from './BillingProfileEditor.module.css'
import project from './ProjectsPage.module.css'
import time from './ProjectTimeTab.module.css'
import review from './TimeReview.module.css'

const fields: {
  key: keyof BillingProfile
  label: string
  maxLength: number
  placeholder?: string
  hint?: string
  pattern?: string
}[] = [
  { key: 'payee', label: 'Payee', maxLength: 100 },
  { key: 'business', label: 'Business name', maxLength: 100 },
  {
    key: 'contact',
    label: 'Contact',
    maxLength: 120,
    placeholder: 'Email or phone',
  },
  {
    key: 'terms',
    label: 'Payment terms',
    maxLength: 80,
    placeholder: 'Net 30',
  },
  {
    key: 'prefix',
    label: 'Invoice prefix',
    maxLength: 12,
    pattern: '[A-Za-z][A-Za-z0-9\\-]{0,11}',
    hint: 'Start with a letter. Use up to 12 letters, digits or dashes.',
  },
  {
    key: 'instructions',
    label: 'Payment instructions',
    maxLength: 200,
    hint: 'Leave out account numbers, IDs and private details.',
  },
]

function ProfileForm({
  projectId,
  open,
}: {
  projectId: string
  open: boolean
}) {
  const client = useQueryClient()
  const id = useId()
  const [edits, setEdits] = useState<Partial<BillingProfile>>({})
  const profile = useQuery({
    queryKey: ['time', 'billing-profile', projectId],
    queryFn: () => fetchBillingProfile(projectId),
    enabled: open,
    retry: false,
  })
  const save = useMutation({
    mutationFn: (value: BillingProfile) => saveBillingProfile(projectId, value),
    onSuccess: async () => {
      await Promise.all([
        profile.refetch(),
        client.invalidateQueries({
          queryKey: ['time', 'onboarding', projectId],
        }),
      ])
      setEdits({})
    },
  })

  if (!open) return null
  if (profile.isPending) {
    return <span role="status">Loading billing profile…</span>
  }
  const saved = profile.data
  if (
    profile.isError ||
    !saved ||
    fields.some(({ key }) => typeof saved[key] !== 'string')
  ) {
    return (
      <div className={time.addFoot}>
        <span className={time.errorText} role="alert">
          {profile.error?.message ?? 'The billing profile is incomplete.'}
        </span>
        <button
          type="button"
          className="lantern-btn small ghost"
          onClick={() => void profile.refetch()}
        >
          Retry
        </button>
      </div>
    )
  }
  const value = { ...saved, ...edits }
  const changed = fields.some(({ key }) => value[key] !== saved[key])
  const busy = save.isPending || profile.isFetching

  return (
    <form
      className={review.form}
      autoComplete="off"
      onSubmit={(event) => {
        event.preventDefault()
        if (changed && !busy) save.mutate(value)
      }}
    >
      <p className={review.hint}>
        Clients see these details on new invoices for this project. Issued
        invoices stay unchanged. All fields are optional.
      </p>
      <div className={styles.fields}>
        {fields.map(({ key, label, hint, ...input }) => (
          <div key={key} className={time.field}>
            <label className={time.fieldLabel} htmlFor={id + key}>
              {label}
            </label>
            <input
              {...input}
              id={id + key}
              className={time.input}
              aria-describedby={hint ? id + key + '-hint' : undefined}
              value={value[key]}
              disabled={save.isPending}
              onChange={(event) => {
                save.reset()
                setEdits({ ...edits, [key]: event.target.value })
              }}
            />
            {hint && (
              <span id={id + key + '-hint'} className={review.hint}>
                {hint}
              </span>
            )}
          </div>
        ))}
      </div>
      <div className={time.addFoot}>
        <button
          className="lantern-btn small"
          type="submit"
          disabled={busy || !changed}
        >
          {save.isPending ? 'Saving…' : 'Save billing profile'}
        </button>
        {changed && !save.isPending && (
          <button
            type="button"
            className="lantern-btn small ghost"
            onClick={() => {
              setEdits({})
              save.reset()
            }}
          >
            Cancel edits
          </button>
        )}
        {save.isError && (
          <span role="alert" className={time.errorText}>
            {save.error.message}
          </span>
        )}
        {save.isSuccess && <span role="status">Billing profile saved.</span>}
        {profile.isFetching && !save.isPending && (
          <span role="status">Checking billing profile…</span>
        )}
      </div>
    </form>
  )
}

export function BillingProfileEditor({ projectId }: { projectId: string }) {
  const [open, setOpen] = useState(false)
  return (
    <details
      className={`${project.disclosure} ${styles.editor}`}
      data-no-print="true"
      onToggle={(event) => setOpen(event.currentTarget.open)}
    >
      <summary>Billing profile</summary>
      <ProfileForm key={projectId} projectId={projectId} open={open} />
    </details>
  )
}
