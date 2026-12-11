'use client'

import {
  Activity,
  Gauge,
  GitCompare,
  History,
  Settings,
  UserRound,
} from 'lucide-react'
import Link from 'next/link'
import type { MouseEvent } from 'react'
import { useAuthSession } from '@/lib/hooks/use-auth-session'
import { useFrame } from './FrameContext'
import { GlancePopover } from './glance/GlancePopover'
import { GlanceQuota } from './glance/GlanceQuota'
import { useUsageMeter } from './QuotaMeter'
import { RailPopover } from './RailPopover'
import { SettingsMenu } from './Settings'
import styles from './SidebarFooter.module.css'
import { SidebarUpdateIndicator } from './SidebarUpdateIndicator'
import { SystemSection, useSystemState } from './SystemSection'

const SYSTEM_DOT: Record<'ok' | 'warn' | 'failed' | 'pending', string> = {
  ok: 'var(--jade)',
  warn: 'var(--lantern)',
  failed: 'var(--ember)',
  pending: 'var(--mist)',
}

function SystemFooterButton({ rail }: { rail: boolean }) {
  const system = useSystemState()
  const label = system.chips.length
    ? `System: ${system.chips.map((chip) => chip.text).join(', ')}`
    : system.pending
      ? 'System: checking'
      : `System: all OK${system.machines ? `, ${system.machines}` : ''}`
  return (
    <RailPopover
      label={label}
      panelLabel="System"
      placement={rail ? 'beside' : 'above'}
      className={styles.iconBtn}
      extra={{
        'data-testid': rail ? 'rail-system' : 'footer-system',
        'data-worst': system.worst,
      }}
      icon={
        <>
          <Activity
            className="h-[18px] w-[18px]"
            strokeWidth={1.7}
            aria-hidden="true"
          />
          <span
            aria-hidden="true"
            className={styles.dot}
            style={{ background: SYSTEM_DOT[system.worst] }}
          />
        </>
      }
    >
      <SystemSection popout />
    </RailPopover>
  )
}

function UsageFooterButton({ rail }: { rail: boolean }) {
  const meter = useUsageMeter()
  const dotColor = meter.danger
    ? 'var(--ember)'
    : meter.warn
      ? 'var(--lantern)'
      : null
  return (
    <RailPopover
      label={meter.label}
      panelLabel="Usage & limits"
      placement={rail ? 'beside' : 'above'}
      className={styles.iconBtn}
      extra={{ 'data-testid': rail ? 'rail-usage' : 'footer-usage' }}
      icon={
        <>
          <Gauge
            className="h-[18px] w-[18px]"
            strokeWidth={1.7}
            aria-hidden="true"
          />
          {dotColor && (
            <span
              aria-hidden="true"
              className={styles.dot}
              data-testid={meter.danger ? 'quota-danger' : 'quota-warn'}
              style={{ background: dotColor }}
            />
          )}
        </>
      }
    >
      <GlancePopover title="Usage & limits" head={meter.head} href="/quota">
        <GlanceQuota />
      </GlancePopover>
    </RailPopover>
  )
}

/**
 * Unified sidebar footer toolbar:
 * - Owner: [System•] [Changes] [History] [Usage] [Settings] + reserved right-aligned slot for P4a's [↑].
 * - Collaborator: [Changes] [History] + subtle Collaborator badge.
 */
export function SidebarFooter({
  rail = false,
  onOpenSettingsPage,
}: {
  rail?: boolean
  /** Phone sheet: opens Settings as an in-sheet page instead of a popover menu. */
  onOpenSettingsPage?: () => void
}) {
  const frame = useFrame()
  const auth = useAuthSession()
  const pathname = frame?.pathname ?? '/'

  const openHref = (event: MouseEvent<HTMLAnchorElement>, href: string) => {
    if (!frame) return
    event.preventDefault()
    frame.open(href)
  }

  const changesCurrent = pathname === '/changes'
  const historyCurrent = pathname === '/history' || pathname === '/today'

  if (auth.isCollaborator) {
    const collabTitle = `${auth.name ?? auth.email ?? 'Collaborator'} · Collaborator`
    return (
      <nav
        aria-label="Workspace footer"
        className={rail ? styles.railFooter : styles.footer}
        data-testid={rail ? 'rail-footer' : 'sidebar-footer'}
      >
        {auth.permissions?.viewChanges && (
          <Link
            href="/changes"
            className={styles.iconBtn}
            aria-label="Changes"
            title="Changes"
            aria-current={changesCurrent ? 'page' : undefined}
            data-testid={rail ? 'rail-changes' : 'footer-changes'}
            onClick={(event) => openHref(event, '/changes')}
          >
            <GitCompare
              className="h-[18px] w-[18px]"
              strokeWidth={1.7}
              aria-hidden="true"
            />
          </Link>
        )}
        <Link
          href="/history"
          className={styles.iconBtn}
          aria-label="History"
          title="History"
          aria-current={historyCurrent ? 'page' : undefined}
          data-testid={rail ? 'rail-history' : 'footer-history'}
          onClick={(event) => openHref(event, '/history')}
        >
          <History
            className="h-[18px] w-[18px]"
            strokeWidth={1.7}
            aria-hidden="true"
          />
        </Link>
        {rail ? (
          <span
            className={styles.iconBtn}
            title={collabTitle}
            aria-label={collabTitle}
            data-testid="rail-collaborator-badge"
            style={{ pointerEvents: 'none' }}
          >
            <UserRound
              className="h-[18px] w-[18px]"
              strokeWidth={1.7}
              aria-hidden="true"
            />
          </span>
        ) : (
          <div className={styles.collabBadge} data-testid="collaborator-badge">
            <span className={styles.collabName}>
              {auth.name ?? auth.email ?? 'Collaborator'}
            </span>
            <span className="status-chip off">Collaborator</span>
          </div>
        )}
      </nav>
    )
  }

  return (
    <nav
      aria-label="Sidebar footer"
      className={rail ? styles.railFooter : styles.footer}
      data-testid={rail ? 'rail-footer' : 'sidebar-footer'}
    >
      <SystemFooterButton rail={rail} />
      <Link
        href="/changes"
        className={styles.iconBtn}
        aria-label="Changes"
        title="Changes"
        aria-current={changesCurrent ? 'page' : undefined}
        data-testid={rail ? 'rail-changes' : 'footer-changes'}
        onClick={(event) => openHref(event, '/changes')}
      >
        <GitCompare
          className="h-[18px] w-[18px]"
          strokeWidth={1.7}
          aria-hidden="true"
        />
      </Link>
      <Link
        href="/history"
        className={styles.iconBtn}
        aria-label="History"
        title="History"
        aria-current={historyCurrent ? 'page' : undefined}
        data-testid={rail ? 'rail-history' : 'footer-history'}
        onClick={(event) => openHref(event, '/history')}
      >
        <History
          className="h-[18px] w-[18px]"
          strokeWidth={1.7}
          aria-hidden="true"
        />
      </Link>
      <UsageFooterButton rail={rail} />
      {onOpenSettingsPage && !rail ? (
        <button
          type="button"
          className={styles.iconBtn}
          aria-label="Settings"
          title="Settings"
          data-testid="footer-settings"
          onClick={onOpenSettingsPage}
        >
          <Settings
            className="h-[18px] w-[18px]"
            strokeWidth={1.7}
            aria-hidden="true"
          />
        </button>
      ) : (
        <SettingsMenu
          frame={frame}
          icon
          placement={rail ? 'beside' : 'above'}
          buttonClassName={styles.iconBtn}
        />
      )}
      {/* Right-aligned owner-only slot for P4a's provider CLI update icon ([↑]). */}
      <span className={styles.updatesSlot} data-slot="footer-updates">
        <SidebarUpdateIndicator rail={rail} />
      </span>
    </nav>
  )
}
