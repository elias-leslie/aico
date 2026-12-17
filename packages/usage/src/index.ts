// usage.db: what each subscription has left and when it resets (readings with an as-of
// time), credit lots and plans, daily rows and refusals. collect() reads the providers,
// loadFacts() feeds route() in @aico/context, spendRows() are the Status page's spend card.

export {
  type AccountQuotaSummary,
  accountProviderKey,
  parseAccountProviderKey,
  rankAccountsByQuota,
} from './accounts'
export {
  type AgyCliOptions,
  collectAgyCli,
  collectAgyUsage,
  findAgyBinary,
  type ParsedAgyPool,
  type ParsedAgyWindow,
  parseAgyUsage,
  parseAgyUsagePools,
  type StoredAgyPoolMeta,
} from './agy'
export {
  type AgyTranscriptOptions,
  type AgyTranscriptResult,
  agyPoolProviderForModel,
  collectAgyTranscripts,
} from './agy-transcripts'
export { routeFacts, runUsageCli, USAGE_COMMANDS, type UsageCliIo } from './cli'
export {
  type CodexAppServerProcess,
  type CodexLiveOptions,
  type CodexLiveProbePayload,
  type CodexLiveResult,
  type CodexProbeOptions,
  type CodexSpawnFn,
  collectCodexLive,
  findCodexBinary,
  parseCodexRateLimits,
  probeCodexRateLimits,
} from './codex'
export { type Collected, type CollectIo, collect } from './collect'
export {
  type Database,
  getState,
  openUsage,
  plansPath,
  putState,
  usageDbPath,
  usageSignature,
} from './db'
export { latestReadings, loadFacts, recordRefusal } from './facts'
export { collectPi, type PiOptions, type PiResult } from './pi'
export {
  creditFacts,
  currentPlan,
  drawDown,
  type Lot,
  loadPlans,
  localDay,
  type Plan,
  type Plans,
  pacePerDay,
} from './plans'
export { type ReadingEvent, storeReading } from './readings'
export {
  type ReportActivity,
  type ReportAllowance,
  type ReportModelShare,
  type ReportPool,
  type ReportProvider,
  type ReportWindow,
  type UsageReport,
  usageReport,
} from './report'
export { type SpendInput, spendRow, spendRows, when } from './spend'
export {
  type ProjectRef,
  type ProjectShare,
  type ProjectSplit,
  projectActivityDays,
  projectSplit,
} from './split'
export {
  type Credit,
  type Facts,
  lastToReset,
  micros,
  optionUsage,
  type Reading,
  type Refusal,
  type Usage,
  WINDOW_LABELS,
  type Window,
  windowFacts,
} from './windows'
