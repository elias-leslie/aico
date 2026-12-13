// Only derive notes from public-facing assistant updates in the same conversation
// as the person's own interactions. Never read prompts, tool output or reasoning
// into a billing record. The transcript cursor and notes stay on this machine.
import type { Registry } from '@aico/tasks'
import type { TetherClient } from '@aico/tether-client'
import policy from '../data/invoice-work.json' with { type: 'json' }
import type { WebStore } from './db'
import { fingerprint, publicTextPolicy, siteCheckNote, workNotes } from './invoice-work'
import { isTestRun } from './test-runs'

const settings = policy.journal
type History = Pick<TetherClient, 'history' | 'historyEvents'>

function sentences(text: string, rules: ReturnType<typeof publicTextPolicy>) {
  if (
    rules.foreign(text) ||
    /[$£€]|\b(?:\d[\s().-]*){7,}\b/u.test(text) ||
    settings.privateTerms.some((term) => text.toLowerCase().includes(term))
  )
    return []
  return text
    .replace(/\*\*/g, '')
    .split(/\n|(?<=[.!?])\s+/u)
    .map((line) => line.trim().replace(/^[-•]\s+/, ''))
    .filter(
      (line) =>
        line.length <= settings.sentenceLength &&
        !/[?{}[\]]|\b(?:I’ll|I'll|going to|plan to|will|would|could|should|next step)\b/iu.test(
          line,
        ) &&
        !/[/\\|=#]|\b\w{24,}\b|^\w+:$/u.test(line) &&
        rules.safe(line) &&
        /\p{L}+[ ]+\p{L}+/u.test(line),
    )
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
    const key = fingerprint([project, session, item.id, userEmail])
    const cursor = 'work-journal:v3:' + key
    let from = Number(store.meta(cursor))
    const activity = store
      .listTimeActivity({
        projectId: project,
        userEmail,
        fromMs: item.startedAt,
        toMs: item.endedAt ?? undefined,
      })
      .filter((row) => row.session_id === session && row.kind !== 'git_commit')
    if (!activity.some((row) => row.kind !== 'ws_visible')) continue
    // Revisit the last page of previously indexed sessions once for status
    // reports. Keep the existing cursor for all older work and human edits.
    let replay = from ? 0 : Number(store.meta('work-journal:v2:' + key))
    let index = -1
    let turn = store.meta(cursor + ':turn') ?? ''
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
        while (index + 1 < activity.length && activity[index + 1].at <= event.at) index++
        // Only use the timestamp of a prompt. A response that takes longer than
        // the context window can still describe that prompt's original entry.
        if (event.role === 'user') {
          const input = activity[index]
          turn =
            input && input.kind !== 'ws_visible' && event.at - input.at <= margin ? input.id : ''
          continue
        }
        if (event.role !== 'assistant') continue
        const anchor = activity[index]
        if (!anchor || (event.at - anchor.at > margin && turn !== anchor.id)) continue
        const check = siteCheckNote(event.text, rules)
        const lines = check ? [check] : replay ? [] : sentences(event.text, rules)
        if (!lines.length) continue
        const prior = notes.get(anchor.id) ?? workNotes(anchor.meta_json)
        const merged = [...new Set([...prior, ...lines])].slice(-settings.maxSentences)
        notes.set(anchor.id, merged)
        anchor.meta_json = JSON.stringify({ workNotes: merged })
      }
      store.recordWorkNotes(cursor, next, notes, turn)
      if (!replay && page.newer === null) break
      replay = 0
      from = next
    }
  }
}
