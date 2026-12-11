'use client'

import { ArrowLeft } from 'lucide-react'
import Link from 'next/link'
import { useSearchParams } from 'next/navigation'
import { Suspense } from 'react'
import { InvoiceView } from '@/components/projects/InvoiceView'
import styles from '@/components/projects/ProjectTimeTab.module.css'
import { useInvoice } from '@/lib/hooks/use-time'

function InvoiceRouteInner() {
  const params = useSearchParams()
  const id = params.get('id')?.trim() || null
  const query = useInvoice(id)

  return (
    <main className={styles.standalonePage}>
      <div className={styles.standaloneInner}>
        <div className={styles.invoiceBar} data-no-print="true">
          <Link
            href={
              query.data?.invoice.project_id
                ? `/projects?id=${encodeURIComponent(query.data.invoice.project_id)}&tab=time`
                : '/projects'
            }
            className="lantern-btn small ghost"
          >
            <ArrowLeft size={14} aria-hidden="true" />
            Back to project
          </Link>
        </div>

        {!id && (
          <div className={styles.emptyBox}>
            <span>
              Select an invoice from a project’s Time tab to print it.
            </span>
          </div>
        )}

        {id && query.isPending && (
          <div className={styles.emptyBox} role="status">
            <span>Loading invoice…</span>
          </div>
        )}

        {id && query.isError && (
          <div className={styles.emptyBox} role="alert">
            <span>Couldn’t load invoice {id}.</span>
            <button
              type="button"
              className="lantern-btn small"
              onClick={() => void query.refetch()}
            >
              Retry
            </button>
          </div>
        )}

        {query.data?.invoice && <InvoiceView invoice={query.data.invoice} />}
      </div>
    </main>
  )
}

/** /invoices?id=<invoiceId>: dedicated dark-on-screen / white-@media-print invoice page. */
export default function InvoicesRoute() {
  return (
    <Suspense fallback={null}>
      <InvoiceRouteInner />
    </Suspense>
  )
}
