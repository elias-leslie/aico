// Settings > Notifications: one row per notification type (packages/notify types.ts), each with a
// phone and a desktop switch and what fired in the last week.
//
//   GET  /api/notifications                  {types: [...], fixed: [...]}
//   GET  /api/notifications/recent?type=ID   the type's recent notices, with why each went out
//   PUT  /api/notifications/choice           {type, channel, on}: saved at once, read by the door
//   GET  /api/notifications/phone-off        loopback: the types Proxmox's sender keeps off the phone
//
// Every switch the owner flips is saved as flipped, and beats the rule from then on.

import {
  CHANNELS,
  describeType,
  headedToPhone,
  NOTICE_TYPES,
  type NoticeChannel,
  type NotifyStore,
  popsUp,
  type StoredNotice,
  typeOf,
  validTypeId,
} from '@aico/notify'
import { builtinSource } from './builtin-monitors'
import { fromThisMachine } from './guard'
import { objectBody, type Router } from './http'
import { HttpError } from './tether'

const WEEK_MS = 7 * 86_400_000
const RECENT_MAX = 20
const PAUSED = 'Paused. Resume this check in Monitoring to change alerts.'

// The phone raises these itself. Keep the existing "fixed" response field for old web clients.
const PHONE_LOCAL = [
  {
    id: 'phone-home-alarm',
    label: 'Home unreachable alarm',
    hint: 'The phone checks whether home answers. This controls both outage and recovery alerts.',
  },
  {
    id: 'phone-update',
    label: 'App update ready',
    hint: 'The phone lets you know when an update needs your help to install.',
  },
  {
    id: 'phone-pairing',
    label: 'Phone pairing problem',
    hint: 'The phone lets you know when it can’t read an alert.',
  },
] as const

export function phoneLocalOff(store: Pick<ChoiceStore, 'noticeChoices'>) {
  const choices = store.noticeChoices()
  return PHONE_LOCAL.filter(({ id }) => choices.get(id)?.phone === false).map(({ id }) => id)
}

export interface ChoiceStore {
  noticeChoices(): Map<string, { phone: boolean | null; desktop: boolean | null }>
  setNoticeChoice(type: string, channel: NoticeChannel, value: boolean): void
}

export interface NotificationDeps {
  notify: Pick<NotifyStore, 'since'>
  choices: ChoiceStore
  sites: () => { id: string; title: string; enabled: boolean }[]
  now?: () => number
}

/** A notice that fired: an `ok` only ends an earlier one. */
const fired = ({ notice }: StoredNotice) => notice.severity !== 'ok'

/** What the rule does for a type: the table's word, or for a sender it doesn't name, its notices'. */
function ruleDefault(id: string, week: readonly StoredNotice[], channel: NoticeChannel): boolean {
  if (NOTICE_TYPES.some((type) => type.id === id)) return describeType(id)[channel]
  return week.some(({ notice }) =>
    channel === 'phone'
      ? notice.push === 'phone' || notice.phone_silenced !== undefined
      : popsUp(notice),
  )
}

function typeRows(deps: NotificationDeps, now: number, saved = deps.choices.noticeChoices()) {
  const byType = new Map<string, StoredNotice[]>()
  for (const stored of deps.notify.since(now - WEEK_MS)) {
    const id = typeOf(stored.notice)
    let list = byType.get(id)
    if (!list) {
      list = []
      byType.set(id, list)
    }
    list.push(stored)
  }
  const named = NOTICE_TYPES.map((type) => type.id)
  const sites = new Map(deps.sites().map((site) => [site.id, site]))
  const senders = [...new Set([...byType.keys(), ...saved.keys(), ...sites.keys()])]
    // An old warning or a choice from a standby must not revive a removed check.
    .filter((id) => !builtinSource(id) || sites.has(id))
    .filter((id) => !named.includes(id) && validTypeId(id))
    .sort()
  return [...named, ...senders].map((id) => {
    const type = describeType(id)
    const site = sites.get(id)
    const paused = site?.enabled === false && !!builtinSource(id)
    const week = byType.get(id) ?? []
    const switchFor = (channel: NoticeChannel) => {
      const chosen = saved.get(id)?.[channel] ?? null
      return { on: !paused && (chosen ?? ruleDefault(id, week, channel)), chosen: chosen !== null }
    }
    const firing = week.filter(fired)
    return {
      id,
      label: site ? `Site checks · ${site.title}` : type.label,
      hint: paused ? PAUSED : type.hint,
      phone: switchFor('phone'),
      desktop: switchFor('desktop'),
      fired: firing.length,
      phoned: firing.filter(headedToPhone).length,
    }
  })
}

function phoneWord(stored: StoredNotice): string {
  const { notice, deliveries } = stored
  if (notice.phone_silenced) return 'silenced'
  if (notice.push !== 'phone') return 'none'
  if (deliveries.some((delivery) => delivery.state === 'sent')) return 'sent'
  if (deliveries.some(({ state }) => state === 'pending' || state === 'sending')) return 'queued'
  if (deliveries.some((delivery) => delivery.state === 'unsure')) return 'unsure'
  return deliveries.length ? 'failed' : 'none'
}

/** Why a notice went where it went, in words that match what happened to it. */
function whyWords(stored: StoredNotice): string {
  const { phone_reason, phone_silenced } = stored.notice
  if (phone_reason) return phone_reason
  if (phone_silenced) return phone_silenced
  return ['sent', 'queued', 'unsure'].includes(phoneWord(stored))
    ? 'Sent before Aico kept a reason for each push.'
    : 'Stays in the tray: nothing about it needed you right away.'
}

export function registerNotificationRoutes(router: Router, deps: NotificationDeps): void {
  const now = () => (deps.now ?? Date.now)()
  const list = () => {
    const saved = deps.choices.noticeChoices()
    return {
      types: typeRows(deps, now(), saved),
      fixed: PHONE_LOCAL.map((row) => ({
        ...row,
        phone: { on: saved.get(row.id)?.phone ?? true },
      })),
    }
  }

  router.on('GET', '/api/notifications', () => list())

  router.on('GET', '/api/notifications/recent', (ctx) => {
    const type = ctx.query.get('type') ?? ''
    if (!validTypeId(type)) throw new HttpError(422, 'type: not a notification type')
    const matching = deps.notify
      .since(now() - WEEK_MS)
      .filter((stored) => fired(stored) && typeOf(stored.notice) === type)
    const items = matching.slice(0, RECENT_MAX).map((stored) => ({
      id: stored.id,
      at: stored.receivedAt,
      title: stored.notice.title,
      phone: phoneWord(stored),
      desktop: stored.notice.desktop_card ?? popsUp(stored.notice),
      why: whyWords(stored),
      machine: stored.notice.machine ?? null,
      project: stored.notice.project ?? null,
      raised_by: stored.notice.raised_by ?? null,
    }))
    return { items, total: matching.length }
  })

  router.on('PUT', '/api/notifications/choice', async (ctx) => {
    const body = objectBody(await ctx.body())
    const { type, channel, on } = body
    const local = PHONE_LOCAL.some((row) => row.id === type)
    if (typeof type !== 'string' || (!local && !validTypeId(type)))
      throw new HttpError(422, 'type: not a notification type')
    if (local && channel !== 'phone')
      throw new HttpError(422, 'This alert only appears on the phone.')
    if (!(CHANNELS as readonly unknown[]).includes(channel))
      throw new HttpError(422, 'channel: phone or desktop')
    if (typeof on !== 'boolean') throw new HttpError(422, 'on: true or false')
    if (builtinSource(type)) {
      const site = deps.sites().find((m) => m.id === type)
      if (!site) throw new HttpError(404, 'This site is no longer monitored.')
      if (!site.enabled) throw new HttpError(409, PAUSED)
    }
    deps.choices.setNoticeChoice(type, channel as NoticeChannel, on)
    return list()
  })

  router.on('GET', '/api/notifications/phone-off', (ctx) => {
    if (!fromThisMachine(ctx.req))
      throw new HttpError(403, 'Read only from this machine (loopback)')
    return {
      phone_off: typeRows(deps, now())
        .filter((row) => !row.phone.on)
        .map((row) => row.id),
    }
  })
}
