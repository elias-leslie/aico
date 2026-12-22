// Only derive notes from public-facing assistant updates in the same conversation
// as the person's own interactions. Never read prompts, tool output or reasoning
// into a billing record. The transcript cursor and notes stay on this machine.
import type { Registry } from '@aico/tasks'
import type { HistorySession, TetherClient } from '@aico/tether-client'
import policy from '../data/invoice-work.json' with { type: 'json' }
import type { WebStore } from './db'
import {
  fingerprint,
  isCheckNote,
  mergeWorkNotes,
  monitoringLine,
  publicTextPolicy,
  siteCheckNote,
  workNotes,
} from './invoice-work'
import { isTestRun } from './test-runs'

const settings = policy.journal
type History = Pick<TetherClient, 'history' | 'historyEvents'>

function sentences(text: string, rules: ReturnType<typeof publicTextPolicy>) {
  const lower = text.toLowerCase()
  if (settings.excludeReport.some((term) => lower.includes(term))) return []
  const mixed = rules.foreign(text)
  const scoped = text
    .replace(/\*\*/g, '')
    .split(/\n|(?<=[.!?])\s+/u)
    .map((line) => line.trim().replace(/^[-•]\s+/, ''))
    // In a multi-project update even a safe-looking "It works" may refer
    // to another client's work. Require the project in the sentence itself.
    .filter((line) => !mixed || (rules.own(line) && !rules.foreignCommit(line)))
    .map((line) => {
      if (!mixed) return line
      // The allowed "in Aico" phrasing attributes a change to this
      // project. The name of the tool still stays off the work note.
      return settings.toolPhrases.reduce((text, phrase) => text.replaceAll(' ' + phrase, ''), line)
    })
  // A report can contain both completed project work and sensitive site metrics.
  // Keep the work sentence and replace the metrics with the fixed check labels.
  const check = siteCheckNote(mixed ? scoped.join('\n') : text, rules)
  const lines = scoped.filter(
    (line) =>
      line.length <= settings.sentenceLength &&
      !/[$£€]|\b(?:\d[\s().-]*){7,}\b/u.test(line) &&
      !settings.privateTerms.some((term) => line.toLowerCase().includes(term)) &&
      !((check || /\d/u.test(line)) && monitoringLine(line)) &&
      !/[?{}[\]]|\b(?:I’ll|I'll|going to|plan to|will|would|could|should|next step)\b/iu.test(
        line,
      ) &&
      !/[/\\|=#]|\b\w{24,}\b|^\w+:$/u.test(line) &&
      rules.safe(line) &&
      /\p{L}+[ ]+\p{L}+/u.test(line),
  )
  if (check) lines.push(check)
  return lines
}

// A resumed Antigravity conversation can be bound to a Tether session
// without a working directory. Only ask for that exact session, and only
// when its owner actually interacted with it in this project.
async function* projectHistory(
  store: WebStore,
  tether: History,
  project: string,
  owner: string,
): AsyncGenerator<HistorySession> {
  const { items } = await tether.history({ project, limit: policy.historyLimit })
  yield* items.filter((item) => item.project === project)
  const known = new Set(items.map((item) => item.sessionId))
  const missing = new Map<string, number[]>()
  for (const { session_id: session, kind, at } of store.listTimeActivity({
    projectId: project,
    userEmail: owner,
  })) {
    if (!session || known.has(session) || kind === 'ws_visible' || kind === 'git_commit') continue
    const times = missing.get(session) ?? []
    times.push(at)
    missing.set(session, times)
  }
  for (const [session, times] of missing) {
    if (store.sessionOwner(session)?.email !== owner.toLowerCase()) continue
    const link = store.getLink(session)
    if (link && store.getPane(link.pane_id)?.project_id !== project) continue
    const page = await tether.history({ session, tool: 'agy', limit: policy.historyLimit })
    // A single session may have several transcripts. Don't guess which of
    // two concurrent conversations a keystroke belongs to.
    const matches = page.items.filter((item) => item.sessionId === session && !item.parentId)
    for (const item of matches) {
      if (item.tool !== 'agy' || item.project || item.cwd || !item.startedAt) continue
      const { startedAt, endedAt } = item
      if (!times.some((at) => at >= startedAt && (!endedAt || at <= endedAt))) continue
      const ambiguous = matches.some(
        (other) =>
          other !== item &&
          (!endedAt || !other.startedAt || other.startedAt <= endedAt) &&
          (!other.endedAt || other.endedAt >= startedAt),
      )
      if (!ambiguous) yield item
    }
  }
}

// Read incrementally, including turns that finished after the last interaction.
// A short-lived connection failure leaves the last completed page resumable.
export async function collectWorkNotes(
  store: WebStore,
  tether: History,
  registry: Pick<Registry, 'list'>,
  project: string,
  owner: string,
) {
  if (!owner || !store.billingEnabled(project)) return
  const rules = publicTextPolicy(registry, store, project)
  const margin = settings.contextMinutes * 60_000
  for await (const item of projectHistory(store, tether, project, owner)) {
    const session = item.sessionId
    const startedAt = item.startedAt
    if (!session || item.parentId || isTestRun({ project, cwd: item.cwd }) || !startedAt) continue
    const userEmail = store.sessionOwner(session)?.email ?? (item.project ? owner : undefined)
    if (!userEmail || userEmail.toLowerCase() !== owner.toLowerCase()) continue
    const suffix = fingerprint([project, item.id, userEmail.toLowerCase()]) + ':offset'
    const cursor = 'work-journal:v6:' + suffix
    // A completed transcript with the same final record has no new text to
    // page through. A resumed turn changes this stamp or clears the outcome.
    const settled =
      item.endedAt && item.outcome
        ? fingerprint([session, item.endedAt, item.outcome, item.toolCalls, item.tokens])
        : undefined
    if (settled && store.meta(cursor + ':settled') === settled) continue
    const activity = store
      .listTimeActivity({
        projectId: project,
        sessionId: session,
        userEmail,
        // A terminal conversation can start on submission, after the owner
        // typed the first prompt. Only actual input can bridge that boundary.
        fromMs: startedAt - margin,
        toMs: item.endedAt ?? undefined,
      })
      .filter(
        (row) =>
          row.kind !== 'git_commit' &&
          (row.at >= startedAt || (item.project === project && row.kind === 'ws_input')),
      )
    if (!activity.some((row) => row.kind !== 'ws_visible')) continue
    // The transcript survives a resume under a different Tether session. Keep
    // its offset, but only reconnect a prompt to this exact session's activity.
    const previous = 'work-journal:v5:' + suffix
    const priorOffset = Number(store.meta(previous))
    let from = Number(store.meta(cursor))
    // Only revalidate machine-generated monitoring labels. For long sessions
    // a partial transcript cannot disprove a check in the missing pages.
    const recheck =
      !from && priorOffset > 0 && activity.some((row) => workNotes(row.meta_json).some(isCheckNote))
    if (!from && !recheck) from = priorOffset
    // Revisit one page for previously missed work, never the full history.
    const key = fingerprint([project, session, item.id, userEmail])
    const legacy = 'work-journal:v4:' + suffix
    const old = 'work-journal:v3:' + key
    let replay = from
      ? 0
      : priorOffset ||
        Number(store.meta(legacy) || store.meta(old) || store.meta('work-journal:v2:' + key))
    let index = -1
    let active = -1
    const savedTurn =
      store.meta(cursor + ':turn') ??
      store.meta(previous + ':turn') ??
      store.meta(legacy + ':turn') ??
      store.meta(old + ':turn')
    let turn = activity.find((row) => row.id === savedTurn)
    for (;;) {
      const page = await tether.historyEvents(
        item.id,
        replay ? { before: replay, limit: settings.pageSize } : { from, limit: settings.pageSize },
      )
      const next = replay || (page.newer ?? page.size)
      if (!store.billingEnabled(project)) break
      if (next <= from) {
        if (settled && next === from && from > 0 && page.newer === null)
          store.syncHandle().setMeta(cursor + ':settled', settled)
        break
      }
      const notes = new Map<string, string[]>()
      const verifying = recheck && replay > 0
      if (verifying && (page.older !== null || page.size < replay)) {
        store.recordWorkNotes(cursor, next, notes, turn?.id ?? '')
        from = next
        replay = 0
        continue
      }
      for (const event of page.items) {
        if (!event.at || event.kind !== 'text') continue
        while (index + 1 < activity.length && activity[index + 1].at <= event.at) {
          index++
          if (activity[index].kind !== 'ws_visible') active = index
        }
        const input = activity[active]
        const recent = input && event.at - input.at <= margin ? input : undefined
        // Only use the timestamp of a prompt. A response that takes longer than
        // the context window can still describe that prompt's original entry.
        if (event.role === 'user') {
          turn = recent
          continue
        }
        if (event.role !== 'assistant') continue
        const prompt = turn && turn.at <= event.at ? turn : undefined
        const anchor = prompt ?? recent ?? (item.project ? activity[index] : undefined)
        if (!anchor || (!prompt && (anchor.at < startedAt || event.at - anchor.at > margin)))
          continue
        const lines = sentences(event.text, rules)
        const cached = workNotes(anchor.meta_json)
        if (verifying && !notes.has(anchor.id) && !cached.some(isCheckNote)) continue
        if (!verifying && !lines.length) continue
        const prior =
          notes.get(anchor.id) ?? (verifying ? cached.filter((line) => !isCheckNote(line)) : cached)
        const merged = mergeWorkNotes(prior, verifying ? lines.filter(isCheckNote) : lines)
        notes.set(anchor.id, merged)
        anchor.meta_json = JSON.stringify({ workNotes: merged })
      }
      store.recordWorkNotes(cursor, next, notes, turn?.id ?? '')
      if (!replay && page.newer === null) {
        if (settled) store.syncHandle().setMeta(cursor + ':settled', settled)
        break
      }
      replay = 0
      from = next
    }
  }
}
