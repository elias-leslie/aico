import type { ReactNode } from 'react'

/** The text with each place `query` appears marked (case-blind, as the search is). */
export function Marked({ text, query }: { text: string; query: string }) {
  if (!query.trim()) return <>{text}</>
  // Snippets fold whitespace. The message itself may span lines.
  const pattern = query
    .trim()
    .split(/\s+/)
    .map((word) => word.replace(/[.*+?^${}()|[\]\\]/g, '\\$&'))
    .join('\\s+')
  const parts: ReactNode[] = []
  let from = 0
  for (const hit of text.matchAll(new RegExp(pattern, 'giu'))) {
    if (hit.index > from) parts.push(text.slice(from, hit.index))
    parts.push(<mark key={hit.index}>{hit[0]}</mark>)
    from = hit.index + hit[0].length
  }
  parts.push(text.slice(from))
  return <>{parts}</>
}
