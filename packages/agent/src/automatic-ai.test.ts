import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, beforeEach, expect, it } from 'vitest'
import {
  AutomaticBillingPaused,
  automaticAi,
  automaticBillingAvailable,
  beginModelActivity,
  InvalidAutomaticAi,
  inAutomaticBilling,
  modelActivity,
  saveAutomaticAi,
  withAutomaticBilling,
} from './automatic-ai'
import { agentDbPath, openAgentDb } from './transcript'

let dir: string
const meta = { project: 'p', model: 'light', provider: 'example', transport: 'cli' }
beforeEach(() => {
  dir = mkdtempSync(join(tmpdir(), 'aico-model-activity-'))
})
afterEach(() => rmSync(dir, { recursive: true, force: true }))

it('keeps the toggles independent across reopens and refuses partial invalid writes', async () => {
  expect(automaticAi(dir).billing).toBe(true)
  saveAutomaticAi(dir, { billing: false, repairs: false })
  saveAutomaticAi(dir, { providerChecks: false })
  expect(automaticAi(dir)).toEqual({
    billing: false,
    billingDailyLimit: 0,
    repairs: false,
    diagnosis: true,
    providerChecks: false,
  })
  for (const bad of [
    null,
    [],
    {},
    { billing: 1 },
    { repairs: true, unknown: true },
    { billingDailyLimit: 0.5 },
    { billingDailyLimit: -1 },
  ]) {
    expect(() => saveAutomaticAi(dir, bad)).toThrow(InvalidAutomaticAi)
  }
  expect(automaticAi(dir).repairs).toBe(false)
  await expect(withAutomaticBilling('a', async () => 1, dir)).rejects.toThrow(
    AutomaticBillingPaused,
  )
  beginModelActivity(dir, { ...meta, source: 'billing' })('done')
  expect(modelActivity(dir, 0).billingUsed).toBe(0)
})

it('checks the limit at each dispatch even across concurrent work and fallbacks', async () => {
  saveAutomaticAi(dir, { billingDailyLimit: 2 })
  const call = (project: string) =>
    withAutomaticBilling(
      project,
      async () => {
        await Promise.resolve()
        const end = beginModelActivity(dir, meta)
        end('done', { input: 4, output: 1 })
        end('error')
      },
      dir,
    )
  const result = await Promise.allSettled(['one', 'two', 'three'].map(call))
  expect(result.map((r) => r.status)).toEqual(['fulfilled', 'fulfilled', 'rejected'])
  expect(inAutomaticBilling()).toBe(false)
  expect(automaticBillingAvailable(dir)).toBe(false)
  saveAutomaticAi(dir, { billingDailyLimit: 3 })
  await withAutomaticBilling(
    'one',
    async () => {
      beginModelActivity(dir, meta)('silent')
      expect(() => beginModelActivity(dir, meta)).toThrow(AutomaticBillingPaused)
    },
    dir,
  )
  const report = modelActivity(dir, 0)
  expect(report.billingUsed).toBe(3)
  expect(report.rows).toContainEqual(
    expect.objectContaining({
      project: 'one',
      source: 'automatic-billing',
      attempts: 2,
      measured: 1,
      tokens: 5,
      completed: 1,
      unfinished: 0,
    }),
  )
  const db = openAgentDb(agentDbPath(dir))
  db.prepare('UPDATE model_activity SET started=?').run(report.dayStart - 1)
  db.close()
  expect(automaticBillingAvailable(dir)).toBe(true)
  expect(modelActivity(dir, report.dayStart).rows).toEqual([])
})

it('stops a queued batch switched off after admission without changing interactive accounting', async () => {
  await withAutomaticBilling(
    'p',
    async () => {
      saveAutomaticAi(dir, { billing: false })
      expect(() => beginModelActivity(dir, meta)).toThrow(AutomaticBillingPaused)
    },
    dir,
  )
  const end = beginModelActivity(dir, {
    ...meta,
    project: '/private/folder',
    model: 'private words',
  })
  expect(modelActivity(dir, 0).rows[0]).toMatchObject({
    source: 'other',
    project: '',
    model: '',
    unfinished: 1,
    tokens: null,
  })
  end('done', { input: 0, output: 0 })
  expect(modelActivity(dir, 0).rows[0]).toMatchObject({ completed: 1, measured: 0, tokens: null })
})
