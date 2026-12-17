// @vitest-environment node
import { describe, expect, it } from 'vitest'
import {
  type AicoReleaseStatus,
  combineUpdateIndicators,
  compactPeerDriftChip,
  formatAvailableVersion,
  formatInstalledVersion,
  type LinkedPeerRelease,
  normalizeAicoReleaseStatus,
  PIN_REASON_MAX_LENGTH,
  peerDriftBadge,
  peerKindLabel,
  peerVersionText,
  releaseStateBadge,
  sanitizePinReason,
  shortCommit,
} from './aico-release'

function makeRelease(
  overrides: Partial<AicoReleaseStatus> = {},
): AicoReleaseStatus {
  return normalizeAicoReleaseStatus({
    platform: 'linux-x64',
    enabled: true,
    installKind: 'collab-guest',
    mode: 'manual',
    state: 'Current',
    installed: '3-abcd1234ef56',
    installedCommit: 'abcd1234ef567890abcd1234ef567890abcd1234',
    installedSequence: 3,
    available: null,
    availableCommit: null,
    pinReason: null,
    pinnedVersion: null,
    canRollback: true,
    busySessions: 0,
    detail: '',
    checkedAt: '2026-12-16T12:00:00Z',
    team: null,
    activeOp: null,
    ...overrides,
  })
}

function makePeer(
  overrides: Partial<LinkedPeerRelease> = {},
): LinkedPeerRelease {
  return {
    name: 'aico',
    hostname: 'aico',
    kind: 'standby',
    online: true,
    hostState: 'connected',
    managedByOwner: true,
    canRemoteUpdate: true,
    drift: 'behind',
    installedCommit: '1111222233334444555566667777888899990000',
    installedSequence: 2,
    teamVersion: 1,
    mode: 'auto',
    pinReason: null,
    available: '3-abcd1234ef56',
    observedAt: '2026-12-16T12:00:00Z',
    detail: '',
    activeOp: null,
    ...overrides,
  }
}

describe('aico-release pure helpers', () => {
  it('keeps Updates reachable while a signed install is scheduled', () => {
    const release = makeRelease({
      state: 'Deferred',
      queuedInstall: { id: '4-aaaaaaaaaaaa', digest: 'a'.repeat(64) },
    })
    expect(combineUpdateIndicators({ kind: 'hidden' }, release)).toMatchObject({
      kind: 'available',
      label: 'Aico install scheduled',
    })
  })

  it('sanitizes pin reasons to one line, strips control chars, and caps at 160 chars', () => {
    expect(sanitizePinReason('  Staying\non\tv3\x00 during   demo  ')).toBe(
      'Staying on v3 during demo',
    )
    expect(sanitizePinReason('x'.repeat(200)).length).toBe(
      PIN_REASON_MAX_LENGTH,
    )
    expect(shortCommit('abcd1234ef567890')).toBe('abcd1234')
    expect(shortCommit('  ')).toBeNull()
  })

  it('normalizes legacy partial release payloads without crashing', () => {
    const legacy = normalizeAicoReleaseStatus({
      platform: 'linux-x64',
      enabled: true,
      state: 'Ready to update',
      installed: '0.2.10',
      available: '0.2.11',
      detail: 'Ready.',
      checkedAt: '2026-12-01T18:00:00Z',
    })
    expect(legacy.installKind).toBe('collab-guest')
    expect(legacy.mode).toBe('manual')
    expect(legacy.busySessions).toBe(0)
    expect(legacy.activeOp).toBeNull()
    expect(formatInstalledVersion(legacy)).toBe('0.2.10')
    expect(formatAvailableVersion(legacy)).toBe('0.2.11')
  })

  it('formats source SHA with signed sequence and maps all release state badges', () => {
    const r = makeRelease({
      state: 'Ready to update',
      available: '4-998877665544',
    })
    expect(formatInstalledVersion(r)).toBe('abcd1234 · release #3')
    expect(formatAvailableVersion(r)).toBe('4-998877665544')
    expect(releaseStateBadge(r)).toEqual({
      label: 'Ready to update',
      tone: 'running',
      dataState: 'Ready to update',
    })
    expect(
      releaseStateBadge(makeRelease({ state: 'Deferred', busySessions: 2 })),
    ).toEqual({
      label: 'Deferred (busy)',
      tone: 'warn',
      dataState: 'Deferred',
    })
    expect(
      releaseStateBadge(
        makeRelease({
          activeOp: {
            id: 'op-1',
            action: 'update',
            startedAt: '2026-12-16T12:00:00Z',
            status: 'running',
          },
        }),
      ),
    ).toEqual({
      label: 'Updating',
      tone: 'running',
      dataState: 'Updating',
    })
    expect(releaseStateBadge(makeRelease({ state: 'Fault' }))).toEqual({
      label: 'Fault',
      tone: 'failed',
      dataState: 'Fault',
    })
  })

  it('builds calm drift badges, omits off machines from compact chips, and gates pinReason to owner-managed peers', () => {
    expect(peerKindLabel('collaborator-vm')).toBe('Collaborator VM')
    expect(peerKindLabel('hosted-guest')).toBe('Hosted guest')

    const offPeer = makePeer({
      online: false,
      hostState: 'powered_off',
      drift: 'offline',
      installedCommit: null,
      installedSequence: null,
    })
    expect(peerDriftBadge(offPeer)).toMatchObject({
      label: 'Off',
      tone: 'off',
      drift: 'offline',
    })
    expect(peerVersionText(offPeer)).toBe('Powered off')
    expect(compactPeerDriftChip(offPeer)).toBeNull()

    const legacyPeer = makePeer({
      name: 'collab-nate-mbp',
      kind: 'collaborator-vm',
      managedByOwner: false,
      canRemoteUpdate: false,
      drift: 'unknown',
      installedCommit: null,
      installedSequence: null,
    })
    expect(peerVersionText(legacyPeer)).toBe('Version unknown')
    expect(compactPeerDriftChip(legacyPeer)).toMatchObject({
      label: 'Unknown',
      compactLabel: 'Aico unknown',
      tone: 'unknown',
      drift: 'unknown',
    })

    // Privacy check: pinReason is never exposed for non-owner-managed peers.
    const collabPinned = makePeer({
      managedByOwner: false,
      drift: 'pinned',
      pinReason: 'Private local note',
    })
    expect(peerDriftBadge(collabPinned).title).not.toContain('Private local')

    const ownerPinned = makePeer({
      managedByOwner: true,
      drift: 'pinned',
      pinReason: 'Holding for demo',
    })
    expect(peerDriftBadge(ownerPinned).title).toContain('Holding for demo')

    // Fallback to /sync/status release snapshot when peer list is absent.
    expect(
      compactPeerDriftChip(undefined, {
        state: 'ok',
        release: {
          commit: 'abcdef1234567890',
          sequence: 3,
          teamVersion: 1,
          mode: 'pinned',
          state: 'Pinned',
        },
      }),
    ).toMatchObject({
      compactLabel: 'Aico pinned',
      drift: 'pinned',
      tone: 'off',
    })
    expect(
      compactPeerDriftChip(undefined, {
        state: 'down',
        release: {
          commit: 'abcdef1234567890',
          sequence: 3,
          teamVersion: 1,
          mode: 'manual',
          state: 'Ready to update',
        },
      }),
    ).toBeNull()
  })

  it('combines provider CLI and Aico release states for the sidebar indicator', () => {
    const hidden = { kind: 'hidden' as const }
    expect(
      combineUpdateIndicators(hidden, makeRelease({ state: 'Current' })),
    ).toEqual(hidden)
    expect(
      combineUpdateIndicators(hidden, makeRelease({ state: 'Pinned' })),
    ).toEqual(hidden)
    expect(
      combineUpdateIndicators(
        hidden,
        makeRelease({ mode: 'disabled', state: 'Disabled' }),
      ),
    ).toEqual(hidden)

    expect(
      combineUpdateIndicators(
        hidden,
        makeRelease({ state: 'Ready to update' }),
      ),
    ).toEqual({
      kind: 'available',
      behindCount: 1,
      label: 'Aico update ready',
    })

    expect(
      combineUpdateIndicators(
        {
          kind: 'available',
          behindCount: 2,
          label: 'Updates ready · Claude Code and Codex',
        },
        makeRelease({ state: 'Ready to update' }),
      ),
    ).toEqual({
      kind: 'available',
      behindCount: 3,
      label: 'Updates ready · Aico and Claude Code and Codex',
    })

    expect(
      combineUpdateIndicators(hidden, makeRelease({ state: 'Fault' })),
    ).toMatchObject({
      kind: 'attention',
      outcome: 'failed',
    })

    expect(
      combineUpdateIndicators(
        hidden,
        makeRelease({
          activeOp: {
            id: 'op-2',
            action: 'update',
            startedAt: '2026-12-16T12:00:00Z',
            status: 'running',
          },
        }),
      ),
    ).toMatchObject({
      kind: 'running',
      label: 'Updating Aico…',
    })

    expect(
      combineUpdateIndicators(
        { kind: 'success', label: 'Tools updated' },
        makeRelease({ state: 'Current' }),
      ),
    ).toEqual({ kind: 'success', label: 'Tools updated' })
  })
})
