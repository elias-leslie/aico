import { render, screen } from '@testing-library/react'
import { expect, it, vi } from 'vitest'
import { settingsPlaceAt } from '../frame/settings-places'
import { SettingsDialog } from './SettingsDialog'

vi.mock('next/navigation', () => ({
  useRouter: () => ({ push: vi.fn() }),
}))

it('brings the active section into view when a deep link mounts the dialog and when switching', () => {
  const original = HTMLElement.prototype.scrollIntoView
  const scroll = vi.fn()
  HTMLElement.prototype.scrollIntoView = scroll
  try {
    const dialog = (href: string) => {
      const place = settingsPlaceAt(href)
      if (!place) throw new Error(href)
      return <SettingsDialog place={place}>Page</SettingsDialog>
    }
    const { rerender } = render(dialog('/app'))
    expect(scroll.mock.contexts).toContain(
      screen.getByRole('link', { name: 'Phone app' }),
    )
    rerender(dialog('/grants'))
    expect(scroll.mock.contexts).toContain(
      screen.getByRole('link', { name: 'Agent access requests' }),
    )
  } finally {
    HTMLElement.prototype.scrollIntoView = original
  }
})
