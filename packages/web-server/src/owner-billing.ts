import { randomUUID } from 'node:crypto'
import { maskSecrets } from '@aico/shared/secrets'
import type { Registry } from '@aico/tasks'
import type { BillingProfile, InvoiceSnapshot } from '@aico/time'
import { annualIncome, type OwnerCost, type PaymentStatus } from './annual-income'
import { agreement, ownerDay } from './billing-cycle'
import type { WebStore } from './db'
import { expenseCredit, expenseReceiptKey, expenseReceipts } from './expense-receipts'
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
import {
  billingProjects,
  payerChoices,
  payerForm,
  type registerPayerRoutes,
  taxRecords,
} from './payer'
import { refreshReceipts } from './retainer-refresh'
import { taxLinks, taxPeriods, taxReviewsOn } from './tax-calendar'
import { HttpError } from './tether'

export interface BillingDeps {
  store: WebStore
  registry: Pick<Registry, 'list'>
  project: (ctx: RequestContext) => string
  rate: (id: string) => number
  invoices: (project?: string) => InvoiceSnapshot[]
  ensurePrivateInvoices: (project?: string) => void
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
  const invoices = snapshots
    .filter((invoice) => !invoice.retainer_summary?.prepaid || invoice.total_cents !== 0)
    .map((invoice) => ({ invoice, ...getPayment(store, invoice) }))
  return { reservePercent, costs, invoices }
}

export { ownerDay }

export function registerOwnerBilling(
  router: Router,
  deps: BillingDeps,
): Parameters<typeof registerPayerRoutes>[1] {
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

  const enabled = () =>
    billingProjects(store, new Map(deps.registry.list().map((p) => [p.id, p.name])))
  const report = (ctx: RequestContext, csv: boolean) => {
    const id = ctx.params.projectId ? project(ctx) : null
    const projects = enabled()
    if (!projects.length) throw new HttpError(404, 'No billing projects.')
    if (id) deps.ensurePrivateInvoices(id)
    else for (const project of projects) deps.ensurePrivateInvoices(project.id)
    const date = today()
    const year = reportYear(ctx.query.get('year'), date)
    const ids = new Set(projects.map((p) => p.id))
    const data = records(
      store,
      deps.invoices().filter((inv) => ids.has(inv.project_id)),
    )
    data.costs = data.costs.filter((cost) => ids.has(cost.project_id))
    const advances = projects.flatMap(({ id: project_id }) => {
      const plan = agreement(store, project_id)
      const paid = refreshReceipts(store, project_id).map((receipt) => ({
        project_id,
        amount: receipt.cents,
        date: ownerDay(receipt.paidAt),
        description: 'Retainer refresh',
      }))
      if (plan?.openingPaid)
        paid.unshift({
          project_id,
          amount: plan.openingPaid,
          date: plan.first,
          description: 'Opening retainer',
        })
      return paid
    })
    const expense_receipts = projects.flatMap(({ id }) => expenseReceipts(store, id))
    const creditFor = (ids: string[]) =>
      expenseCredit(
        expense_receipts.filter((r) => ids.includes(r.project_id)),
        deps.invoices().filter((invoice) => ids.includes(invoice.project_id)),
      )
    const tax = taxRecords(store, year)
    const choices = payerChoices(store, projects)
    const groups = new Map<string, typeof projects>()
    for (const p of projects) {
      const key = p.payer_id ?? 'project:' + p.id
      const group = groups.get(key) ?? []
      group.push(p)
      groups.set(key, group)
    }
    const payers = [...groups.values()].map((group) => {
      const first = group[0]
      const payer = choices.find((p) => p.id === first.payer_id)
      const projectIds = group.map((p) => p.id)
      const { totals } = annualIncome({
        year,
        today: date,
        reservePercent: data.reservePercent,
        advances: advances.filter((a) => projectIds.includes(a.project_id)),
        expenseReceipts: expense_receipts.filter((r) => projectIds.includes(r.project_id)),
        invoices: data.invoices.filter(({ invoice }) => projectIds.includes(invoice.project_id)),
        costs: data.costs.filter((cost) => projectIds.includes(cost.project_id)),
      })
      return {
        id: payer?.id ?? null,
        name: payer?.name ?? first.client ?? first.name,
        projects: group.map((p) => p.name),
        projectIds,
        totals,
        form: payer ? payerForm(store, year, payer.id) : null,
      }
    })
    const result = annualIncome({
      ...data,
      invoices: data.invoices.filter(({ invoice }) => !id || invoice.project_id === id),
      costs: data.costs.filter((cost) => !id || cost.project_id === id),
      advances: advances.filter((advance) => !id || advance.project_id === id),
      expenseReceipts: expense_receipts.filter((receipt) => !id || receipt.project_id === id),
      year,
      today: date,
      taxPayments: tax.tax_payments,
      reported: payers
        .filter((p) => !id || p.projectIds.includes(id))
        .flatMap((p) =>
          p.form?.received_on && p.form.amount_cents !== null
            ? [{ project_ids: p.projectIds, amount_cents: p.form.amount_cents }]
            : [],
        ),
    })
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
      expense_receipts: expense_receipts.filter((r) => !id || r.project_id === id),
      expense_credit_cents: creditFor(id ? [id] : [...ids]),
      totals: result.totals,
      ...(!id
        ? {
            projects,
            payers,
            periods: taxPeriods(year),
            review_year: taxReviewsOn(date).find((p) => p.taxYear !== Number(date.slice(0, 4)))
              ?.taxYear,
            links: taxLinks,
            ...tax,
            remaining_cents: Math.max(0, result.totals.reserve_cents - tax.tax_paid_cents),
          }
        : {}),
      invoices: data.invoices
        .filter(({ invoice }) => !id || invoice.project_id === id)
        .map(({ invoice, status, paid_on }) => ({
          project_id: invoice.project_id,
          id: invoice.id,
          number: invoice.display_number ?? invoice.number,
          issued_on: ownerDay(invoice.issued_at),
          total_cents: invoice.total_cents,
          status,
          paid_on,
        })),
      costs: data.costs.filter(
        (cost) => (!id || cost.project_id === id) && cost.incurred_on.startsWith(year + '-'),
      ),
    }
  }
  router.on('GET', '/api/billing', (ctx) => report(ctx, false), owner)
  router.on('GET', '/api/billing/csv', (ctx) => report(ctx, true), owner)
  router.on('GET', root, (ctx) => report(ctx, false), owner)
  router.on('GET', root + '/csv', (ctx) => report(ctx, true), owner)
  router.on(
    'POST',
    root + '/payment',
    async (ctx) => {
      const id = project(ctx)
      const body = objectBody(await ctx.body())
      const invoiceId = requiredString(body, 'invoice_id')
      deps.ensurePrivateInvoices(id)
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
    root + '/expense-receipt',
    async (ctx) => {
      const project_id = project(ctx)
      const body = objectBody(await ctx.body())
      const id = requiredString(body, 'id', { max: 64 })
      if (!/^[a-zA-Z0-9-]+$/.test(id)) throw new HttpError(422, 'Check the receipt ID.')
      const received_on = recordedDate(body, 'received_on', today())
      const amount_cents = optionalInt(body, 'amount_cents')
      if (!amount_cents || amount_cents < 1 || !Number.isSafeInteger(amount_cents))
        throw new HttpError(422, 'Enter a positive payment in cents.')
      const key = expenseReceiptKey(project_id, id)
      const prior = store.ownerBilling(key)
      const receipt = { id, project_id, received_on, amount_cents }
      if (prior) {
        const existing = JSON.parse(prior)
        if (existing.amount_cents !== amount_cents || existing.received_on !== received_on)
          throw new HttpError(409, 'This receipt ID is already recorded with different details.')
        return existing
      }
      if (
        !Number.isSafeInteger(
          expenseReceipts(store, project_id).reduce((sum, r) => sum + r.amount_cents, amount_cents),
        )
      )
        throw new HttpError(422, 'The receipt balance is too large.')
      store.saveOwnerBilling(key, receipt)
      return receipt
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
  return {
    store,
    project,
    projects: enabled,
    today,
    date: recordedDate,
    year: reportYear,
    setup: (id) => {
      const settings = store.getProjectSettings(id)!
      return {
        payee: billingProfile(store, id).payee,
        role: settings.billing_role,
        rates: settings.billing_rates,
        base_rate_cents: settings.billing_base_rate_cents,
        effective_rate_cents: deps.rate(id),
        w9: taxLinks.w9,
      }
    },
  }
}
