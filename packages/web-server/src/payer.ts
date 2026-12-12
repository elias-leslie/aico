import { randomUUID } from 'node:crypto'
import { maskSecrets } from '@aico/shared/secrets'
import type { WebStore } from './db'
import {
  objectBody,
  optionalInt,
  optionalString,
  type RequestContext,
  type Router,
  requiredString,
} from './http'
import { containsTaxId } from './invoice-work'
import { HttpError } from './tether'

export interface BillingProject {
  id: string
  name: string
  client: string | null
  payer_id: string | null
}
type Payment = {
  id: string
  tax_year: number
  amount_cents: number
  paid_on: string
  quarter: number | null
}
type Form = {
  expected: boolean | null
  received_on: string | null
  amount_cents: number | null
  reviewed_on: string | null
}
const steps = ['agreement', 'w9_completed', 'w9_supplied', 'payment_method']
const checks = ['receipts', 'expenses', 'filed']
const owner = { ownerOnly: true }
const blank = { date: null, reference: '' }

function read<T>(store: WebStore, key: string, fallback: T): T {
  const raw = store.ownerBilling(key)
  return raw ? JSON.parse(raw) : fallback
}

export function billingProjects(store: WebStore, names: Map<string, string>): BillingProject[] {
  const projects: BillingProject[] = []
  for (const [id, settings] of store.allProjectSettings()) {
    if (settings.billing_enabled)
      projects.push({
        id,
        name: names.get(id) ?? id,
        client: settings.billing_client,
        payer_id: read<string | null>(store, 'link:' + id, null),
      })
  }
  return projects
}

export function payerChoices(store: WebStore, projects: BillingProject[]) {
  return store.listOwnerBilling('payer').map(({ id: key, data }) => {
    const id = key.slice('payer:'.length)
    return {
      id,
      name: String(JSON.parse(data)),
      projects: projects.filter((p) => p.payer_id === id).map((p) => p.name),
    }
  })
}

export function taxRecords(store: WebStore, year: number) {
  const tax_payments = store
    .listOwnerBilling('tax')
    .map(({ data }) => JSON.parse(data) as Payment)
    .filter((row) => row.tax_year === year)
    .sort((a, b) => a.paid_on.localeCompare(b.paid_on))
  const tax_paid_cents = tax_payments.reduce((sum, row) => sum + row.amount_cents, 0)
  if (!Number.isSafeInteger(tax_paid_cents))
    throw new HttpError(422, 'Check the recorded payment amounts.')
  const checklist = Object.fromEntries(
    checks.map((item) => [item, read(store, 'check:' + year + ':' + item, null)]),
  )
  return { tax_payments, tax_paid_cents, checklist }
}

export function payerForm(store: WebStore, year: number, id: string): Form {
  return read(store, 'form:' + year + ':' + id, {
    expected: null,
    received_on: null,
    amount_cents: null,
    reviewed_on: null,
  })
}

function safeText(value: string, locator = false) {
  const plain = value.normalize('NFKC')
  const clean = locator ? plain.replace(/\bW[ -]?9\b/gi, 'form') : plain
  if (
    maskSecrets(value) !== value ||
    containsTaxId(clean) ||
    /\b(?:bearer|pass(?:word|code)|credentials?|token|secret|ssh|api key|login|signed link|https?|www)\b|[a-z\d_-]{28}/iu.test(
      clean,
    )
  )
    return false
  if (locator)
    return (
      /^[\p{L}\p{N} '\u2019/-]*$/u.test(plain) && !plain.includes('//') && !plain.startsWith('/')
    )
  return (
    Boolean(plain) &&
    /^[\p{L}\p{N} ,.&'’()-]+$/u.test(plain) &&
    !/[\p{L}\d]\.[\p{L}]{2,}\b/u.test(plain)
  )
}

export function registerPayerRoutes(
  router: Router,
  deps: {
    store: WebStore
    project: (ctx: RequestContext) => string
    projects: () => BillingProject[]
    setup: (id: string) => object
    today: () => string
    date: (body: Record<string, unknown>, key: string, today: string) => string
    year: (value: string | null, today: string) => number
  },
) {
  const { store, projects, project, today } = deps
  const base = '/api/time/projects/:projectId/onboarding'
  const day = (body: Record<string, unknown>, key: string) =>
    body[key] === null ? null : deps.date(body, key, today())
  const taxYear = (body: Record<string, unknown>, key: string) =>
    deps.year(String(optionalInt(body, key)), today())
  const active = () => {
    const list = projects()
    if (!list.length) throw new HttpError(404, 'No billing projects.')
    return list
  }
  router.on(
    'GET',
    base,
    (ctx) => {
      const id = project(ctx)
      const list = active()
      const current = list.find((p) => p.id === id)
      if (!current) throw new HttpError(404, 'Billing project not found.')
      const choices = payerChoices(store, list)
      const payer = choices.find((p) => p.id === current.payer_id)
      return {
        ...deps.setup(id),
        today: today(),
        project: current,
        choices,
        payer: payer
          ? {
              ...payer,
              checklist: Object.fromEntries(
                steps.map((item) => [item, read(store, 'step:' + payer.id + ':' + item, blank)]),
              ),
            }
          : null,
      }
    },
    owner,
  )
  router.on(
    'POST',
    base + '/associate',
    async (ctx) => {
      const body = objectBody(await ctx.body())
      const id = project(ctx)
      let payer = body.payer_id
      if ('name' in body) {
        const name = requiredString(body, 'name', { max: 100 }).trim()
        if ('payer_id' in body || !safeText(name))
          throw new HttpError(422, 'Use a short payer name without links or IDs.')
        payer = randomUUID()
        store.saveOwnerBilling('payer:' + payer, name)
      } else if (
        payer !== null &&
        (typeof payer !== 'string' || !store.ownerBilling('payer:' + payer))
      )
        throw new HttpError(404, 'Choose an existing payer or create one.')
      store.saveOwnerBilling('link:' + id, payer)
      return { updated: 1 }
    },
    owner,
  )
  router.on(
    'POST',
    base + '/step',
    async (ctx) => {
      const body = objectBody(await ctx.body())
      const id = project(ctx)
      const payer = requiredString(body, 'payer_id')
      if (read(store, 'link:' + id, null) !== payer || !store.ownerBilling('payer:' + payer))
        throw new HttpError(409, 'Refresh the payer for this project.')
      const item = requiredString(body, 'item')
      if (!steps.includes(item)) throw new HttpError(422, 'Choose a setup step.')
      const reference = optionalString(body, 'reference', { max: 100 })?.trim() ?? ''
      if (!safeText(reference, true))
        throw new HttpError(
          422,
          'Use only a short vault title or folder path without links, credentials or IDs.',
        )
      store.saveOwnerBilling('step:' + payer + ':' + item, { date: day(body, 'date'), reference })
      return { updated: 1 }
    },
    owner,
  )
  router.on(
    'POST',
    '/api/billing/checklist',
    async (ctx) => {
      const body = objectBody(await ctx.body())
      active()
      const year = taxYear(body, 'year')
      const item = requiredString(body, 'item')
      if (!checks.includes(item)) throw new HttpError(422, 'Choose an annual review step.')
      store.saveOwnerBilling('check:' + year + ':' + item, day(body, 'date'))
      return { updated: 1 }
    },
    owner,
  )
  router.on(
    'POST',
    '/api/billing/form',
    async (ctx) => {
      const body = objectBody(await ctx.body())
      const id = requiredString(body, 'payer_id')
      if (!active().some((p) => p.payer_id === id) || !store.ownerBilling('payer:' + id))
        throw new HttpError(404, 'Link a billing project to this payer first.')
      const year = taxYear(body, 'year')
      const { expected } = body
      const received_on = day(body, 'received_on')
      const amount_cents = optionalInt(body, 'amount_cents') ?? null
      const reviewed_on = day(body, 'reviewed_on')
      if (
        (expected !== null && typeof expected !== 'boolean') ||
        (amount_cents !== null &&
          (!received_on || amount_cents < 0 || !Number.isSafeInteger(amount_cents)))
      )
        throw new HttpError(422, 'Record when the form arrived before entering its amount.')
      store.saveOwnerBilling('form:' + year + ':' + id, {
        expected,
        received_on,
        amount_cents,
        reviewed_on,
      } satisfies Form)
      return { updated: 1 }
    },
    owner,
  )
  router.on(
    'POST',
    '/api/billing/tax-payment',
    async (ctx) => {
      const body = objectBody(await ctx.body())
      active()
      const id = optionalString(body, 'id', { max: 64 }) ?? randomUUID()
      const key = 'tax:' + id
      if ((body.id !== undefined || body.void === true) && !store.ownerBilling(key))
        throw new HttpError(404, 'Payment record not found.')
      if (body.void === true) {
        store.saveOwnerBilling(key, null)
        return { updated: 1 }
      }
      const tax_year = taxYear(body, 'tax_year')
      const quarter = optionalInt(body, 'quarter') ?? null
      const paid_on = deps.date(body, 'paid_on', today())
      const amount_cents = optionalInt(body, 'amount_cents')
      if (
        !amount_cents ||
        amount_cents < 1 ||
        !Number.isSafeInteger(amount_cents) ||
        (quarter !== null && (quarter < 1 || quarter > 4))
      )
        throw new HttpError(422, 'Check the amount and payment period.')
      store.saveOwnerBilling(key, {
        id,
        tax_year,
        quarter,
        paid_on,
        amount_cents,
      } satisfies Payment)
      return { updated: 1 }
    },
    owner,
  )
}
