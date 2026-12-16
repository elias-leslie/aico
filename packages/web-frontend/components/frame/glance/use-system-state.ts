'use client'

import {
  useBackupsGlance,
  useMachinesGlance,
  useRoutinesHead,
  useStatusGlance,
} from './glance-heads'
import type { GlanceHead, GlanceTone } from './glance-types'

const PENDING = 'Checking…'
const UNREADABLE = 'Couldn’t read'

export type SystemRowId = 'Status' | 'Backups' | 'Machines' | 'Routines'

export interface SystemChip {
  text: string
  tone: GlanceTone
}

export interface SystemState {
  /** What needs attention, each as the chip the collapsed line wears. */
  chips: SystemChip[]
  /** Something is still being read, so "all OK" is not yet known. */
  pending: boolean
  /** "4 of 8 machines up": the one fact the line keeps when all is well. */
  machines: string | null
  /** Notes (warnings alone) are a muted chip and count as neither warn nor failed. */
  worst: 'ok' | 'warn' | 'failed' | 'pending'
  /** Some section could not be read: what needs the owner is not known, not gone. */
  unread: boolean
  /** What needs the owner to act, by section; the section opens by itself only for these. */
  needs: Record<string, number>
  heads: Record<SystemRowId, GlanceHead>
}

/** "4 of 8 up" reads "4 of 8 machines up" beside the other words. */
function machinesWords(value: string | null): string {
  return (value ?? '').replace(/^(\d+ of \d+) up$/, '$1 machines up')
}

/** Status, Backups and Machines as one verdict: a problem in any of them is a chip on the collapsed line. */
export function useSystemState(): SystemState {
  const status = useStatusGlance()
  const backups = useBackupsGlance()
  const machines = useMachinesGlance()
  const routines = useRoutinesHead()
  const chips: SystemChip[] = []
  const pending = [status, backups, machines, routines].some(
    (head) => head.value === PENDING,
  )
  if (status.value !== PENDING) {
    if (status.problems === null)
      chips.push({ text: 'Status unreadable', tone: 'failed' })
    else if (status.problems > 0)
      chips.push({
        text: `Status ${status.value ?? status.problems}`,
        tone: status.tone ?? 'warn',
      })
  }
  if (backups.value !== PENDING && backups.tone && backups.tone !== 'ok')
    chips.push({
      text:
        backups.value === UNREADABLE
          ? 'Backups unreadable'
          : `Backups ${backups.value}`,
      tone: backups.tone,
    })
  if (machines.value !== PENDING && machines.tone)
    chips.push({
      text:
        machines.value === UNREADABLE
          ? 'Machines unreadable'
          : machinesWords(machines.value),
      tone: machines.tone,
    })
  if (routines.value !== PENDING && routines.tone && routines.tone !== 'ok')
    chips.push({
      text:
        routines.value === UNREADABLE
          ? 'Routines unreadable'
          : `Routines ${(routines.value ?? '').split(' · ').slice(1).join(' · ')}`,
      tone: routines.tone,
    })
  const up =
    machines.value &&
    machines.value !== UNREADABLE &&
    machines.value !== PENDING
  const loud = chips.filter((chip) => chip.tone !== 'off')
  const worst = loud.some((chip) => chip.tone === 'failed')
    ? 'failed'
    : loud.length
      ? 'warn'
      : pending
        ? 'pending'
        : 'ok'
  const needs: Record<string, number> = {}
  const heads = { Status: status, Backups: backups, Machines: machines }
  for (const [id, head] of Object.entries(heads))
    if (head.value !== PENDING && head.value !== UNREADABLE && head.needs)
      needs[id] = head.needs
  return {
    chips,
    pending,
    unread: chips.some((chip) => /unreadable$/.test(chip.text)),
    needs,
    machines: up ? machinesWords(machines.value) : null,
    worst,
    heads: {
      Status: status,
      Backups: backups,
      Machines: machines,
      Routines: routines,
    },
  }
}
