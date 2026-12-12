'use client'

import * as Dialog from '@radix-ui/react-dialog'
import { AlertTriangle } from 'lucide-react'
import { useId, useRef } from 'react'

interface ConfirmationDialogProps {
  isOpen: boolean
  title: string
  message: string
  confirmText?: string
  /** A second way to confirm, between Cancel and the main button. */
  secondaryText?: string
  onSecondary?: () => void
  cancelText?: string
  variant?: 'danger' | 'warning'
  isPending?: boolean
  /** The confirm button's label while pending. */
  pendingText?: string
  error?: string | null
  onConfirm: () => void
  onCancel: () => void
}

/**
 * Confirmation dialog for destructive actions.
 * Uses Radix Dialog for focus trapping and restore.
 */
export function ConfirmationDialog({
  isOpen,
  title,
  message,
  confirmText = 'Confirm',
  secondaryText,
  onSecondary,
  cancelText = 'Cancel',
  variant = 'danger',
  isPending = false,
  pendingText = 'Ending session…',
  error = null,
  onConfirm,
  onCancel,
}: ConfirmationDialogProps) {
  const titleId = useId()
  const messageId = useId()
  const opener = useRef<Element | null>(null)
  const initialButtonRef = useRef<HTMLButtonElement>(null)
  const accentColor = variant === 'danger' ? 'var(--ember)' : 'var(--beacon)'

  return (
    <Dialog.Root
      open={isOpen}
      onOpenChange={(open) => {
        if (!open && !isPending) onCancel()
      }}
    >
      <Dialog.Portal>
        <Dialog.Overlay
          className="fixed inset-0 z-[10000]"
          style={{ backgroundColor: 'var(--scrim)' }}
        />
        <Dialog.Content
          data-testid="confirm-dialog"
          aria-labelledby={titleId}
          aria-describedby={messageId}
          className="fixed inset-0 z-[10001] flex items-center justify-center p-4 outline-none"
          onEscapeKeyDown={(event) => {
            event.stopPropagation()
            if (isPending) event.preventDefault()
          }}
          onOpenAutoFocus={(event) => {
            event.preventDefault()
            opener.current = document.activeElement
            initialButtonRef.current?.focus()
          }}
          onCloseAutoFocus={(event) => {
            event.preventDefault()
            if (opener.current instanceof HTMLElement) opener.current.focus()
          }}
        >
          <div className="lantern-sheet lantern-enter max-h-full w-full max-w-sm overflow-y-auto rounded-xl p-5">
            <div className="flex items-start gap-3">
              <AlertTriangle
                className="mt-0.5 h-5 w-5 flex-shrink-0"
                strokeWidth={1.7}
                style={{ color: accentColor }}
              />
              <div className="min-w-0">
                <Dialog.Title
                  id={titleId}
                  style={{
                    font: '500 17px/1.25 var(--font-display)',
                    color: 'var(--bone)',
                  }}
                >
                  {title}
                </Dialog.Title>
                <Dialog.Description
                  id={messageId}
                  className="mt-1.5 break-words text-[13px] leading-normal"
                  style={{ color: 'var(--mist)' }}
                >
                  {message}
                </Dialog.Description>
                {error && (
                  <p
                    role="alert"
                    className="mt-3 text-[13px]"
                    style={{ color: 'var(--bone)' }}
                  >
                    {error}
                  </p>
                )}
              </div>
            </div>

            <div className="mt-5 flex flex-wrap justify-end gap-2">
              <button
                type="button"
                ref={variant === 'danger' ? initialButtonRef : undefined}
                data-testid="confirm-dialog-cancel"
                onClick={onCancel}
                disabled={isPending}
                className="lantern-btn ghost max-md:min-h-11"
              >
                {cancelText}
              </button>
              {secondaryText && onSecondary && (
                <button
                  type="button"
                  data-testid="confirm-dialog-secondary"
                  onClick={onSecondary}
                  disabled={isPending}
                  className="lantern-btn max-md:min-h-11"
                >
                  {secondaryText}
                </button>
              )}
              <button
                type="button"
                ref={variant === 'warning' ? initialButtonRef : undefined}
                data-testid="confirm-dialog-confirm"
                onClick={onConfirm}
                disabled={isPending}
                aria-busy={isPending}
                className="lantern-btn max-md:min-h-11"
                style={{
                  height: 'auto',
                  whiteSpace: 'normal',
                  paddingBlock: 8,
                  borderColor: accentColor,
                  backgroundColor: `color-mix(in srgb, ${accentColor} 16%, transparent)`,
                }}
              >
                {isPending ? pendingText : confirmText}
              </button>
            </div>
          </div>
        </Dialog.Content>
      </Dialog.Portal>
    </Dialog.Root>
  )
}
