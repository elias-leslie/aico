import { expect, it, vi } from 'vitest'
import { handleAppLaunches } from './launch'

const origin = 'https://aico.example'
function installed() {
  const assign = vi.fn()
  const location = {
    origin,
    href: `${origin}/?session=current`,
    protocol: 'https:',
    assign,
  }
  const setConsumer = vi.fn()
  handleAppLaunches({ location, launchQueue: { setConsumer } })
  const launch = (targetURL?: string) =>
    setConsumer.mock.calls[0][0]({ targetURL })
  return { assign, launch, location }
}

it('keeps the session when reopening the app or receiving the initial launch again', () => {
  const { assign, launch, location } = installed()
  launch(`${origin}/`)
  launch(location.href)
  expect(assign).not.toHaveBeenCalled()
  expect(() => handleAppLaunches({ location })).not.toThrow()
})

it('follows shortcuts, session links and requests inside the existing window', () => {
  for (const path of [
    '/billing/log',
    '/notes',
    '/?ask=0123456789ab',
    '/?session=next',
    '/grants?request=abc',
    '/grants#approval-keys',
  ]) {
    const { assign, launch } = installed()
    launch(origin + path)
    expect(assign).toHaveBeenCalledExactlyOnceWith(origin + path)
  }
})

it('ignores invalid and off-site targets', () => {
  const { assign, launch } = installed()
  for (const target of [
    undefined,
    'invalid',
    'https://other.example',
    'blob:https://aico.example/id',
    'https://name@aico.example/notes',
  ])
    launch(target)
  expect(assign).not.toHaveBeenCalled()
})
