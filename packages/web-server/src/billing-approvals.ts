import { randomUUID } from 'node:crypto'
import type { WebStore } from './db'
import { objectBody, optionalInt, optionalString, requiredString } from './http'
import { HttpError } from './tether'

export const MAX_EXPENSE_CENTS = 100_000_000
export const APPROVAL_FILE_BYTES = 5 * 1024 * 1024

export interface Approval {
  extraMinutes: number
  extraCents?: number
  expenseCents: number
  scope?: 'period' | 'monthly'
  from?: string
  standingCents?: number
  note?: string
  attachment?: { name: string; id: string }
  at?: number
}

// Keep the original spending keys. Older time-based approvals have no scope and
// apply only to the selected period. Earlier decisions retain their evidence.
type SavedApproval = Approval & { history?: Approval[] }

export function spending(
  store: WebStore,
  project: string,
  from: string,
  rateCents: number,
): Approval {
  let standing: Approval | undefined
  let selected: Approval | undefined
  const key = 'spending:' + project + ':' + from
  // Dates sort in billing order. A one-period exception can be recorded in
  // the very same period as the standing authority it temporarily replaces.
  for (const { id, data } of store.listOwnerBilling('spending:' + project)) {
    if (id > key) break
    const { history, ...current }: SavedApproval = JSON.parse(data)
    if (current.scope === 'monthly') standing = current
    else standing = history?.findLast((item) => item.scope === 'monthly') ?? standing
    if (id === key) selected = current
  }
  const effective = selected ?? standing
  if (!effective) return { extraMinutes: 0, expenseCents: 0 }
  return {
    ...effective,
    // A dollar approval stays fixed if the rate changes. Minutes are for display.
    extraMinutes:
      effective.extraCents === undefined
        ? effective.extraMinutes
        : rateCents > 0
          ? Math.floor((effective.extraCents * 60) / rateCents)
          : 0,
    expenseCents: selected?.expenseCents ?? 0,
    standingCents: standing?.extraCents,
  }
}

const fileKey = (project: string, id: string) => 'approval-file:' + project + ':' + id

export function readApprovalFile(store: WebStore, project: string, id: string) {
  const raw = store.ownerBilling(fileKey(project, id))
  if (!raw) throw new HttpError(404, 'Approval file not found.')
  const { name, base64 } = JSON.parse(raw)
  return { name: String(name), data: Buffer.from(base64, 'base64') }
}

function saveFile(store: WebStore, project: string, input: unknown) {
  if (input == null) return
  const file = objectBody(input)
  if (file.id !== undefined && file.base64 === undefined) {
    const id = requiredString(file, 'id')
    return { id, name: readApprovalFile(store, project, id).name }
  }
  const name = requiredString(file, 'name', { max: 255 }).trim()
  if (!/\.(eml|pdf|png|jpe?g)$/i.test(name) || /[\\/"]/.test(name) || /\p{Cc}/u.test(name))
    throw new HttpError(422, 'Choose an email (.eml), PDF, PNG or JPEG file.')
  const base64 = requiredString(file, 'base64')
  const data = Buffer.from(base64, 'base64')
  if (data.length > APPROVAL_FILE_BYTES) throw new HttpError(422, 'Choose a file up to 5 MB.')
  if (!data.length || data.toString('base64') !== base64)
    throw new HttpError(422, 'Could not read the approval file.')
  const id = randomUUID()
  store.saveOwnerBilling(fileKey(project, id), { name, base64 })
  return { name, id }
}

export function recordApproval(
  store: WebStore,
  project: string,
  from: string,
  rateCents: number,
  body: Record<string, unknown>,
  now: number,
): Approval {
  const scope = body.scope ?? 'period'
  const extraCents = optionalInt(body, 'extraCents')
  const extraMinutes = optionalInt(body, 'extraMinutes')
  const expenseCents = optionalInt(body, 'expenseCents') ?? 0
  const note = optionalString(body, 'note', { max: 2000 })?.trim() || undefined
  if (scope !== 'period' && scope !== 'monthly')
    throw new HttpError(422, 'Choose this period or every month.')
  if (
    (extraCents === undefined && (scope === 'monthly' || extraMinutes === undefined)) ||
    (extraCents !== undefined &&
      (extraMinutes !== undefined || extraCents < 0 || extraCents > MAX_EXPENSE_CENTS)) ||
    (extraMinutes !== undefined && (extraMinutes < 0 || extraMinutes > 31 * 24 * 60)) ||
    expenseCents < 0 ||
    expenseCents > MAX_EXPENSE_CENTS
  )
    throw new HttpError(422, 'Check the approved amount or hours.')

  store.syncHandle().transaction(() => {
    const key = 'spending:' + project + ':' + from
    const prior = store.ownerBilling(key)
    const history: Approval[] = []
    if (prior) {
      const { history: older, ...last }: SavedApproval = JSON.parse(prior)
      history.push(...(older ?? []), last)
    }
    const approval: SavedApproval = {
      scope,
      from,
      extraCents,
      extraMinutes: extraMinutes ?? 0,
      expenseCents,
      note,
      attachment: saveFile(store, project, body.attachment),
      at: now,
      history,
    }
    store.saveOwnerBilling(key, approval)
  })
  return spending(store, project, from, rateCents)
}
