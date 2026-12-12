import { randomUUID } from 'node:crypto'
import { maskSecrets } from '@aico/shared/secrets'
import { readingDay } from '@aico/shared/time'
import type { Registry } from '@aico/tasks'
import type { BillingProfile, InvoiceSnapshot } from '@aico/time'
import { annualIncome, type OwnerCost, type PaymentStatus } from './annual-income'
import type { WebStore } from './db'
import {
  objectBody,
  optionalInt,
  optionalString,
  RAW,
  type RequestContext,
  type Router,
  requiredString,
} from './http'
import { containsTaxId, publicTextPolicy } from './invoice-work'
import { HttpError } from './tether'

interface BillingDeps {
  store: WebStore
  registry: Pick<Registry, 'list'>
  project: (ctx: RequestContext) => string
  invoices: (project?: string) => InvoiceSnapshot[]
  now: () => number
}
interface Payment {
  status: PaymentStatus
  paid_on: string | null
}
type Cost = OwnerCost & { project_id: string }
const profileLimits = {
  payee: 100,
  business: 100,
  contact: 120,
  instructions: 200,
  terms: 80,
  prefix: 12,
}

export function billingProfile(store: WebStore, id: string): BillingProfile {
  const raw = store.ownerBilling('profile:' + id)
  return raw
    ? JSON.parse(raw)
    : { payee: '', business: '', contact: '', instructions: '', terms: '', prefix: '' }
}

function parseProfile(body: Record<string, unknown>, rules: ReturnType<typeof publicTextPolicy>) {
  const profile = {} as Record<keyof BillingProfile, string>
  for (const key of Object.keys(profileLimits) as (keyof BillingProfile)[]) {
    const value = requiredString(body, key, { max: profileLimits[key] }).trim()
    profile[key] = value
    if (!value) continue
    if (key === 'prefix' && !/^[a-z][a-z0-9-]{0,11}$/i.test(value))
      throw new HttpError(422, 'Start the prefix with a letter. Use letters, digits or dashes.')
    if (key === 'contact') {
      if (/^\+?[\d() .-]+$/.test(value) && [10, 11].includes(value.replace(/\D/g, '').length))
        continue
      if (
        /^[a-z0-9._%+-]+@[a-z0-9.-]+\.[a-z]{2,}$/i.test(value) &&
        !rules.foreign(value) &&
        !containsTaxId(value) &&
        maskSecrets(value) === value
      )
        continue
    }
    if (!rules.safe(value))
      throw new HttpError(
        422,
        'Use only public billing details. Leave out tax IDs, account numbers, links and private information.',
      )
  }
  return profile
}

function recordedDate(body: Record<string, unknown>, key: string, today: string): string {
  const date = requiredString(body, key, { pattern: /^\d{4}-\d\d-\d\d$/ })
  const parsed = Date.parse(date)
  if (
    !Number.isFinite(parsed) ||
    new Date(parsed).toISOString().slice(0, 10) !== date ||
    date > today ||
    date.startsWith('0000')
  )
    throw new HttpError(422, 'Use a valid date through today.')
  return date
}
function reportYear(raw: string | null, today: string) {
  const value = raw ?? today.slice(0, 4)
  if (!/^[1-9]\d{3}$/.test(value) || value > today.slice(0, 4))
    throw new HttpError(422, 'Select this year or an earlier year.')
  return Number(value)
}

function paymentKey(invoice: InvoiceSnapshot) {
  return 'payment:' + invoice.project_id + ':' + invoice.id
}
function getPayment(store: WebStore, invoice: InvoiceSnapshot): Payment {
  const raw = store.ownerBilling(paymentKey(invoice))
  return raw
    ? JSON.parse(raw)
    : { status: invoice.display_number ? 'unpaid' : 'unknown', paid_on: null }
}
function records(store: WebStore, snapshots: InvoiceSnapshot[]) {
  const reservePercent = Number(store.ownerBilling('reserve') ?? 30)
  const costs = store
    .listOwnerBilling('cost')
    .map(({ data }) => JSON.parse(data) as Cost)
    .sort((a, b) => b.incurred_on.localeCompare(a.incurred_on))
  const invoices = snapshots.map((invoice) => ({ invoice, ...getPayment(store, invoice) }))
  return { reservePercent, costs, invoices }
}

export const ownerDay = (at: number | string) => new Date(readingDay(at)).toISOString().slice(0, 10)

export function registerOwnerBilling(router: Router, deps: BillingDeps) {
  const { store, project } = deps
  const base = '/api/time/projects/:projectId'
  const root = base + '/owner-billing'
  const owner = { ownerOnly: true }
  const today = () => ownerDay(deps.now())
  router.on('GET', base + '/billing-profile', (ctx) => billingProfile(store, project(ctx)), owner)
  router.on(
    'POST',
    base + '/billing-profile',
    async (ctx) => {
      const id = project(ctx)
      const body = objectBody(await ctx.body())
      const profile = parseProfile(body, publicTextPolicy(deps.registry, store, id))
      store.saveOwnerBilling('profile:' + id, profile)
      return { updated: 1 }
    },
    owner,
  )

  const report = (ctx: RequestContext, csv: boolean) => {
    const id = project(ctx)
    const date = today()
    const year = reportYear(ctx.query.get('year'), date)
    const data = records(store, deps.invoices())
    const result = annualIncome({ ...data, year, today: date })
    if (csv) {
      ctx.res.setHeader('Content-Type', 'text/csv; charset=utf-8')
      ctx.res.setHeader('Content-Disposition', 'attachment; filename="billing-' + year + '.csv"')
      ctx.res.setHeader('Cache-Control', 'private, no-store')
      ctx.res.setHeader('X-Content-Type-Options', 'nosniff')
      ctx.res.end(result.csv)
      return RAW
    }
    return {
      year,
      today: date,
      totals: result.totals,
      invoices: data.invoices
        .filter(({ invoice }) => invoice.project_id === id)
        .map(({ invoice, status, paid_on }) => ({
          id: invoice.id,
          number: invoice.display_number ?? invoice.number,
          issued_on: ownerDay(invoice.issued_at),
          total_cents: invoice.total_cents,
          status,
          paid_on,
        })),
      costs: data.costs.filter(
        (cost) => cost.project_id === id && cost.incurred_on.startsWith(year + '-'),
      ),
    }
  }
  router.on('GET', root, (ctx) => report(ctx, false), owner)
  router.on('GET', root + '/csv', (ctx) => report(ctx, true), owner)
  router.on(
    'POST',
    root + '/payment',
    async (ctx) => {
      const id = project(ctx)
      const body = objectBody(await ctx.body())
      const invoiceId = requiredString(body, 'invoice_id')
      const invoice = deps
        .invoices(id)
        .find((item) => item.id === invoiceId && item.project_id === id)
      if (!invoice) throw new HttpError(404, 'Invoice not found for this project.')
      const { status } = body
      if (status !== 'paid' && status !== 'unpaid' && status !== 'unknown')
        throw new HttpError(422, 'Choose a payment status.')
      const paid_on = status === 'paid' ? recordedDate(body, 'paid_on', today()) : null
      if (!paid_on && body.paid_on != null)
        throw new HttpError(422, 'Clear the payment date for this status.')
      store.saveOwnerBilling(paymentKey(invoice), { status, paid_on })
      return { updated: 1 }
    },
    owner,
  )
  router.on(
    'POST',
    root + '/cost',
    async (ctx) => {
      const project_id = project(ctx)
      const body = objectBody(await ctx.body())
      const id = optionalString(body, 'id', { max: 64 }) ?? randomUUID()
      const key = 'cost:' + id
      if (body.id !== undefined || body.void === true) {
        const current = store.ownerBilling(key)
        if (!current || JSON.parse(current).project_id !== project_id)
          throw new HttpError(404, 'Cost not found for this project.')
      }
      if (body.void === true) {
        store.saveOwnerBilling(key, null)
        return { updated: 1 }
      }
      const incurred_on = recordedDate(body, 'incurred_on', today())
      const description = requiredString(body, 'description', { max: 120 }).trim()
      const amount_cents = optionalInt(body, 'amount_cents')
      if (!amount_cents || amount_cents < 1 || !Number.isSafeInteger(amount_cents))
        throw new HttpError(422, 'Enter a positive cost in cents.')
      if (
        !description ||
        containsTaxId(description) ||
        maskSecrets(description) !== description ||
        /[\p{C}<>]|:\/\/|www\./iu.test(description)
      )
        throw new HttpError(
          422,
          'Describe the cost without links, identifiers or private account details.',
        )
      store.saveOwnerBilling(key, {
        id,
        project_id,
        incurred_on,
        description,
        amount_cents,
      } satisfies Cost)
      return { updated: 1 }
    },
    owner,
  )
  router.on(
    'POST',
    root + '/reserve',
    async (ctx) => {
      project(ctx)
      const { reserve_percent: p } = objectBody(await ctx.body())
      if (typeof p !== 'number' || p < 0 || p > 100 || Number(p.toFixed(2)) !== p)
        throw new HttpError(422, 'Enter a percentage from 0 to 100 with up to two decimal places.')
      store.saveOwnerBilling('reserve', p)
      return { updated: 1 }
    },
    owner,
  )
}
