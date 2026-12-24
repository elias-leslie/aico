import { expect, it, vi } from 'vitest'
import type { WidgetRow } from './catalog'
import { idleMaintenanceShell } from './engine-env'
import {
  cgroupProcessIds,
  processControlGroup,
  processEnvironment,
  processStartTime,
} from './procfs'

vi.mock('./procfs', async (original) => ({
  ...(await original<typeof import('./procfs')>()),
  processStartTime: vi.fn(() => 'before'),
  processControlGroup: vi.fn(() => '/user.slice/test.scope'),
  cgroupProcessIds: vi.fn(() => [123]),
  processEnvironment: vi.fn(
    () =>
      new Map([
        ['TETHER_AGENT_EXIT', '0'],
        ['SHELL', '/bin/bash'],
      ]),
  ),
}))
vi.mock('./engine-runtime', async (original) => ({
  ...(await original<typeof import('./engine-runtime')>()),
  supervisorExitDir: () => '/example',
}))
vi.mock('node:fs', async (original) => {
  const actual = await original<typeof import('node:fs')>()
  return {
    ...actual,
    readFileSync: (path: string, options: BufferEncoding) =>
      path === '/example/test.scope' ? 'exit 0' : actual.readFileSync(path, options),
    realpathSync: (path: string) => (path === '/proc/123/exe' ? '/bin/bash' : path),
  }
})

it('replaces only the unchanged clean fallback shell with no jobs in the managed pane scope', () => {
  const allowed = () =>
    idleMaintenanceShell({ scopeUnit: 'test.scope' } as WidgetRow, {
      pid: 123,
      startTime: 'before',
    })
  expect(allowed()).toBe(true)
  vi.mocked(cgroupProcessIds).mockReturnValueOnce([123, 456])
  expect(allowed()).toBe(false)
  vi.mocked(processControlGroup).mockReturnValueOnce('/user.slice/other.scope')
  expect(allowed()).toBe(false)
  vi.mocked(processStartTime).mockReturnValueOnce('changed')
  expect(allowed()).toBe(false)
  vi.mocked(processEnvironment).mockReturnValueOnce(new Map([['TETHER_AGENT_EXIT', '1']]))
  expect(allowed()).toBe(false)
  vi.mocked(processEnvironment).mockReturnValueOnce(null)
  expect(allowed()).toBe(false)
  vi.mocked(processEnvironment).mockReturnValueOnce(
    new Map([
      ['TETHER_AGENT_EXIT', '0'],
      ['SHELL', '/bin/sh'],
    ]),
  )
  expect(allowed()).toBe(false)
})
