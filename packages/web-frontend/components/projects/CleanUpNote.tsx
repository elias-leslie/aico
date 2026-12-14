import { Sparkles } from 'lucide-react'
import { useState } from 'react'
import { apiFetch } from '@/lib/api-fetch'
import css from './MonthlyBilling.module.css'

export function CleanUpNote({
  project,
  note,
  apply,
  max = 2000,
  disabled,
}: {
  project: string
  note: string
  apply: (value: string) => void
  max?: number
  disabled?: boolean
}) {
  const [pending, setPending] = useState(false)
  const [result, setResult] = useState<{
    original: string
    text?: string
    error?: string
  }>()
  const preview = result?.original === note ? result : undefined
  if (!note.trim()) return null
  const clean = async () => {
    setPending(true)
    setResult(undefined)
    try {
      const { note: text } = await apiFetch<{ note: string }>(
        '/api/time/projects/' + encodeURIComponent(project) + '/clean-note',
        {
          method: 'POST',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify({ note }),
        },
        'Couldn’t clean up the note. Your text is unchanged.',
      )
      setResult({ original: note, text })
    } catch (err) {
      setResult({ original: note, error: (err as Error).message })
    } finally {
      setPending(false)
    }
  }
  return (
    <div className={css.cleanup}>
      {preview?.text ? (
        <>
          <p role="status">{preview.text}</p>
          {preview.text.length > max && (
            <small>This suggestion is too long for this field.</small>
          )}
          <div className={css.buttons}>
            <button
              type="button"
              disabled={disabled || preview.text.length > max}
              className="lantern-btn small"
              onClick={() => {
                if (preview.text) apply(preview.text)
                setResult(undefined)
              }}
            >
              Use suggestion
            </button>
            <button
              type="button"
              className="lantern-btn small ghost"
              onClick={() => setResult(undefined)}
            >
              Discard
            </button>
          </div>
        </>
      ) : (
        <>
          <button
            type="button"
            className="lantern-btn small ghost"
            disabled={disabled || pending}
            onClick={() => void clean()}
          >
            <Sparkles size={14} />{' '}
            {pending ? 'Cleaning up…' : 'Clean up with AI'}
          </button>
          {preview?.error && <p role="alert">{preview.error}</p>}
        </>
      )}
    </div>
  )
}
