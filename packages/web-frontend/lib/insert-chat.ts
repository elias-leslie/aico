import { useLayoutEffect, useMemo } from 'react'

const ADD_TO_DRAFT = 'aico:add-references'
export type DraftTarget = { id: string; name: string; generation?: string }
type Insertion = {
  text: string
  target?: DraftTarget
  result?: Promise<string>
}

/** Capture the writable agent in this tab when the row menu opens. */
export function currentDraft(): DraftTarget | null {
  const targets: DraftTarget[] = []
  window.dispatchEvent(new CustomEvent(ADD_TO_DRAFT, { detail: { targets } }))
  return targets.length === 1 ? targets[0] : null
}

/** Only the mounted, writable chat handles the request. Resolve it at click
 * time, even if the image window was opened from an older conversation. */
export function useDraftInsertion(
  name: string,
  insert?: (text: string) => Promise<boolean>,
  id?: string | null,
  generation?: string,
) {
  const target = useMemo(
    () => (id ? { name, id, generation } : null),
    [name, id, generation],
  )
  useLayoutEffect(() => {
    if (!insert) return
    const receive = (event: Event) => {
      const detail = (
        event as CustomEvent<Insertion | { targets: DraftTarget[] }>
      ).detail
      if ('targets' in detail) {
        if (target) detail.targets.push(target)
        return
      }
      if (detail.result || (detail.target && detail.target !== target)) return
      detail.result = insert(detail.text).then((ok) => {
        if (!ok)
          throw new Error(
            'Couldn’t confirm the paste. Check the draft before adding it again.',
          )
        return name
      })
    }
    window.addEventListener(ADD_TO_DRAFT, receive)
    return () => window.removeEventListener(ADD_TO_DRAFT, receive)
  }, [name, insert, target])
}

/** A synchronous same-origin event goes to just the window that opened the
 * viewer. No broadcast to other tabs, queued input, Enter or chat send. */
export async function addToDraft(
  values: string[],
  standalone: boolean,
  recipient?: DraftTarget,
) {
  if (recipient && (standalone || recipient !== currentDraft()))
    throw new Error('The active draft changed. Open the session menu again.')
  if (
    !values.length ||
    values.some(
      (value) =>
        !value ||
        Array.from(value).some(
          (ch) => ch.charCodeAt(0) < 32 || ch.charCodeAt(0) === 127,
        ),
    )
  )
    throw new Error('This reference can’t be inserted. Use Copy instead.')
  const detail: Insertion = {
    target: recipient,
    text: values
      .map((v) => (/\s|["']/.test(v) ? JSON.stringify(v) : v))
      .join(' '),
  }
  const target = standalone ? window.opener : window
  try {
    if (target && !target.closed)
      target.dispatchEvent(new CustomEvent(ADD_TO_DRAFT, { detail }))
  } catch {
    // The chat window has navigated to another origin.
  }
  if (!detail.result)
    throw new Error('Open a chat you can type in and try again.')
  return detail.result
}
