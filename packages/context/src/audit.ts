// Harness-agnostic prompt & memory hygiene auditor (`aico prompt measure --audit`).
// Checks prompts and active memories in context.db for:
//   1. Uppercase instruction boosters (`MUST`, `CRITICAL`, `IMPORTANT`)
//   2. Verification-ritual boilerplate ("double-check your work", "think step by step", ...)
//   3. Reasoning-scaffold / budget-anxiety boilerplate (forced scratchpads, unenforced token warnings)
//   4. Stale command/flag/script references (e.g. `STYLE_WARN`, `trial-due.sh`)
//   5. Duplicate prompt bodies (exact or whitespace-normalized duplicates across prompts)
//   6. Malformed prompt/memory policy JSON, silent budget cuts, and `NEVER_CUT` budget overflows

import { createHash } from 'node:crypto'
import type { Database } from './db'
import { ABRIDGED_TOOL_USAGE, DELIVERY, type DeliveryConfig, deliver, type Source } from './deliver'

export type AuditCheckKind =
  | 'booster'
  | 'verification-ritual'
  | 'reasoning-scaffold'
  | 'stale-ref'
  | 'duplicate-body'
  | 'never-cut-overflow'
  | 'budget-cut'
  | 'manifest-unavailable'
  | 'malformed-policy'

export type AuditSeverity = 'warn' | 'error'

export interface AuditFinding {
  kind: AuditCheckKind
  severity: AuditSeverity
  /** Target identifier, e.g. `prompt:safety-directive`, `memory:d3beb717`, `budget:claude-code`. */
  target: string
  /** Concise, human-readable summary of the finding. */
  detail: string
  /** Matched tokens, phrases, duplicate slugs, or contributing section ids. */
  matches?: string[]
}

export interface StaleRefRule {
  id: string
  pattern: RegExp
  reason: string
}

export interface NeverCutBudgetReport {
  tool: string
  project?: string
  role?: string
  budgetKind: 'hook' | 'launch'
  budgetBytes: number
  neverCutBytes: number
  overBytes: number
  cutBytes: number
  cutSections: string[]
  abridgedToolUsageBytes?: number
  sections: { id: string; kind: string; bytes: number }[]
}

export interface PromptAuditReport {
  promptsChecked: number
  memoriesChecked: number
  findings: AuditFinding[]
  budgets: NeverCutBudgetReport[]
}

export interface AuditOptions {
  /** Restrict per-item checks to these prompt slugs (omitted: audit all prompts + active memories). */
  slugs?: readonly string[]
  /** Delivery settings (default: `DELIVERY` from `data/delivery.json`). */
  settings?: DeliveryConfig
  /** Current startup manifests, keyed by project (empty string for global). */
  manifests?: ReadonlyMap<string, Source<string>>
  /** Registered scenarios selected before reading the manifests. */
  scenarios?: DeliveryConfig['auditScenarios']
  /** Override stale command/flag patterns (defaults to `DEFAULT_STALE_REFS`). */
  staleRefs?: readonly StaleRefRule[]
}

const NEVER_CUT_KINDS = new Set(['guardrail', 'mandate'])
const SEPARATOR_BYTES = 2 // '\n\n' between rendered sections in deliver.ts

/** Default stale command, env var, and script references retired from Aico harnesses. */
export const DEFAULT_STALE_REFS: readonly StaleRefRule[] = [
  { id: 'STYLE_WARN', pattern: /\bSTYLE_WARN\b/, reason: 'retired legacy warning tag' },
  {
    id: 'CLAUDE_CODE_AUTO_COMPACT_WINDOW',
    pattern: /\bCLAUDE_CODE_AUTO_COMPACT_WINDOW\b/,
    reason: 'stale compaction window override',
  },
  { id: 'trial-due.sh', pattern: /\btrial-due\.sh\b/, reason: 'removed hook script' },
  {
    id: 'orch_*.toml',
    pattern: /\borch_[a-z0-9_*]+\.toml\b/i,
    reason: 'retired Codex orch role config',
  },
]

const BOOSTER_RE = /\b(MUST|CRITICAL|IMPORTANT)\b/g
const ALERT_MARKER_RE = /\[!(?:IMPORTANT|CRITICAL|WARNING|NOTE|TIP|CAUTION)\]/g

const VERIFICATION_RITUAL_RE =
  /\b(?:(?:always|be\s+sure\s+to|remember\s+to)\s+double[- ]check(?:\s+(?:your\s+work|everything|all\s+\w+))?|double[- ]check\s+(?:your\s+work|everything|all\s+\w+|before\s+(?:answering|responding|finishing|submitting))|re-?(?:verify|check)\s+(?:your\s+work|everything|all\s+(?:files|changes|outputs|results)|before\s+(?:answering|responding|finishing))|verify\s+(?:everything|all\s+your\s+work)\s+(?:again|twice|carefully)|check\s+your\s+work\s+(?:again|twice|carefully)|be\s+extra\s+careful|think\s+step[- ]by[- ]step)\b/gi

// Anthropic Unhobbling anti-patterns: forced visible reasoning rituals and unenforced token-budget anxiety.
const REASONING_SCAFFOLD_RE =
  /(?:\b(?:think\s+out\s+loud|show\s+your\s+(?:full\s+)?reasoning(?:\s+step[- ]by[- ]step)?|(?:always\s+)?explain\s+your\s+reasoning\s+before\s+(?:every|each)\s+(?:action|tool\s+call|step)|before\s+(?:every|each)\s+tool\s+call,?\s+explain|context\s+is\s+about\s+[\d,]+\s+tokens)\b|<(?:thinking|scratchpad)>)/gi

/** Removes fenced code blocks, inline code spans, and GitHub alert markers before prose checks. */
function stripCodeForProse(text: string): string {
  return text
    .replace(/```[\s\S]*?```/g, ' ')
    .replace(/`[^`\n]+`/g, ' ')
    .replace(ALERT_MARKER_RE, ' ')
}

function normalizeBody(text: string): string {
  return text
    .trim()
    .replace(/\r\n/g, '\n')
    .replace(/[ \t]+/g, ' ')
    .replace(/\n{3,}/g, '\n\n')
}

function auditText(
  target: string,
  content: string,
  staleRefs: readonly StaleRefRule[],
  findings: AuditFinding[],
): void {
  const prose = stripCodeForProse(content)

  const boosterCounts = new Map<string, number>()
  for (const match of prose.matchAll(BOOSTER_RE)) {
    const token = match[1] as string
    boosterCounts.set(token, (boosterCounts.get(token) ?? 0) + 1)
  }
  if (boosterCounts.size > 0) {
    const tokens = [...boosterCounts.entries()].sort((a, b) => a[0].localeCompare(b[0]))
    findings.push({
      kind: 'booster',
      severity: 'warn',
      target,
      detail: `uppercase boosters: ${tokens.map(([k, n]) => `${k} (${n})`).join(', ')}`,
      matches: tokens.map(([k]) => k),
    })
  }

  const rituals = new Set<string>()
  for (const match of prose.matchAll(VERIFICATION_RITUAL_RE)) {
    const phrase = match[0].trim().replace(/\s+/g, ' ').toLowerCase()
    if (phrase) rituals.add(phrase)
  }
  if (rituals.size > 0) {
    const matched = [...rituals].sort()
    findings.push({
      kind: 'verification-ritual',
      severity: 'warn',
      target,
      detail: `verification-ritual boilerplate: ${matched.map((p) => `"${p}"`).join(', ')}`,
      matches: matched,
    })
  }

  const scaffolds = new Set<string>()
  for (const match of prose.matchAll(REASONING_SCAFFOLD_RE)) {
    const phrase = match[0].trim().replace(/\s+/g, ' ').toLowerCase()
    if (phrase) scaffolds.add(phrase)
  }
  if (scaffolds.size > 0) {
    const matched = [...scaffolds].sort()
    findings.push({
      kind: 'reasoning-scaffold',
      severity: 'warn',
      target,
      detail: `reasoning-scaffold / budget-anxiety boilerplate: ${matched.map((p) => `"${p}"`).join(', ')}`,
      matches: matched,
    })
  }

  const staleHits: StaleRefRule[] = []
  for (const rule of staleRefs) {
    if (rule.pattern.test(content)) staleHits.push(rule)
  }
  if (staleHits.length > 0) {
    findings.push({
      kind: 'stale-ref',
      severity: 'warn',
      target,
      detail: `stale references: ${staleHits.map((r) => `${r.id} (${r.reason})`).join(', ')}`,
      matches: staleHits.map((r) => r.id),
    })
  }
}

interface AuditPromptRow {
  slug: string
  content: string
}

function allPromptRows(db: Database): AuditPromptRow[] {
  return db
    .prepare('SELECT slug, content FROM prompts ORDER BY slug')
    .all() as unknown as AuditPromptRow[]
}

interface ActiveMemoryRow {
  id: string
  tier: string
  scope: string
  scope_id: string
  content: string
}

function activeMemories(db: Database): ActiveMemoryRow[] {
  return db
    .prepare(
      `SELECT id, tier, scope, scope_id, content FROM memories
       WHERE tier != 'archive' ORDER BY scope, tier, id`,
    )
    .all() as unknown as ActiveMemoryRow[]
}

function neverCutBytesOf(sections: readonly { bytes: number }[]): number {
  return (
    sections.reduce((sum, s) => sum + s.bytes, 0) +
    Math.max(0, sections.length - 1) * SEPARATOR_BYTES
  )
}

export function auditScenarios(
  db: Database,
  settings: DeliveryConfig,
  registered?: (id: string) => boolean,
) {
  const known = db.prepare('SELECT 1 FROM project_permissions WHERE project_id = ?')
  return settings.auditScenarios.filter(
    ({ project }) => known.get(project) || registered?.(project),
  )
}

/** Runs all harness-agnostic prompt, memory, duplicate, and NEVER_CUT budget checks against context.db. */
export function auditContext(db: Database, options: AuditOptions = {}): PromptAuditReport {
  const settings = options.settings ?? DELIVERY
  const staleRefs = options.staleRefs ?? DEFAULT_STALE_REFS
  const findings: AuditFinding[] = []

  const allPrompts = allPromptRows(db)
  const slugFilter = options.slugs?.length ? new Set(options.slugs) : null
  const targetPrompts: AuditPromptRow[] = slugFilter
    ? allPrompts.filter((p) => slugFilter.has(p.slug))
    : allPrompts

  for (const prompt of targetPrompts) {
    auditText(`prompt:${prompt.slug}`, prompt.content, staleRefs, findings)
  }

  const memories = slugFilter ? [] : activeMemories(db)
  for (const memory of memories) {
    auditText(`memory:${memory.id.slice(0, 8)}`, memory.content, staleRefs, findings)
  }

  // Duplicate prompt bodies across all prompts in context.db (filtered to groups intersecting slugFilter).
  const byHash = new Map<string, AuditPromptRow[]>()
  for (const prompt of allPrompts) {
    const normalized = normalizeBody(prompt.content)
    if (!normalized) continue
    const hash = createHash('sha256').update(normalized).digest('hex')
    const group = byHash.get(hash) ?? []
    group.push(prompt)
    byHash.set(hash, group)
  }
  const duplicateGroups = [...byHash.values()]
    .filter((group) => group.length > 1)
    .filter((group) => !slugFilter || group.some((p) => slugFilter.has(p.slug)))
    .map((group) => [...group].sort((a, b) => a.slug.localeCompare(b.slug)))
    .sort((a, b) => (a[0] as AuditPromptRow).slug.localeCompare((b[0] as AuditPromptRow).slug))

  for (const group of duplicateGroups) {
    const slugs = group.map((p) => p.slug)
    const bytes = Buffer.byteLength((group[0] as AuditPromptRow).content)
    findings.push({
      kind: 'duplicate-body',
      severity: 'warn',
      target: `prompt:${slugs[0]}`,
      detail: `duplicate prompt body (${bytes}B) shared by: ${slugs.join(', ')}`,
      matches: slugs,
    })
  }

  // Harness-agnostic budget, silent-cut, and malformed-policy checks across every tool declared in delivery.json.
  const budgets: NeverCutBudgetReport[] = []
  const malformedSeen = new Set<string>()
  const checks = Object.entries(settings.tools)
    .sort(([a], [b]) => a.localeCompare(b))
    .flatMap(([tool, limits]) =>
      'hookBudgetBytes' in limits && typeof limits.hookBudgetBytes === 'number'
        ? [
            { tool, hook: true },
            { tool, hook: false },
          ]
        : [{ tool, hook: false }],
    )

  // Only simulate projects known on this installation. Reuse the same manifest
  // across tools and budgets and let deliver resolve role and audience rules.
  const scopes = [
    { project: '', role: '', coordinator: false },
    ...(options.scenarios ?? auditScenarios(db, settings)),
  ]
  for (const scope of scopes) {
    const toolUsage = options.manifests?.get(scope.project)
    if (toolUsage !== undefined && (typeof toolUsage !== 'string' || !toolUsage.trim()))
      findings.push({
        kind: 'manifest-unavailable',
        severity: 'warn',
        target: `tool-usage:${scope.project || 'global'}`,
        detail: 'Startup manifest missing from budget checks.',
      })
    const request = { ...scope, toolUsage, registered: (id: string) => id === scope.project }

    for (const { tool, hook } of checks) {
      const result = deliver(db, { ...request, tool, hook }, settings)
      const budgetKind = hook ? 'hook' : 'launch'
      const label = hook ? 'hookBudgetBytes' : 'budgetBytes'
      const target = ['budget', tool, budgetKind, scope.project, scope.role]
        .filter(Boolean)
        .join(':')
      for (const gap of result.missing) {
        if (
          (gap.id.startsWith('prompt:') || gap.id.startsWith('memory:')) &&
          !malformedSeen.has(gap.id)
        ) {
          malformedSeen.add(gap.id)
          findings.push({
            kind: 'malformed-policy',
            severity: 'warn',
            target: gap.id,
            detail: gap.reason,
          })
        }
      }
      const neverCut = result.sections
        .filter((s) => NEVER_CUT_KINDS.has(s.kind))
        .map((s) => ({ id: s.id, kind: s.kind, bytes: s.bytes }))
      const bytes = neverCutBytesOf(neverCut)
      const overBytes = Math.max(0, bytes - result.budget)
      const cutBytes = result.cut.reduce((sum, s) => sum + s.bytes, 0)
      const cutSections = result.cut.map((s) => s.id)
      // Always include hook budgets in the report; include launch budgets when they overflow or cut sections.
      if (hook || overBytes > 0 || cutBytes > 0) {
        const guide = result.sections.find(
          (s) => s.kind === 'tool-usage' && s.title === ABRIDGED_TOOL_USAGE,
        )
        budgets.push({
          tool,
          ...(scope.project && { project: scope.project }),
          ...(scope.role && { role: scope.role }),
          budgetKind,
          budgetBytes: result.budget,
          neverCutBytes: bytes,
          overBytes,
          cutBytes,
          cutSections,
          ...(guide && { abridgedToolUsageBytes: guide.bytes }),
          sections: neverCut,
        })
      }
      if (overBytes > 0) {
        const top = [...neverCut]
          .sort((a, b) => b.bytes - a.bytes)
          .slice(0, 4)
          .map((s) => `${s.id} ${s.bytes}B`)
          .join(', ')
        findings.push({
          kind: 'never-cut-overflow',
          severity: 'error',
          target,
          detail: `NEVER_CUT is ${bytes}B > ${label} ${result.budget}B (+${overBytes}B; ${top})`,
          matches: neverCut.map((s) => s.id),
        })
      }
      if (cutSections.length > 0) {
        findings.push({
          kind: 'budget-cut',
          severity: 'warn',
          target,
          detail: `${cutSections.length} section(s) (${cutBytes}B) cut under ${label} ${result.budget}B: ${cutSections.join(', ')}`,
          matches: cutSections,
        })
      }
    }
  }

  return {
    promptsChecked: targetPrompts.length,
    memoriesChecked: memories.length,
    findings,
    budgets,
  }
}

/** Formats an audit report as concise plain text for `aico prompt measure --audit`. */
export function formatAuditReport(report: PromptAuditReport): string {
  const lines: string[] = []
  const budgetNote = report.budgets
    .map((b) => {
      const target = [b.tool, b.budgetKind, b.project, b.role].filter(Boolean).join('/')
      const overflow = b.overBytes > 0 ? ` (+${b.overBytes}B OVER)` : ''
      const guide = b.abridgedToolUsageBytes
        ? ` (abridged tool guide ${b.abridgedToolUsageBytes}B)`
        : ''
      return `${target} ${b.neverCutBytes}B/${b.budgetBytes}B${overflow}${guide}`
    })
    .join(', ')
  const header =
    report.findings.length === 0
      ? `Audit: ok (0 findings; ${report.promptsChecked} prompts, ${report.memoriesChecked} memories${budgetNote ? `; NEVER_CUT: ${budgetNote}` : ''})`
      : `Audit: ${report.findings.length} finding(s) (${report.promptsChecked} prompts, ${report.memoriesChecked} memories${budgetNote ? `; NEVER_CUT: ${budgetNote}` : ''})`
  lines.push(header)
  for (const finding of report.findings) {
    lines.push(`  [${finding.kind}] ${finding.target}: ${finding.detail}`)
  }
  return `${lines.join('\n')}\n`
}
