import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { Store } from '../store'
import { bindCatalog, getWidget, insertWidget } from './catalog'
import { contextStatus, probeRunningContexts, verifySessionStatus } from './engine-events'
import * as enginePane from './engine-pane'
import * as tuiContext from './tui/context'
import { bindToolSource } from './tui/registry'

describe('probeRunningContexts host-probe deduplication', () => {
  let store: Store

  beforeEach(() => {
    store = new Store(':memory:')
    bindCatalog(store.db)
    bindToolSource(store)
  })

  afterEach(() => {
    vi.restoreAllMocks()
    bindToolSource(null)
    store.close()
  })

  it('probes identical host-level hook status once across multiple running sessions of the same tool', async () => {
    const ids = ['d0000001', 'd0000002', 'd0000003', 'd0000004']
    vi.spyOn(enginePane, 'rootManagedGateState').mockResolvedValue('active-workload')
    for (const id of ids) {
      insertWidget(id, 'codex', Date.now())
      store.db
        .prepare(
          "UPDATE sessions SET lifecycle_version = 1, launch_state = 'dispatched' WHERE id = ?",
        )
        .run(id)
      const row = getWidget(id)
      if (!row) throw new Error(`missing widget ${id}`)
      expect(await verifySessionStatus(row)).toBe('running')
    }

    const ensureSpy = vi.spyOn(tuiContext, 'ensureContext').mockResolvedValue({
      state: 'available',
      detail: 'Codex hooks verified',
    })

    await probeRunningContexts()

    expect(ensureSpy).toHaveBeenCalledTimes(1)
    for (const id of ids) {
      expect(contextStatus(id)).toMatchObject({
        slug: 'codex',
        state: 'available',
        detail: 'Codex hooks verified',
      })
    }
  })
})
