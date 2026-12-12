'use client'

import { ApiError } from '@/lib/api-fetch'
import { useClock } from '@/lib/hooks/use-clock'
import { useUsage } from '@/lib/hooks/use-usage'
import {
  barHeights,
  COLLECTION_OLD_MS,
  compact,
  dayLabel,
  dayText,
  dayValue,
  localDay,
  percent,
  sentence,
  splitDays,
  splitTitle,
  summarize,
  type UsageActivity,
  type UsagePool,
  type UsageProvider,
  type UsageWindow,
  unitCaption,
  windowGone,
} from '@/lib/quota-usage'
import { ago } from '@/lib/status'
import styles from './QuotaPage.module.css'

const POLL_MS = 60_000

/** Quota: what each provider has left, when it resets, and what was spent per day (#24). */
export function QuotaPage() {
  const now = useClock(POLL_MS)
  const { query, report } = useUsage()
  const collectedMs = report ? Date.parse(report.collected_at) : null
  const old = collectedMs !== null && now - collectedMs > COLLECTION_OLD_MS

  return (
    <main className={styles.page} aria-label="Usage & limits">
      <header className={styles.head}>
        <h1>Usage &amp; limits</h1>
        {collectedMs !== null && (
          <span className={styles.muted}>Read {ago(collectedMs, now)}</span>
        )}
      </header>
      {query.isPending && (
        <>
          <p className={styles.muted} role="status">
            Reading usage…
          </p>
          <div className={styles.cards} aria-hidden="true">
            <div className={styles.skeleton} />
          </div>
        </>
      )}
      {!report && query.isError && (
        <Problem
          lead="Can’t read usage."
          detail={detailOf(query.error)}
          onRetry={() => query.refetch()}
          busy={query.isFetching}
        />
      )}
      {report && query.isError && (
        <Problem
          lead="Can’t refresh usage."
          detail="Showing the last numbers it read."
          onRetry={() => query.refetch()}
          busy={query.isFetching}
          warn
        />
      )}
      {report && old && !query.isError && (
        <div className={`${styles.notice} ${styles.warn}`} role="status">
          <p>
            Usage was last collected {ago(collectedMs as number, now)}, so these
            numbers may be out of date.
          </p>
        </div>
      )}
      {report && (
        <p className={styles.legend}>
          <span>
            <i />
            The bar shows how much you have left.
          </span>
          <span>
            <i className={styles.legendTick} />
            The mark shows how much of this period has passed.
          </span>
        </p>
      )}
      {report && (
        <div className={styles.cards}>
          {report.providers.map((provider) => (
            <ProviderCard key={provider.id} provider={provider} now={now} />
          ))}
        </div>
      )}
    </main>
  )
}

export function detailOf(error: unknown): string {
  if (error instanceof ApiError)
    return error.status === 503
      ? `${error.message} It is read every few minutes once Aico has collected it.`
      : error.message
  return 'Aico did not answer.'
}

function Problem({
  lead,
  detail,
  onRetry,
  busy,
  warn,
}: {
  lead: string
  detail: string
  onRetry: () => void
  busy: boolean
  warn?: boolean
}) {
  return (
    <div
      className={`${styles.notice}${warn ? ` ${styles.warn}` : ''}`}
      role="alert"
    >
      <p>
        <strong>{lead}</strong> {detail}
      </p>
      <button
        type="button"
        className={`lantern-btn small ${styles.retry}`}
        onClick={onRetry}
        disabled={busy}
      >
        {busy ? 'Retrying…' : 'Retry'}
      </button>
    </div>
  )
}

function ProviderCard({
  provider,
  now,
}: {
  provider: UsageProvider
  now: number
}) {
  const chip =
    provider.status === 'used_up'
      ? { tone: 'warn', label: 'Used up' }
      : provider.status === 'no_plan'
        ? { tone: 'unknown', label: 'No plan' }
        : provider.status === 'unknown'
          ? { tone: 'unknown', label: 'Limit unknown' }
          : provider.allowance
            ? provider.allowance.active
              ? { tone: 'ok', label: 'Bonus pool' }
              : { tone: 'unknown', label: 'Pilot ended' }
            : null
  return (
    <section className={styles.card} aria-label={`${provider.name} usage`}>
      <div className={styles.cardHead}>
        <h2>{provider.name}</h2>
        {chip && (
          <span className={`status-chip ${chip.tone}`}>{chip.label}</span>
        )}
        {provider.plan && (
          <span className={styles.muted}>{provider.plan} plan</span>
        )}
      </div>
      <ProviderDetails provider={provider} now={now} />
    </section>
  )
}

/** What a provider's card says under its name: the answer, its pools/windows, allowance note,
 * credits, activity/models, spend and the project split. The Panel's Quota row opens to the same thing. */
export function ProviderDetails({
  provider,
  now,
}: {
  provider: UsageProvider
  now: number
}) {
  const hasPools = Boolean(provider.pools && provider.pools.length > 0)
  const isBonusPool = Boolean(
    provider.allowance && provider.windows.length === 0,
  )
  return (
    <>
      <p className={styles.summary}>{provider.answer}.</p>
      {provider.problem && (
        <p className={styles.problem}>
          Couldn’t read it fully: {provider.problem}.
        </p>
      )}
      {provider.allowance && provider.status !== 'no_plan' && (
        <p className={styles.allowanceNote}>{provider.allowance.note}</p>
      )}
      {provider.status === 'no_plan' ? null : hasPools ? (
        <div className={styles.pools} aria-label="Quota pools">
          {provider.pools?.map((pool) => (
            <PoolSection key={pool.id} pool={pool} />
          ))}
        </div>
      ) : isBonusPool ? null : provider.windows.length > 0 ? (
        <ul className={styles.windows} aria-label="Windows">
          {provider.windows.map((window) => (
            <WindowRow key={window.label} window={window} />
          ))}
        </ul>
      ) : (
        <p className={styles.spendNote}>
          No usage windows read yet for {provider.name}.
        </p>
      )}
      {provider.credits && (
        <p className={styles.credits}>{sentence(provider.credits.text)}.</p>
      )}
      {isBonusPool && provider.status !== 'no_plan' && provider.activity && (
        <ActivitySummary activity={provider.activity} />
      )}
      <Spend provider={provider} now={now} />
      <ByProject provider={provider} />
    </>
  )
}

function PoolSection({ pool }: { pool: UsagePool }) {
  const chip =
    pool.status === 'used_up'
      ? { tone: 'warn', label: 'Used up' }
      : pool.status === 'unknown'
        ? { tone: 'unknown', label: 'Limit unknown' }
        : null
  return (
    <div className={styles.pool}>
      <div className={styles.poolHead}>
        <h3>{pool.name}</h3>
        {chip && (
          <span className={`status-chip ${chip.tone}`}>{chip.label}</span>
        )}
      </div>
      {pool.description && (
        <p className={styles.poolDesc}>{pool.description}</p>
      )}
      {pool.windows.length > 0 ? (
        <ul className={styles.windows} aria-label={`${pool.name} windows`}>
          {pool.windows.map((window) => (
            <WindowRow key={`${pool.id}:${window.label}`} window={window} />
          ))}
        </ul>
      ) : (
        <p className={styles.spendNote}>
          No usage windows read yet for {pool.name}.
        </p>
      )}
    </div>
  )
}

function ActivitySummary({ activity }: { activity: UsageActivity }) {
  if (activity.requests === 0 && activity.tokens === 0) {
    return (
      <div className={styles.spend}>
        <h3>Pi activity, last {activity.days} days</h3>
        <p className={styles.spendNote}>
          No Google AI Ultra sessions recorded in Pi over the last{' '}
          {activity.days} days.
        </p>
      </div>
    )
  }
  const total = activity.tokens || 1
  return (
    <div className={styles.spend}>
      <h3>Pi activity, last {activity.days} days</h3>
      <p className={`${styles.figures} ${styles.muted}`}>
        <span>{compact(activity.tokens)} tokens</span>
        <span>
          {activity.requests.toLocaleString('en-US')} request
          {activity.requests === 1 ? '' : 's'}
        </span>
        <span>
          {activity.sessions.toLocaleString('en-US')} session
          {activity.sessions === 1 ? '' : 's'}
        </span>
      </p>
      {activity.models.length > 0 && (
        <ul className={styles.projects} aria-label="Models">
          {activity.models.map((item) => {
            const share = item.tokens / total
            return (
              <li key={item.model}>
                <span className={styles.projectName} title={item.model}>
                  {item.model}
                </span>
                <span className={styles.projectFigures}>
                  {compact(item.tokens)} · {item.requests} req
                </span>
                <div
                  className={styles.shareBar}
                  role="img"
                  aria-label={`${item.model}: ${percent(share)} of ${compact(activity.tokens)} tokens`}
                >
                  <span style={{ width: `${Math.max(share * 100, 1)}%` }} />
                </div>
              </li>
            )
          })}
        </ul>
      )}
    </div>
  )
}

function WindowRow({ window }: { window: UsageWindow }) {
  const left = window.state === 'used_up' ? 0 : window.left_percent
  const unknown = window.state === 'unknown' || left == null
  const gone = windowGone(window)
  return (
    <li>
      <span className={styles.windowText}>
        {unknown ? `${window.label} · Limit unknown` : sentence(window.text)}
      </span>
      <div
        className={`${styles.bar}${unknown ? ` ${styles.unknown}` : ''}`}
        role="img"
        aria-label={
          unknown
            ? `${window.label} · Limit unknown`
            : `${window.label}: ${left}% left${gone === null ? '' : `, ${Math.round(gone * 100)}% of the way through the window`}`
        }
      >
        {!unknown && <span style={{ width: `${left}%` }} />}
        {!unknown && gone !== null && (
          <i className={styles.tick} style={{ left: `${gone * 100}%` }} />
        )}
      </div>
    </li>
  )
}

function Spend({ provider, now }: { provider: UsageProvider; now: number }) {
  const { unit, days } = provider.spend
  if (!unit)
    return (
      <div className={styles.spend}>
        <h3>Spend per day</h3>
        <p className={styles.spendNote}>
          Spend isn’t recorded for {provider.name}.
        </p>
      </div>
    )
  const today = localDay(now)
  const { total, peak, recordedDays } = summarize(days, unit)
  if (!recordedDays)
    return (
      <div className={styles.spend}>
        <h3>{unitCaption(unit)}</h3>
        <p className={styles.spendNote}>
          No daily usage recorded for {provider.name} in this period.
        </p>
      </div>
    )
  const heights = barHeights(days, unit)
  const slot = 20
  const width = slot * days.length
  const unrecorded = days.length - recordedDays
  return (
    <div className={styles.spend}>
      <h3>{unitCaption(unit)}</h3>
      <p className={`${styles.figures} ${styles.muted}`}>
        <span>
          {compact(total)} {unit} over {recordedDays}{' '}
          {recordedDays === 1 ? 'day' : 'days'}
        </span>
        {peak > 0 && (
          <span>
            Most in a day: {compact(peak)} {unit}
          </span>
        )}
      </p>
      {peak > 0 && (
        <>
          <svg
            className={styles.chart}
            viewBox={`0 0 ${width} 64`}
            preserveAspectRatio="none"
            role="img"
            aria-label={`${provider.name} ${unit} per day, ${days.length} days. ${compact(total)} ${unit} in all, most in a day ${compact(peak)}. The table below has each day.`}
          >
            {days.map((day, i) => {
              const h = heights[i]
              const x = i * slot + 3
              const tip = dayText(day, unit, today)
              if (h === null)
                return (
                  <rect
                    key={day.day}
                    className={styles.gap}
                    x={x}
                    y={61}
                    width={slot - 6}
                    height={2}
                    rx={1}
                  >
                    <title>{tip}</title>
                  </rect>
                )
              const barH = Math.max(h * 60, dayValue(day, unit) ? 2 : 0)
              return (
                <rect
                  key={day.day}
                  className={day.day === today ? styles.today : styles.bar1}
                  x={x}
                  y={62 - barH}
                  width={slot - 6}
                  height={barH}
                  rx={2}
                >
                  <title>{tip}</title>
                </rect>
              )
            })}
          </svg>
          <div className={styles.axis} aria-hidden="true">
            <span>{dayLabel(days[0]?.day ?? today, today)}</span>
            <span>Today</span>
          </div>
        </>
      )}
      {unrecorded > 0 && (
        <p className={styles.spendNote}>
          Spend isn’t recorded for {provider.name} before{' '}
          {dayLabel(provider.spend.recorded_since ?? today, today)}.
        </p>
      )}
      <details className={styles.table}>
        <summary>Show each day</summary>
        <table>
          <thead>
            <tr>
              <th scope="col">Day</th>
              <th scope="col">{unit === 'credits' ? 'Credits' : 'Tokens'}</th>
              <th scope="col">Requests</th>
            </tr>
          </thead>
          <tbody>
            {[...days].reverse().map((day) => {
              const value = dayValue(day, unit)
              return (
                <tr key={day.day}>
                  <th scope="row">{dayLabel(day.day, today)}</th>
                  <td>{value === null ? 'Not recorded' : compact(value)}</td>
                  <td>
                    {value === null
                      ? '—'
                      : day.requests.toLocaleString('en-US')}
                  </td>
                </tr>
              )
            })}
          </tbody>
        </table>
      </details>
    </div>
  )
}

/** Which projects the last days' use came from (Claude and Codex); other providers cannot say. */
function ByProject({ provider }: { provider: UsageProvider }) {
  const split = provider.by_project
  if (!split.tracked)
    return (
      <div className={styles.spend}>
        <h3>By project</h3>
        <p className={styles.spendNote}>Not tracked by project.</p>
      </div>
    )
  if (!split.unit || split.items.length === 0)
    return (
      <div className={styles.spend}>
        <h3>By project</h3>
        <p className={styles.spendNote}>
          Nothing recorded for {provider.name} in the last {splitDays(split)}{' '}
          days.
        </p>
      </div>
    )
  const unit = split.unit
  return (
    <div className={styles.spend}>
      <h3>{splitTitle(split)}</h3>
      <p className={`${styles.figures} ${styles.muted}`}>
        <span>
          {compact(split.total)} {unit} in all
        </span>
      </p>
      <ul className={styles.projects} aria-label="Projects">
        {split.items.map((item) => (
          <li key={`${item.kind}:${item.id ?? item.name}`}>
            <span className={styles.projectName} title={item.name}>
              {item.name}
            </span>
            <span className={styles.projectFigures}>
              {percent(item.share)} · {compact(item.amount)}
            </span>
            <div
              className={styles.shareBar}
              role="img"
              aria-label={`${item.name}: ${percent(item.share)} of ${compact(split.total)} ${unit}`}
            >
              <span style={{ width: `${Math.max(item.share * 100, 1)}%` }} />
            </div>
          </li>
        ))}
      </ul>
    </div>
  )
}
