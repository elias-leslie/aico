import type { ChatImage } from '@aico/shared/agent-file-path'
import { rawFileUrl } from './api/pane-files'
import { apiFetch } from './api-fetch'
import type { HistorySession } from './history'
import { currentConversation } from './hooks/use-session-context'
import { isMobileDevice } from './utils/device'

export { type ChatImage, isImagePath } from '@aico/shared/agent-file-path'

export type ImageSet = {
  history?: string
  session?: string
  mode?: string
  paths: string[]
  selected?: ChatImage
}

export function attachmentUrl(image: Exclude<ChatImage, string>): string {
  return `/api/chat/${encodeURIComponent(image.chat)}/images/${image.seq}/${image.index}`
}

export function picture(image: ChatImage, home?: string) {
  if (typeof image !== 'string') {
    const key = attachmentUrl(image)
    return {
      key,
      image,
      name: `Attachment ${image.seq}.${image.index + 1}`,
      src: key,
      path: null,
    }
  }
  const path = home && image.startsWith('~/') ? home + image.slice(1) : image
  const cut = path.lastIndexOf('/')
  const name = path.slice(cut + 1)
  return {
    key: path,
    image,
    name,
    path,
    src: path.startsWith('/')
      ? rawFileUrl(path.slice(0, cut) || '/', name)
      : null,
  }
}
export type Picture = ReturnType<typeof picture>

export function pictures(set: ImageSet, saved: ChatImage[], home?: string) {
  // Keep transcript order and insert live-only images at the next shared
  // link. A named image between two saved links belongs between them.
  const all = new Map<string, Picture>()
  for (const image of saved) {
    const item = picture(image, home)
    all.set(item.key, item)
  }
  const before = new Map<string, Picture[]>()
  const seen = new Set<string>()
  let pending: Picture[] = []
  for (const image of [...set.paths, ...(set.selected ? [set.selected] : [])]) {
    const item = picture(image, home)
    if (seen.has(item.key)) continue
    seen.add(item.key)
    if (all.has(item.key)) {
      before.set(item.key, pending)
      pending = []
    } else pending.push(item)
  }
  return [...all.values()]
    .flatMap((item) => [...(before.get(item.key) ?? []), item])
    .concat(pending)
}

export async function savedImages(
  set: ImageSet,
  signal: AbortSignal,
): Promise<ChatImage[]> {
  let id = set.history
  if (!id && set.session && set.mode !== 'shell') {
    const { items } = await apiFetch<{ items: HistorySession[] }>(
      `/api/history?${new URLSearchParams({ session: set.session })}`,
      { signal },
    )
    id = currentConversation(items, set.mode)?.id
  }
  if (!id) return []
  const result = await apiFetch<{ items: ChatImage[] }>(
    `/api/history/${encodeURIComponent(id)}/images`,
    { signal },
  )
  return result.items
}

const IMAGE_WINDOW = 'aico-images'
const IMAGE_SET = 'aico:chat-images'

/** The same window follows subsequent clicks, even from a narrow desktop chat.
 * The list stays in that window's session storage, out of URLs and browser history. */
export function openImageWindow(set: ImageSet, mobile = false): boolean {
  // Android and some webviews report no pointer at all. Use the same
  // device fallback from History, even without the live session's layout.
  if (
    window.matchMedia?.('(pointer: coarse)').matches ||
    ((mobile || isMobileDevice()) &&
      !window.matchMedia?.('(pointer: fine)').matches)
  )
    return false
  const popup = window.open('', IMAGE_WINDOW, 'popup,width=880,height=860')
  if (!popup) return false
  try {
    popup.sessionStorage.setItem(IMAGE_SET, JSON.stringify(set))
    // A reused named window must insert into the chat tab that last opened it.
    popup.opener = window
    if (
      popup.location.pathname === '/images' ||
      popup.location.pathname === '/images/'
    ) {
      popup.dispatchEvent(new Event(IMAGE_SET))
    } else {
      popup.location.replace('/images')
    }
    popup.focus()
    return true
  } catch {
    // A restricted browser or a previously navigated window. Never send the
    // list to another origin. The in-page viewer is still available.
    return false
  }
}

export function watchImageWindow(show: (set: ImageSet) => void) {
  function read() {
    const raw = sessionStorage.getItem(IMAGE_SET)
    if (raw) show(JSON.parse(raw))
  }
  window.addEventListener(IMAGE_SET, read)
  read()
  return () => window.removeEventListener(IMAGE_SET, read)
}
