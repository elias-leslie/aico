import type { InvoiceSnapshot } from '@aico/time'
import { PDFDocument, rgb, StandardFonts } from 'pdf-lib'
import { ownerDay } from './owner-billing'

// Deliberately render from public presentation fields, never from time notes,
// transcript evidence, private owner settings or an arbitrary HTML body.
export type DocumentKind = 'progress' | 'draft' | 'invoice'
const money = (n: number) =>
  new Intl.NumberFormat('en-US', { style: 'currency', currency: 'USD' }).format(n / 100)
const date = (s: string) =>
  new Date(s).toLocaleDateString('en-US', {
    timeZone: 'UTC',
    month: 'short',
    day: 'numeric',
    year: 'numeric',
  })
const hours = (n: number) => (n % 60 ? Math.floor(n / 60) + 'h ' + (n % 60) + 'm' : n / 60 + 'h')

export async function billingPdf(invoice: InvoiceSnapshot, kind: DocumentKind, asOf: string) {
  const { presentation, billing_profile: profile, retainer_summary: plan } = invoice
  const cycle = presentation?.cycle
  if (!presentation || !cycle || !plan) throw new Error('A monthly work summary is required.')
  const progress = kind === 'progress'
  const doc = await PDFDocument.create()
  const regular = await doc.embedFont(StandardFonts.Helvetica)
  const bold = await doc.embedFont(StandardFonts.HelveticaBold)
  const headline = await doc.embedFont(StandardFonts.TimesRomanBold)
  const ink = rgb(0.09, 0.15, 0.21),
    muted = rgb(0.27, 0.34, 0.4),
    accent = rgb(0.01, 0.36, 0.36)
  const pageSize: [number, number] = [612, 792]
  let page = doc.addPage(pageSize)
  let y = 736
  const allowed = new Set(regular.getCharacterSet())
  const safe = (s: string) =>
    Array.from(s.replace(/\s+/gu, ' '), (c) => (allowed.has(c.codePointAt(0)!) ? c : '?')).join('')
  const room = (n: number) => {
    if (y - n < 52) {
      page = doc.addPage(pageSize)
      y = 736
    }
  }
  function text(value: string, size = 11, font = regular, color = ink, width = 500) {
    const lines: string[] = []
    let line = ''
    for (const word of safe(value).split(' ')) {
      const candidate = (line + ' ' + word).trim()
      if (font.widthOfTextAtSize(candidate, size) <= width) {
        line = candidate
        continue
      }
      if (line) lines.push(line)
      line = ''
      for (const c of word) {
        if (font.widthOfTextAtSize(line + c, size) > width) {
          lines.push(line)
          line = ''
        }
        line += c
      }
    }
    if (line) lines.push(line)
    for (const item of lines) {
      room(size + 4)
      page.drawText(item, { x: 54, y, size, font, color })
      y -= size + 4
    }
  }
  function rule() {
    room(24)
    page.drawLine({
      start: { x: 54, y },
      end: { x: 558, y },
      color: rgb(0.77, 0.83, 0.84),
      thickness: 0.7,
    })
    y -= 20
  }
  function row(label: string, value: string, strong = false) {
    const size = strong ? 14 : 11
    room(size + 10)
    page.drawText(safe(value), {
      x: 558 - bold.widthOfTextAtSize(safe(value), size),
      y,
      size,
      font: bold,
      color: strong ? accent : ink,
    })
    text(label, size, strong ? bold : regular, ink, 370)
    y -= 5
  }
  const title = progress
    ? 'Work progress'
    : kind === 'draft'
      ? 'Draft invoice'
      : 'Invoice ' + (invoice.display_number ?? '')
  doc.setTitle(invoice.project_name + ' - ' + title)
  text(invoice.project_name, 12, bold, accent)
  y -= 10
  text(title, 25, headline)
  y -= 3
  const earlier = cycle.earlierWork
  const start = progress && earlier ? earlier.from : cycle.from
  text(
    (earlier && !progress ? 'Retainer period · ' : '') +
      date(start) +
      ' – ' +
      date(progress && asOf < cycle.to ? asOf : cycle.to),
    12,
    bold,
  )
  if (profile?.payee) text('Prepared by ' + profile.payee, 10, regular, muted)
  if (!progress) {
    text(
      'Bill to ' +
        invoice.client.name +
        '   /   ' +
        (kind === 'draft'
          ? 'Scheduled ' + date(cycle.next)
          : 'Issued ' + date(ownerDay(invoice.issued_at))),
      10,
      regular,
      muted,
    )
  }
  y -= 9
  rule()
  text('Work summary', 14, bold, accent)
  y -= 6
  if (!presentation.deliverables.length) text('No work recorded yet.', 11, regular, muted)
  for (const group of presentation.deliverables) {
    room(43)
    text(group.title, 11, bold)
    if (group.description && group.description !== group.title)
      text(group.description, 10, regular, muted)
    y -= 8
  }
  room((progress ? 120 : 240) + (earlier ? 15 : 0))
  rule()
  row('Hours worked', hours(invoice.total_minutes), true)
  if (earlier) {
    text(
      'Includes ' +
        hours(earlier.minutes) +
        ' of work starting ' +
        date(earlier.from) +
        ', before the first retainer began.',
      10,
      regular,
      muted,
    )
    y -= 5
  }
  row('Included in the retainer', hours(plan.available_minutes))
  row(
    plan.overage_minutes ? 'Additional hours' : 'Hours remaining',
    hours(plan.overage_minutes || plan.remaining_minutes),
  )
  y -= 7
  rule()
  if (progress) {
    text('For information only. No payment requested.', 11, bold, accent)
    text('Current service period ends ' + date(cycle.to) + '.', 10, regular, muted)
  } else {
    if (cycle.openingPaid)
      text(
        'Opening retainer received ' +
          date(cycle.from) +
          ' · ' +
          money(cycle.openingPaid) +
          ' paid',
        10,
        regular,
        muted,
      )
    y -= 5
    if (plan.overage_minutes)
      row('Additional hours at ' + money(plan.overage_rate_cents) + '/h', money(plan.overage_cents))
    if (invoice.expenses_cents) row('Project tools and expenses', money(invoice.expenses_cents))
    row(
      'Next retainer · ' + date(cycle.next) + ' – ' + date(cycle.nextEnd),
      money(invoice.retainer_cents),
    )
    if (invoice.discount_cents) row('Discount', '−' + money(invoice.discount_cents))
    y -= 3
    row(kind === 'draft' ? 'Projected total' : 'Total due', money(invoice.total_cents), true)
    text(
      'Retainer due ' +
        date(cycle.next) +
        '. Additional hours and expenses due ' +
        date(cycle.due) +
        '.',
      10,
      regular,
      muted,
    )
    if (invoice.expenses_cents) text('Receipts available upon request.', 10, regular, muted)
    if (profile?.instructions) text(profile.instructions, 10, regular, muted)
  }
  return Buffer.from(await doc.save())
}
