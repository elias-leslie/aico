import { clsx } from 'clsx'
import type { ReactNode } from 'react'
import { sandboxPath } from '@/lib/agent-file-path'
import { readTab, tabLabel } from '@/lib/workbench-tabs'
import styles from './PlainMarkdown.module.css'

const filePath = (target: string) =>
  target.startsWith('/') && !target.startsWith('//')
    ? target
    : sandboxPath(target)
const isWebLink = (target: string) => /^https?:\/\//i.test(target)

/** The pages of Aico itself an agent's text may point to (`/workbench?tab=designs…`). */
const APP_ROUTES =
  'workbench|needs-you|projects|machines|status|today|history|notes|captures|backups|agents|grants|logins|quota|recovery'
const APP_PATH = new RegExp(`^/(?:${APP_ROUTES})(?=[/?#]|$)`)
const isAppPath = (target: string) => APP_PATH.test(target)

/** How the text behind a link is opened. `onOpenPath` opens a local file; `onOpenApp` opens a page of
 * Aico itself (the Workbench in its own window, say), and without it the link just goes there. `buttons`
 * shows every link as a small button (agent text, where a bare underlined link would be the only amber
 * text on the card), finds bare web addresses and Aico paths too, and never shows markup. */
interface LinkOptions {
  onOpenPath?: (path: string) => void
  onOpenApp?: (path: string) => void
  buttons?: boolean
}

/** What a button for a bare web address or path says: where it leads, short. */
function linkLabel(target: string): string {
  if (isAppPath(target)) {
    const tab = readTab(
      new URLSearchParams(target.split('?')[1] ?? '').get('tab'),
    )
    return target.startsWith('/workbench') && tab
      ? `Open ${tabLabel(tab)}`
      : 'Open in Aico'
  }
  try {
    const url = new URL(target)
    return `${url.host}${url.pathname === '/' ? '' : url.pathname}`
  } catch {
    return target
  }
}

/** A trailing full stop or comma belongs to the sentence, not the address. */
function trimmed(text: string): [string, string] {
  const tail = /[.,;:!?]+$/.exec(text)?.[0] ?? ''
  return [text.slice(0, text.length - tail.length), tail]
}

function LinkButton({
  href,
  label,
  app,
  onOpenApp,
}: {
  href: string
  label: string
  app: boolean
  onOpenApp?: (path: string) => void
}) {
  return (
    <a
      className={clsx('lantern-btn small', styles.chip)}
      href={href}
      title={href}
      {...(app
        ? {
            onClick: (event) => {
              if (!onOpenApp) return
              event.preventDefault()
              onOpenApp(href)
            },
          }
        : { target: '_blank', rel: 'noopener noreferrer' })}
    >
      {label}
    </a>
  )
}

/** Bold, italics, code and links in a line, shown as formatted text, never as
 * the markup characters. Anything else stays as written. */
function inline(text: string, key: string, links: LinkOptions): ReactNode[] {
  const { onOpenPath, onOpenApp, buttons } = links
  const out: ReactNode[] = []
  const pattern = new RegExp(
    [
      '\\[(?<label>[^\\]\\n]+)\\]\\((?<target>[^)\\s]+)\\)',
      ...(onOpenPath
        ? ['(?<![\\w/:])(?<sandbox>sandbox:/[^\\s<>()\\]`]+)']
        : []),
      '\\*\\*(?<bold>.+?)\\*\\*',
      '`(?<code>[^`]+)`',
      '(?<![\\w*])\\*(?<em>[^*\\s][^*]*?)\\*(?![\\w*])',
      // Bare addresses, only where links are buttons.
      ...(buttons
        ? [
            '(?<![\\w/])(?<web>https?:\\/\\/[^\\s<>()\\]]+)',
            `(?<![\\w/.:-])(?<app>/(?:${APP_ROUTES})(?:[/?#][^\\s<>()]*)?)`,
          ]
        : []),
    ].join('|'),
    'g',
  )
  let last = 0
  let index = 0
  for (const match of text.matchAll(pattern)) {
    if (match.index > last) out.push(text.slice(last, match.index))
    const id = `${key}-${index++}`
    let end = match.index + match[0].length
    const { label, target, sandbox, bold, code, em, web, app } =
      match.groups ?? {}
    if (target || sandbox) {
      const [address, tail] = sandbox ? trimmed(sandbox) : [target, '']
      end -= tail.length
      const path = filePath(address)
      const name = label ?? (path?.split('/').pop() || address)
      if (buttons && (isWebLink(address) || isAppPath(address)))
        out.push(
          <LinkButton
            key={id}
            href={address}
            label={name}
            app={isAppPath(address)}
            onOpenApp={onOpenApp}
          />,
        )
      else if (isWebLink(address))
        out.push(
          <a
            key={id}
            className={styles.link}
            href={address}
            target="_blank"
            rel="noreferrer noopener"
          >
            {name}
          </a>,
        )
      else if (path && onOpenPath)
        out.push(
          <button
            key={id}
            type="button"
            className={styles.link}
            title={`Open ${path}`}
            onClick={() => onOpenPath(path)}
          >
            {name}
          </button>,
        )
      else
        out.push(
          <span key={id} title={address}>
            {name}
          </span>,
        )
    } else if (bold !== undefined)
      out.push(
        <strong key={id}>
          {bold.includes('](') ? inline(bold, id, links) : bold}
        </strong>,
      )
    else if (code !== undefined) out.push(<code key={id}>{code}</code>)
    else if (em !== undefined) out.push(<em key={id}>{em}</em>)
    else {
      const [address, tail] = trimmed(web ?? app)
      out.push(
        <LinkButton
          key={id}
          href={address}
          label={linkLabel(address)}
          app={app !== undefined}
          onOpenApp={onOpenApp}
        />,
      )
      end -= tail.length
    }
    last = end
  }
  if (last < text.length) out.push(text.slice(last))
  return out
}

const BULLET = /^\s*[-*]\s+(.*)$/
const NUMBERED = /^\s*\d+[.)]\s+(.*)$/
const FENCE = /^\s*(```|~~~)/
const HEADING = /^#{1,6}\s+(.*)$/

/** Memory and prompt text is written in markdown; this shows it as plain
 * formatted text: paragraphs, bullet and numbered lists, headings as bold
 * lines, fenced code blocks, **bold**, *italic*, `code` and [links](url): a
 * web link opens in a new tab, a local file through `onOpenPath` (without it,
 * only its name shows). No HTML. */
export function PlainMarkdown({
  text,
  className,
  onOpenPath,
  onOpenApp,
  buttons,
}: {
  text: string
  className?: string
} & LinkOptions) {
  const links: LinkOptions = { onOpenPath, onOpenApp, buttons }
  const blocks: ReactNode[] = []
  let list: string[] = []
  let ordered = false
  let fence: string[] | null = null
  let paragraph: string[] = []
  const flushList = () => {
    if (!list.length) return
    const key = `l${blocks.length}`
    const items = list.map((item, i) => (
      // biome-ignore lint/suspicious/noArrayIndexKey: static text, never reordered
      <li key={i}>{inline(item, `${key}-${i}`, links)}</li>
    ))
    blocks.push(
      ordered ? <ol key={key}>{items}</ol> : <ul key={key}>{items}</ul>,
    )
    list = []
  }
  const flushParagraph = () => {
    if (!paragraph.length) return
    const key = `p${blocks.length}`
    blocks.push(<p key={key}>{inline(paragraph.join('\n'), key, links)}</p>)
    paragraph = []
  }
  const flushFence = () => {
    if (fence === null) return
    blocks.push(
      <pre key={`c${blocks.length}`}>
        <code>{fence.join('\n')}</code>
      </pre>,
    )
    fence = null
  }
  for (const line of text.split('\n')) {
    if (fence !== null) {
      if (FENCE.test(line)) flushFence()
      else fence.push(line)
      continue
    }
    if (FENCE.test(line)) {
      flushList()
      flushParagraph()
      fence = []
      continue
    }
    const bullet = BULLET.exec(line)
    const number = NUMBERED.exec(line)
    const heading = HEADING.exec(line)
    if (!line.trim()) {
      flushList()
      flushParagraph()
    } else if (bullet && !/^\s*\*\*/.test(line)) {
      flushParagraph()
      if (list.length && ordered) flushList()
      ordered = false
      list.push(bullet[1])
    } else if (number) {
      flushParagraph()
      if (list.length && !ordered) flushList()
      ordered = true
      list.push(number[1])
    } else if (heading) {
      flushList()
      flushParagraph()
      const key = `h${blocks.length}`
      blocks.push(
        <p key={key}>
          <strong>{inline(heading[1], key, links)}</strong>
        </p>,
      )
    } else {
      flushList()
      paragraph.push(line)
    }
  }
  flushFence()
  flushList()
  flushParagraph()
  return <div className={className}>{blocks}</div>
}
