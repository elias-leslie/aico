import { openFilesAnywhere } from '@/lib/workbench'
import { PlainMarkdown } from '../PlainMarkdown'

/** Streamed and saved replies use the same file links as the session history. */
export function MessageText({ text }: { text: string }) {
  return (
    <PlainMarkdown
      className="chat-text"
      text={text}
      onOpenPath={(path) => openFilesAnywhere({ kind: 'path', path })}
    />
  )
}
