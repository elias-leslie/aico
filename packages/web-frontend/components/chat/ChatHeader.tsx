'use client'
import { ArrowLeft, Images, Info, Search } from 'lucide-react'
import type { RefObject } from 'react'
import type { JoinTarget } from '@/components/collab/SessionJoinPanel'
import { PaneOverflowMenu } from '@/components/PaneOverflowMenu'
import { CHAT_STATE, type ChatView } from '@/lib/chat'
import { SideEdgeButton } from '../frame/SideEdgeButton'
import { SessionTitle } from '../SessionTitle'
import { clock } from './chat-format'

/** The chat's title bar: state, title, facts, the one action that fits the state, and the details toggle. */
export function ChatHeader({
  chat,
  shared,
  joinSession,
  project,
  agentName,
  disconnected,
  busy,
  working,
  inputRef,
  onBack,
  onReconnect,
  onStop,
  onResume,
  onDetails,
  onFind,
  onImages,
  reviewing,
}: {
  chat: ChatView
  shared: boolean
  joinSession?: JoinTarget
  project?: string | null
  agentName?: string | null
  disconnected: boolean
  busy: boolean
  working: boolean
  inputRef: RefObject<HTMLTextAreaElement | null>
  onBack: () => void
  onReconnect: () => void
  onStop: () => void
  onResume: () => void
  onDetails: () => void
  onFind?: () => void
  onImages?: () => void
  reviewing?: boolean
}) {
  return (
    <header className="chat-head">
      <SideEdgeButton dockedOnly />
      <button
        type="button"
        className="lantern-icon-btn chat-back"
        aria-label="Back to sessions"
        onClick={onBack}
      >
        <ArrowLeft size={20} />
      </button>
      <span className={`chat-chip ${chat.state}`}>
        {CHAT_STATE[chat.state] ?? chat.state}
      </span>
      <h1>
        <SessionTitle
          agentName={agentName}
          name={chat.title}
          project={
            project || chat.cwd.split('/').filter(Boolean).pop() || chat.cwd
          }
        />
      </h1>
      <span className="chat-facts" title={chat.cwd}>
        {chat.role} · since {clock(chat.startedAt)}
      </span>
      <span className="chat-grow" />
      {disconnected ? (
        <button
          className="lantern-btn primary chat-head-action"
          type="button"
          onClick={onReconnect}
        >
          Reconnect
        </button>
      ) : shared ? null : working ? (
        <button
          className="lantern-btn chat-head-action"
          type="button"
          disabled={busy}
          onClick={onStop}
        >
          Stop
        </button>
      ) : chat.state === 'needs-you' ? (
        <button
          className="lantern-btn primary chat-head-action"
          type="button"
          onClick={() => inputRef.current?.focus()}
        >
          Answer
        </button>
      ) : ['stopped', 'failed', 'swapped'].includes(chat.state) ? (
        <button
          className="lantern-btn primary chat-head-action"
          type="button"
          disabled={busy}
          onClick={onResume}
        >
          {chat.state === 'failed' ? 'Try again' : 'Finish the reply'}
        </button>
      ) : null}
      <div className="chat-head-tools">
        {onFind && (
          <button
            type="button"
            className="lantern-icon-btn"
            onClick={onFind}
            aria-label="Find in chat"
            title="Find in chat · Alt+F"
          >
            <Search size={18} />
          </button>
        )}
        {onImages && (
          <button
            type="button"
            className="lantern-icon-btn chat-images"
            onClick={onImages}
            aria-label={reviewing ? 'Return to images' : 'Chat images'}
            title={reviewing ? 'Return to images' : 'Chat images'}
            style={
              reviewing
                ? {
                    color: 'var(--lantern)',
                    backgroundColor: 'rgb(var(--lantern-rgb) / 0.12)',
                  }
                : undefined
            }
          >
            <Images size={18} />
          </button>
        )}
        {!shared && (
          <button
            className="lantern-icon-btn chat-info"
            type="button"
            onClick={onDetails}
            aria-label="Details: tokens, models, run"
            title="Details: tokens, models, run"
          >
            <Info size={18} />
          </button>
        )}
        {joinSession && (
          <PaneOverflowMenu
            joinSession={joinSession}
            linkSessionId={chat.id}
            publicHost={joinSession.publicHost}
          />
        )}
      </div>
    </header>
  )
}
