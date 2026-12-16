import { execFileSync } from 'node:child_process'
import { chmodSync, mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, beforeEach, expect, it, vi } from 'vitest'
import {
  collaborationCli,
  deliveryPolicy,
  productionIntent,
  recordRequest,
  selectedCheckout,
} from './collaboration'

let home: string
it('keeps personal previews separate from exact production nominations', () => {
  const sha = 'a'.repeat(40)
  const version = 'ec35e77a-d1df-48ad-bf3d-19803d20d0cc'
  expect(productionIntent(['production', '--revision', sha])).toEqual({
    action: 'production',
    value: sha,
  })
  expect(productionIntent(['rollback', '--target', 'production', '--version', version])).toEqual({
    action: 'rollback',
    value: version,
  })
  expect(productionIntent(['rollback', '--target', 'review', '--version', version])).toBeNull()
  expect(() => productionIntent(['production', '--revision', 'HEAD'])).toThrow()
  expect(() => productionIntent(['production', '--revision', sha, '--revision', sha])).toThrow()
})
beforeEach(() => {
  home = mkdtempSync(join(tmpdir(), 'collab-command-'))
})
afterEach(() => {
  vi.restoreAllMocks()
  rmSync(home, { recursive: true, force: true })
})

it('pins the project and operation and only passes record fields to local Aico', async () => {
  vi.spyOn(console, 'log').mockImplementation(() => {})
  const request = vi.fn(async () => Response.json({ enabled: true, records: [], state: 'saved' }))
  const env = { AICO_WEB_PORT: '4040', AICO_WEB_URL: 'https://elsewhere.invalid' }
  const record = { kind: 'decision', data: { title: 'Trial', body: 'Test the form.' } }
  await recordRequest('site', 'save', env, () => JSON.stringify(record), request)
  expect(request).toHaveBeenCalledWith('http://127.0.0.1:4040/api/projects/site/records', {
    body: JSON.stringify({ action: 'save', ...record }),
    headers: { 'content-type': 'application/json' },
    method: 'POST',
    redirect: 'error',
  })
  await expect(
    recordRequest('site', 'save', env, () => '{"action":"remove"}', request),
  ).rejects.toThrow()
  await expect(recordRequest('../else', 'list', env, undefined, request)).rejects.toThrow()
  expect(request).toHaveBeenCalledTimes(1)
})

it('shows help before requiring a project and never accepts an identity in place of policy', async () => {
  const out = vi.spyOn(console, 'log').mockImplementation(() => {})
  expect(await collaborationCli('delivery', ['--help'], {})).toBe(0)
  expect(out.mock.calls[0][0]).toContain('production --revision')
  const dir = join(home, '.config/aico')
  mkdirSync(dir, { recursive: true })
  const file = join(dir, 'delivery.json')
  const entry = { actor: 'editor', executor: { workflow: 'delivery.yml' } }
  writeFileSync(file, JSON.stringify({ projects: { site: entry } }), { mode: 0o600 })
  expect(deliveryPolicy('site', home)).toEqual(entry)
  expect(() => deliveryPolicy('another', home)).toThrow()
  chmodSync(file, 0o666)
  expect(() => deliveryPolicy('site', home)).toThrow()
})

it('selects a linked preview checkout and refuses another project', () => {
  const git = (...args: string[]) =>
    execFileSync('git', args, {
      cwd: home,
      stdio: 'pipe',
      env: { PATH: process.env.PATH, HOME: home },
    })
  git('init', 'site')
  git(
    '-C',
    'site',
    '-c',
    'user.name=Test',
    '-c',
    'user.email=t@example.org',
    'commit',
    '--allow-empty',
    '-m',
    'test',
  )
  git('-C', 'site', 'worktree', 'add', '../preview')
  git('init', 'another')
  const root = join(home, 'site')
  const preview = join(home, 'preview')
  expect(selectedCheckout(root, preview)).toBe(preview)
  expect(() => selectedCheckout(root, join(home, 'another'))).toThrow()
})
