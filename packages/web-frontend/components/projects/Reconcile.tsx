import { useState } from 'react'
import { formatDateLong } from '@/lib/api/time'
import { LANES, type ProjectDetail } from '@/lib/projects'
import type { PlanRequest } from './Plan'
import { PlanSheet } from './PlanSheet'
import styles from './ProjectsPage.module.css'
import { usePlanRecords } from './use-plan'

type Item = { id: string; title: string; target: string | null }

// Advisory only. An old entry may have a longer explanation than its title.
// Never merge records or infer a due date from prose.
function overlaps(a: string, b: string) {
  const words = (s: string): string[] =>
    s.toLowerCase().match(/[\p{L}\p{N}]+/gu) ?? []
  const left = words(a)
  const right = words(b)
  const [title, line] =
    left.length <= right.length ? [left, right] : [right, left]
  if (!title.length) return false
  if (title.every((word) => line.includes(word))) return true
  // A single earlier entry can cover several milestones. A shared trigram
  // catches phrases like “rehearse the reveal” amid different surrounding text.
  const padded = ' ' + line.join(' ') + ' '
  return title.some(
    (word, i) =>
      i >= 2 &&
      padded.includes(
        ' ' + title[i - 2] + ' ' + title[i - 1] + ' ' + word + ' ',
      ),
  )
}

// Only compare a date or a same-month range written before the title.
const datePrefix =
  /^(?:(\d{4}-\d{2}-\d{2})|(Jan|Feb|Mar|Apr|May|Jun|Jul|Aug|Sep|Oct|Nov|Dec) (\d{1,2})(?:[–-](\d{1,2}))?)\s+·\s+/
function differs(prefix: RegExpMatchArray, { target }: Item) {
  if (!target) return true
  const [, iso, month, from, to] = prefix
  if (iso) return target !== iso
  const day = Number(target.slice(-2))
  return (
    !formatDateLong(target).startsWith(month) ||
    day < Number(from) ||
    day > Number(to ?? from)
  )
}

const displayDate = (item: Item) =>
  item.target ? formatDateLong(item.target) : 'No date'

export function Reconcile({
  project,
  privateItems,
  draft,
}: {
  project: ProjectDetail
  privateItems: Item[]
  draft: (request: PlanRequest) => void
}) {
  const { items, snapshot } = usePlanRecords(project.id)
  const [doc, setDoc] = useState<string>()
  if (!snapshot?.enabled) return null

  const lines = LANES.flatMap(({ key, label }) =>
    project[key].map(({ text, source, raw, plan }, index) => {
      const prefix = text.match(datePrefix)
      const title = prefix ? text.slice(prefix[0].length) : text
      const found = items.find((item) => source && item.data.source === source)
      const shared = found ?? items.find((item) => overlaps(title, item.title))
      const personal = privateItems.filter((item) =>
        overlaps(title, item.title),
      )
      const check =
        personal.some(
          (item) =>
            (shared && shared.target !== item.target) ||
            (prefix && differs(prefix, item)),
        ) ||
        (prefix && shared && differs(prefix, shared))
      return {
        key: key + index,
        lane: key,
        label,
        text,
        title,
        source,
        raw,
        plan,
        shared,
        personal,
        check,
      }
    }),
  )
  const pairs = privateItems.flatMap((item) => {
    const shared = items.find(
      (other) => item.id === other.id || overlaps(item.title, other.title),
    )
    if (
      !shared ||
      lines.some(
        (line) => line.shared === shared && line.personal.includes(item),
      )
    )
      return []
    return [{ item, shared, check: item.target !== shared.target }]
  })
  if (!lines.length && !pairs.length) return null
  const checks = [...lines, ...pairs].filter((row) => row.check).length
  return (
    <details className={styles.extraPlan}>
      <summary>
        Review earlier entries
        {checks > 0 && <strong> · Check dates ({checks})</strong>}
      </summary>
      <p>
        Only you can see this comparison. Similar wording suggests a possible
        match. You can draft unmatched entries in Plan before sharing them.
      </p>
      <ul>
        {lines.map((line) => (
          <li key={line.key}>
            <small>ROADMAP.md · {line.label}</small>
            {line.check && <strong> · Compare dates</strong>}
            <p>{line.text}</p>
            {line.personal.map((item) => (
              <p key={item.id}>
                Private · {displayDate(item)} · {item.title}
              </p>
            ))}
            {line.shared && (
              <p>
                Team · {displayDate(line.shared)} · {line.shared.title}
              </p>
            )}
            {line.plan && (
              <button
                type="button"
                className="lantern-btn ghost small"
                onClick={() => setDoc(line.plan)}
              >
                Read doc
              </button>
            )}
            {!line.shared &&
              !line.personal.length &&
              line.source &&
              !line.raw &&
              snapshot.canEdit && (
                <button
                  type="button"
                  className="lantern-btn small"
                  onClick={() =>
                    draft({
                      title: line.title,
                      lane: line.lane,
                      source: line.source,
                    })
                  }
                >
                  Draft in Plan
                </button>
              )}
          </li>
        ))}
        {pairs.map(({ item, shared, check }) => (
          <li key={item.id}>
            {check && <strong>Dates differ</strong>}
            <p>
              Private · {displayDate(item)} · {item.title}
            </p>
            <p>
              Team · {displayDate(shared)} · {shared.title}
            </p>
          </li>
        ))}
      </ul>
      {doc && (
        <PlanSheet
          projectId={project.id}
          path={doc}
          onClose={() => setDoc(undefined)}
        />
      )}
    </details>
  )
}
