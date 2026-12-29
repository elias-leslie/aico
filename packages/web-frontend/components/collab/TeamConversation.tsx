import { isAgentName } from '@aico/shared/agent-name'
import { useQuery } from '@tanstack/react-query'
import {
  Bot,
  Check,
  Copy,
  Ellipsis,
  ListPlus,
  Reply,
  Undo2,
} from 'lucide-react'
import { Fragment, useEffect, useState } from 'react'
import { AgentName } from '@/components/AgentName'
import { type TeamMessage, teamAgents } from '@/lib/api/project-team'
import styles from './Team.module.css'
import { teamReference } from './TeamTopics'

export function useTeamAgents(project: string, roomId: string, enabled = true) {
  return useQuery({
    queryKey: ['team-agents', project, roomId],
    queryFn: ({ signal }) => teamAgents(project, roomId, signal),
    retry: false,
    enabled,
    refetchOnWindowFocus: false,
  })
}

// The room's signed agent label outlives the session. Older messages may
// have a tool and discriminator but no role, or just a free-form label.
export function agentByline(
  agent: string,
  role = 'agent',
  projectName?: string,
) {
  const tag = / ([0-9A-F]{6})$/.exec(agent)
  const tool = tag ? agent.slice(0, tag.index) : agent
  const name = projectName
    ? `${projectName} ${role}`
    : role.charAt(0).toUpperCase() + role.slice(1)
  const title = `${name} · ${tool}`
  const suffix = tag ? `#${tag[1]}` : ''
  return { title, suffix, label: suffix ? `${title} ${suffix}` : title }
}

export function senderName(message: TeamMessage, projectName?: string) {
  if (!message.agent) return message.name
  const byline = agentByline(message.agent, message.agentRole, projectName)
  return `${byline.label} via ${message.name}`
}

export function TeamAvatar({
  name,
  id,
  mine,
  state,
}: {
  name: string
  id: string
  mine: boolean
  state?: string
}) {
  const parts = name.trim().split(/\s+/)
  const initials = [parts[0], ...(parts.length > 1 ? [parts.at(-1)] : [])]
    .map((word) => [...(word ?? '')][0])
    .join('')
    .toUpperCase()
  const tone = [...id].reduce((n, c) => (n * 31 + c.charCodeAt(0)) % 3, 0)
  return (
    <span
      className={styles.avatar}
      data-tone={mine ? 'me' : tone}
      aria-hidden="true"
    >
      {initials || '?'}
      {state && <i data-state={state} />}
    </span>
  )
}

const day = new Intl.DateTimeFormat(undefined, {
  month: 'short',
  day: 'numeric',
  year: 'numeric',
})
const time = new Intl.DateTimeFormat(undefined, {
  hour: 'numeric',
  minute: '2-digit',
})
export function dayStamp(at: number) {
  return day.format(at)
}
export function teamDayLabel(at: number) {
  const today = new Date()
  if (dayStamp(at) === dayStamp(+today)) return 'Today'
  today.setDate(today.getDate() - 1)
  return dayStamp(at) === dayStamp(+today) ? 'Yesterday' : dayStamp(at)
}

export function SentAt({ at }: { at: number }) {
  return (
    <time
      title={new Date(at).toLocaleString()}
      dateTime={new Date(at).toISOString()}
    >
      {time.format(at)}
    </time>
  )
}

// Keep the wire format plain text so mixed-version rooms see the same content.
// Never request a link preview or render arbitrary Markdown or HTML.
function Inline({ text }: { text: string }) {
  return (
    <>
      {text
        .split(
          /(https?:\/\/[^\s<>"`]+|`[^`\n]+`|(?<![\p{L}\p{N}._+@-])@[a-z]+(?![\p{L}\p{N}_-]|\.[\p{L}\p{N}]))/giu,
        )
        .map((part, index) => {
          if (!part) return null
          const key = index + part.slice(0, 12)
          if (part.startsWith('@') && isAgentName(part.slice(1)))
            return <AgentName key={key} name={part.slice(1)} mention />
          if (part.startsWith('`'))
            return <code key={key}>{part.slice(1, -1)}</code>
          if (/^https?:\/\//i.test(part)) {
            const href = part.replace(/[.,;:!?\])]+$/, '')
            if (URL.canParse(href)) {
              const url = new URL(href)
              if (!url.username && !url.password)
                return (
                  <Fragment key={key}>
                    <a
                      target="_blank"
                      rel="noopener noreferrer"
                      href={url.href}
                    >
                      {href}
                    </a>
                    {part.slice(href.length)}
                  </Fragment>
                )
            }
          }
          return part
        })}
    </>
  )
}

const replyQuote = /^> ([^\n]{1,240})\n\n/

export function planTitle(text: string) {
  return text.replace(replyQuote, '').replace(/\s+/g, ' ').trim()
}

export function MessageText({ text }: { text: string }) {
  const quote = replyQuote.exec(text)
  const rest = quote ? text.slice(quote[0].length) : text
  let offset = 0
  const chunks = rest.split(/(```[\s\S]*?```)/g).map((chunk) => {
    offset += chunk.length
    return { chunk, key: offset }
  })
  return (
    <div className={styles.messageText}>
      {quote && <blockquote>{quote[1]}</blockquote>}
      {chunks.map(({ chunk, key }) =>
        chunk.startsWith('```') &&
        chunk.endsWith('```') &&
        chunk.length >= 6 ? (
          <pre key={key}>{chunk.slice(3, -3).replace(/^\n|\n$/g, '')}</pre>
        ) : chunk ? (
          <p key={key}>
            <Inline text={chunk} />
          </p>
        ) : null,
      )}
    </div>
  )
}

export function MessageActions({
  message,
  sender,
  retract,
  project,
  reply,
  addToPlan,
  compact,
}: {
  message: TeamMessage
  sender: string
  retract?: () => void
  project?: string
  reply?: (message: TeamMessage) => void
  addToPlan?: () => void
  compact?: boolean
}) {
  const [copy, setCopy] = useState<'copied' | 'agent' | 'failed' | null>(null)
  useEffect(() => {
    if (!copy) return
    const t = window.setTimeout(() => setCopy(null), 2200)
    return () => window.clearTimeout(t)
  }, [copy])
  const reference = project ? teamReference(project, '', message.id) : ''
  if (!reply && !message.text && !reference && !addToPlan) return null
  const actions = (
    <div className={styles.messageActions} data-feedback={!!copy}>
      {copy && (
        <span role="status">
          {copy === 'copied'
            ? 'Copied'
            : copy === 'agent'
              ? 'Agent instructions copied'
              : 'Couldn’t copy'}
        </span>
      )}
      {message.text && (
        <button
          type="button"
          title="Copy message"
          aria-label={`Copy message from ${sender}`}
          onClick={async () => {
            try {
              await navigator.clipboard.writeText(message.text)
              setCopy('copied')
            } catch {
              setCopy('failed')
            }
          }}
        >
          {copy === 'copied' ? <Check size={15} /> : <Copy size={15} />}
        </button>
      )}
      {reference && (
        <button
          type="button"
          title="Copy for agent"
          aria-label={`Copy agent instructions for message from ${sender}`}
          onClick={async () => {
            try {
              await navigator.clipboard.writeText(reference)
              setCopy('agent')
            } catch {
              setCopy('failed')
            }
          }}
        >
          <Bot size={16} />
        </button>
      )}
      {addToPlan && (
        <button
          type="button"
          title="Add to plan"
          className={styles.addToPlan}
          aria-label={`Add to plan from ${sender}`}
          onClick={(event) => {
            event.currentTarget.closest('details')?.removeAttribute('open')
            addToPlan()
          }}
        >
          <ListPlus size={17} aria-hidden />
          {compact && 'Add to plan'}
        </button>
      )}
      {reply && (
        <button
          type="button"
          title="Reply"
          aria-label={`Reply to ${sender}`}
          onClick={() => reply(message)}
        >
          <Reply size={16} />
        </button>
      )}
      {retract && (
        <button
          type="button"
          title="Retract message"
          aria-label="Retract message"
          onClick={retract}
        >
          <Undo2 size={16} aria-hidden />
          {compact && 'Retract'}
        </button>
      )}
    </div>
  )
  if (!compact) return actions
  return (
    <details
      className={styles.messageMenu}
      name="team-message-actions"
      onToggle={(event) => {
        if (event.currentTarget.open)
          event.currentTarget.scrollIntoView?.({ block: 'nearest' })
      }}
      onKeyDown={(event) => {
        if (event.key === 'Escape' && event.currentTarget.open) {
          event.stopPropagation()
          event.currentTarget.open = false
          event.currentTarget.querySelector('summary')?.focus()
        }
      }}
    >
      <summary aria-label={`Message actions for ${sender}`}>
        <Ellipsis size={19} aria-hidden />
      </summary>
      {actions}
    </details>
  )
}
