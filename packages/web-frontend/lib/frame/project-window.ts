import type { MouseEvent } from 'react'
import { canOpenSideWindow } from '../utils/device'

const projectWindow = '/projects/window'

/** One desktop window per project. Keep the current tab, editor and unsaved
 * settings mounted when the same project is opened again. */
export function openProjectWindow(href: string): boolean {
  if (
    !canOpenSideWindow() ||
    window.location.pathname.replace(/\/$/, '') === projectWindow
  )
    return false
  const url = new URL(href, window.location.href)
  const id = url.searchParams.get('id')
  if (
    !id ||
    url.origin !== window.location.origin ||
    url.pathname !== '/projects'
  )
    return false
  try {
    const popup = window.open(
      '',
      'aico-project-' + encodeURIComponent(id),
      'popup,width=720,height=860',
    )
    if (!popup || popup === window || popup.closed) return false
    const current = new URLSearchParams(popup.location.search)
    popup.opener = window
    if (
      popup.location.pathname.replace(/\/$/, '') !== projectWindow ||
      current.get('id') !== id
    ) {
      popup.location.replace(projectWindow + url.search + url.hash)
    } else if (url.searchParams.has('settings')) {
      // Like Team, update App Router search params without reloading the window.
      for (const [name, value] of url.searchParams) current.set(name, value)
      if (current.toString() !== popup.location.search.slice(1))
        popup.history.replaceState(
          null,
          '',
          projectWindow + '?' + current + url.hash,
        )
    }
    popup.focus()
    return true
  } catch {
    // Popups may be blocked or the named window may have left this origin.
    return false
  }
}

export function followProject(event: MouseEvent<HTMLAnchorElement>) {
  if (
    event.metaKey ||
    event.ctrlKey ||
    event.shiftKey ||
    event.altKey ||
    event.button !== 0
  )
    return
  if (openProjectWindow(event.currentTarget.href)) event.preventDefault()
}
