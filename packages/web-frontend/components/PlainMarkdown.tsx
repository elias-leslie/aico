import { clsx } from 'clsx'
import type { ReactNode } from 'react'
import {
  agentFilePath,
  BARE,
  isAppPath,
  isWebLink,
  MARKDOWN,
} from '@/lib/agent-file-path'
import { readTab, tabLabel } from '@/lib/workbench-tabs'
import styles from './PlainMarkdown.module.css'

/** How the text behind a link is opened. `onOpenPath` opens a local file; `onOpenApp` opens a page of
 * Aico itself (the Workbench in its own window, say), and without it the link just goes there. `buttons`
 * shows web links as small buttons on question cards. Agent replies also link bare addresses. */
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

const FORMAT =
  /\*\*(?<bold>.+?)\*\*|\x60(?<code>[^\x60]+)\x60|(?<![\w*])\*(?<em>[^*\s][^*]*?)\*(?![\w*])/
const LITERAL_CODE =
  /\x60{3}[\s\S]*?(?:\x60{3}|$)|~~~[\s\S]*?(?:~~~|$)|\x60[^\x60]+\x60/

// Search shows a hit exactly as written, including a match in a link's destination.
type RenderLiteral = (text: string, key: string) => ReactNode

export function linkedText(
  text: string,
  key: string,
  links: LinkOptions,
  literal?: RenderLiteral,
): ReactNode[] {
  const { onOpenPath, onOpenApp, buttons } = links
  const out: ReactNode[] = []
  const pattern = new RegExp(
    [
      MARKDOWN.source,
      ...(onOpenPath || buttons ? [BARE.source] : []),
      (literal ? LITERAL_CODE : FORMAT).source,
    ].join('|'),
    'g',
  )
  let last = 0
  let index = 0
  for (const match of text.matchAll(pattern)) {
    const id = `${key}-${index++}`
    if (match.index > last) {
      const before = text.slice(last, match.index)
      out.push(literal ? literal(before, id + '-text') : before)
    }
    let end = match.index + match[0].length
    const { label, target, bare, bold, code, em } = match.groups ?? {}
    if (target || bare) {
      const [address, tail] = bare ? trimmed(bare) : [target, '']
      end -= tail.length
      const original = text.slice(match.index, end)
      const app = isAppPath(address)
      const web = isWebLink(address)
      const path = agentFilePath(address, !!bare)
      const name = literal
        ? literal(original, id)
        : label ||
          (bare && buttons && (app || web)
            ? linkLabel(address)
            : bare && !address.startsWith('sandbox:')
              ? address
              : path?.split('/').pop() || address)
      if (web || (app && (buttons || onOpenPath)))
        out.push(
          <a
            key={id}
            className={
              buttons ? clsx('lantern-btn small', styles.chip) : styles.link
            }
            href={address}
            title={address}
            {...(app
              ? {
                  onClick: (event) => {
                    if (!onOpenApp) return
                    event.preventDefault()
                    onOpenApp(address)
                  },
                }
              : { target: '_blank', rel: 'noopener noreferrer' })}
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
    } else if (literal) out.push(literal(match[0], id))
    else if (bold !== undefined)
      out.push(<strong key={id}>{linkedText(bold, id, links)}</strong>)
    else if (code !== undefined) out.push(<code key={id}>{code}</code>)
    else if (em !== undefined)
      out.push(<em key={id}>{linkedText(em, id, links)}</em>)
    last = end
  }
  if (last < text.length) {
    const tail = text.slice(last)
    out.push(literal ? literal(tail, key + '-tail') : tail)
  }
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
      <li key={i}>{linkedText(item, `${key}-${i}`, links)}</li>
    ))
    blocks.push(
      ordered ? <ol key={key}>{items}</ol> : <ul key={key}>{items}</ul>,
    )
    list = []
  }
  const flushParagraph = () => {
    if (!paragraph.length) return
    const key = `p${blocks.length}`
    blocks.push(<p key={key}>{linkedText(paragraph.join('\n'), key, links)}</p>)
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
          <strong>{linkedText(heading[1], key, links)}</strong>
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
