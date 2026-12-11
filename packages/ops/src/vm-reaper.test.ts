import type { LoginCaller } from '@aico/fleet/logins'
import { beforeEach, describe, expect, it, vi } from 'vitest'
import { routeOp } from './vm'

const run = vi.hoisted(() => ({
  caller: {} as LoginCaller,
  unit: '',
  id: 'test-run',
  read: vi.fn<(name: string, caller: LoginCaller, action: string) => Promise<Buffer>>(),
}))
vi.mock('@aico/fleet/logins-client', () => ({
  LoginClient: class {
    value = run.read
  },
}))
vi.mock('@aico/fleet/logins-cli', () => ({ loginCaller: () => run.caller }))
vi.mock('@aico/fleet/logins', () => ({ loginMachine: () => run.caller.machine }))
vi.mock('node:fs', async (original) => {
  const fs = await original<typeof import('node:fs')>()
  return {
    ...fs,
    readFileSync(path: string, encoding: BufferEncoding) {
      if (path === '/proc/self/cgroup') return `0::/user.slice/app.slice/${run.unit}\n`
      if (path === '/fixture/job-runs/bugout-lab-guest-reaper.run') return `${run.id}\n`
      return fs.readFileSync(path, encoding)
    },
  }
})

const env = {
  AICO_DATA_DIR: '/fixture',
  AICO_JOB_KIND: 'bugout-lab-guest-reaper',
  AICO_JOB_RUN_ID: 'test-run',
}
const inventory = { ids: ['120', '121', '123', '124'], storage: 'local-lvm' }
const reset = { name: 'neri-gitlab', snapshot: 'clean-neri-gitlab' }

// Stop at the actual Logins boundary, before any credential or network I/O.
async function callerFor(
  op: string,
  id?: string,
  args?: Record<string, unknown>,
  job: NodeJS.ProcessEnv = env,
) {
  const read = run.read.mockRejectedValue(new Error('fixture'))
  await expect(routeOp(job)(op, id, args)).rejects.toThrow('unavailable in Aico Logins')
  expect(read).toHaveBeenCalledExactlyOnceWith('proxmox-vm', expect.anything(), 'VM operation')
  return read.mock.calls[0][1]
}

describe('scheduled lab VM operations', () => {
  beforeEach(() => {
    run.read.mockClear()
    run.caller = { machine: 'davion-sidarli', project: 'bugout', role: 'agent' }
    run.unit = 'aico-job-bugout-lab-guest-reaper.service'
  })

  it.each([
    ['observe', undefined, inventory],
    ['reset', '121', reset],
    ['reset', '123', { name: 'neri-wordpress-core', snapshot: 'clean-neri-wordpress-core' }],
    [
      'reset',
      '124',
      { name: 'neri-woocommerce-multisite', snapshot: 'clean-woocommerce-multisite' },
    ],
  ] as const)(
    'uses the local service identity for %s only within the active job',
    async (op, id, args) => {
      const caller = await callerFor(op, id, args)
      expect(caller).toEqual({ role: 'agent', machine: 'davion-sidarli' })
      expect(run.caller.project).toBe('bugout')
    },
  )

  it.each([
    ['start', '121', {}],
    ['list_vms', undefined, {}],
    ['observe', undefined, { ...inventory, ids: ['121', '999'] }],
    ['observe', undefined, { ...inventory, storage: 'other' }],
    ['reset', '120', reset],
    ['reset', '121', { ...reset, name: 'other' }],
    ['reset', '121', { ...reset, snapshot: 'other' }],
  ] as const)('keeps project scope for %s %s %j', async (op, id, args) => {
    expect(await callerFor(op, id, args)).toEqual(run.caller)
  })

  it.each([
    { AICO_JOB_KIND: 'other' },
    { AICO_JOB_RUN_ID: 'stale' },
    { AICO_JOB_RUN_ID: undefined },
  ])('requires the live scheduler run %j', async (override) => {
    expect(await callerFor('observe', undefined, inventory, { ...env, ...override })).toEqual(
      run.caller,
    )
  })

  it('rejects a copied environment outside the job unit', async () => {
    run.unit = 'other.service'
    expect(await callerFor('observe', undefined, inventory)).toEqual(run.caller)
  })

  it.each([
    { session: 'interactive' },
    { collaborator: true },
    { role: 'hunting' },
    { project: 'other' },
    { machine: 'other' },
  ])('preserves the original caller for %j', async (extra) => {
    run.caller = { ...run.caller, ...extra }
    expect(await callerFor('observe', undefined, inventory)).toEqual(run.caller)
  })
})
