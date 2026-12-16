import { StatusStore } from '@aico/status'
import type { Place } from '@aico/tasks'
import { expect, it, vi } from 'vitest'
import { Places } from './places'

it('a project cannot power a guest converted to a template, even by its original id', async () => {
  const place: Place = {
    kind: 'vm',
    id: 100,
    label: 'Guest',
    machine: 'test',
    intent: 'on-demand',
    power: true,
  }
  const guest = {
    type: 'qemu' as const,
    node: 'node',
    vmid: 100,
    name: 'test',
    status: 'stopped',
    uptime: 0,
    maxmem: 0,
    maxcpu: 0,
    template: false,
  }
  const guests = { list: async () => [{ ...guest }], act: vi.fn(), setOnboot: vi.fn() }
  const status = new StatusStore(':memory:')
  const places = new Places({
    guests,
    declared: () => [place],
    machine: 'here',
    pollMs: 100,
    busyMs: 100,
    status,
  })
  await places.refresh()
  guest.template = true
  await expect(places.power(place, 'start')).rejects.toMatchObject({ status: 422 })
  await expect(places.setAutostart(100, true)).rejects.toMatchObject({ status: 422 })
  expect(places.view(place).power).toBe(false)
  expect(places.guestList().guests).toEqual([])
  expect(guests.act).not.toHaveBeenCalled()
  expect(guests.setOnboot).not.toHaveBeenCalled()
  status.close()
})

it('keeps an undeclared stopped guest quiet even if its report expires and Proxmox becomes unavailable', async () => {
  const status = new StatusStore(':memory:')
  const list = vi
    .fn()
    .mockResolvedValueOnce([
      {
        type: 'lxc',
        node: 'node',
        vmid: 140,
        name: 'extra',
        status: 'stopped',
        uptime: 0,
        template: false,
      },
    ])
    .mockRejectedValueOnce(new Error('offline'))
  const places = new Places({
    guests: { list, act: vi.fn(), setOnboot: vi.fn() },
    declared: () => [],
    machine: 'here',
    pollMs: 100,
    busyMs: 100,
    status,
  })
  await places.refresh()
  status.upsert([
    {
      id: 'extra/site',
      kind: 'service',
      what: 'Site',
      machine: 'extra',
      state: 'failed',
      meaning: 'Old report',
      next_run: new Date(0).toISOString(),
    },
  ])
  await places.refresh()
  expect(status.read().rows[0]?.shown).toBe('off')
  expect(status.read().summary.problems).toBe(0)
  status.close()
})

it('batches Proxmox observed power updates and reuses preloaded expectedOff snapshots', async () => {
  const status = new StatusStore(':memory:')
  const batchSpy = vi.spyOn(status, 'setObservedPowers')
  const singleSpy = vi.spyOn(status, 'setObservedPower')
  const expectedOffSpy = vi.spyOn(status, 'expectedOff')
  const guests = {
    list: async () => [
      {
        type: 'lxc' as const,
        node: 'pve',
        vmid: 101,
        name: 'g1',
        status: 'stopped',
        uptime: 0,
        maxmem: 0,
        maxcpu: 0,
        template: false,
      },
      {
        type: 'lxc' as const,
        node: 'pve',
        vmid: 102,
        name: 'g2',
        status: 'stopped',
        uptime: 0,
        maxmem: 0,
        maxcpu: 0,
        template: false,
      },
      {
        type: 'qemu' as const,
        node: 'pve',
        vmid: 103,
        name: 'g3',
        status: 'running',
        uptime: 120,
        maxmem: 0,
        maxcpu: 0,
        template: false,
      },
    ],
    act: vi.fn(),
    setOnboot: vi.fn(),
  }
  const declared: [Place, Place, Place] = [
    { kind: 'ct', id: 101, label: 'G1', machine: 'g1', intent: 'on-demand', power: true },
    { kind: 'ct', id: 102, label: 'G2', machine: 'g2', intent: 'on-demand', power: true },
    { kind: 'vm', id: 103, label: 'G3', machine: 'g3', intent: 'always', power: true },
  ]
  const places = new Places({
    guests,
    declared: () => declared,
    machine: 'here',
    pollMs: 100,
    busyMs: 100,
    status,
  })
  await places.refresh()
  expect(batchSpy).toHaveBeenCalledTimes(1)
  expect(batchSpy.mock.calls[0]?.[0]).toHaveLength(3)
  expect(singleSpy).not.toHaveBeenCalled()

  expectedOffSpy.mockClear()
  const off = places.expectedOffSnapshot()
  expect(expectedOffSpy).toHaveBeenCalledTimes(1)
  expect(places.view(declared[0], off).state).toBe('stopped')
  expect(places.view(declared[1], off).state).toBe('stopped')
  expect(places.view(declared[2], off).state).toBe('running')
  expect(expectedOffSpy).toHaveBeenCalledTimes(1)
  status.close()
})
