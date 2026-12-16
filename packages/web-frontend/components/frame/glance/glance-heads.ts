'use client'

import { groupBySource } from '@/lib/backups'
import { quotaGlances } from '@/lib/frame/quota'
import { useBackups } from '@/lib/hooks/use-backups'
import { useClock } from '@/lib/hooks/use-clock'
import { useHosts } from '@/lib/hooks/use-hosts'
import { useRoutines } from '@/lib/hooks/use-routines'
import { useStatus } from '@/lib/hooks/use-status'
import { useUsage } from '@/lib/hooks/use-usage'
import { buildMachines, type Machine, type Machines } from '@/lib/machines'
import { headOf } from '@/lib/routines'
import { isProblem, plural } from '@/lib/status'
import type { GlanceHead } from './glance-types'

const PENDING = 'Checking…'
const UNREADABLE = 'Couldn’t read'
const LOW_PERCENT = 15
const DOWN: readonly Machine['up'][] = ['late', 'unreachable', 'failed']

/** Status for the collapsed row: the problem count as a chip of the worst state, or why there is none to
 * show. Warnings alone get a muted chip; `needs` counts what the owner must act on. */
export function useStatusGlance(): GlanceHead & { problems: number | null } {
  const { view, loading } = useStatus()
  const problems = view?.summary.problems ?? null
  if (problems === null)
    return {
      problems,
      value: loading ? PENDING : UNREADABLE,
      tone: loading ? null : 'failed',
    }
  if (problems === 0) return { problems, value: 'All healthy', tone: 'ok' }
  const needs = view?.summary.needs ?? 0
  // Warnings alone wear a muted chip; the word stays "problems", as on Status and the side list.
  if (view && view.summary.counts.warn === problems)
    return { problems, value: plural(problems, 'problem'), tone: 'off', needs }
  const worst = view?.summary.top[0]?.shown
  return {
    problems,
    needs,
    value: plural(problems, 'problem'),
    tone: worst && isProblem(worst) ? worst : 'warn',
  }
}

/** Backups for the heading: "All current", or how many sources are late or failed; why, when it is not known. */
export function useBackupsGlance(): GlanceHead {
  const { entries, loading } = useBackups()
  if (!entries)
    return loading
      ? { value: PENDING, tone: null }
      : { value: UNREADABLE, tone: 'failed' }
  if (entries.length === 0) return { value: 'None registered', tone: null }
  const groups = groupBySource(entries)
  const failed = groups.filter((group) => group.state === 'failed').length
  const lateOnes = groups.filter((group) => group.state === 'warn').length
  if (failed + lateOnes === 0) return { value: 'All current', tone: 'ok' }
  return {
    value: [
      failed ? `${failed} failed` : '',
      lateOnes ? `${lateOnes} late` : '',
    ]
      .filter(Boolean)
      .join(' · '),
    tone: 'failed',
    needs: failed + lateOnes,
  }
}

/** Every machine once, from Status and the session hosts; null while neither has answered. The heading's
 * count needs no Proxmox read, so it does not ask for one. */
function useCountedMachines(): { list: Machines | null; loading: boolean } {
  const status = useStatus()
  const hosts = useHosts()
  const now = useClock(60_000)
  const hostsKnown = !hosts.isError || hosts.hosts.length > 0
  const loading = (status.loading && !status.view) || hosts.isLoading
  const list = loading
    ? null
    : buildMachines(status.view, hostsKnown ? hosts.hosts : null, now)
  return { list, loading }
}

/** Machines for the heading: "5 of 8 up", amber when one is starting or not answering; why, when it is not known.
 * Only a machine that should be up and is not answering, unreachable or failed needs the owner. */
export function useMachinesGlance(): GlanceHead {
  const { list, loading } = useCountedMachines()
  if (loading) return { value: PENDING, tone: null }
  if (!list || list.partial) return { value: UNREADABLE, tone: 'unknown' }
  const total = list.machines.length
  const up = list.machines.filter((machine) => machine.up === 'on').length
  const off = list.machines.filter((machine) => machine.up === 'off').length
  const down = list.machines.filter((machine) =>
    DOWN.includes(machine.up),
  ).length
  return {
    value: `${up} of ${total} up`,
    tone: up + off < total ? 'warn' : null,
    needs: down,
  }
}

/** The collapsed row's value beside "Routines": "12 routines · 1 failed"; why, when it is not known. */
export function useRoutinesHead(): {
  value: string | null
  tone: 'ok' | 'warn' | 'failed' | 'unknown' | null
} {
  const { routines, loading, failed } = useRoutines()
  if (loading) return { value: PENDING, tone: null }
  if (failed || !routines) return { value: UNREADABLE, tone: 'unknown' }
  if (routines.length === 0) return { value: 'None yet', tone: null }
  return headOf(routines)
}

/** Quota for the heading: the lowest amount left across subscriptions, or which are used up; amber when low. */
export function useQuotaGlance(): GlanceHead {
  const { report, loading, failed } = useUsage()
  const glances = quotaGlances(report)
  if (glances.length === 0)
    return loading
      ? { value: PENDING, tone: null }
      : failed
        ? { value: UNREADABLE, tone: 'failed' }
        : { value: 'No reports yet', tone: null }
  const usedUp = glances.filter(
    (glance) =>
      glance.state === 'used_up' ||
      Boolean(glance.pools?.some((pool) => pool.state === 'used_up')),
  )
  const unknown = glances.filter((glance) => glance.state === 'unknown').length
  const lefts = glances.flatMap((glance) => {
    if (glance.pools?.length) {
      return glance.pools.flatMap((pool) =>
        pool.state === 'left' && pool.left !== null ? [pool.left] : [],
      )
    }
    return glance.state === 'left' && glance.left !== null ? [glance.left] : []
  })
  // One by name ("OpenCode Go used up"); more as a count of subscriptions.
  if (usedUp.length)
    return {
      value:
        usedUp.length === 1
          ? `${usedUp[0]?.name} used up`
          : `${usedUp.length} subscriptions used up`,
      tone: 'warn',
    }
  if (lefts.length) {
    const low = Math.min(...lefts)
    return {
      value: `${low}% left`,
      tone: low <= LOW_PERCENT || unknown > 0 ? 'warn' : null,
    }
  }
  if (unknown) return { value: 'Unknown', tone: 'unknown' }
  if (glances.some((glance) => glance.state === 'activity'))
    return { value: 'Bonus pool', tone: null }
  if (glances.some((glance) => glance.state === 'no_plan'))
    return { value: 'No plan', tone: null }
  return { value: 'On credits', tone: null }
}
