'use client'

import {
  Box,
  CircleStop,
  CloudOff,
  Cpu,
  Ellipsis,
  Eye,
  HardDrive,
  Keyboard,
  Laptop,
  LockKeyhole,
  MapPin,
  Monitor,
  Network,
  Server,
  Shield,
  UserPlus,
  X,
} from 'lucide-react'
import { useCallback, useId, useRef, useState } from 'react'
import type { SessionInput } from '@/lib/frame/session-input'
import type { SessionCheckIn } from '@/lib/hooks/use-terminal-sessions'
import { sessionMachine } from '@/lib/machines'
import { CheckInBadge } from '../CheckInBadge'
import { RowActionMenu } from './RowActionMenu'
import styles from './SessionMachine.module.css'

const INPUT = {
  type: {
    icon: Keyboard,
    label: 'Can type',
    tip: 'You can type in this session.',
  },
  watch: {
    icon: Eye,
    label: 'Read only',
    tip: 'You can watch this session but can’t type.',
  },
  join: {
    icon: UserPlus,
    label: 'Can join',
    tip: 'Choose Join in this session to start typing.',
  },
  offline: {
    icon: CloudOff,
    label: 'Offline',
    tip: 'This session is disconnected.',
  },
  checking: {
    icon: Ellipsis,
    label: 'Checking',
    tip: 'Checking your access to this session.',
  },
  ended: {
    icon: CircleStop,
    label: 'Ended',
    tip: 'This session has ended.',
  },
  unavailable: {
    icon: LockKeyhole,
    label: 'Unavailable',
    tip: 'This session is unavailable to you.',
  },
} satisfies Record<
  SessionInput,
  { icon: typeof Eye; label: string; tip: string }
>

export function InputBadge({
  input,
  compact = false,
}: {
  input: SessionInput
  compact?: boolean
}) {
  const { icon: Icon, label, tip } = INPUT[input]
  return (
    <span
      title={tip}
      className="inline-flex shrink-0 items-center gap-1 text-[11.5px] font-medium"
      style={{
        color:
          input === 'type'
            ? 'var(--jade)'
            : input === 'join'
              ? 'var(--lantern)'
              : 'inherit',
      }}
    >
      <Icon size={15} aria-hidden="true" />
      {compact ? <span className="sr-only">{label}</span> : label}
    </span>
  )
}

const MARKS = {
  desktop: [Monitor, 'var(--helm)', 'workstation'],
  vm: [Server, '#c19cff', 'collaboration VM'],
  laptop: [Laptop, '#67d7bb', 'Mac'],
  standby: [Box, '#f3ad83', 'standby'],
  worker: [Cpu, '#89d5f3', 'agent VM'],
  hunt: [Shield, '#f2a4bf', 'security VM'],
  server: [HardDrive, 'var(--bone)', 'Aico server'],
  remote: [Network, 'var(--mist)', 'linked machine'],
} as const

export function SessionMachine({
  name,
  host,
  localMachine,
  state,
  input,
  mobile,
  detail,
  checkIns,
}: {
  name: string
  host?: string
  localMachine?: string
  state?: string
  input?: SessionInput
  mobile: boolean
  checkIns?: SessionCheckIn[]
  detail: string
}) {
  const machine = sessionMachine(host, localMachine)
  const [Icon, color, kind] = MARKS[machine.kind]
  const site = machine.site
  const title = site ? `${site.owner}’s ${kind}` : kind
  const online = !state || state === 'connected'
  const trigger = useRef<HTMLButtonElement>(null)
  const tooltip = useId()
  const [view, setView] = useState<'preview' | 'details' | null>(null)
  const close = useCallback(() => {
    if (view === 'details') trigger.current?.focus({ preventScroll: true })
    setView(null)
  }, [view])
  const preview = view === 'preview' && !mobile
  const label = [`Machine for ${name}`, machine.name, title, site?.location]
    .filter(Boolean)
    .join(' · ')
  return (
    <span
      className={styles.wrap}
      onPointerLeave={() => {
        if (preview && !trigger.current?.matches(':focus-visible')) close()
      }}
    >
      <button
        type="button"
        ref={trigger}
        className={styles.trigger}
        style={{ color }}
        aria-label={label}
        aria-haspopup="dialog"
        aria-expanded={view === 'details'}
        aria-describedby={preview ? tooltip : undefined}
        data-no-touch-tip=""
        onPointerEnter={(event) => {
          if (!mobile && event.pointerType !== 'touch' && !view)
            setView('preview')
        }}
        onFocus={(event) => {
          if (!mobile && event.currentTarget.matches(':focus-visible') && !view)
            setView('preview')
        }}
        onBlur={() => {
          if (preview) close()
        }}
        onClick={() => setView('details')}
      >
        <Icon size={18} strokeWidth={1.85} aria-hidden="true" />
      </button>
      {(preview || view === 'details') && trigger.current && (
        <RowActionMenu
          open
          label={label}
          anchor={{ kind: 'element', element: trigger.current }}
          tooltipId={preview ? tooltip : undefined}
          onClose={close}
          items={[]}
          subview={
            <div className={styles.card}>
              <div className={styles.head}>
                <Icon size={21} style={{ color }} aria-hidden="true" />
                <div>
                  <strong>{title}</strong>
                  <p>{machine.name}</p>
                </div>
                {!preview && (
                  <button
                    type="button"
                    className={styles.close}
                    aria-label="Close machine details"
                    onClick={close}
                  >
                    <X size={18} aria-hidden="true" />
                  </button>
                )}
              </div>
              {site && (
                <div className={styles.location}>
                  <MapPin size={15} aria-hidden="true" />
                  <span>
                    {site.location}
                    {site.node && ` · Hosted on ${site.node}`}
                  </span>
                </div>
              )}
              <p>{machine.purpose}</p>
              {!preview && (
                <p className={styles.detail}>
                  {name}
                  {detail && ` · ${detail}`}
                </p>
              )}
              <CheckInBadge checkIns={checkIns} />
              <div className={styles.foot}>
                <span style={{ color: online ? 'var(--jade)' : 'var(--bone)' }}>
                  {online
                    ? 'Connected'
                    : state === 'powered_off'
                      ? 'Powered off'
                      : state === 'connecting'
                        ? 'Connecting'
                        : state === 'identity_changed'
                          ? 'Identity changed'
                          : 'Offline'}
                </span>
                {input === 'offline' ? (
                  <span>Session disconnected</span>
                ) : (
                  input && <InputBadge input={input} />
                )}
              </div>
            </div>
          }
        />
      )}
    </span>
  )
}
