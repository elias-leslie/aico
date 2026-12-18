'use client'

import { Camera, Paperclip } from 'lucide-react'
import { useState } from 'react'
import { CaptureSheet } from '@/components/capture/CaptureSheet'
import { MobileKeyboard } from '@/components/keyboard/MobileKeyboard'
import { captureQueueLeft, useCaptureQueue } from '@/lib/capture-queue'
import { useAuthSession } from '@/lib/hooks/use-auth-session'
import { isMobileDevice } from '@/lib/utils/device'

interface TerminalMobileSectionProps {
  sessions: Array<{ id: string }>
  activeSessionId?: string | null
  handleKeyboardInput: (input: string) => void
  handleKeyboardPaste: (text: string) => void
  handleFileSelect?: (file: File | File[]) => void
  onUploadClick?: () => void
  isMobile?: boolean
}

export function TerminalMobileSection({
  sessions,
  activeSessionId,
  handleKeyboardInput,
  handleKeyboardPaste,
  handleFileSelect,
  onUploadClick,
  isMobile,
}: TerminalMobileSectionProps) {
  const { isCollaborator } = useAuthSession()
  const { items } = useCaptureQueue()
  const [captureOpen, setCaptureOpen] = useState(false)

  // setupMobileTerminal disables xterm's own input on these devices, even
  // in landscape with a mouse attached or no pointer reported.
  if (sessions.length === 0 || (!isMobile && !isMobileDevice())) return null

  const waiting = captureQueueLeft(items)
  const captureLabel =
    waiting > 0
      ? `Capture: take a photo or send files (${waiting} waiting)`
      : 'Capture: take a photo or send files'

  return (
    <div className="order-3 shrink-0 px-0.5">
      <MobileKeyboard
        key={activeSessionId}
        sessionId={activeSessionId}
        onSend={handleKeyboardInput}
        onPaste={handleKeyboardPaste}
        onFilePaste={handleFileSelect}
        captureWaiting={isCollaborator ? 0 : waiting}
      >
        {!isCollaborator && (
          <button
            type="button"
            className="lantern-icon-btn relative"
            aria-label={captureLabel}
            title={captureLabel}
            data-testid="mobile-bar-capture"
            onClick={() => setCaptureOpen(true)}
          >
            <Camera className="h-[18px] w-[18px]" strokeWidth={1.7} />
            {waiting > 0 && (
              <span aria-hidden="true" className="lantern-rail-count">
                {waiting}
              </span>
            )}
          </button>
        )}
        {onUploadClick && (
          <button
            type="button"
            className="lantern-icon-btn"
            aria-label="Upload a file"
            title="Upload a file"
            data-testid="mobile-bar-upload"
            onClick={onUploadClick}
          >
            <Paperclip className="h-[18px] w-[18px]" strokeWidth={1.7} />
          </button>
        )}
      </MobileKeyboard>
      {captureOpen && <CaptureSheet open onOpenChange={setCaptureOpen} />}
    </div>
  )
}
