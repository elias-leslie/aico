'use client'

import { ExternalLink, Lock, Printer } from 'lucide-react'
import Link from 'next/link'
import {
  formatDateLong,
  formatDuration,
  formatMoney,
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

        {invoice.by_person.length > 0 && (
          <div className={styles.invoiceTableWrap}>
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
                      {formatMoney(person.rate_cents, invoice.currency)}/h
                    </td>
                    <td className={styles.numCol}>
                      {formatMoney(person.subtotal_cents, invoice.currency)}
                    </td>
                  </tr>
                ))}
              </tbody>
            </table>
          </div>
        )}

        <div className={styles.invoiceTableWrap}>
          <table className={styles.invoiceTable}>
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
              {invoice.line_items.map((item) => (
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
                    {formatMoney(item.rate_cents, invoice.currency)}/h
                  </td>
                  <td className={styles.numCol}>
                    {formatMoney(item.amount_cents, invoice.currency)}
                  </td>
                </tr>
              ))}
            </tbody>
          </table>
        </div>

        <div className={styles.invoiceTotals}>
          <div className={styles.totalRow}>
            <span>Total time</span>
            <span>{formatDuration(invoice.total_minutes)}</span>
          </div>
          <div className={styles.totalGrand}>
            <span>Total ({invoice.currency})</span>
            <span>{formatMoney(invoice.subtotal_cents, invoice.currency)}</span>
          </div>
        </div>

        <footer className={styles.invoiceFootnote}>
          <span>Snapshot ID: {invoice.id}</span>
          {checkedPeers.length > 0 && (
            <span>
              Sync verified: {checkedPeers.map(([peer]) => peer).join(', ')}
            </span>
          )}
        </footer>
      </article>
    </div>
  )
}
