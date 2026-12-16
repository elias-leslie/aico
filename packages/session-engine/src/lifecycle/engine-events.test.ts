import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { EventBus } from '../events'
import { Store } from '../store'
import {
  bindCatalog,
  getWidget,
  insertWidget,
  recordLauncher,
  removeWidget,
  setCoordinator,
  setWidgetName,
} from './catalog'
import {
  clearRetiredSessionCaches,
  contextStatus,
  flushSessionEvents,
  probeRunningContexts,
  publishSession,
  verifySessionStatus,
} from './engine-events'
import * as enginePane from './engine-pane'
import * as engineRuntime from './engine-runtime'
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

  it('evicts publishedTitles in clearRetiredSessionCaches so retired coordinator titles are not retained', async () => {
    const events = new EventBus()
    vi.spyOn(engineRuntime, 'getConfig').mockReturnValue({ events } as never)
    const published: { event: string; id: string }[] = []
    const unsub = events.subscribe((env) => {
      const id = (env.data as { id?: string }).id
      if (id) published.push({ event: env.type, id })
    })
    try {
      const lead = 'e0000001'
      const lane = 'e0000002'
      insertWidget(lead, 'codex', 1)
      setCoordinator(lead, true)
      setWidgetName(lead, 'Lead One')
      insertWidget(lane, 'codex', 2)
      recordLauncher(lane, lead)

      publishSession(lead, { force: true })
      await flushSessionEvents()
      published.length = 0

      // Retire and clear caches; re-inserting the same id with a different title must treat it
      // as having no previous cached title (so it does not spuriously retitle lanes on first publish).
      removeWidget(lead)
      clearRetiredSessionCaches(lead)
      publishSession(lead)
      await flushSessionEvents()
      published.length = 0

      insertWidget(lead, 'codex', 3)
      setCoordinator(lead, true)
      setWidgetName(lead, 'Lead Two')
      publishSession(lead, { force: true })
      await flushSessionEvents()
      expect(published.filter((p) => p.id === lane)).toEqual([])
    } finally {
      unsub()
    }
  })
})
