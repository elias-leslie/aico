import type { InvoiceSnapshot } from '@aico/time'
import { PDFDocument, rgb, StandardFonts } from 'pdf-lib'
import { ownerDay } from './billing-cycle'

// Deliberately render from public presentation fields, never from time notes,
// transcript evidence, private owner settings or an arbitrary HTML body.
export type DocumentKind = 'progress' | 'draft' | 'invoice'
export const money = (n: number) =>
  new Intl.NumberFormat('en-US', { style: 'currency', currency: 'USD' }).format(n / 100)
export const date = (s: string) =>
  new Date(s).toLocaleDateString('en-US', {
    timeZone: 'UTC',
    month: 'short',
    day: 'numeric',
    year: 'numeric',
  })
export const hours = (n: number) =>
  n % 60 ? Math.floor(n / 60) + 'h ' + (n % 60) + 'm' : n / 60 + 'h'

export async function billingPdf(
  invoice: InvoiceSnapshot,
  kind: DocumentKind,
  asOf: string,
  provisional = false,
) {
  const { presentation, billing_profile: profile, retainer_summary: plan } = invoice
  const cycle = presentation?.cycle
  if (!presentation || !cycle || !plan) throw new Error('A monthly work summary is required.')
  const progress = kind === 'progress'
  const issued = kind === 'invoice'
  const start = cycle.workStart ?? cycle.earlierWork?.from ?? cycle.from
  const through = issued || asOf > cycle.to ? cycle.to : asOf
  const prepaid = plan.prepaid
  // Older, frozen statements predate the separate update and statement summaries.
  const update = prepaid && progress ? presentation.update : undefined
  const work = prepaid && (progress ? update?.work : presentation.outcomes)
  const title = progress
    ? update
      ? 'Work update'
      : 'Work summary'
    : prepaid
      ? issued
        ? work
          ? 'Monthly statement'
          : 'Statement'
        : 'Draft statement'
      : issued
        ? 'Invoice'
        : 'Draft invoice'
  const issuedOn = issued ? 'Issued ' + date(ownerDay(invoice.issued_at)) : ''
  const doc = await PDFDocument.create()
  // A second render of an approved attachment must not change just because the clock ticked.
  const stamp = new Date(issued ? ownerDay(invoice.issued_at) : asOf)
  doc.setCreationDate(stamp)
  doc.setModificationDate(stamp)
  doc.setTitle(invoice.project_name + ' | ' + title)
  if (profile?.payee) doc.setAuthor(profile.payee)

  const regular = await doc.embedFont(StandardFonts.Helvetica)
  const bold = await doc.embedFont(StandardFonts.HelveticaBold)
  const serif = await doc.embedFont(StandardFonts.TimesRomanBold)
  const ink = rgb(0.098, 0.184, 0.227)
  const muted = rgb(0.275, 0.369, 0.412)
  const teal = rgb(0.02, 0.376, 0.353)
  const hairline = rgb(0.78, 0.84, 0.84)
  const tint = rgb(0.918, 0.96, 0.945)
  const allowed = new Set(regular.getCharacterSet())
  const safe = (value: string) =>
    Array.from(value.replace(/\s/gu, ' ').trim(), (c) =>
      allowed.has(c.codePointAt(0)!) ? c : '?',
    ).join('')
  const paper: [number, number] = [612, 792]
  const left = 48
  const right = paper[0] - left
  const width = right - left
  let page = doc.addPage(paper)
  let y = 739

  // Standard fonts draw plain glyphs. Measuring a word with kerning would let the
  // next run overlap the bold lead and make some words merge when copied.
  const measure = (text: string, font: typeof regular, size: number) =>
    Array.from(text).reduce((sum, c) => sum + font.widthOfTextAtSize(c, size), 0)

  function draw(
    value: string,
    x: number,
    size: number,
    font = regular,
    color = ink,
    alignEnd = false,
    max = width,
  ) {
    const text = safe(value)
    if (!text) return
    const units = measure(text, font, 1)
    const fit = Math.min(size, max / units)
    page.drawText(text, {
      x: alignEnd ? x - units * fit : x,
      y,
      size: fit,
      font,
      color,
    })
  }

  function rule(color = hairline, thickness = 0.7, at = y) {
    page.drawLine({ start: { x: left, y: at }, end: { x: right, y: at }, color, thickness })
  }

  // The final 86 points are reserved for the payment status and page footer.
  function room(height: number) {
    if (y - height >= 86) return false
    page = doc.addPage(paper)
    y = 739
    draw(invoice.project_name, left, 14, serif, teal, false, 385)
    draw(title, right, 10, bold, muted, true, 118)
    y -= 14
    rule(teal)
    y -= 25
    return true
  }

  function label(value: string, x = left, end = false) {
    draw(value.toUpperCase(), x, 9.5, bold, teal, end)
  }

  // Wrap the lead sentence and body as one paragraph, measuring each in its actual face.
  function layout(value: string, size: number, lead = '', edge = right) {
    type Run = { text: string; x: number; font: typeof regular }
    const lines: Run[][] = [[]]
    let x = left
    for (const [part, font] of [
      [lead, bold],
      [value, regular],
    ] as const) {
      if (!part) continue
      let line = ''
      function emit() {
        if (line) lines.at(-1)!.push({ text: line, x, font })
        lines.push([])
        line = ''
        x = left
      }
      const fits = (text: string) => measure(text, font, size) <= edge - x
      for (const word of safe(part).split(/ +/)) {
        const next = line ? line + ' ' + word : word
        if (fits(next)) {
          line = next
          continue
        }
        if (line || x > left) emit()
        for (const char of word) {
          if (!fits(line + char)) emit()
          line += char
        }
      }
      if (line) lines.at(-1)!.push({ text: line, x, font })
      x += measure(line + ' ', font, size)
    }
    return { lines, size, step: size * 1.48 }
  }

  function printParagraph({ lines, size, step }: ReturnType<typeof layout>, color = ink) {
    for (const [i, runs] of lines.entries()) {
      // Keep the first and last pair of lines together across page breaks.
      room(step * (i === 0 || i === lines.length - 2 ? Math.min(2, lines.length) : 1))
      for (const { text, x, font } of runs) draw(text, x, size, font, color)
      y -= step
    }
  }

  function paragraph(value: string, size: number, lead = '', color = ink) {
    printParagraph(layout(value, size, lead), color)
  }

  const finish = async () => {
    const pages = doc.getPages()
    for (const [i, sheet] of pages.entries()) {
      page = sheet
      y = 86
      rule(teal, 1.1)
      y -= 25
      draw(
        issued && (!prepaid || invoice.total_cents > 0)
          ? profile?.payee
            ? 'Pay to ' + profile.payee
            : title
          : update && cycle.refresh
            ? 'For approval only. No payment requested.'
            : 'No payment requested.',
        left,
        11,
        bold,
        teal,
        false,
        250,
      )
      const status = progress
        ? (prepaid ? 'Next statement  ·  ' : 'Next invoice  ·  ') + date(cycle.next)
        : issuedOn || 'Draft for review'
      draw(
        status + (pages.length > 1 ? '  /  ' + (i + 1) + ' of ' + pages.length : ''),
        right,
        10.5,
        regular,
        muted,
        true,
        245,
      )
    }
    return Buffer.from(await doc.save())
  }

  const payee = [profile?.payee, profile?.business].filter(Boolean).join('  /  ')
  if (
    measure(safe(invoice.project_name), serif, 12) > 240 ||
    measure(safe(payee), regular, 9) > 260
  ) {
    paragraph('', 14, invoice.project_name, teal)
    if (payee) paragraph(payee, 10, '', muted)
  } else {
    draw(invoice.project_name, left, 17, serif, teal, false, 240)
    draw(payee, right, 10, regular, muted, true, 260)
    y -= 16
  }
  rule(teal, 1.4)
  y -= work && !update ? 40 : 47
  draw(title, left, work ? 28 : 32, serif, ink, false, 238)
  if (measure(safe(invoice.client.name), bold, 10) > 266) {
    y -= 23
    paragraph('', 11, invoice.client.name)
  } else {
    draw(invoice.client.name, right, 12, bold, ink, true, 266)
    y -= 17
  }
  draw(
    update
      ? date(through)
      : progress
        ? date(start) + ' – ' + date(through)
        : issuedOn || 'Planned for ' + date(cycle.next),
    right,
    10.5,
    regular,
    muted,
    true,
    260,
  )
  if (!progress) {
    y -= 25
    draw('Work period    ' + date(start) + ' – ' + date(cycle.to), left, 11, bold)
    // The immutable internal invoice number includes the private hub name.
    const number = invoice.display_number ?? /(?:^|-)(\d{4}-\d+)$/.exec(invoice.number)?.[1]
    draw(
      issued ? (number ?? '') : 'Estimates as of ' + date(asOf),
      right,
      10.5,
      regular,
      muted,
      true,
      207,
    )
    y -= 17
  } else y -= 15

  const duration = (n: number) =>
    n % 60 ? (n < 60 ? n + 'm' : hours(n)) : n === 60 ? '1 hour' : n / 60 + ' hours'
  const extra = plan.overage_minutes
  const allowance = plan.available_minutes
  const counted = invoice.total_minutes
  if (work && prepaid) {
    const time = (minutes: number) => (minutes < 60 && minutes > 0 ? minutes + 'm' : hours(minutes))
    if (update) {
      page.drawRectangle({ x: left, y: y - 70, width, height: 70, color: tint })
      y -= 29
      draw(time(update.minutes), left + 16, 20, bold, teal)
      draw(time(plan.remaining_minutes), right - 16, 20, bold, teal, true)
      y -= 22
      draw(
        update.since ? 'Since the ' + date(update.since) + ' update' : 'Since ' + date(start),
        left + 16,
        11,
      )
      draw('Prepaid time left', right - 16, 11, regular, ink, true)
      y -= 46
      if (provisional) paragraph('Hours are preliminary.', 11, '', muted)
    } else {
      y -= 6
    }
    label(update ? 'What changed' : 'Work completed')
    if (!update) draw(time(counted), right, 11, bold, teal, true)
    y -= 21
    if (!work.length) {
      paragraph(
        update?.since ? 'No new work since the last update.' : 'No work recorded yet.',
        11,
        '',
        muted,
      )
    }
    for (const group of work) {
      const lead = group.title.trim()
      const detail = group.description.trim()
      const block = layout(
        detail === lead ? '' : detail,
        update ? 12 : 11,
        lead && !/[.!?]$/.test(lead) ? lead + '.' : lead,
        update ? right : right - 84,
      )
      const step = update ? 17 : 14
      room(Math.min(block.lines.length, 3) * step)
      if (!update) draw(time(group.minutes), right, 11, bold, ink, true, 76)
      printParagraph({ ...block, step })
      rule(hairline, 0.7, y + 5)
      y -= update ? 19 : 9
    }
    if (update) {
      if (cycle.refresh) {
        const terms = layout(
          'A ' +
            money(cycle.refresh.cents) +
            ' refresh adds ' +
            duration(cycle.refresh.minutes) +
            ' when paid in full. Unused hours carry forward.' +
            (extra
              ? ' This refresh covers future work only. Earlier extra time (' +
                time(extra) +
                ') stays separate.'
              : ''),
          12,
        )
        room(21 + terms.lines.length * terms.step)
        label('Next step')
        y -= 21
        printParagraph(terms)
      }
      return finish()
    }

    if (plan.gift) {
      const gift = plan.gift
      const line = layout(
        'Valued at ' + money(gift.value_cents) + ', provided at no charge.',
        10.5,
        gift.label + '  ·  ' + time(gift.minutes) + '.',
        right - 80,
      )
      room(line.lines.length * line.step + 20)
      y -= 4
      draw(money(0), right, 11, bold, teal, true)
      printParagraph(line, teal)
    }

    if (cycle.includedWorkspace) {
      const usage = layout(cycle.includedWorkspace, 10.5)
      room(22 + usage.step * usage.lines.length)
      y -= 6
      draw('Aico managed workspace  ·  Included', left, 10.5, bold, teal)
      draw(money(0), right, 11, bold, teal, true)
      y -= 15
      printParagraph(usage)
    }

    function section(heading: string) {
      room(68)
      y -= 8
      label(heading)
      y -= 20
    }
    function row(item: string, amount: string, receipt = '') {
      room(18)
      draw(item, left, 11, regular, ink, false, receipt ? 288 : 389)
      draw(receipt, right - 115, 11, regular, ink, true, 105)
      draw(amount, right, 11, bold, ink, true, 110)
      y -= 16
    }
    section('Prepaid time')
    row('Opening balance', time(plan.carryover_minutes))
    if (cycle.payments) {
      for (const payment of cycle.payments) {
        row(
          payment.opening ? 'Initial payment' : date(payment.date) + '  ·  Refresh paid',
          '+ ' + time(payment.minutes),
          money(payment.cents),
        )
      }
    } else if (prepaid.received_cents) {
      row('Payments received', '+ ' + time(plan.included_minutes), money(prepaid.received_cents))
    }
    room(40)
    row('Prepaid time used', '- ' + time(allowance - plan.remaining_minutes))
    rule(hairline, 0.7, y + 8)
    y -= 5
    row('Carrying forward', time(plan.remaining_minutes))

    const opening = cycle.expenseCreditBefore ?? 0
    const paid = cycle.expensePayments?.reduce((sum, p) => sum + p.cents, 0) ?? 0
    const applied = invoice.expense_credit_cents ?? 0
    const due = invoice.total_cents > 0
    const notes = [
      !issued && 'Only approved extras and expenses are billed separately.',
      issued && due && profile?.terms,
      issued && due && profile?.instructions,
      issued && profile?.contact,
      'Work details and receipts available on request.',
    ]
      .filter(Boolean)
      .join(' ')
    const note = layout(notes, 10.5)
    const totalHeight = 60 + note.lines.length * note.step
    const charges: [string, number][] = []
    if (extra) {
      charges.push([
        'Extra time  ·  ' + time(extra) + ' at ' + money(plan.overage_rate_cents) + ' per hour',
        invoice.labor_cents,
      ])
    }
    if (invoice.expenses_cents) charges.push(['Project tools and expenses', invoice.expenses_cents])
    if (invoice.discount_cents) charges.push(['Discount', -invoice.discount_cents])
    if (opening) charges.push(['Previous expense credit', -opening])
    for (const payment of cycle.expensePayments ?? []) {
      charges.push([date(payment.date) + '  ·  Expense payment received', -payment.cents])
    }
    if (!opening && !paid && applied) charges.push(['Expense payment received', -applied])
    if (opening + paid > applied)
      charges.push(['Expense credit carrying forward', opening + paid - applied])
    if (charges.length) {
      // Keep the total with its supporting figures, even on longer statements.
      room(28 + 16 * charges.length + totalHeight)
      section(issued ? 'Charges and credits' : 'Projected charges and credits')
      for (const [label, amount] of charges) row(label, money(amount))
    }
    room(totalHeight)
    y -= 5
    page.drawRectangle({ x: left, y: y - 38, width, height: 38, color: tint })
    y -= 25
    draw(issued ? 'Amount due' : 'Projected total', left + 14, 16, bold, teal)
    if (due) draw('Due ' + date(cycle.due), left + 160, 11, regular, muted)
    draw(money(invoice.total_cents), right - 14, 16, bold, teal, true, 180)
    y -= 33
    printParagraph(note, muted)
    return finish()
  }
  const logged =
    allowance && !extra
      ? (counted % 60 ? duration(counted) : counted / 60) + ' of ' + duration(allowance)
      : duration(counted)
  const balance = extra || plan.remaining_minutes
  const paid = cycle.paid ? 'The current retainer is paid. ' : ''
  const cumulative = prepaid
    ? duration(prepaid.consumed_minutes) + ' of ' + duration(prepaid.purchased_minutes)
    : ''
  const extraTime = extra ? duration(extra) + ' extra this period. ' : ''
  const bar = progress ? 87 : 58
  page.drawRectangle({ x: left, y: y - bar, width, height: bar, color: tint })
  if (progress) {
    function metric(x: number, max: number, value: string, caption: string) {
      draw(value, x, 20, bold, teal, false, max)
      y -= 29
      draw(caption, x, 10.5, regular, ink, false, max)
      y += 29
    }
    y -= 35
    if (prepaid) {
      metric(64, 132, duration(counted), 'Work this period')
      metric(211, 192, cumulative, 'Prepaid time used to date')
      metric(419, 129, duration(plan.remaining_minutes), 'Time remaining')
    } else {
      metric(
        64,
        195,
        logged,
        extra ? 'Logged · ' + duration(allowance) + ' included' : 'Logged so far',
      )
      if (allowance) metric(273, 137, duration(balance), extra ? 'Extra time' : 'Time remaining')
      metric(
        427,
        121,
        invoice.labor_cents ? money(invoice.labor_cents) : '$0',
        plan.overage_waived ? 'Extra time waived' : plan.includes_hours ? 'Extra labor' : 'Labor',
      )
    }
    y -= 76
    draw(
      (prepaid
        ? extraTime + 'Unused prepaid time carries forward.'
        : (cycle.paid ? 'The current retainer is paid through ' : 'The current period ends ') +
          date(cycle.to) +
          '.') + (provisional ? ' Hours are preliminary.' : ''),
      left,
      10.8,
      regular,
      muted,
    )
    y -= 30
  } else if (prepaid) {
    y -= 23
    draw(
      duration(counted) + ' this period   /   ' + duration(plan.remaining_minutes) + ' remaining',
      left + 15,
      13,
      bold,
      teal,
      false,
      width - 30,
    )
    y -= 21
    draw(
      cumulative +
        ' prepaid time used to date. ' +
        extraTime +
        (prepaid.received_cents
          ? money(prepaid.received_cents) + ' received this period.'
          : 'Unused time carries forward.'),
      left + 15,
      10.5,
      regular,
      muted,
      false,
      width - 30,
    )
    y -= 40
  } else {
    y -= 23
    const balanceLabel = allowance
      ? '   /   ' + duration(balance) + (extra ? ' extra' : issued ? ' unused' : ' left')
      : ''
    draw(
      logged + (issued ? ' worked' : ' logged so far') + balanceLabel,
      left + 15,
      13,
      bold,
      teal,
      false,
      width - 30,
    )
    y -= 21
    let note = paid
    if (extra) note += 'The retainer covers ' + duration(allowance) + '. '
    if (!issued) note += 'Hours and expenses are preliminary.'
    else if (plan.remaining_minutes)
      note += plan.rollover ? 'Unused time rolls over.' : 'Unused time does not roll over.'
    draw(note, left + 15, 10.5, regular, muted, false, width - 30)
    y -= 40
  }

  const narrative = presentation.narrative
  const paragraphs = (progress ? narrative?.progress : narrative?.invoice)?.filter((p) => p.trim())
  if (progress && narrative?.highlight?.trim()) {
    label('Progress at a glance')
    y -= 20
    paragraph('', 12, narrative.highlight)
    rule()
    y -= 25
  } else {
    label(through < cycle.to ? 'Work through ' + date(through) : 'Work delivered')
    y -= 22
  }
  if (paragraphs?.length) {
    const sentences = new Intl.Segmenter('en', { granularity: 'sentence' })
    const gap = progress ? 15 : 10
    const wrap = (size: number) =>
      paragraphs.map((text) => {
        const first = sentences.segment(text).containing(0)?.segment ?? ''
        return layout(text.slice(first.length), size, first)
      })
    // If a summary just spills over, use the invoice's body size. Never
    // truncate reviewed text or keep shrinking type for a longer report.
    const fits = (blocks: ReturnType<typeof wrap>) =>
      y - blocks.reduce((total, b) => total + b.lines.length * b.step + gap, -gap) >= 86
    let blocks = wrap(progress ? 12 : 11.2)
    if (progress && !fits(blocks)) {
      const compact = wrap(11.2)
      if (fits(compact)) blocks = compact
    }
    for (const block of blocks) {
      printParagraph(block)
      y -= gap
    }
  } else if (presentation.deliverables.length) {
    for (const group of presentation.deliverables) {
      const detail = group.description !== group.title ? group.description : ''
      paragraph(detail, 11.2, group.title + (detail ? '  —' : ''))
      y -= 6
    }
  } else {
    paragraph('No work recorded yet.', 11, '', muted)
  }

  if (!progress) {
    const rows: string[][] = []
    if (!prepaid)
      rows.push([
        'Next retainer  ·  ' + date(cycle.next) + ' – ' + date(cycle.nextEnd),
        date(cycle.next),
        money(invoice.retainer_cents),
      ])
    if (invoice.expenses_cents)
      rows.push([
        'Project tools and expenses' + (issued || prepaid ? '' : '  ·  estimate'),
        date(cycle.due),
        money(invoice.expenses_cents),
      ])
    const labor = plan.includes_hours
      ? 'Extra time  ·  ' +
        duration(extra) +
        (plan.overage_waived ? ' waived' : ' at ' + money(plan.overage_rate_cents) + ' per hour')
      : 'Labor'
    if (!prepaid || extra)
      rows.push([labor, invoice.labor_cents ? date(cycle.due) : '—', money(invoice.labor_cents)])
    if (invoice.discount_cents) rows.push(['Discount', '—', '-' + money(invoice.discount_cents)])
    if (invoice.expense_credit_cents)
      rows.push(['Expense payment received', '—', '-' + money(invoice.expense_credit_cents)])
    const paymentRequested = issued && (!prepaid || invoice.total_cents > 0)
    const notes = [
      !issued &&
        (prepaid
          ? 'Only project expenses and approved extra time are billed separately.'
          : 'The final invoice will reflect actual project expenses and any approved extra hours used.'),
      invoice.expenses_cents && 'Receipts are available on request.',
      paymentRequested && profile?.terms,
      paymentRequested && profile?.instructions,
      issued && profile?.contact,
    ]
      .filter(Boolean)
      .join(' ')
    // Keep payment details with the charge table when the narrative runs long.
    const noteLines = notes
      ? Math.max(2, Math.ceil(measure(safe(notes), regular, 10.5) / width))
      : 0
    if (!room(99 + rows.length * 35 + noteLines * 16)) {
      rule()
      y -= 24
    }
    if (rows.length) {
      label(issued ? 'Charges' : 'Projected charges')
      label('Due date', 363)
      label('Amount', right, true)
      y -= 26
    }
    for (const [item, due, amount] of rows) {
      draw(item, left, 11, regular, ink, false, 297)
      draw(due, 363, 10.5, regular, muted)
      draw(amount, right, 11, bold, ink, true, 108)
      y -= 14
      rule()
      y -= 21
    }
    y -= 11
    draw(issued ? 'Total due' : 'Projected total', left, 18, serif)
    draw(money(invoice.total_cents), right, 21, serif, teal, true, 255)
    y -= 38
    if (notes) paragraph(notes, 10.5, '', muted)
  }

  return finish()
}
