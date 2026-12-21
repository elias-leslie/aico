import { cleanup, fireEvent, render, screen } from '@testing-library/react'
import { afterEach, describe, expect, it, vi } from 'vitest'
import { PaneOverflowMenu } from '../PaneOverflowMenu'

const session = { id: 'main', name: 'Review', generation: 'run-1' }
const helper = {
  email: 'helper+vm@example.org',
  name: 'Alex',
  granted: false,
  expiresAt: null,
}
const endpoint = '/api/collab/users/helper%2Bvm%40example.org/session-control'
function list(granted = false) {
  return Response.json({
    generation: session.generation,
    collaborators: [
      { ...helper, email: 'other@example.org' },
      { ...helper, granted, expiresAt: granted ? Date.now() + 900_000 : null },
    ],
  })
}

function open() {
  render(<PaneOverflowMenu joinSession={session} isMobile />)
  fireEvent.click(screen.getByRole('button', { name: 'Session menu' }))
  fireEvent.click(screen.getByRole('menuitem', { name: 'Allow Join' }))
}

afterEach(() => {
  cleanup()
  vi.unstubAllGlobals()
})

describe('Allow Join in the session menu', () => {
  it.each([null, 15, 60])(
    'grants the chosen person %s minutes and stops sharing',
    async (minutes) => {
      const request = vi
        .fn()
        .mockResolvedValueOnce(list())
        .mockResolvedValueOnce(Response.json({ updated: true }))
        .mockResolvedValueOnce(list(true))
        .mockResolvedValueOnce(Response.json({ updated: true }))
        .mockResolvedValueOnce(list())
      vi.stubGlobal('fetch', request)
      open()
      const picker = await screen.findByRole('combobox', {
        name: 'Collaborator',
      })
      const duration = screen.getByRole('combobox', { name: 'Duration' })
      const allow = screen.getByRole('button', { name: 'Allow Join' })
      expect(picker).toHaveValue('')
      expect(allow).toBeDisabled()
      expect(duration).toHaveValue('')
      expect(screen.getByText(/signed-in tools/)).toBeVisible()
      if (minutes)
        fireEvent.change(duration, { target: { value: String(minutes) } })
      fireEvent.change(picker, { target: { value: helper.email } })
      expect(request).toHaveBeenCalledTimes(1)
      expect(request).toHaveBeenCalledWith(
        '/api/sessions/main/session-control',
        expect.objectContaining({ cache: 'no-store' }),
      )
      fireEvent.click(allow)
      expect(allow).toBeDisabled()
      const stop = await screen.findByRole('button', { name: 'Stop sharing' })
      expect(screen.getByRole('status')).toHaveTextContent(helper.email)
      expect(
        screen.getByRole('combobox', { name: 'Collaborator' }),
      ).toHaveValue('')
      expect(
        screen.getByRole('option', { name: /other@example.org/ }),
      ).toBeVisible()
      expect(screen.queryByRole('option', { name: /helper/ })).toBeNull()
      fireEvent.click(stop)
      await screen.findByRole('option', { name: /helper/ })
      expect(
        await screen.findByRole('combobox', { name: 'Collaborator' }),
      ).toHaveValue('')
      expect(request).toHaveBeenCalledTimes(5)
      for (const [index, grant] of [
        [1, true],
        [3, false],
      ] as const) {
        const [url, options] = request.mock.calls[index]!
        expect(url).toBe(endpoint)
        expect(options.method).toBe('POST')
        expect(JSON.parse(options.body)).toEqual({
          id: session.id,
          generation: session.generation,
          grant,
          ...(grant && { minutes }),
        })
      }
    },
  )

  it('never offers a replacement run under the same id', async () => {
    const request = vi.fn().mockResolvedValueOnce(
      Response.json({
        generation: 'other',
        collaborators: [helper],
      }),
    )
    vi.stubGlobal('fetch', request)
    open()
    expect(await screen.findByRole('alert')).toHaveTextContent(
      'session changed',
    )
    expect(screen.queryByRole('button', { name: 'Allow Join' })).toBeNull()
    expect(request).toHaveBeenCalledTimes(1)
  })

  it('refreshes a conflict without carrying forward the old choice', async () => {
    const request = vi
      .fn()
      .mockResolvedValueOnce(list())
      .mockResolvedValueOnce(new Response('', { status: 409 }))
      .mockResolvedValueOnce(
        Response.json({ generation: session.generation, collaborators: [] }),
      )
    vi.stubGlobal('fetch', request)
    open()
    const picker = await screen.findByRole('combobox', { name: 'Collaborator' })
    fireEvent.change(picker, { target: { value: helper.email } })
    fireEvent.click(screen.getByRole('button', { name: 'Allow Join' }))
    expect(await screen.findByRole('alert')).toHaveTextContent('access changed')
    fireEvent.click(screen.getByRole('button', { name: 'Refresh' }))
    expect(await screen.findByText(/No eligible collaborators/)).toBeVisible()
    expect(screen.queryByRole('button', { name: 'Allow Join' })).toBeNull()
    expect(request).toHaveBeenCalledTimes(3)
  })
})
