import { clsx } from 'clsx'
import { FileUploadDropzone } from '@/components/FileUploadDropzone'
import { SessionView, type SessionViewProps } from '@/components/SessionView'
import {
  UploadDoneToast,
  UploadErrorToast,
  UploadProgressToast,
} from '@/components/UploadStatusToast'
import type { TerminalContentProps } from './types'

/** The slice of content props used by the active session view and upload surface. */
type TerminalFileSectionProps = Pick<
  TerminalContentProps,
  | 'activeSessions'
  | 'fontSize'
  | 'setTerminalRef'
  | 'handleStatusChange'
  | 'terminalStatuses'
  | 'onSwitchSession'
  | 'onResetSession'
  | 'onCloseSession'
  | 'setFontSize'
  | 'handleOpenTerminalManager'
  | 'handleUploadClick'
  | 'onModeSwitch'
  | 'isModeSwitching'
  | 'fileInputRef'
  | 'progress'
  | 'isUploading'
  | 'uploadError'
  | 'clearUploadError'
  | 'uploadDone'
  | 'clearUploadDone'
  | 'handleFileInputChange'
  | 'handleFileSelect'
  | 'activeSessionId'
  | 'isMobile'
> & {
  onChatBack?: () => void
  canUpload: boolean
  onInputSessionChange: SessionViewProps['onInputSessionChange']
}

export function TerminalFileSection({
  activeSessions,
  fontSize,
  setTerminalRef,
  handleStatusChange,
  terminalStatuses,
  onSwitchSession,
  onResetSession,
  onCloseSession,
  setFontSize,
  handleOpenTerminalManager,
  handleUploadClick,
  onModeSwitch,
  isModeSwitching,
  onChatBack,
  canUpload,
  onInputSessionChange,
  fileInputRef,
  progress,
  isUploading,
  uploadError,
  clearUploadError,
  uploadDone,
  clearUploadDone,
  handleFileInputChange,
  handleFileSelect,
  activeSessionId,
  isMobile,
}: TerminalFileSectionProps) {
  return (
    <>
      {/* Hidden file input for upload button */}
      <input
        ref={fileInputRef}
        type="file"
        className="hidden"
        disabled={!canUpload}
        onChange={canUpload ? handleFileInputChange : undefined}
        accept="image/*,.md,.txt,.json,.pdf"
      />

      {/* Upload status indicators */}
      {isUploading && <UploadProgressToast progress={progress} />}
      {uploadError && (
        <UploadErrorToast
          message={uploadError.message}
          partial={uploadDone}
          onDismiss={() => {
            clearUploadDone?.()
            clearUploadError?.()
          }}
        />
      )}
      {uploadDone && !isUploading && !uploadError && clearUploadDone && (
        <UploadDoneToast upload={uploadDone} onDismiss={clearUploadDone} />
      )}

      {/* The session, with drag-drop upload */}
      <FileUploadDropzone
        onFileSelect={handleFileSelect}
        disabled={isUploading || !canUpload}
        className={clsx(
          'relative flex-1 min-h-0 min-w-0 overflow-hidden',
          isMobile ? 'order-1' : 'order-2',
        )}
      >
        <SessionView
          sessions={activeSessions}
          activeSessionId={activeSessionId}
          fontSize={fontSize}
          isMobile={isMobile ?? false}
          onTerminalRef={setTerminalRef}
          onStatusChange={handleStatusChange}
          onInputSessionChange={onInputSessionChange}
          terminalStatuses={terminalStatuses}
          onSwitch={onSwitchSession}
          onFontSizeChange={setFontSize}
          onReset={onResetSession}
          onCloseSession={onCloseSession}
          onUpload={handleUploadClick}
          onFilePaste={handleFileSelect}
          onNewSession={handleOpenTerminalManager}
          onModeSwitch={onModeSwitch}
          isModeSwitching={isModeSwitching}
          onChatBack={onChatBack}
        />
      </FileUploadDropzone>
    </>
  )
}
