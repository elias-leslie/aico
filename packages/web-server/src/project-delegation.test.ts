import { spawnSync } from 'node:child_process'
import { join } from 'node:path'
import { describe, expect, it } from 'vitest'
import {
  allowsProjectDecision,
  type ProjectDecisionRequest,
  type ProjectDelegationScope,
  validProjectDelegation,
} from './project-delegation'

const STARTS_AT = '2026-12-24T01:00:00.000Z'
const EXPIRES_AT = '2026-12-24T03:00:00.000Z'
const TARGET_DIGEST = 'a'.repeat(64)

function scope(overrides: Partial<ProjectDelegationScope> = {}): ProjectDelegationScope {
  return {
    project: 'seeyousunday',
    action: 'first-launch',
    targetDigest: TARGET_DIGEST,
    startsAt: STARTS_AT,
    expiresAt: EXPIRES_AT,
    approvers: {
      elias: 'elias@example.test',
      hunt: 'hunt@example.org',
      nate: 'nate@example.net',
    },
    ...overrides,
  }
}

function request(overrides: Partial<ProjectDecisionRequest> = {}): ProjectDecisionRequest {
  return {
    project: 'seeyousunday',
    action: 'first-launch',
    targetDigest: TARGET_DIGEST,
    member: 'nate',
    email: 'nate@example.net',
    at: '2026-12-24T01:30:00.000Z',
    ...overrides,
  }
}

describe('validProjectDelegation', () => {
  it('accepts a valid pinned project scope with canonical UTC window and unique emails', () => {
    expect(validProjectDelegation(scope())).toBe(true)
  })

  it('rejects missing or invalid project, action, digest, window, or approvers', () => {
    expect(validProjectDelegation(scope({ project: '' }))).toBe(false)
    expect(validProjectDelegation(scope({ project: ' seeyousunday ' }))).toBe(false)
    expect(validProjectDelegation(scope({ action: '' }))).toBe(false)
    expect(validProjectDelegation(scope({ targetDigest: 'not-a-sha256' }))).toBe(false)
    expect(validProjectDelegation(scope({ targetDigest: 'A'.repeat(64) }))).toBe(false)
    expect(validProjectDelegation(scope({ startsAt: EXPIRES_AT }))).toBe(false)
    expect(validProjectDelegation(scope({ expiresAt: '2026-12-24T00:59:59.000Z' }))).toBe(false)
    expect(validProjectDelegation(scope({ expiresAt: '2026-12-24T03:00:00Z' }))).toBe(false)
    expect(validProjectDelegation(scope({ approvers: {} }))).toBe(false)
    expect(
      validProjectDelegation(
        scope({ approvers: { nate: 'dup@example.test', hunt: 'dup@example.test' } }),
      ),
    ).toBe(false)
    expect(validProjectDelegation(scope({ approvers: { nate: 'Nate@Example.net' } }))).toBe(false)
    expect(validProjectDelegation(scope({ approvers: { nate: 42 } }))).toBe(false)
  })
})

describe('allowsProjectDecision', () => {
  it('allows named approvers within [startsAt, expiresAt) for the exact pinned target', () => {
    const active = scope()
    expect(allowsProjectDecision(active, request({ at: STARTS_AT }))).toBe(true)
    expect(
      allowsProjectDecision(
        active,
        request({ member: 'hunt', email: 'hunt@example.org', at: '2026-12-24T02:59:59.999Z' }),
      ),
    ).toBe(true)
  })

  it('rejects mismatched project, action, target digest, member, or email', () => {
    const active = scope()
    expect(allowsProjectDecision(active, request({ project: 'other' }))).toBe(false)
    expect(allowsProjectDecision(active, request({ action: 'rollback' }))).toBe(false)
    expect(allowsProjectDecision(active, request({ targetDigest: 'b'.repeat(64) }))).toBe(false)
    expect(
      allowsProjectDecision(active, request({ member: 'alex', email: 'alex@example.test' })),
    ).toBe(false)
    expect(allowsProjectDecision(active, request({ email: 'hunt@example.org' }))).toBe(false)
    expect(allowsProjectDecision(active, request({ email: 'Nate@Example.net' }))).toBe(false)
    expect(allowsProjectDecision(active, request({ member: 'toString' }))).toBe(false)
  })

  it('enforces start and expiry boundaries and non-canonical timestamps', () => {
    const active = scope()
    expect(allowsProjectDecision(active, request({ at: '2026-12-24T00:59:59.999Z' }))).toBe(false)
    expect(allowsProjectDecision(active, request({ at: EXPIRES_AT }))).toBe(false)
    expect(allowsProjectDecision(active, request({ at: '2026-12-24T01:30:00Z' }))).toBe(false)
    expect(allowsProjectDecision(active, request({ at: 'invalid' }))).toBe(false)
  })

  it('immediately reflects owner edits when re-checked against a freshly read record', () => {
    const req = request()
    expect(allowsProjectDecision(scope(), req)).toBe(true)
    expect(
      allowsProjectDecision(
        scope({ approvers: { elias: 'elias@example.test', hunt: 'hunt@example.org' } }),
        req,
      ),
    ).toBe(false)
    expect(allowsProjectDecision(scope({ targetDigest: 'c'.repeat(64) }), req)).toBe(false)
    expect(allowsProjectDecision(scope({ expiresAt: '2026-12-24T01:15:00.000Z' }), req)).toBe(false)
  })

  it('runs directly under Node TypeScript support with no imports or bundler', () => {
    const modulePath = join(import.meta.dirname, 'project-delegation.ts')
    const script = `
      import { allowsProjectDecision } from ${JSON.stringify(modulePath)};
      const ok = allowsProjectDecision(
        {
          project: 'seeyousunday',
          action: 'first-launch',
          targetDigest: 'a'.repeat(64),
          startsAt: '2026-12-24T01:00:00.000Z',
          expiresAt: '2026-12-24T03:00:00.000Z',
          approvers: { nate: 'nate@example.net' },
        },
        {
          project: 'seeyousunday',
          action: 'first-launch',
          targetDigest: 'a'.repeat(64),
          member: 'nate',
          email: 'nate@example.net',
          at: '2026-12-24T01:30:00.000Z',
        },
      );
      process.stdout.write(JSON.stringify({ ok }));
    `
    const run = spawnSync(process.execPath, ['--input-type=module', '-e', script], {
      encoding: 'utf8',
    })
    expect(run.status).toBe(0)
    expect(JSON.parse(run.stdout)).toEqual({ ok: true })
  })
})
