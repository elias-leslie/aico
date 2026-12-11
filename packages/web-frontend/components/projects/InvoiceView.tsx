'use client'

import { ExternalLink, Lock, Printer } from 'lucide-react'
import Link from 'next/link'
import {
  formatDateLong,
  formatDuration,
  formatHoursDecimal,
  formatMoney,
  formatSyncTimestamp,
  type InvoiceSnapshot,
} from '@/lib/api/time'
import styles from './ProjectTimeTab.module.css'

const SOURCE_LABEL: Record<string, string> = {
  auto: 'Tracked',
  agent: 'Agent',
  manual: 'Manual',
}

/**
 * Printable invoice view: renders inside a dark Lantern frame on screen
 * (uilint-clean) and switches to crisp white paper under `@media print`.
 */
export function InvoiceView({
  invoice,
  isPreview = false,
  showStandaloneLink = false,
}: {
  invoice: InvoiceSnapshot
  isPreview?: boolean
  showStandaloneLink?: boolean
}) {
  const checkedPeers = Object.entries(invoice.watermarks_checked ?? {})
  const rateBreakdown = invoice.rate_breakdown ?? null
  const roleTitle = invoice.role_title ?? rateBreakdown?.role_title ?? null
  const retainerLine = invoice.retainer_line ?? null
  const retainerSummary = invoice.retainer_summary ?? null
  const expenseLines = invoice.expense_lines ?? []
  const discountLines = invoice.discount_lines ?? []
  const retainerCents =
    invoice.retainer_cents ?? retainerLine?.amount_cents ?? 0
  const expensesCents =
    invoice.expenses_cents ??
    expenseLines.reduce((sum, item) => sum + item.amount_cents, 0)
  const discountCents = invoice.discount_cents ?? 0
  const laborCents =
    invoice.labor_cents ??
    Math.max(0, invoice.subtotal_cents - retainerCents - expensesCents)
  const grandTotalCents =
    invoice.total_cents ?? Math.max(0, invoice.subtotal_cents - discountCents)
  const hoursCoveredByRetainer = Boolean(
    retainerSummary?.includes_hours ?? retainerLine?.includes_hours,
  )

  const retainerDetailText = (() => {
    if (!retainerSummary) {
      return retainerLine?.includes_hours
        ? 'Covers tracked hours'
        : 'Plus hourly work'
    }
    if (!retainerSummary.includes_hours) {
      return 'Base monthly retainer · hours billed separately'
    }
    if (retainerSummary.available_minutes <= 0) {
      return 'Covers tracked hours'
    }
    const parts: string[] = [
      `${formatHoursDecimal(retainerSummary.included_minutes)} included`,
    ]
    if (retainerSummary.carryover_minutes > 0) {
      parts.push(
        `+${formatHoursDecimal(retainerSummary.carryover_minutes)} carryover`,
      )
    }
    parts.push(`${formatHoursDecimal(retainerSummary.used_minutes)} worked`)
    if (retainerSummary.overage_minutes > 0) {
      parts.push(
        `${formatHoursDecimal(retainerSummary.overage_minutes)} overage`,
      )
    } else if (retainerSummary.remaining_minutes > 0) {
      parts.push(
        retainerSummary.rollover
          ? `${formatHoursDecimal(retainerSummary.remaining_minutes)} rolls over`
          : `${formatHoursDecimal(retainerSummary.remaining_minutes)} unused (no rollover)`,
      )
    }
    return parts.join(' · ')
  })()

  return (
    <div className={styles.invoiceFrame}>
      {!isPreview && (
        <div className={styles.invoiceBar} data-no-print="true">
          <span className={`${styles.chip} ${styles.chipInvoiced}`}>
            <Lock size={11} aria-hidden="true" />
            Frozen snapshot
          </span>
          <span className={styles.spacer} />
          {showStandaloneLink && (
            <Link
              href={`/invoices?id=${encodeURIComponent(invoice.id)}`}
              className="lantern-btn small ghost"
            >
              <ExternalLink size={13} aria-hidden="true" />
              Printable page
            </Link>
          )}
          <button
            type="button"
            className="lantern-btn small primary"
            onClick={() => window.print()}
          >
            <Printer size={13} aria-hidden="true" />
            Print / Save PDF
          </button>
        </div>
      )}

      <article
        className={styles.invoiceDoc}
        aria-label={`Invoice ${invoice.number}`}
      >
        <header className={styles.invoiceTop}>
          <div className={styles.invoiceBrand}>
            <h2 className={styles.invoiceHeading}>
              {isPreview ? 'Invoice preview' : 'Invoice'}
            </h2>
            <span className={styles.invoiceNumber}>{invoice.number}</span>
          </div>
          <div className={styles.invoiceMeta}>
            <span>
              Period: {formatDateLong(invoice.range_start)} –{' '}
              {formatDateLong(invoice.range_end)}
            </span>
            <span>
              {isPreview ? 'Draft date' : 'Issued'}:{' '}
              {formatDateLong(invoice.issued_at)}
            </span>
            <span>Project: {invoice.project_name}</span>
          </div>
        </header>

        <section className={styles.invoiceParties} aria-label="Invoice parties">
          <div>
            <p className={styles.partyLabel}>Bill to</p>
            <p className={styles.partyName}>{invoice.client.name}</p>
            {invoice.client.email && (
              <p className={styles.partyDetail}>{invoice.client.email}</p>
            )}
            {invoice.client.address && (
              <p className={styles.partyDetail}>{invoice.client.address}</p>
            )}
            {invoice.client.notes && (
              <p className={styles.partyDetail}>{invoice.client.notes}</p>
            )}
          </div>
          <div>
            <p className={styles.partyLabel}>Issued by</p>
            <p className={styles.partyName}>{invoice.issued_by}</p>
            <p className={styles.partyDetail}>Hub: {invoice.hub_id}</p>
          </div>
        </section>

        {(roleTitle ||
          (rateBreakdown &&
            (rateBreakdown.base_rate_cents !== null ||
              rateBreakdown.rate_discounts.length > 0))) && (
          <section
            className={styles.invoiceRateBox}
            aria-label="Role and rate breakdown"
          >
            {roleTitle && (
              <div className={styles.invoiceRateRole}>Role: {roleTitle}</div>
            )}
            {rateBreakdown?.base_rate_cents !== null &&
              rateBreakdown?.base_rate_cents !== undefined && (
                <div className={styles.invoiceRateLine}>
                  <span>Standard hourly rate</span>
                  <span className={styles.numCol}>
                    {formatMoney(
                      rateBreakdown.base_rate_cents,
                      invoice.currency,
                    )}
                    /h
                  </span>
                </div>
              )}
            {rateBreakdown?.rate_discounts.map((disc) => (
              <div key={disc.id} className={styles.invoiceRateLine}>
                <span>{disc.label}</span>
                <span
                  className={`${styles.numCol} ${styles.invoiceDiscountAmt}`}
                >
                  −{formatMoney(disc.amount_cents, invoice.currency)}/h
                </span>
              </div>
            ))}
            {rateBreakdown &&
              (rateBreakdown.effective_rate_cents > 0 ||
                rateBreakdown.base_rate_cents !== null ||
                rateBreakdown.rate_discounts.length > 0) && (
                <div className={styles.invoiceRateEffective}>
                  <span>After discounts</span>
                  <span className={styles.numCol}>
                    {formatMoney(
                      rateBreakdown.effective_rate_cents,
                      invoice.currency,
                    )}
                    /h
                  </span>
                </div>
              )}
          </section>
        )}

        {retainerLine && (
          <section className={styles.invoiceTableWrap} aria-label="Retainer">
            <h3 className={styles.invoiceSectionHead}>Retainer</h3>
            <table className={styles.invoiceTable}>
              <thead>
                <tr>
                  <th>Description</th>
                  <th>Details</th>
                  <th className={styles.numCol}>Amount</th>
                </tr>
              </thead>
              <tbody>
                <tr>
                  <td>{retainerLine.label}</td>
                  <td>{retainerDetailText}</td>
                  <td className={styles.numCol}>
                    {formatMoney(retainerLine.amount_cents, invoice.currency)}
                  </td>
                </tr>
                {retainerSummary && retainerSummary.overage_minutes > 0 && (
                  <tr>
                    <td>
                      Overage (
                      {formatHoursDecimal(retainerSummary.overage_minutes)} @{' '}
                      {formatMoney(
                        retainerSummary.overage_rate_cents,
                        invoice.currency,
                      )}
                      /h)
                      {retainerSummary.overage_waived && (
                        <span className={styles.invoiceWaivedTag}>
                          Waived · complimentary
                        </span>
                      )}
                    </td>
                    <td>
                      {retainerSummary.overage_waived
                        ? `Complimentary (${formatMoney(retainerSummary.waived_overage_cents, invoice.currency)} value)`
                        : 'Hours beyond retainer cap'}
                    </td>
                    <td className={styles.numCol}>
                      {formatMoney(
                        retainerSummary.overage_cents,
                        invoice.currency,
                      )}
                    </td>
                  </tr>
                )}
              </tbody>
            </table>
          </section>
        )}

        {invoice.line_items.length > 0 && (
          <section
            className={styles.invoiceTableWrap}
            aria-label={hoursCoveredByRetainer ? 'Work log' : 'Time and labor'}
          >
            <h3 className={styles.invoiceSectionHead}>
              {hoursCoveredByRetainer
                ? 'Work Log (included in retainer)'
                : 'Time & Labor'}
            </h3>

            {invoice.by_person.length > 0 && (
              <table className={styles.invoiceTable}>
                <thead>
                  <tr>
                    <th>Contributor</th>
                    <th className={styles.numCol}>Entries</th>
                    <th className={styles.numCol}>Hours</th>
                    <th className={styles.numCol}>Rate</th>
                    <th className={styles.numCol}>Subtotal</th>
                  </tr>
                </thead>
                <tbody>
                  {invoice.by_person.map((person) => (
                    <tr key={person.user_email}>
                      <td>{person.user_name}</td>
                      <td className={styles.numCol}>{person.entry_count}</td>
                      <td className={styles.numCol}>
                        {formatDuration(person.minutes)}
                      </td>
                      <td className={styles.numCol}>
                        {hoursCoveredByRetainer
                          ? 'Included'
                          : `${formatMoney(person.rate_cents, invoice.currency)}/h`}
                      </td>
                      <td className={styles.numCol}>
                        {hoursCoveredByRetainer
                          ? formatMoney(0, invoice.currency)
                          : formatMoney(
                              person.subtotal_cents,
                              invoice.currency,
                            )}
                      </td>
                    </tr>
                  ))}
                </tbody>
              </table>
            )}

            <table className={styles.invoiceTable} style={{ marginTop: 10 }}>
              <thead>
                <tr>
                  <th>Date</th>
                  <th>Person</th>
                  <th>Description</th>
                  <th className={styles.numCol}>Hours</th>
                  <th className={styles.numCol}>Rate</th>
                  <th className={styles.numCol}>Amount</th>
                </tr>
              </thead>
              <tbody>
                {invoice.line_items.map((item) => {
                  const covered =
                    hoursCoveredByRetainer || Boolean(item.included_in_retainer)
                  return (
                    <tr key={item.entry_id}>
                      <td>{item.date}</td>
                      <td>{item.user_name}</td>
                      <td>
                        {item.note || `${invoice.project_name} work`}
                        {' · '}
                        <span className={styles.totalsMuted}>
                          {SOURCE_LABEL[item.source] ?? item.source}
                        </span>
                      </td>
                      <td className={styles.numCol}>
                        {formatDuration(item.minutes)}
                      </td>
                      <td className={styles.numCol}>
                        {covered
                          ? 'Included'
                          : `${formatMoney(item.rate_cents, invoice.currency)}/h`}
                      </td>
                      <td className={styles.numCol}>
                        {formatMoney(item.amount_cents, invoice.currency)}
                      </td>
                    </tr>
                  )
                })}
              </tbody>
            </table>
          </section>
        )}

        {expenseLines.length > 0 && (
          <section
            className={styles.invoiceTableWrap}
            aria-label="Expenses and subscriptions"
          >
            <h3 className={styles.invoiceSectionHead}>
              Expenses &amp; Subscriptions
            </h3>
            <table className={styles.invoiceTable}>
              <thead>
                <tr>
                  <th>Date</th>
                  <th>Type</th>
                  <th>Description</th>
                  <th className={styles.numCol}>Amount</th>
                </tr>
              </thead>
              <tbody>
                {expenseLines.map((item) => (
                  <tr key={item.id}>
                    <td>{item.date ?? 'Monthly'}</td>
                    <td>
                      {item.kind === 'recurring' ? 'Subscription' : 'Expense'}
                    </td>
                    <td>
                      {item.description}
                      {item.category && (
                        <>
                          {' · '}
                          <span className={styles.totalsMuted}>
                            {item.category}
                          </span>
                        </>
                      )}
                      {item.note && (
                        <>
                          {' — '}
                          <span className={styles.totalsMuted}>
                            {item.note}
                          </span>
                        </>
                      )}
                    </td>
                    <td className={styles.numCol}>
                      {formatMoney(item.amount_cents, invoice.currency)}
                    </td>
                  </tr>
                ))}
              </tbody>
            </table>
          </section>
        )}

        <div className={styles.invoiceTotals}>
          {retainerCents > 0 && (
            <div className={styles.totalRow}>
              <span>{retainerLine?.label ?? 'Retainer'}</span>
              <span className={styles.numCol}>
                {formatMoney(retainerCents, invoice.currency)}
              </span>
            </div>
          )}
          {invoice.total_minutes > 0 && (
            <div className={styles.totalRow}>
              <span>
                {hoursCoveredByRetainer
                  ? `Work log (${formatDuration(invoice.total_minutes)})`
                  : `Total time (${formatDuration(invoice.total_minutes)})`}
              </span>
              <span className={styles.numCol}>
                {hoursCoveredByRetainer
                  ? 'Included'
                  : formatMoney(laborCents, invoice.currency)}
              </span>
            </div>
          )}
          {retainerSummary && retainerSummary.overage_minutes > 0 && (
            <div className={styles.totalRow}>
              <span>
                Overage ({formatHoursDecimal(retainerSummary.overage_minutes)}
                {retainerSummary.overage_waived ? ' · waived' : ''})
              </span>
              <span className={styles.numCol}>
                {formatMoney(retainerSummary.overage_cents, invoice.currency)}
              </span>
            </div>
          )}
          {expensesCents > 0 && (
            <div className={styles.totalRow}>
              <span>Expenses &amp; subscriptions</span>
              <span className={styles.numCol}>
                {formatMoney(expensesCents, invoice.currency)}
              </span>
            </div>
          )}
          {discountLines.length > 0 && (
            <>
              <div className={styles.totalRow}>
                <span>Subtotal</span>
                <span className={styles.numCol}>
                  {formatMoney(invoice.subtotal_cents, invoice.currency)}
                </span>
              </div>
              {discountLines.map((disc) => (
                <div key={disc.id} className={styles.totalRow}>
                  <span>
                    {disc.label}
                    {disc.kind === 'percent' ? ` (${disc.amount}%)` : ''}
                  </span>
                  <span
                    className={`${styles.numCol} ${styles.invoiceDiscountAmt}`}
                  >
                    −{formatMoney(disc.discount_cents, invoice.currency)}
                  </span>
                </div>
              ))}
            </>
          )}
          <div className={styles.totalGrand}>
            <span>Total ({invoice.currency})</span>
            <span>{formatMoney(grandTotalCents, invoice.currency)}</span>
          </div>
        </div>

        <footer className={styles.invoiceFootnote}>
          <span>Snapshot ID: {invoice.id}</span>
          {checkedPeers.length > 0 && (
            <details>
              <summary>
                Time records checked through {formatDateLong(invoice.range_end)}
              </summary>
              {checkedPeers.map(([peer, at]) => (
                <div key={peer}>
                  {peer} · <time dateTime={at}>{formatSyncTimestamp(at)}</time>
                </div>
              ))}
            </details>
          )}
        </footer>
      </article>
    </div>
  )
}
