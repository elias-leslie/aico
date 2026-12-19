'use client'

import { Clock, X } from 'lucide-react'
import { useCallback, useMemo, useState } from 'react'
import { dropAskCaptureQueue } from '@/lib/capture-queue'
import { useServerReach } from '@/lib/frame/server-reach'
import {
  type AskReply,
  type AttachedFile,
  type OwnerAsk,
  useAskReply,
} from '@/lib/hooks/use-asks'
import { useAuthSession } from '@/lib/hooks/use-auth-session'
import { useTerminalSessions } from '@/lib/hooks/use-terminal-sessions'
import { PRODUCT_NAME } from '@/lib/project-branding'
import { canSnoozeAsk, formatSnoozeRemaining } from '@/lib/snooze'
import { plural } from '@/lib/status'
import {
  type MenuAnchor,
  RowActionButton,
  type RowActionItem,
  RowActionMenu,
  useRowActionTrigger,
} from '../frame/RowActionMenu'
import { AskFilesBlock, addMoreText, useAskFiles } from './AskFiles'
import {
  AskActions,
  AskChoices,
  AskForm,
  AskHead,
  answerRoute,
  isAppAsk,
  openLink,
  workbenchPath,
} from './ask-card-parts'
import { useAsker, useSessionName } from './ask-shared'
import { SnoozePicker } from './SnoozePicker'

export function AskCard({
  ask,
  now,
  onSent,
  onOpenSession,
  onOpenFile,
  inSession = false,
  compact = false,
  takeResponsibility = false,
}: {
  ask: OwnerAsk
  now: number
  /** Called with what was said once the answer is saved. */
  onSent?: (text: string) => void
  onOpenSession?: () => void
  /** Opens an attached file in place; without it, the session's Files viewer. */
  onOpenFile?: (file: AttachedFile) => void
  /** Shown in the session that asked: no asker line, no Open session. */
  inSession?: boolean
  /** In the side's list: the question's text folds to a few lines. */
  compact?: boolean
  takeResponsibility?: boolean
}) {
  const { isCollaborator } = useAuthSession()
  const asker = useAsker(ask)
  const nameOf = useSessionName()
  const { sessions } = useTerminalSessions({ includeDetached: true })
  const chat =
    !ask.host &&
    sessions?.some(
      (session) => session.id === ask.session && session.mode === 'aico-chat',
    )
  const app = isAppAsk(ask)
  const link = openLink(ask)
  const route = app ? null : answerRoute(ask, nameOf, chat)
  const reply = useAskReply()
  const [choice, setChoice] = useState<number | null>(null)
  const [note, setNote] = useState('')
  const hasOptions = ask.options.length > 0
  const files = useAskFiles(ask)
  const savedFiles = takeResponsibility ? [] : files.saved
  const enough = takeResponsibility ? !files.wants?.min : files.enough
  const wantsFiles = files.wants !== null
  // The card leaves the list once the answer is saved, so the drawer says it.
  const send = useCallback(
    (answer: AskReply, said: string) =>
      reply
        .mutateAsync({
          id: ask.id,
          reply:
            takeResponsibility && answer.kind === 'answer'
              ? { ...answer, takeResponsibility }
              : answer,
        })
        .then(({ ask: saved }) => {
          // Sent: the files are the agent's now, not a draft.
          if (!takeResponsibility) dropAskCaptureQueue(ask.id)
          if (answer.kind === 'dismiss') {
            onSent?.(`Dismissed “${asker.name}”.`)
            return
          }
          onSent?.(
            `${saved.delivery === 'wake' ? 'Sent to' : 'Saved for'} “${(saved.answerTo && nameOf(saved.answerTo)) || asker.name}”: ${said}${/[.!?]”?$/.test(said) ? '' : '.'}`,
          )
        })
        .catch(() => {
          // reply.error shows under the card; saved files stay saved.
        }),
    [ask.id, asker.name, nameOf, onSent, reply, takeResponsibility],
  )
  const noteText = note.trim()
  const said = choice !== null || noteText.length > 0
  // A linked host that is down cannot take the answer; this is its last copy.
  const linkAway = ask.peer !== undefined
  // The server is down: an answer would be lost, so the buttons wait.
  const down = useServerReach().down
  const away = linkAway || down
  const waitTitle = down
    ? `Can’t reach ${PRODUCT_NAME}; answer once it is back`
    : undefined
  const canSend =
    !away &&
    !reply.isPending &&
    (takeResponsibility || files.waiting === 0) &&
    (wantsFiles ? enough && (said || savedFiles.length > 0) : said)
  const sendLabel =
    !takeResponsibility && files.waiting > 0
      ? `Waiting for ${files.waiting} upload${files.waiting === 1 ? '' : 's'}`
      : files.wants && !enough
        ? addMoreText(files.wants, savedFiles.length)
        : 'Send'

  const submit = () => {
    if (!canSend) return
    const picked = choice !== null ? ask.options[choice] : undefined
    const ids = savedFiles.map((item) => item.capture?.id as string)
    send(
      {
        kind: 'answer',
        ...(choice !== null ? { option: choice } : {}),
        ...(noteText ? { note: noteText } : {}),
        ...(ids.length ? { files: ids } : {}),
      },
      [
        picked,
        noteText && `“${noteText}”`,
        ids.length && plural(ids.length, 'file'),
      ]
        .filter(Boolean)
        .join(', '),
    )
  }

  const [menuAnchor, setMenuAnchor] = useState<MenuAnchor | null>(null)
  const [menuView, setMenuView] = useState<'actions' | 'snooze'>('actions')
  const openMenu = useCallback((anchor: MenuAnchor) => {
    setMenuView('actions')
    setMenuAnchor(anchor)
  }, [])
  const closeMenu = useCallback(() => {
    setMenuAnchor(null)
    setMenuView('actions')
  }, [])
  const trigger = useRowActionTrigger(openMenu, !inSession)
  const snoozable = canSnoozeAsk(ask)
  const menuItems = useMemo<RowActionItem[]>(() => {
    const items: RowActionItem[] = []
    if (snoozable) {
      items.push({
        id: 'snooze',
        label: 'Snooze ▸',
        icon: (
          <Clock className="h-4 w-4" strokeWidth={1.7} aria-hidden="true" />
        ),
        disabled: reply.isPending || away,
        keepOpen: true,
        title:
          waitTitle ??
          'Hide this question until later without answering or dismissing it',
        onSelect: () => {
          setMenuView('snooze')
        },
      })
    }
    items.push({
      id: 'dismiss',
      label: 'Dismiss',
      icon: <X className="h-4 w-4" strokeWidth={1.7} aria-hidden="true" />,
      disabled: reply.isPending || away,
      title:
        waitTitle ??
        'Clears this without answering, marking it done, or confirming anything',
      onSelect: () => {
        void send({ kind: 'dismiss' }, 'Dismissed')
      },
    })
    return items
  }, [away, reply.isPending, send, snoozable, waitTitle])

  const Item = inSession ? 'div' : 'li'
  return (
    <Item
      data-testid="ask-card"
      className={inSession ? undefined : 'lantern-ask'}
      data-blocking={ask.blocking ? 'true' : undefined}
      {...(!inSession ? trigger : {})}
    >
      <AskHead
        ask={ask}
        asker={asker}
        now={now}
        inSession={inSession}
        compact={compact}
        linkAway={linkAway}
        onOpenFile={onOpenFile}
        metaAction={
          !inSession ? (
            <RowActionButton
              label={`Actions for ${asker.name}`}
              expanded={menuAnchor !== null}
              className="ml-auto"
              onOpen={openMenu}
            />
          ) : undefined
        }
      />
      {hasOptions && (
        <AskChoices ask={ask} choice={choice} onChoose={setChoice} />
      )}
      {wantsFiles &&
        (isCollaborator || takeResponsibility ? (
          <p className="status-muted">
            This question requests files. You can reply without optional files
            or choose Not now.
          </p>
        ) : (
          <AskFilesBlock files={files} disabled={reply.isPending} />
        ))}
      {route && (
        <p
          data-testid="answer-route"
          className="mb-1.5 truncate text-[12px]"
          style={{ color: 'var(--mist)' }}
          title={`${route.text}. ${route.detail}`}
        >
          {route.text}
        </p>
      )}
      <AskForm
        app={app}
        hasOptions={hasOptions}
        note={note}
        canSend={canSend}
        waitTitle={waitTitle}
        sendLabel={sendLabel}
        onNote={setNote}
        onSubmit={submit}
      />
      <AskActions
        app={app}
        hasOptions={hasOptions}
        wantsFiles={wantsFiles}
        note={noteText}
        inSession={inSession}
        link={link}
        workbench={workbenchPath(ask)}
        sessionId={asker.sessionId}
        busy={reply.isPending || away}
        waitTitle={waitTitle}
        onOpenSession={onOpenSession}
        onSend={send}
        showDismiss={inSession && !takeResponsibility}
      />
      {reply.isError && (
        <p
          role="alert"
          className="mt-1.5 text-[12px]"
          style={{ color: 'var(--ember)' }}
        >
          {reply.error.message}
        </p>
      )}
      {!inSession && (
        <RowActionMenu
          open={menuAnchor !== null}
          anchor={menuAnchor}
          label={`Actions for ${asker.name}`}
          title={asker.name}
          items={menuItems}
          subview={
            menuView === 'snooze' && snoozable ? (
              <SnoozePicker
                askId={ask.id}
                now={now}
                disabled={away}
                onBack={() => setMenuView('actions')}
                onSnoozed={(_label, until) => {
                  closeMenu()
                  onSent?.(
                    `Snoozed “${asker.name}” for ${formatSnoozeRemaining(until, now)}.`,
                  )
                }}
              />
            ) : undefined
          }
          onClose={closeMenu}
        />
      )}
    </Item>
  )
}
