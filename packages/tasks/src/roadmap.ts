// ROADMAP.md: a project's checked-in plan. The Projects page and the commit check read it with
// this one parser (docs/plans/projects-page/plan.md has the format).
//
//   # Name
//   One paragraph: what the project is.
//   ## Now | ## Next | ## Later
//   - Item in plain words (plan: docs/plans/x/plan.md) (blocked: reason)
//
// Nothing is dropped: a line that is not a "- " item, a section other than these three, and
// text before the first section that is not the name or the overview come back as raw lines.

import { readFileSync } from 'node:fs'
import { isAbsolute, join, normalize } from 'node:path'

export const ROADMAP_FILE = 'ROADMAP.md'
export const ROADMAP_SECTIONS = ['now', 'next', 'later'] as const
export type RoadmapSection = (typeof ROADMAP_SECTIONS)[number]

const SECTION_LABEL: Record<RoadmapSection, string> = {
  now: 'Now',
  next: 'Next',
  later: 'Later',
}

const MALFORMED_SUFFIX = /\((?:plan|blocked)\b/i
const CONTROL_CHARS = /[\p{Cc}\u2028\u2029]/u

export interface RoadmapItem {
  text: string
  plan?: string
  blocked?: string
  /** The line was not a "- " item; `text` is the line as written. */
  raw?: true
}

export interface RoadmapProblem {
  /** 1-based line in the file. */
  line: number
  text: string
  why: string
}

export interface Roadmap {
  name: string | null
  overview: string | null
  now: RoadmapItem[]
  next: RoadmapItem[]
  later: RoadmapItem[]
  /** Lines of sections other than Now, Next and Later, as written (heading included). */
  other: string[]
  /** What does not follow the format; the page shows these lines raw and the commit check names them. */
  problems: RoadmapProblem[]
}

const SUFFIX = /\s*\((plan|blocked):\s*([^()]*?)\s*\)\s*$/i
const SECTION = /^##\s+(.*?)\s*#*\s*$/
const ITEM = /^[-*]\s+(.*\S)\s*$/

function item(body: string): RoadmapItem {
  let text = body
  const out: RoadmapItem = { text }
  for (;;) {
    const match = SUFFIX.exec(text)
    if (!match) break
    const key = (match[1] as string).toLowerCase() as 'plan' | 'blocked'
    if (out[key] === undefined) out[key] = match[2] as string
    text = text.slice(0, match.index)
  }
  out.text = text.trim()
  return out
}

/** Parses ROADMAP.md text. Never throws. */
export function parseRoadmap(source: string): Roadmap {
  const roadmap: Roadmap = {
    name: null,
    overview: null,
    now: [],
    next: [],
    later: [],
    other: [],
    problems: [],
  }
  const overview: string[] = []
  let section: RoadmapSection | 'other' | null = null
  const lines = source.replace(/^﻿/, '').split(/\r?\n/)
  lines.forEach((full, index) => {
    const line = full.trimEnd()
    const at = index + 1
    const heading = SECTION.exec(line)
    if (heading) {
      const word = (heading[1] as string).toLowerCase()
      if ((ROADMAP_SECTIONS as readonly string[]).includes(word)) section = word as RoadmapSection
      else {
        section = 'other'
        roadmap.other.push(line)
        roadmap.problems.push({ line: at, text: line, why: 'only Now, Next and Later sections' })
      }
      return
    }
    if (/^#\s+/.test(line) && !/^##/.test(line)) {
      if (roadmap.name === null && section === null) {
        roadmap.name = line.replace(/^#\s+/, '').trim() || null
        return
      }
    }
    if (!line.trim()) {
      if (section === null && overview.length && overview[overview.length - 1] !== '')
        overview.push('')
      return
    }
    if (section === null) {
      if (roadmap.name === null) {
        roadmap.problems.push({ line: at, text: line, why: 'text before the # title' })
        return
      }
      overview.push(line.trim())
      return
    }
    if (section === 'other') {
      roadmap.other.push(line)
      return
    }
    const bullet = ITEM.exec(line)
    if (bullet) {
      const parsed = item(bullet[1] as string)
      if (parsed.text) roadmap[section].push(parsed)
      else roadmap.problems.push({ line: at, text: line, why: 'an item with no text' })
      return
    }
    // A wrapped continuation of the previous item (indented) is part of it.
    const previous = roadmap[section][roadmap[section].length - 1]
    if (/^\s+\S/.test(full) && previous && !previous.raw) {
      const extended = item(`${previous.text} ${line.trim()}`)
      previous.text = extended.text
      if (previous.plan === undefined && extended.plan !== undefined) previous.plan = extended.plan
      if (previous.blocked === undefined && extended.blocked !== undefined)
        previous.blocked = extended.blocked
      return
    }
    roadmap[section].push({ text: line.trim(), raw: true })
    roadmap.problems.push({ line: at, text: line, why: 'not a "- " item' })
  })
  const paragraph = overview.join('\n').trim()
  roadmap.overview = paragraph ? paragraph.replace(/\n+/g, ' ') : null
  return roadmap
}

/** The project's ROADMAP.md parsed, or null when the file is missing or unreadable. */
export function readRoadmap(root: string): Roadmap | null {
  let text: string
  try {
    text = readFileSync(join(root, ROADMAP_FILE), 'utf8')
  } catch {
    return null
  }
  return parseRoadmap(text)
}

export interface RoadmapValidationProblem {
  line: number
  message: string
}

function lineOf(text: string, itemText: string): number {
  const index = text.split(/\r?\n/).findIndex((line) => line.includes(itemText))
  return index < 0 ? 1 : index + 1
}

/**
 * Validates ROADMAP.md text using the same rules as `packages/checks/src/roadmap.ts`.
 * `exists` reports whether a linked plan path exists inside the repo.
 */
export function validateRoadmap(
  text: string,
  exists: (path: string) => boolean,
): RoadmapValidationProblem[] {
  const roadmap = parseRoadmap(text)
  const problems: RoadmapValidationProblem[] = roadmap.problems.map((p) => ({
    line: p.line,
    message: `${p.why}: ${p.text.trim().slice(0, 60)}`,
  }))
  if (roadmap.name === null) problems.push({ line: 1, message: 'missing the "# Name" title' })
  else if (roadmap.overview === null)
    problems.push({ line: 2, message: 'missing the overview paragraph under the title' })
  for (const entry of [...roadmap.now, ...roadmap.next, ...roadmap.later]) {
    if (entry.raw) continue
    const line = lineOf(text, entry.text)
    if (MALFORMED_SUFFIX.test(entry.text) || entry.plan === '' || entry.blocked === '') {
      problems.push({
        line,
        message: `malformed (plan: PATH) or (blocked: REASON) suffix: ${entry.text.slice(0, 60)}`,
      })
    } else if (
      entry.plan &&
      (isAbsolute(entry.plan) || normalize(entry.plan).startsWith('..') || !exists(entry.plan))
    ) {
      problems.push({ line, message: `plan path ${entry.plan} does not exist in the repo` })
    }
  }
  return problems.sort((a, b) => a.line - b.line)
}

export type RoadmapEdit =
  | { op: 'add'; lane: RoadmapSection; text: string; blocked?: string; plan?: string }
  | {
      op: 'move'
      from: RoadmapSection
      index: number
      to: RoadmapSection
      toIndex?: number
      expectedText?: string
    }
  | {
      op: 'edit'
      lane: RoadmapSection
      index: number
      text?: string
      blocked?: string | null
      plan?: string | null
      expectedText?: string
    }
  | { op: 'delete'; lane: RoadmapSection; index: number; expectedText?: string }

export class RoadmapEditError extends Error {
  constructor(
    readonly code: 'invalid' | 'not_found' | 'conflict',
    message: string,
  ) {
    super(message)
  }
}

interface ItemSpan {
  startLine: number
  endLine: number
  item: RoadmapItem
}

interface SectionSpan {
  headingLine: number
  items: ItemSpan[]
  insertLine: number
}

function scanSections(lines: readonly string[]): Partial<Record<RoadmapSection, SectionSpan>> {
  const spans: Partial<Record<RoadmapSection, SectionSpan>> = {}
  let current: RoadmapSection | 'other' | null = null
  lines.forEach((full, index) => {
    const line = full.trimEnd()
    const heading = SECTION.exec(line)
    if (heading) {
      const word = (heading[1] as string).toLowerCase()
      if ((ROADMAP_SECTIONS as readonly string[]).includes(word)) {
        current = word as RoadmapSection
        if (!spans[current]) {
          spans[current] = { headingLine: index, items: [], insertLine: index + 1 }
        }
      } else {
        current = 'other'
      }
      return
    }
    if (!current || current === 'other' || !line.trim()) return
    const span = spans[current]
    if (!span) return
    const bullet = ITEM.exec(line)
    if (bullet) {
      const parsed = item(bullet[1] as string)
      if (parsed.text) {
        span.items.push({ startLine: index, endLine: index, item: parsed })
        span.insertLine = index + 1
      }
      return
    }
    const previous = span.items[span.items.length - 1]
    if (/^\s+\S/.test(full) && previous && !previous.item.raw) {
      const extended = item(`${previous.item.text} ${line.trim()}`)
      previous.item.text = extended.text
      if (previous.item.plan === undefined && extended.plan !== undefined)
        previous.item.plan = extended.plan
      if (previous.item.blocked === undefined && extended.blocked !== undefined)
        previous.item.blocked = extended.blocked
      previous.endLine = index
      span.insertLine = index + 1
      return
    }
    span.items.push({ startLine: index, endLine: index, item: { text: line.trim(), raw: true } })
    span.insertLine = index + 1
  })
  return spans
}

function checkItemText(raw: string): string {
  const text = raw.trim()
  if (!text) throw new RoadmapEditError('invalid', 'Item text cannot be empty')
  if (text.length > 1000) throw new RoadmapEditError('invalid', 'Item text is too long')
  if (CONTROL_CHARS.test(text))
    throw new RoadmapEditError('invalid', 'Item text must be on a single line')
  return text
}

function checkSuffixValue(label: 'blocked' | 'plan', raw: string | undefined): string | undefined {
  if (raw === undefined) return undefined
  const trimmed = raw.trim()
  if (!trimmed) return undefined
  const max = label === 'plan' ? 260 : 200
  if (trimmed.length > max) throw new RoadmapEditError('invalid', `${label} value is too long`)
  if (CONTROL_CHARS.test(trimmed) || /[()]/.test(trimmed))
    throw new RoadmapEditError('invalid', `${label} must be on a single line without parentheses`)
  return trimmed
}

/** Formats one roadmap item as a canonical `- ...` markdown line. */
export function formatRoadmapItem(entry: Pick<RoadmapItem, 'text' | 'plan' | 'blocked'>): string {
  const text = checkItemText(entry.text)
  const parts = [`- ${text}`]
  const plan = checkSuffixValue('plan', entry.plan)
  const blocked = checkSuffixValue('blocked', entry.blocked)
  if (plan) parts.push(`(plan: ${plan})`)
  if (blocked) parts.push(`(blocked: ${blocked})`)
  return parts.join(' ')
}

/** Builds an initial valid ROADMAP.md when a project does not have one yet. */
export function bootstrapRoadmap(name: string, overview: string): string {
  const safeName = name.trim().replace(CONTROL_CHARS, ' ') || 'Project'
  const safeOverview = overview.trim().replace(/\s+/g, ' ') || `${safeName} project roadmap.`
  return `# ${safeName}\n${safeOverview}\n\n## Now\n\n## Next\n\n## Later\n`
}

function clipSummary(text: string): string {
  const flat = text.replace(/\s+/g, ' ').replace(/"/g, "'").trim()
  return flat.length > 56 ? `${flat.slice(0, 55).trimEnd()}…` : flat
}

function splitLines(source: string): string[] {
  const lines = source.replace(/^\uFEFF/, '').split(/\r?\n/)
  if (lines.length > 0 && lines[lines.length - 1] === '') lines.pop()
  return lines
}

function insertIntoSection(
  lines: string[],
  lane: RoadmapSection,
  newLines: string[],
  toIndex?: number,
): void {
  const spans = scanSections(lines)
  const existing = spans[lane]
  if (existing) {
    if (toIndex !== undefined && toIndex >= 0 && toIndex < existing.items.length) {
      const target = existing.items[toIndex] as ItemSpan
      lines.splice(target.startLine, 0, ...newLines)
      return
    }
    lines.splice(existing.insertLine, 0, ...newLines)
    return
  }
  const orderIndex = ROADMAP_SECTIONS.indexOf(lane)
  let beforeLine: number | null = null
  for (let i = orderIndex + 1; i < ROADMAP_SECTIONS.length; i += 1) {
    const nextSpan = spans[ROADMAP_SECTIONS[i] as RoadmapSection]
    if (nextSpan) {
      beforeLine = nextSpan.headingLine
      break
    }
  }
  const heading = `## ${SECTION_LABEL[lane]}`
  if (beforeLine !== null) {
    lines.splice(beforeLine, 0, heading, ...newLines)
  } else {
    while (lines.length > 0 && lines[lines.length - 1]?.trim() === '') lines.pop()
    lines.push(heading, ...newLines)
  }
}

function pickItem(
  spans: Partial<Record<RoadmapSection, SectionSpan>>,
  lane: RoadmapSection,
  index: number,
  expectedText?: string,
): ItemSpan {
  const span = spans[lane]
  if (!span || !Number.isInteger(index) || index < 0 || index >= span.items.length)
    throw new RoadmapEditError('not_found', `No item ${index} in ${SECTION_LABEL[lane]}`)
  const entry = span.items[index] as ItemSpan
  if (expectedText !== undefined && entry.item.text !== expectedText)
    throw new RoadmapEditError(
      'conflict',
      'ROADMAP.md changed since you loaded it. Refresh and try again.',
    )
  return entry
}

/**
 * Applies a single atomic quick-edit operation to ROADMAP.md text while preserving untouched lines.
 * Call `validateRoadmap` on the returned `content` before writing or committing.
 */
export function applyRoadmapEdit(
  source: string,
  edit: RoadmapEdit,
): { content: string; changed: boolean; summary: string } {
  const lines = splitLines(source)
  const original = `${lines.join('\n')}\n`

  switch (edit.op) {
    case 'add': {
      const formatted = formatRoadmapItem({
        text: edit.text,
        plan: edit.plan,
        blocked: edit.blocked,
      })
      insertIntoSection(lines, edit.lane, [formatted])
      const content = `${lines.join('\n')}\n`
      return {
        content,
        changed: content !== original,
        summary: `roadmap: add "${clipSummary(edit.text)}" to ${SECTION_LABEL[edit.lane]}`,
      }
    }

    case 'delete': {
      const spans = scanSections(lines)
      const entry = pickItem(spans, edit.lane, edit.index, edit.expectedText)
      lines.splice(entry.startLine, entry.endLine - entry.startLine + 1)
      const content = `${lines.join('\n')}\n`
      return {
        content,
        changed: content !== original,
        summary: `roadmap: remove "${clipSummary(entry.item.text)}" from ${SECTION_LABEL[edit.lane]}`,
      }
    }

    case 'edit': {
      if (edit.text === undefined && edit.blocked === undefined && edit.plan === undefined)
        throw new RoadmapEditError('invalid', 'Edit requires text, blocked, or plan')
      const spans = scanSections(lines)
      const entry = pickItem(spans, edit.lane, edit.index, edit.expectedText)
      if (entry.item.raw && edit.text === undefined)
        throw new RoadmapEditError('invalid', 'Raw lines need item text to convert to a bullet')
      const nextText = edit.text !== undefined ? checkItemText(edit.text) : entry.item.text
      const nextPlan =
        edit.plan === undefined
          ? entry.item.plan
          : edit.plan === null || !edit.plan.trim()
            ? undefined
            : checkSuffixValue('plan', edit.plan)
      const nextBlocked =
        edit.blocked === undefined
          ? entry.item.blocked
          : edit.blocked === null || !edit.blocked.trim()
            ? undefined
            : checkSuffixValue('blocked', edit.blocked)
      const formatted = formatRoadmapItem({
        text: nextText,
        plan: nextPlan,
        blocked: nextBlocked,
      })
      lines.splice(entry.startLine, entry.endLine - entry.startLine + 1, formatted)
      const content = `${lines.join('\n')}\n`
      const onlyBlocked =
        edit.text === undefined && edit.plan === undefined && edit.blocked !== undefined
      const summary = onlyBlocked
        ? nextBlocked
          ? `roadmap: mark "${clipSummary(nextText)}" blocked`
          : `roadmap: clear blocked on "${clipSummary(nextText)}"`
        : `roadmap: update "${clipSummary(nextText)}"`
      return { content, changed: content !== original, summary }
    }

    case 'move': {
      const spans = scanSections(lines)
      const entry = pickItem(spans, edit.from, edit.index, edit.expectedText)
      if (entry.item.raw)
        throw new RoadmapEditError('invalid', 'Cannot move a line that is not a "- " item')
      if (edit.from === edit.to && (edit.toIndex === undefined || edit.toIndex === edit.index)) {
        return { content: original, changed: false, summary: '' }
      }
      const movedLines = lines.slice(entry.startLine, entry.endLine + 1)
      lines.splice(entry.startLine, entry.endLine - entry.startLine + 1)
      const adjustedIndex =
        edit.from === edit.to && edit.toIndex !== undefined && edit.toIndex > edit.index
          ? edit.toIndex - 1
          : edit.toIndex
      insertIntoSection(lines, edit.to, movedLines, adjustedIndex)
      const content = `${lines.join('\n')}\n`
      return {
        content,
        changed: content !== original,
        summary: `roadmap: move "${clipSummary(entry.item.text)}" to ${SECTION_LABEL[edit.to]}`,
      }
    }
  }
}
