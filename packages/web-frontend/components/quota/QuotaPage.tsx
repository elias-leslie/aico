'use client'

import { ApiError } from '@/lib/api-fetch'
import { useClock } from '@/lib/hooks/use-clock'
import { useUsage } from '@/lib/hooks/use-usage'
import {
  barHeights,
  COLLECTION_OLD_MS,
  compact,
  creditCount,
  dayLabel,
  dayText,
  dayValue,
  localDay,
  type ProjectSplit,
  percent,
  type SpendDay,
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
import { AutomaticAiPanel } from './AutomaticAiPanel'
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
      <AutomaticAiPanel />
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
      <ByProject name={provider.name} split={provider.by_project} />
      {provider.credits_by_project && (
        <ByProject name={provider.name} split={provider.credits_by_project} />
      )}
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
      {pool.activity && (
        <p className={styles.spendNote}>
          Last {pool.activity.days} days:{' '}
          {pool.activity.requests || pool.activity.tokens
            ? `${compact(pool.activity.tokens)} tokens · ${pool.activity.requests.toLocaleString('en-US')} logged requests`
            : 'No activity recorded'}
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
          {activity.requests.toLocaleString('en-US')} logged request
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
  const { days } = provider.spend
  const today = localDay(now)
  const { total, peak, recordedDays } = summarize(days, 'tokens')
  if (!recordedDays)
    return (
      <div className={styles.spend}>
        <h3>Daily usage</h3>
        <p className={styles.spendNote}>
          {days.length > 0
            ? `No daily usage recorded for ${provider.name} in this period.`
            : `Spend isn’t recorded for ${provider.name}.`}
        </p>
      </div>
    )
  const credits = summarize(days, 'credits')
  const hasCachedReads = days.some(
    (day) => day.recorded && day.cached_tokens !== undefined,
  )
  const cachedReads = days.reduce(
    (sum, day) => sum + (day.recorded ? (day.cached_tokens ?? 0) : 0),
    0,
  )
  const requests = days.reduce(
    (sum, day) => sum + (day.recorded ? day.requests : 0),
    0,
  )
  return (
    <div className={styles.spend}>
      <h3>{unitCaption('tokens')}</h3>
      <p className={`${styles.figures} ${styles.muted}`}>
        <span>
          {compact(total)} tokens over {recordedDays}{' '}
          {recordedDays === 1 ? 'day' : 'days'}
        </span>
        {hasCachedReads && (
          <span>{compact(cachedReads)} cached read tokens</span>
        )}
        <span>
          {requests.toLocaleString('en-US')} logged request
          {requests === 1 ? '' : 's'}
        </span>
      </p>
      <p className={styles.spendNote}>
        Token totals include uncached input, cache writes and output. Cache
        reads are counted separately.
      </p>
      {peak > 0 && (
        <DailyBars
          name={provider.name}
          days={days}
          unit="tokens"
          today={today}
        />
      )}
      {credits.recordedDays > 0 && (
        <div className={styles.creditDraws}>
          <h3>{unitCaption('credits')}</h3>
          <p className={`${styles.figures} ${styles.muted}`}>
            <span>{creditCount(credits.total)} credits drawn</span>
          </p>
          {credits.peak > 0 && (
            <DailyBars
              name={provider.name}
              days={days}
              unit="credits"
              today={today}
            />
          )}
        </div>
      )}
      {days.length !== recordedDays && (
        <p className={styles.spendNote}>
          {recordedDays} of {days.length} days recorded.
        </p>
      )}
      <details className={styles.table}>
        <summary>Show each day</summary>
        <table>
          <thead>
            <tr>
              <th scope="col">Day</th>
              <th scope="col">Tokens</th>
              {hasCachedReads && <th scope="col">Cached reads</th>}
              <th scope="col">Logged requests</th>
              {credits.recordedDays > 0 && <th scope="col">Credits</th>}
            </tr>
          </thead>
          <tbody>
            {[...days].reverse().map((day) => (
              <tr key={day.day}>
                <th scope="row">{dayLabel(day.day, today)}</th>
                <td>{day.recorded ? compact(day.tokens) : 'Not recorded'}</td>
                {hasCachedReads && (
                  <td>
                    {day.recorded && day.cached_tokens !== undefined
                      ? compact(day.cached_tokens)
                      : '—'}
                  </td>
                )}
                <td>
                  {day.recorded ? day.requests.toLocaleString('en-US') : '—'}
                </td>
                {credits.recordedDays > 0 && (
                  <td>
                    {day.recorded && day.credits !== null
                      ? creditCount(day.credits)
                      : '—'}
                  </td>
                )}
              </tr>
            ))}
          </tbody>
        </table>
      </details>
    </div>
  )
}

function DailyBars({
  name,
  days,
  unit,
  today,
}: {
  name: string
  days: SpendDay[]
  unit: 'credits' | 'tokens'
  today: string
}) {
  const { total, peak } = summarize(days, unit)
  const format = unit === 'credits' ? creditCount : compact
  const heights = barHeights(days, unit)
  const slot = 20
  const width = slot * days.length
  return (
    <>
      <svg
        className={styles.chart}
        viewBox={`0 0 ${width} 64`}
        preserveAspectRatio="none"
        role="img"
        aria-label={`${name} ${unit} per day, ${days.length} days. ${format(total)} ${unit} in all, most in a day ${format(peak)}. The table below has each day.`}
      >
        {days.map((day, i) => {
          const height = heights[i]
          const x = i * slot + 3
          const tip = dayText(day, unit, today)
          if (height === null)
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
          const barHeight = Math.max(height * 60, dayValue(day, unit) ? 2 : 0)
          return (
            <rect
              key={day.day}
              className={day.day === today ? styles.today : styles.bar1}
              x={x}
              y={62 - barHeight}
              width={slot - 6}
              height={barHeight}
              rx={2}
            >
              <title>{tip}</title>
            </rect>
          )
        })}
      </svg>
      <div className={styles.axis} aria-hidden="true">
        <span>{dayLabel(days[0]?.day ?? today, today)}</span>
        <span>{dayLabel(days.at(-1)?.day ?? today, today)}</span>
      </div>
    </>
  )
}

/** Which projects the last days’ use came from. */
function ByProject({ name, split }: { name: string; split: ProjectSplit }) {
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
          Nothing recorded for {name} in the last {splitDays(split)} days.
        </p>
      </div>
    )
  const unit = split.unit
  const format = unit === 'credits' ? creditCount : compact
  return (
    <div className={styles.spend}>
      <h3>{splitTitle(split)}</h3>
      <p className={`${styles.figures} ${styles.muted}`}>
        <span>
          {format(split.total)} {unit} in all
        </span>
      </p>
      <ul className={styles.projects} aria-label="Projects">
        {split.items.map((item) => (
          <li key={`${item.kind}:${item.id ?? item.name}`}>
            <span className={styles.projectName} title={item.name}>
              {item.name}
            </span>
            <span className={styles.projectFigures}>
              {percent(item.share)} · {format(item.amount)}
            </span>
            <div
              className={styles.shareBar}
              role="img"
              aria-label={`${item.name}: ${percent(item.share)} of ${format(split.total)} ${unit}`}
            >
              <span style={{ width: `${Math.max(item.share * 100, 1)}%` }} />
            </div>
          </li>
        ))}
      </ul>
    </div>
  )
}
