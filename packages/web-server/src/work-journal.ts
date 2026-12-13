// Only derive notes from public-facing assistant updates in the same conversation
// as the person's own interactions. Never read prompts, tool output or reasoning
// into a billing record. The transcript cursor and notes stay on this machine.
import type { Registry } from '@aico/tasks'
import type { TetherClient } from '@aico/tether-client'
import policy from '../data/invoice-work.json' with { type: 'json' }
import type { WebStore } from './db'
import {
  fingerprint,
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
  if (rules.foreign(text) || settings.excludeReport.some((term) => lower.includes(term))) return []
  // A report can contain both completed project work and sensitive site metrics.
  // Keep the work sentence and replace the metrics with the fixed check labels.
  const check = siteCheckNote(text, rules)
  const lines = text
    .replace(/\*\*/g, '')
    .split(/\n|(?<=[.!?])\s+/u)
    .map((line) => line.trim().replace(/^[-•]\s+/, ''))
    .filter(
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

// Read incrementally, including turns that finished after the last interaction.
// A short-lived connection failure leaves the last completed page resumable.
export async function collectWorkNotes(
  store: WebStore,
  tether: History,
  registry: Pick<Registry, 'list'>,
  project: string,
  owner: string,
) {
  if (!store.billingEnabled(project)) return
  const rules = publicTextPolicy(registry, store, project)
  const { items } = await tether.history({ project, limit: policy.historyLimit })
  const margin = settings.contextMinutes * 60_000
  for (const item of items) {
    const session = item.sessionId
    if (!session || item.project !== project || item.parentId || isTestRun(item) || !item.startedAt)
      continue
    const userEmail = store.sessionOwner(session)?.email || owner
    if (!userEmail || userEmail.toLowerCase() !== owner.toLowerCase()) continue
    const activity = store
      .listTimeActivity({
        projectId: project,
        sessionId: session,
        userEmail,
        fromMs: item.startedAt,
        toMs: item.endedAt ?? undefined,
      })
      .filter((row) => row.kind !== 'git_commit')
    if (!activity.some((row) => row.kind !== 'ws_visible')) continue
    // The transcript survives a resume under a different Tether session. Keep
    // its offset, but only reconnect a prompt to this exact session's activity.
    const cursor =
      'work-journal:v4:' + fingerprint([project, item.id, userEmail.toLowerCase()]) + ':offset'
    let from = Number(store.meta(cursor))
    // Revisit one page for previously missed work, never the full history.
    const key = fingerprint([project, session, item.id, userEmail])
    const legacy = 'work-journal:v3:' + key
    let replay = from ? 0 : Number(store.meta(legacy) || store.meta('work-journal:v2:' + key))
    let index = -1
    let active = -1
    const savedTurn = store.meta(cursor + ':turn') ?? store.meta(legacy + ':turn')
    let turn = activity.find((row) => row.id === savedTurn)
    for (;;) {
      const page = await tether.historyEvents(
        item.id,
        replay ? { before: replay, limit: settings.pageSize } : { from, limit: settings.pageSize },
      )
      const next = replay || (page.newer ?? page.size)
      if (next <= from || !store.billingEnabled(project)) break
      const notes = new Map<string, string[]>()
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
        const anchor = prompt ?? recent ?? activity[index]
        if (!anchor || (!prompt && event.at - anchor.at > margin)) continue
        const lines = sentences(event.text, rules)
        if (!lines.length) continue
        const prior = notes.get(anchor.id) ?? workNotes(anchor.meta_json)
        const merged = mergeWorkNotes(prior, lines)
        notes.set(anchor.id, merged)
        anchor.meta_json = JSON.stringify({ workNotes: merged })
      }
      store.recordWorkNotes(cursor, next, notes, turn?.id ?? '')
      if (!replay && page.newer === null) break
      replay = 0
      from = next
    }
  }
}
