import {
  agentFilePath,
  type ChatImage,
  findPaths,
  isAppPath,
  isImagePath,
} from '@aico/shared/agent-file-path'
import type { HistoryEvent, HistoryEventPage } from '@aico/tether-client'

type Event = HistoryEvent & { attachment?: Exclude<ChatImage, string> }

/** Match the links a person can open. Don't turn listings, command output,
 * implementation code or hidden reasoning into a gallery of unrelated files. */
export function eventImages(event: Event): ChatImage[] {
  if (event.attachment) return [event.attachment]
  const { text, tool, kind, role } = event
  if (!/\.(?:png|jpe?g|gif|webp)\b/i.test(text)) return []
  if (kind === 'tool_call') {
    if (tool === 'exec') {
      // Literal view_image calls in Codex's JavaScript tool. Dynamic expressions
      // have no resolved path here. The live named link has that destination.
      return [
        ...text.matchAll(/\bview_image\(\s*\{\s*["']?path["']?\s*:\s*(["'])([^"'\r\n]+)\1\s*[,}]/g),
      ].flatMap(([, , raw]) => {
        const path = agentFilePath(raw, true)
        return path && isImagePath(path) ? [path] : []
      })
    }
    if (!/^(?:read|read_file|view_image|open_image|view_file)$/i.test(tool ?? '')) return []
    // Claude and Pi often return the path alone, including spaces.
    const path = agentFilePath(text.trim(), true)
    if (path && isImagePath(path)) return [path]
    try {
      const args = JSON.parse(text)
      const name = args?.path ?? args?.file_path ?? args?.AbsolutePath
      if (typeof name === 'string') {
        const path = agentFilePath(name, true)
        if (path && isImagePath(path)) return [path]
      }
    } catch {
      /* An unstructured call can still contain a link. */
    }
  } else if (kind !== 'text' || (role !== 'user' && role !== 'assistant')) return []
  return findPaths(text)
    .filter(({ path, fileUri }) => isImagePath(path) && (fileUri || !isAppPath(path)))
    .map(({ path }) => path)
}

/** Only filenames cross the network to the viewer. Read older transcript pages
 * without retaining tool results or copying the whole thread into the browser. */
export async function historyImages(
  read: (before?: number) => Promise<HistoryEventPage>,
  closed: () => boolean,
) {
  const pages: ChatImage[][] = []
  let before: number | undefined
  while (!closed()) {
    const { items, older } = await read(before)
    pages.push(items.flatMap(eventImages))
    if (older === null || (before !== undefined && older >= before)) break
    before = older
  }
  return [...new Set(pages.reverse().flat())]
}
