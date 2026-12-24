'use client'

import { lazy, Suspense } from 'react'
import type { Approval } from '@/lib/hooks/use-asks'
import { LoginScope } from '../LoginActions'
import { Meta } from './ask-shared'

const LazyGrantDecision = lazy(() =>
  import('../grants/ApprovalKeys').then((mod) => ({
    default: mod.GrantDecision,
  })),
)

export function ApprovalCard({
  tap,
  onBackup,
}: {
  tap: Approval
  onBackup?: (id: string) => void
}) {
  const hardware = tap.approval_tier === 'hardware_key'
  const minutes = Math.max(1, Math.round(tap.expiresInS / 60))
  return (
    <li className="lantern-ask" data-blocking="true">
      <Meta>
        <span className="lantern-chip" data-tone="wait">
          Grant request
        </span>
        <span className="min-w-0" style={{ color: 'var(--mist)' }}>
          {hardware
            ? 'Verified YubiKey or desktop tray'
            : tap.mobile_approval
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
        {tap.grant === 'login-action' && <LoginScope id={tap.id} />}
        {tap.finishBackup ? (
          <button
            type="button"
            className="lantern-btn primary small"
            onClick={() => onBackup?.(tap.id)}
          >
            Finish backup setup
          </button>
        ) : (
          (tap.mobile_approval || hardware) && (
            <Suspense fallback={null}>
              <LazyGrantDecision
                onDecision={(decision) => {
                  if (
                    decision === 'approve' &&
                    tap.grant === 'cloudflare-backups'
                  )
                    onBackup?.(tap.id)
                }}
                request={{ ...tap, agent: tap.requester ?? '' }}
              />
            </Suspense>
          )
        )}
        <a
          href={tap.url}
          target="_blank"
          rel="noreferrer noopener"
          className={
            tap.mobile_approval || hardware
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
