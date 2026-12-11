// node scripts/live/coordinator-context.mjs
// Check the installed CLI and current context.db without starting agents or recording
// synthetic hook deliveries. The global prompt audit doesn't include project/role rules.
import { execFileSync } from 'node:child_process'
import delivery from '../../packages/context/data/delivery.json' with { type: 'json' }

const env = { ...process.env }
delete env.ST_WORK_ROLE
const routes = ['create', 'wait session', 'root report', 'root send', 'root end']
const launchFlags = ['--tool', '--work-role', '--project', '--project-root']
for (const [tool, limits] of Object.entries(delivery.tools)) {
  for (const role of ['', 'default', 'implementation', 'coordinator', '--coordinator']) {
    const args = role === '--coordinator' ? [role] : role ? ['--role', role] : []
    const result = JSON.parse(
      execFileSync(
        'aico',
        ['context', 'deliver', '--project', 'aico', '--tool', tool, '--format', 'json', ...args],
        { env },
      ),
    )
    // Guardrails and mandates lead the delivery and survive even a fallback hook cut.
    const kept = result.sections.filter((s) => s.kind === 'guardrail' || s.kind === 'mandate')
    const bytes = kept.reduce((sum, s, i) => sum + s.bytes + (i ? 2 : 0), 0)
    const rules = Buffer.from(result.text).subarray(0, bytes).toString()
    const missing = routes.filter((cmd) => !rules.includes(`st aico ${cmd} `))
    const launch = rules.split('\n').find((line) => line.includes('st aico create '))
    missing.push(...launchFlags.filter((flag) => !launch?.includes(`${flag} `)))
    const budget = limits.hookBudgetBytes ?? result.budget
    const ok = !result.over && result.project === 'aico' && bytes <= budget && !missing.length
    console.log(
      tool,
      role || '(unset)',
      result.bytes,
      `NEVER_CUT ${bytes}/${budget}`,
      ok ? 'ok' : `FAIL missing [${missing}]`,
    )
    if (!ok) process.exitCode = 1
  }
}
