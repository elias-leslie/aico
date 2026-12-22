interface AppWindow {
  location: Pick<Location, 'href' | 'origin' | 'protocol' | 'assign'>
  launchQueue?: {
    setConsumer(consume: (launch: { targetURL?: string }) => void): void
  }
}

/** Chrome focuses the existing app. Keep its session on an icon click, but
 * follow explicit links normally so load-time handlers (asks, grants and
 * sign-in redirects) see the complete destination. */
export function handleAppLaunches(
  { launchQueue, location }: AppWindow,
  onReuse?: () => void,
) {
  launchQueue?.setConsumer(({ targetURL }) => {
    if (!targetURL || !URL.canParse(targetURL)) return
    const url = new URL(targetURL)
    if (
      url.origin !== location.origin ||
      url.protocol !== location.protocol ||
      url.username ||
      url.password
    )
      return
    if (url.href === location.href || url.href === `${location.origin}/`) {
      onReuse?.()
      return
    }
    location.assign(url.href)
  })
}
