import {
  cleanup,
  fireEvent,
  render,
  screen,
  waitFor,
} from '@testing-library/react'
import { afterEach, describe, expect, it, vi } from 'vitest'
import { SessionControl } from './SessionControl'

const email = 'helper+vm@example.org'
const endpoint = '/api/collab/users/helper%2Bvm%40example.org/session-control'
const session = {
  id: 'main',
  generation: 'instance-1',
  name: 'Review the preview',
  project: 'seeyousunday',
  host: 'collab-guest',
  granted: false,
}

function list(...sessions: (typeof session)[]) {
  return Response.json({ sessions })
}

afterEach(() => {
  cleanup()
  vi.unstubAllGlobals()
})

describe('Join one session', () => {
  it('needs an explicit choice, shares only the selected instance, then revokes it', async () => {
    const other = { ...session, id: 'other', host: 'collab-other' }
    const request = vi
      .fn()
      .mockResolvedValueOnce(list(other, session))
      .mockResolvedValueOnce(Response.json({ updated: true }))
      .mockResolvedValueOnce(list(other, { ...session, granted: true }))
      .mockResolvedValueOnce(Response.json({ updated: true }))
      .mockResolvedValueOnce(list(other, session))
    vi.stubGlobal('fetch', request)
    render(<SessionControl email={email} />)
    expect(screen.getByText(/Loading sessions/)).toBeVisible()
    const picker = await screen.findByRole('combobox')
    expect(picker).toHaveValue('')
    expect(
      screen.getByRole('option', {
        name: /Review the preview.*seeyousunday.*collab-guest/,
      }),
    ).toBeVisible()
    const allow = screen.getByRole('button', { name: /Allow Join/ })
    expect(allow).toBeDisabled()
    fireEvent.change(picker, { target: { value: session.id } })
    expect(allow).toHaveAccessibleDescription(
      /Review the preview.*seeyousunday.*collab-guest/,
    )
    expect(request).toHaveBeenCalledTimes(1)
    expect(request).toHaveBeenCalledWith(
      endpoint,
      expect.objectContaining({ cache: 'no-store' }),
    )
    fireEvent.click(allow)
    expect(allow).toBeDisabled()
    const stop = await screen.findByRole('button', {
      name: /Stop sharing.*Review the preview/,
    })
    expect(screen.getByRole('combobox')).toHaveValue('')
    expect(request).toHaveBeenCalledTimes(3)
    fireEvent.click(stop)
    await waitFor(() => expect(request).toHaveBeenCalledTimes(5))
    await waitFor(() =>
      expect(screen.queryByRole('button', { name: /Stop sharing/ })).toBeNull(),
    )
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
      })
    }
  })

  it('distinguishes an unavailable list from an empty one and can refresh without a grant', async () => {
    const request = vi
      .fn()
      .mockRejectedValueOnce(new TypeError('offline'))
      .mockResolvedValueOnce(list())
      .mockResolvedValueOnce(list(session))
    vi.stubGlobal('fetch', request)
    render(<SessionControl email={email} />)
    expect(await screen.findByRole('alert')).toHaveTextContent(/load sessions/i)
    fireEvent.click(screen.getByRole('button', { name: /Refresh/ }))
    expect(await screen.findByText(/No active sessions/)).toBeVisible()
    fireEvent.click(screen.getByRole('button', { name: /Refresh/ }))
    expect(await screen.findByRole('combobox')).toHaveValue('')
    expect(request).toHaveBeenCalledTimes(3)
  })

  it('keeps Stop sharing available when the live session list is unavailable', async () => {
    const request = vi
      .fn()
      .mockResolvedValueOnce(
        Response.json({
          sessions: [
            { ...session, granted: true },
            { ...session, id: 'stale' },
          ],
          unavailable: true,
        }),
      )
      .mockResolvedValueOnce(Response.json({ updated: true }))
      .mockResolvedValueOnce(Response.json({ sessions: [], unavailable: true }))
      .mockResolvedValueOnce(list(session))
    vi.stubGlobal('fetch', request)
    render(<SessionControl email={email} />)
    const stop = await screen.findByRole('button', { name: /Stop sharing/ })
    expect(screen.getByText(/can still stop sharing/)).toBeVisible()
    expect(screen.queryByRole('combobox')).toBeNull()
    fireEvent.click(stop)
    expect(
      await screen.findByText(
        'Couldn’t load live sessions. Refresh to see new sessions.',
      ),
    ).toBeVisible()
    expect(screen.queryByText(/No active sessions/)).toBeNull()
    expect(screen.queryByRole('button', { name: /Stop sharing/ })).toBeNull()
    expect(JSON.parse(request.mock.calls[1]?.[1].body)).toEqual({
      id: session.id,
      generation: session.generation,
      grant: false,
    })
    fireEvent.click(screen.getByRole('button', { name: /Refresh/ }))
    expect(await screen.findByRole('combobox')).toHaveValue('')
    expect(screen.queryByText(/load live sessions/)).toBeNull()
  })

  it('does not retry or silently grant access to a replacement session', async () => {
    const request = vi
      .fn()
      .mockResolvedValueOnce(list(session))
      .mockResolvedValueOnce(
        Response.json({ detail: 'Session ended.' }, { status: 409 }),
      )
      .mockResolvedValueOnce(list({ ...session, generation: 'replacement' }))
    vi.stubGlobal('fetch', request)
    render(<SessionControl email={email} />)
    fireEvent.change(await screen.findByRole('combobox'), {
      target: { value: session.id },
    })
    fireEvent.click(screen.getByRole('button', { name: /Allow Join/ }))
    expect(await screen.findByRole('alert')).toHaveTextContent(
      /session or its access changed/i,
    )
    fireEvent.click(screen.getByRole('button', { name: /Refresh/ }))
    expect(await screen.findByRole('combobox')).toHaveValue('')
    expect(screen.getByRole('button', { name: /Allow Join/ })).toBeDisabled()
    expect(request).toHaveBeenCalledTimes(3)
  })

  it('drops the choice when switching collaborators even if they share the same projects', async () => {
    const request = vi
      .fn()
      .mockResolvedValueOnce(list(session))
      .mockResolvedValueOnce(list(session))
    vi.stubGlobal('fetch', request)
    const { rerender } = render(<SessionControl email={email} />)
    fireEvent.change(await screen.findByRole('combobox'), {
      target: { value: session.id },
    })
    rerender(<SessionControl email="second@example.org" />)
    expect(await screen.findByRole('combobox')).toHaveValue('')
    expect(screen.getByRole('button', { name: /Allow Join/ })).toBeDisabled()
    expect(request.mock.calls[1]?.[0]).toBe(
      '/api/collab/users/second%40example.org/session-control',
    )
  })

  it('disambiguates matching names on one VM and locks actions during permission changes', async () => {
    const request = vi
      .fn()
      .mockResolvedValueOnce(
        list(session, { ...session, id: 'other', granted: true }),
      )
    vi.stubGlobal('fetch', request)
    const { rerender } = render(<SessionControl email={email} />)
    const picker = await screen.findByRole('combobox')
    expect(
      screen.getByRole('option', { name: /Review the preview \(main\)/ }),
    ).toBeVisible()
    fireEvent.change(picker, { target: { value: session.id } })
    rerender(<SessionControl email={email} disabled />)
    expect(picker).toBeDisabled()
    expect(screen.getByRole('button', { name: /Allow Join/ })).toBeDisabled()
    expect(
      screen.getByRole('button', { name: /Stop sharing.*\(other\)/ }),
    ).toBeDisabled()
    expect(request).toHaveBeenCalledTimes(1)
  })
})
