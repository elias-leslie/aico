import { execFileSync } from 'node:child_process'
import { fileURLToPath } from 'node:url'
import { it } from 'vitest'

it('backs up and restores only consistent project files in private scratch', () => {
  const script = fileURLToPath(new URL('../scripts/test_project_archive.py', import.meta.url))
  execFileSync('python3', ['-B', script], { stdio: 'pipe' })
})
