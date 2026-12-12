'use client'

import { useMutation, useQueryClient } from '@tanstack/react-query'
import { type ComponentProps, type ReactNode, useState } from 'react'
import styles from './OwnerBillingPanel.module.css'
import time from './ProjectTimeTab.module.css'
import review from './TimeReview.module.css'

export function Field({
  label,
  ...input
}: ComponentProps<'input'> & { label: string }) {
  return (
    <label>
      {label}
      <input className={time.input} required {...input} />
    </label>
  )
}

interface EditProps {
  children: ReactNode
  action?: ReactNode
  submit: (fields: FormData) => Promise<unknown>
  undo?: { label: string; confirm?: string; run: () => Promise<unknown> }
}

export function Editor({
  summary,
  ...props
}: EditProps & { summary: ReactNode }) {
  const [open, setOpen] = useState(false)
  return (
    <details
      className={review.row}
      open={open}
      onToggle={(event) => setOpen(event.currentTarget.open)}
    >
      <summary>{summary}</summary>
      {open && <EditForm {...props} close={() => setOpen(false)} />}
    </details>
  )
}

function EditForm({
  children,
  action,
  submit,
  undo,
  close,
}: EditProps & { close: () => void }) {
  const client = useQueryClient()
  const save = useMutation({
    mutationFn: (write: () => Promise<unknown>) => write(),
    gcTime: 0,
    onSuccess: async () => {
      // The overview and project records share payments, costs and reserve.
      await client.invalidateQueries({
        queryKey: ['time', 'invoices'],
        predicate: ({ queryKey }) => queryKey[3] === 'owner-billing',
      })
      close()
    },
  })
  return (
    <form
      autoComplete="off"
      onSubmit={(event) => {
        event.preventDefault()
        const fields = new FormData(
          event.currentTarget,
          (event.nativeEvent as SubmitEvent).submitter,
        )
        save.mutate(() => submit(fields))
      }}
    >
      <fieldset className={styles.fields} disabled={save.isPending}>
        {children}
        <button type="submit" className="lantern-btn small primary">
          {save.isPending ? 'Saving…' : 'Save'}
        </button>
        {action}
        <button type="button" className="lantern-btn small" onClick={close}>
          Cancel
        </button>
        {undo && (
          <button
            type="button"
            className={`lantern-btn small ${time.miniBtnDanger}`}
            onClick={() => {
              if (!undo.confirm || window.confirm(undo.confirm))
                save.mutate(undo.run)
            }}
          >
            {undo.label}
          </button>
        )}
      </fieldset>
      {save.isError && (
        <p className={time.errorText} role="alert">
          {save.error.message}
        </p>
      )}
    </form>
  )
}
