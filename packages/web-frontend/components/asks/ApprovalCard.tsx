'use client'

import type { Approval } from '@/lib/hooks/use-asks'
import { GrantDecision } from '../grants/ApprovalKeys'
import { Meta } from './ask-shared'

export function ApprovalCard({ tap }: { tap: Approval }) {
  const minutes = Math.max(1, Math.round(tap.expiresInS / 60))
  return (
    <li className="lantern-ask" data-blocking="true">
      <Meta>
        <span className="lantern-chip" data-tone="wait">
          Grant request
        </span>
        <span className="min-w-0" style={{ color: 'var(--mist)' }}>
          {tap.mobile_approval
            ? 'Phone or security key'
            : 'Security key in the Aico tray'}{' '}
          · expires in{' '}
          {minutes >= 60
            ? `${Math.floor(minutes / 60)}h ${minutes % 60}m`
            : `${minutes}m`}
        </span>
      </Meta>
      <p className="mb-2 font-semibold" style={{ overflowWrap: 'anywhere' }}>
        {tap.title}
      </p>
      {tap.reason && (
        <p className="mb-2" style={{ overflowWrap: 'anywhere' }}>
          {tap.reason}
        </p>
      )}
      {tap.requester && <small>Requested by {tap.requester}</small>}
      <div className="lantern-ask-actions" style={{ marginTop: 0 }}>
        {tap.mobile_approval && (
          <GrantDecision request={{ ...tap, agent: tap.requester ?? '' }} />
        )}
        <a
          href={tap.url}
          target="_blank"
          rel="noreferrer noopener"
          className={
            tap.mobile_approval
              ? 'lantern-btn small'
              : 'lantern-btn primary small'
          }
        >
          Review request
        </a>
        <a href="/grants" className="lantern-btn small">
          All grants
        </a>
      </div>
    </li>
  )
}
