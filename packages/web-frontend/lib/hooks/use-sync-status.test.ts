// @vitest-environment node
import { describe, expect, it } from 'vitest'
import { type PeerSync, syncLine } from './use-sync-status'

const peer = (over: Partial<PeerSync> = {}): PeerSync => ({
  name: 'gem',
  state: 'ok',
  lastSyncAt: 1_000,
  skewMs: 40,
  reason: null,
  ...over,
})
describe('syncLine', () => {
  it('says when the last sync was, quietly', () => {
    expect(syncLine(peer(), 121_000)).toEqual({
      text: 'Notes synced 2 min ago',
      warn: false,
    })
  })

  it('warns on a clock gap past five seconds, either way', () => {
    expect(syncLine(peer({ skewMs: -9_000 }), 1_000)).toEqual({
      text: 'Notes synced just now · clock 9 s behind',
      warn: true,
    })
  })

  it('warns when the other Aico is a different build', () => {
    expect(syncLine(peer({ buildMismatch: true }), 1_000)).toEqual({
      text: 'Notes synced just now · different Aico version',
      warn: true,
    })
  })

  it('names why sync is paused, and says a down link is only waiting', () => {
    expect(
      syncLine(peer({ state: 'paused', reason: 'Update the other one.' }), 0),
    ).toEqual({ text: 'Notes sync paused: Update the other one.', warn: true })
    expect(syncLine(peer({ state: 'down', lastSyncAt: null }), 0).text).toBe(
      'Notes sync waiting for the link (not synced yet)',
    )
  })

  it('preserves syncLine cleanly when optional release metadata is attached or absent', () => {
    expect(
      syncLine(
        peer({
          release: {
            commit: 'abcd1234ef567890abcd1234ef567890abcd1234',
            sequence: 3,
            teamVersion: 2,
            mode: 'manual',
            state: 'Current',
          },
          releaseObservedAt: 120_000,
        }),
        121_000,
      ),
    ).toEqual({
      text: 'Notes synced 2 min ago',
      warn: false,
    })
  })
})
