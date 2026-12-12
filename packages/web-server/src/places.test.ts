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
