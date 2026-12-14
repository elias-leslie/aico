import { useLayoutEffect } from 'react'

const ADD_TO_DRAFT = 'aico:add-references'
type Insertion = {
  text: string
  result?: Promise<string>
}

/** Only the mounted, writable chat handles the request. Resolve it at click
 * time, even if the image window was opened from an older conversation. */
export function useDraftInsertion(
  name: string,
  insert?: (text: string) => Promise<boolean>,
) {
  useLayoutEffect(() => {
    if (!insert) return
    const receive = (event: Event) => {
      const detail = (event as CustomEvent<Insertion>).detail
      if (detail.result) return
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
  }, [name, insert])
}

/** A synchronous same-origin event goes to just the window that opened the
 * viewer. No broadcast to other tabs, queued input, Enter or chat send. */
export async function addToDraft(values: string[], standalone: boolean) {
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
