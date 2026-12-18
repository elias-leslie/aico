import { execFileSync } from 'node:child_process'
import { fileURLToPath } from 'node:url'
import { it } from 'vitest'

it('checks project capture policy, receipts, command isolation and non-destructive retention', () => {
  const script = fileURLToPath(new URL('../scripts/test_project_protection.py', import.meta.url))
  execFileSync('python3', ['-B', script], { stdio: 'pipe' })
})
