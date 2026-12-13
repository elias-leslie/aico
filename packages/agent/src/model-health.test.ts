import { expect, it } from 'vitest'
import { observeModel, readModelHealth, recordModelHealth, refreshModelAuth } from './model-health'
import { openAgentDb } from './transcript'

it('separates connections, coalesces incidents and clears only the recovered route', () => {
  const db = openAgentDb(':memory:')
  try {
    const model = 'pi/codex/example'
    const broken = observeModel(
      model,
      { kind: 'error', model, detail: 'pi auth check failed for private input' },
      'sample',
    )!
    const success = observeModel('codex/example', {
      kind: 'done',
      model: 'codex/example',
      text: 'private output',
    })!
    recordModelHealth(db, [broken, success])
    const rows = readModelHealth(db)
    expect(rows).toEqual(
      expect.arrayContaining([{ ...broken, issue: 'auth', fallback: success.model }, success]),
    )
    expect(JSON.stringify(rows)).not.toContain('private')
    recordModelHealth(db, [{ ...broken, at: broken.at + 1 }, success])
    expect(readModelHealth(db)).toEqual(rows)
    recordModelHealth(db, [{ ...broken, issue: null, at: broken.at + 2 }])
    recordModelHealth(db, [broken])
    expect(readModelHealth(db).every((row) => !row.issue && !row.fallback)).toBe(true)
  } finally {
    db.close()
  }
})

it('reports missing models, exhausted quotas and swaps but ignores policy denials and cancellation', () => {
  const model = 'codex/example'
  const issue = (detail: string) => observeModel(model, { kind: 'error', model, detail })?.issue
  expect(issue('model example has been retired')).toBe('missing')
  expect(issue('HTTP 429')).toBe('quota')
  expect(issue('aborted')).toBeUndefined()
  expect(
    observeModel(model, { kind: 'model_swap', requested: model, served: 'other' })?.issue,
  ).toBe('routing')
  expect(
    observeModel(model, { kind: 'refused', reason: 'provider_not_allowed', detail: '' }),
  ).toBeUndefined()
})

it('renews failing Pi connections once per provider without touching native sign-ins or newer faults', async () => {
  const db = openAgentDb(':memory:')
  try {
    const models = [
      'pi/codex/one',
      'pi/codex/two',
      'codex/native',
      'google-ai-ultra/example',
      'unrecognized/route',
    ]
    recordModelHealth(
      db,
      models.map((model) => ({ model, issue: 'auth', at: 1 })),
    )
    const calls: string[] = []
    await refreshModelAuth(db, async (provider) => {
      calls.push(provider)
      if (provider !== 'openai') throw new Error('sign in required')
      recordModelHealth(db, [{ model: models[0], issue: 'quota', at: 2 }])
    })
    expect(calls.sort()).toEqual(['google-ai-ultra', 'openai'])
    expect(Object.fromEntries(readModelHealth(db).map((row) => [row.model, row.issue]))).toEqual({
      'pi/codex/one': 'quota',
      'pi/codex/two': null,
      'codex/native': 'auth',
      'google-ai-ultra/example': 'auth',
      'unrecognized/route': 'auth',
    })
  } finally {
    db.close()
  }
})
