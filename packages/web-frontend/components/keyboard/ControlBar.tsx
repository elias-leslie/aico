'use client'

import {
  ArrowDown,
  ArrowLeft,
  ArrowRight,
  ArrowUp,
  ChevronDown,
  ChevronUp,
  CornerDownLeft,
  Eraser,
  Keyboard,
  KeyboardOff,
} from 'lucide-react'
import { type ReactNode, useState } from 'react'
import styles from './ControlBar.module.css'
import {
  type ArrowDirection,
  arrowSequence,
  CLEAR_PROMPT,
  KEY_SEQUENCES,
} from './keyMappings'
import {
  KEY_ROW_METRICS,
  keepKeyboardOpen,
  remSize,
  type TerminalInputHandler,
} from './types'

interface ControlBarProps {
  /** Sends a key to the session (and ends a sticky Ctrl). */
  onSend: TerminalInputHandler
  ctrlActive: boolean
  onCtrlToggle: () => void
  keyboardOpen: boolean
  onToggleKeyboard: () => void
  children?: ReactNode
  captureWaiting?: number
}

/**
 * The slim key row above the phone's keyboard: the keys a phone keyboard
 * lacks. Typing itself goes straight into the session.
 */
export function ControlBar({
  onSend,
  ctrlActive,
  onCtrlToggle,
  keyboardOpen,
  onToggleKeyboard,
  children,
  captureWaiting = 0,
}: ControlBarProps) {
  const [expanded, setExpanded] = useState(false)
  // Sized in rem so the phone's text-scaling setting scales the bar with the
  // keyboard it sits against.
  const iconSize = remSize(KEY_ROW_METRICS.iconSize)
  const icon = { width: iconSize, height: iconSize, strokeWidth: 1.7 }
  const key = (
    label: string,
    content: ReactNode,
    onPress: () => void,
    extra: { pressed?: boolean; title?: string; className?: string } = {},
  ) => (
    <button
      key={label}
      type="button"
      onPointerDown={keepKeyboardOpen}
      onClick={() => {
        navigator.vibrate?.(10)
        onPress()
      }}
      aria-label={label}
      aria-pressed={extra.pressed}
      title={extra.title ?? label}
      data-no-touch-tip
      className={`lantern-key flex-1 ${extra.className ?? ''}`}
      style={{ height: remSize(KEY_ROW_METRICS.buttonSize) }}
    >
      {content}
    </button>
  )

  const arrow = (
    direction: ArrowDirection,
    label: string,
    Icon: typeof ArrowUp,
  ) =>
    key(label, <Icon {...icon} />, () =>
      onSend(arrowSequence(direction, { ctrl: ctrlActive })),
    )
  const more = expanded ? 'Hide extra keys and files' : 'More keys and files'
  return (
    <div
      className={styles.bar}
      data-expanded={expanded}
      style={{ paddingBottom: KEY_ROW_METRICS.paddingY }}
    >
      {key(
        keyboardOpen ? 'Hide keyboard' : 'Show keyboard',
        keyboardOpen ? <KeyboardOff {...icon} /> : <Keyboard {...icon} />,
        onToggleKeyboard,
      )}
      {key('Esc', 'ESC', () => onSend(KEY_SEQUENCES.ESC))}
      {key('Tab', 'TAB', () => onSend(KEY_SEQUENCES.TAB), {
        className: styles.tab,
      })}
      {key('Ctrl', 'CTRL', onCtrlToggle, {
        pressed: ctrlActive,
        title: 'Ctrl for the next key',
      })}
      {arrow('up', 'Up', ArrowUp)}
      {arrow('down', 'Down', ArrowDown)}
      {key('Enter', <CornerDownLeft {...icon} />, () =>
        onSend(KEY_SEQUENCES.ENTER),
      )}
      <button
        type="button"
        className={`lantern-key relative ${styles.more}`}
        aria-label={
          captureWaiting ? `${more} (${captureWaiting} waiting)` : more
        }
        title={more}
        aria-expanded={expanded}
        onPointerDown={keepKeyboardOpen}
        onClick={() => setExpanded(!expanded)}
        style={{ height: remSize(KEY_ROW_METRICS.buttonSize) }}
      >
        {expanded ? <ChevronDown {...icon} /> : <ChevronUp {...icon} />}
        {captureWaiting > 0 && !expanded && (
          <span aria-hidden="true" className="lantern-rail-count">
            {captureWaiting}
          </span>
        )}
      </button>
      <div className={styles.extra}>
        {arrow('left', 'Left', ArrowLeft)}
        {arrow('right', 'Right', ArrowRight)}
        {key('Clear prompt', <Eraser {...icon} />, () => onSend(CLEAR_PROMPT), {
          title: 'Clear the prompt',
        })}
        {children}
      </div>
    </div>
  )
}
