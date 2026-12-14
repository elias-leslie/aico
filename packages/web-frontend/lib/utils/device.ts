import { MOBILE_WIDTH_THRESHOLD } from '../constants/terminal'

/**
 * Check if we're on a mobile device (used for pull-to-refresh prevention)
 */
export function isMobileDevice(): boolean {
  if (typeof window === 'undefined') return false
  return (
    /Android|webOS|iPhone|iPad|iPod|BlackBerry|IEMobile|Opera Mini/i.test(
      navigator.userAgent,
    ) || window.innerWidth < MOBILE_WIDTH_THRESHOLD
  )
}

/** A snapped desktop can be narrow. Remote desktops and phone webviews can
 * both report no pointer, so fall back to the device and layout there. */
export function canOpenSideWindow(mobile = false): boolean {
  if (
    typeof window === 'undefined' ||
    window.matchMedia?.('(pointer: coarse)').matches
  )
    return false
  if (window.matchMedia?.('(pointer: fine)').matches) return true
  return !mobile && !isMobileDevice()
}
