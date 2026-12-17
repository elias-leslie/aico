import { mkdtempSync, rmSync, statSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { openPrivateDb } from '@aico/store'
import { describe, expect, it } from 'vitest'
import { BillingConflictError, deterministicAutoEntryId, SCHEMA_VERSION, WebStore } from './db'
import { applyPage, changesSince } from './sync/engine'
import { WEB_SYNC_TABLES } from './sync/registry'

describe('WebStore', () => {
  it('keeps the file owner-only', () => {
    const dir = mkdtempSync(join(tmpdir(), 'aico-web-db-'))
    const path = join(dir, 'state', 'web.db')
    new WebStore(path).close()
    expect(statSync(path).mode & 0o777).toBe(0o600)
    expect(statSync(join(dir, 'state')).mode & 0o777).toBe(0o700)
  })

  it('keeps the owner notice choices per switch, and two doors flipping different switches both stick', () => {
    const here = new WebStore(':memory:')
    const there = new WebStore(':memory:')
    expect(here.noticeChoice('tests', 'phone')).toBeNull()
    here.setNoticeChoice('source:new-sender', 'phone', false)
    here.setNoticeChoice('tests', 'phone', false)
    there.setNoticeChoice('tests', 'desktop', true)
    expect(here.noticeChoice('tests', 'phone')).toBe(false)
    expect(here.noticeChoices().get('source:new-sender')).toEqual({ phone: false, desktop: null })
    applyPage(there.syncHandle(), changesSince(here.syncHandle(), 0, 100).rows)
    applyPage(here.syncHandle(), changesSince(there.syncHandle(), 0, 100).rows)
    for (const store of [here, there])
      expect(store.noticeChoices().get('tests')).toEqual({ phone: false, desktop: true })
    here.setNoticeChoice('tests', 'phone', true)
    expect(here.noticeChoice('tests', 'phone')).toBe(true)
    here.close()
    there.close()
  })

  it('keeps timed and standing machine shares local across restarts and revocation', () => {
    const dir = mkdtempSync(join(tmpdir(), 'aico-machine-share-'))
    const path = join(dir, 'web.db')
    const timed = {
      id: 'timed',
      grantor: 'owner@example.test',
      email: 'guest@example.test',
      host: 'collab-guest',
      hostname: 'guest-vm',
      machineFingerprint: 'a'.repeat(64),
      project: 'shared',
      scope: 'join' as const,
      grantedAt: 1000,
      expiresAt: 2000,
    }
    const standing = {
      ...timed,
      id: 'standing',
      project: 'other',
      expiresAt: null,
      scope: 'work' as const,
    }
    let hub = new WebStore(path)
    try {
      hub.setMachineShare(timed)
      hub.setMachineShare(standing)
      hub.setSessionOwner('s1', timed.email, 'Partner', true)
      hub.close()
      hub = new WebStore(path)
      expect(hub.sessionOwner('s1')).toBeNull()
      expect(hub.sessionOwners().has('s1')).toBe(false)
      expect(hub.sessionOwner('s1', true)).toEqual({
        email: timed.email,
        name: 'Partner',
        machineScoped: true,
      })
      expect(hub.sessionOwners(true).get('s1')).toEqual(hub.sessionOwner('s1', true))
      expect(hub.machineShares()).toEqual(expect.arrayContaining([timed, standing]))
      hub.deleteMachineShare(standing.id)
      const renewed = { ...timed, id: 'renewed', expiresAt: 3000 }
      hub.setMachineShare(renewed)
      hub.deleteMachineShare(timed.id)
      expect(hub.machineShares()).toEqual([renewed])
      expect(changesSince(hub.syncHandle(), 0, 100).rows).toEqual([])
    } finally {
      hub.close()
      rmSync(dir, { recursive: true, force: true })
    }
  })

  it('keeps pre-upgrade machine shares Join-only', () => {
    const dir = mkdtempSync(join(tmpdir(), 'aico-machine-upgrade-'))
    const path = join(dir, 'web.db')
    const hub = new WebStore(path)
    hub.close()
    const old = openPrivateDb(path)
    old.exec(`ALTER TABLE machine_shares DROP COLUMN scope;
      INSERT INTO machine_shares VALUES ('old','owner','guest','vm','vm','key','project',NULL,1000)`)
    old.close()
    const upgraded = new WebStore(path)
    try {
      expect(upgraded.machineShares()).toMatchObject([{ id: 'old', scope: 'join' }])
    } finally {
      upgraded.close()
      rmSync(dir, { recursive: true, force: true })
    }
  })

  it('syncs each account’s session host order and resets across trusted hubs', () => {
    const primary = new WebStore(':memory:', { hostName: 'primary' })
    const standby = new WebStore(':memory:', { hostName: 'standby' })
    const owner = 'owner@example.test'
    const guest = 'guest@example.test'
    const copy = (from: WebStore, to: WebStore) =>
      applyPage(to.syncHandle(), changesSince(from.syncHandle(), 0, 100).rows)
    try {
      expect(primary.sessionHostOrder(owner)).toEqual([])
      primary.setSessionHostOrder(owner, ['primary', 'standby'])
      standby.setSessionHostOrder(guest, ['laptop', 'guest-vm'])
      copy(primary, standby)
      copy(standby, primary)
      for (const hub of [primary, standby]) {
        expect(hub.sessionHostOrder(owner)).toEqual(['primary', 'standby'])
        expect(hub.sessionHostOrder(guest)).toEqual(['laptop', 'guest-vm'])
      }
      const seq = standby.meta('seq')
      standby.setSessionHostOrder(owner, ['primary', 'standby'])
      expect(standby.meta('seq')).toBe(seq)
      standby.setSessionHostOrder(guest, ['guest-vm', 'laptop'])
      copy(standby, primary)
      expect(primary.sessionHostOrder(guest)).toEqual(['guest-vm', 'laptop'])
      primary.setSessionHostOrder(guest, [])
      copy(primary, standby)
      expect(standby.sessionHostOrder(guest)).toEqual([])
      expect(standby.sessionHostOrder(owner)).toEqual(['primary', 'standby'])
      standby.setSessionHostOrder(guest, ['laptop'])
      copy(standby, primary)
      expect(primary.sessionHostOrder(guest)).toEqual(['laptop'])
    } finally {
      primary.close()
      standby.close()
    }
  })

  it('keeps tabs, links and settings', () => {
    const store = new WebStore(':memory:')
    const pane = store.createPane({ projectId: 'aico', name: 'Aico', activeMode: 'claude' })
    store.link('s1', pane.id, 'shell')
    store.link('s2', pane.id, 'claude')
    store.updateLink('s2', { displayOrder: 3 })
    expect(store.getLink('s2')?.display_order).toBe(3)
    store.updatePane(pane.id, { activeMode: 'shell', name: 'Renamed' })
    expect(store.getPane(pane.id)).toMatchObject({ name: 'Renamed', active_mode: 'shell' })
    expect(store.unlink('s1')).toBe(true)
    expect(store.deletePane(pane.id)).toBe(true)
    expect(store.getLink('s2')).toBeNull()

    expect(store.upsertProjectSettings('aico', { activeMode: 'codex' })).toMatchObject({
      enabled: false,
      active_mode: 'codex',
    })
    expect(store.upsertProjectSettings('aico', { enabled: true })).toMatchObject({
      enabled: true,
      active_mode: 'codex',
      billing_enabled: false,
      billing_round_min: 15,
      billing_idle_min: 5,
    })
    expect(
      store.upsertProjectSettings('aico', {
        billingEnabled: true,
        billingClient: 'Acme Co',
        billingRates: { default: 125, 'nate@example.com': 110 },
        billingRoundMin: 15,
        billingIdleMin: 10,
      }),
    ).toMatchObject({
      enabled: true,
      active_mode: 'codex',
      billing_enabled: true,
      billing_client: 'Acme Co',
      billing_rates: { default: 125, 'nate@example.com': 110 },
      billing_round_min: 15,
      billing_idle_min: 10,
    })
    // Subsequent mode switch keeps billing settings intact.
    expect(store.upsertProjectSettings('aico', { activeMode: 'claude' })).toMatchObject({
      active_mode: 'claude',
      billing_enabled: true,
      billing_client: 'Acme Co',
      billing_rates: { default: 125, 'nate@example.com': 110 },
    })

    // Syncing project_settings carries billing columns across hubs.
    const peer = new WebStore(':memory:', { hostName: 'peer' })
    applyPage(peer.syncHandle(), changesSince(store.syncHandle(), 0, 100).rows)
    expect(peer.getProjectSettings('aico')).toMatchObject({
      billing_enabled: true,
      billing_client: 'Acme Co',
      billing_rates: { default: 125, 'nate@example.com': 110 },
      billing_round_min: 15,
      billing_idle_min: 10,
    })
    peer.close()
  })
  it('keeps the latest seen time per session, and only the newest few', () => {
    const store = new WebStore(':memory:')
    store.markSeen(['aaaa0001', 'aaaa0002'], 100)
    store.markSeen(['aaaa0001'], 50)
    expect(store.seenAt()).toEqual(
      new Map([
        ['aaaa0001', 100],
        ['aaaa0002', 100],
      ]),
    )
    store.markSeen(['aaaa0003'], 200, 2)
    expect([...store.seenAt().keys()].sort()).toHaveLength(2)
    expect(store.seenAt().get('aaaa0003')).toBe(200)
  })

  it('hides deleted tabs, links and settings, and brings them back when made again', () => {
    const store = new WebStore(':memory:')
    const pane = store.createPane({ projectId: 'aico', name: 'Aico', activeMode: 'shell' })
    store.link('s1', pane.id, 'shell')
    store.upsertProjectSettings('aico', { enabled: true, displayOrder: 4 })
    expect(store.deletePane(pane.id)).toBe(true)
    expect(store.deletePane(pane.id)).toBe(false)
    expect(store.getPane(pane.id)).toBeNull()
    expect(store.listPanes()).toEqual([])
    expect(store.getLink('s1')).toBeNull()
    expect(store.linksForPane(pane.id)).toEqual([])
    expect(store.updatePane(pane.id, { name: 'x' })).toBeNull()
    expect(store.pruneProjectSettings(new Set(['other']))).toBe(1)
    expect(store.allProjectSettings().size).toBe(0)
    // Rows are tombstones, not gone: a peer can still hear of the delete.
    const rows = changesSince(store.syncHandle(), 0, 100).rows
    expect(
      rows
        .filter((r) => r.row.deleted === 1)
        .map((r) => r.table)
        .sort(),
    ).toEqual(['panes', 'project_settings', 'session_links'])
    // Linking the session again starts a clean link; settings start from defaults.
    const other = store.createPane({ projectId: null, name: 'Shell', activeMode: 'shell' })
    expect(store.link('s1', other.id, 'claude')).toMatchObject({
      pane_id: other.id,
      mode: 'claude',
      display_order: 0,
    })
    expect(store.upsertProjectSettings('aico', { activeMode: 'codex' })).toMatchObject({
      enabled: false,
      display_order: 0,
      active_mode: 'codex',
    })
    expect(store.unlink('s1')).toBe(true)
    expect(store.unlink('s1')).toBe(false)
  })

  it('tombstones empty tabs past the cutoff only', () => {
    const store = new WebStore(':memory:')
    const empty = store.createPane({ projectId: null, name: 'Empty', activeMode: 'shell' })
    const used = store.createPane({ projectId: null, name: 'Used', activeMode: 'shell' })
    store.link('s1', used.id, 'shell')
    expect(store.deleteEmptyPanes(new Date(Date.now() - 86_400_000))).toBe(0)
    expect(store.deleteEmptyPanes(new Date(Date.now() + 1000))).toBe(1)
    expect(store.getPane(empty.id)).toBeNull()
    expect(store.getPane(used.id)).not.toBeNull()
  })

  it('does not stamp a change that changes nothing, nor opening a session', () => {
    const store = new WebStore(':memory:')
    const pane = store.createPane({ projectId: null, name: 'Same', activeMode: 'shell' })
    store.link('s1', pane.id, 'shell')
    const seq = store.meta('seq')
    store.updatePane(pane.id, { name: 'Same' })
    store.link('s1', pane.id, 'shell')
    store.touchLink('s1')
    store.markSeen(['s1'], 5)
    const afterSeen = store.meta('seq')
    store.markSeen(['s1'], 4)
    expect(afterSeen).toBe(String(Number(seq) + 1))
    expect(store.meta('seq')).toBe(afterSeen)
  })

  describe('from a schema 1 file', () => {
    const V1 = `
      CREATE TABLE meta (key TEXT PRIMARY KEY, value TEXT NOT NULL);
      CREATE TABLE panes (id TEXT PRIMARY KEY, project_id TEXT, name TEXT NOT NULL,
        active_mode TEXT NOT NULL DEFAULT 'shell', created_at TEXT NOT NULL);
      CREATE TABLE session_links (session_id TEXT PRIMARY KEY,
        pane_id TEXT NOT NULL REFERENCES panes(id) ON DELETE CASCADE, mode TEXT NOT NULL,
        display_order INTEGER NOT NULL DEFAULT 0, created_at TEXT NOT NULL, last_accessed_at TEXT);
      CREATE TABLE session_seen (session_id TEXT PRIMARY KEY, seen_at INTEGER NOT NULL);
      CREATE TABLE project_settings (project_id TEXT PRIMARY KEY,
        enabled INTEGER NOT NULL DEFAULT 0 CHECK (enabled IN (0, 1)),
        display_order INTEGER NOT NULL DEFAULT 0, active_mode TEXT NOT NULL DEFAULT 'shell',
        created_at TEXT NOT NULL, updated_at TEXT NOT NULL);
      INSERT INTO meta VALUES ('schema_version', '1');
      INSERT INTO panes VALUES ('p1', 'aico', 'Aico', 'claude', '2026-10-01T10:00:00.000Z');
      INSERT INTO panes VALUES ('p2', NULL, 'Shell', 'shell', '2026-10-02T10:00:00.000Z');
      INSERT INTO session_links VALUES ('s1', 'p1', 'shell', 1, '2026-10-01T10:00:01.000Z', '2026-10-03T00:00:00.000Z');
      INSERT INTO session_links VALUES ('s2', 'p1', 'claude', 2, '2026-10-01T10:00:02.000Z', NULL);
      INSERT INTO session_seen VALUES ('s1', 1700000000000);
      INSERT INTO project_settings VALUES ('aico', 1, 3, 'claude', '2026-09-01T00:00:00.000Z', '2026-10-04T00:00:00.000Z');`

    it('keeps every tab, link, setting and seen time, and makes them syncable', () => {
      const dir = mkdtempSync(join(tmpdir(), 'aico-web-v1-'))
      const path = join(dir, 'web.db')
      const legacy = openPrivateDb(path)
      legacy.exec(V1)
      legacy.close()

      const store = new WebStore(path, { hostName: 'workstation' })
      expect(store.meta('schema_version')).toBe(String(SCHEMA_VERSION))
      expect(store.meta('db_id')).toMatch(/^[0-9a-f-]{36}$/)
      expect(store.listPanes()).toEqual([
        {
          id: 'p1',
          project_id: 'aico',
          name: 'Aico',
          active_mode: 'claude',
          created_at: '2026-10-01T10:00:00.000Z',
        },
        {
          id: 'p2',
          project_id: null,
          name: 'Shell',
          active_mode: 'shell',
          created_at: '2026-10-02T10:00:00.000Z',
        },
      ])
      expect(
        store.listLinks().map((l) => [l.session_id, l.mode, l.display_order, l.last_accessed_at]),
      ).toEqual([
        ['s2', 'claude', 2, null],
        ['s1', 'shell', 1, '2026-10-03T00:00:00.000Z'],
      ])
      expect(store.allProjectSettings().get('aico')).toEqual({
        project_id: 'aico',
        enabled: true,
        display_order: 3,
        active_mode: 'claude',
        billing_enabled: false,
        billing_client: null,
        billing_role: null,
        billing_rates: {},
        billing_base_rate_cents: 0,
        billing_discounts: [],
        billing_round_min: 15,
        billing_idle_min: 5,
        billing_retainer_cents: 0,
        billing_retainer_label: null,
        billing_retainer_includes_hours: true,
        billing_retainer_hours: null,
        billing_retainer_rollover: false,
        billing_overage_rate_cents: null,
        billing_recurring_expenses: [],
      })
      expect(store.seenAt().get('s1')).toBe(1_700_000_000_000)

      // Old rows got stamps (their own dates) and distinct change numbers.
      const rows = changesSince(store.syncHandle(), 0, 100).rows
      expect(rows).toHaveLength(6)
      expect(rows.map((r) => r.table).sort()).toEqual([
        'panes',
        'panes',
        'project_settings',
        'session_links',
        'session_links',
        'session_seen',
      ])
      expect(new Set(rows.map((r) => `${r.table}`)).size).toBe(4)
      const pane = rows.find((r) => r.row.id === 'p1')?.row
      expect(pane).toMatchObject({
        sync_at: Date.parse('2026-10-01T10:00:00.000Z'),
        origin: 'workstation',
        deleted: 0,
      })
      store.close()

      // A second open changes nothing, and the file still opens as one new tab can be added.
      const again = new WebStore(path, { hostName: 'workstation' })
      expect(again.meta('seq')).toBe('6')
      expect(again.createPane({ projectId: null, name: 'New', activeMode: 'shell' }).name).toBe(
        'New',
      )
      expect(again.meta('seq')).toBe('7')
      again.close()
      rmSync(dir, { recursive: true, force: true })
    })

    it('migrates a schema 2 file by adding prev_origin, keeping every row', () => {
      const dir = mkdtempSync(join(tmpdir(), 'aico-web-v2-'))
      const path = join(dir, 'web.db')
      const first = new WebStore(path, { hostName: 'workstation' })
      const pane = first.createPane({ projectId: 'aico', name: 'Aico', activeMode: 'claude' })
      first.link('s1', pane.id, 'shell')
      first.upsertProjectSettings('aico', { enabled: true })
      first.close()
      const raw = openPrivateDb(path)
      raw.exec(
        `ALTER TABLE panes DROP COLUMN prev_origin; ALTER TABLE session_links DROP COLUMN prev_origin;
         ALTER TABLE project_settings DROP COLUMN prev_origin;
         UPDATE meta SET value = '2' WHERE key = 'schema_version'`,
      )
      raw.close()
      const store = new WebStore(path, { hostName: 'workstation' })
      expect(store.meta('schema_version')).toBe(String(SCHEMA_VERSION))
      expect(store.getPane(pane.id)?.name).toBe('Aico')
      expect(store.getLink('s1')?.pane_id).toBe(pane.id)
      expect(store.allProjectSettings().get('aico')?.enabled).toBe(true)
      store.close()
      rmSync(dir, { recursive: true, force: true })
    })

    it('refuses a file from a newer Aico', () => {
      const dir = mkdtempSync(join(tmpdir(), 'aico-web-v9-'))
      const path = join(dir, 'web.db')
      const legacy = openPrivateDb(path)
      legacy.exec(V1.replace("'schema_version', '1'", "'schema_version', '99'"))
      legacy.close()
      expect(() => new WebStore(path)).toThrow(/newer than this Aico/)
      rmSync(dir, { recursive: true, force: true })
    })
  })

  describe('local ask snoozes (unsynced)', () => {
    it('stores, claims, releases, re-snoozes and deletes snoozes without touching sync state', () => {
      let wall = 1_700_000_000_000
      const store = new WebStore(':memory:', { hostName: 'workstation', now: () => wall })
      const peer = new WebStore(':memory:', { hostName: 'gem', now: () => wall })
      try {
        expect(WEB_SYNC_TABLES.some((t) => t.name === 'snoozes')).toBe(false)
        const seqBefore = store.meta('seq')

        const first = store.upsertSnooze('abcdef123456', wall + 3_600_000)
        const second = store.upsertSnooze('111122223333', wall + 1_800_000)
        expect(first).toEqual({
          ask_id: 'abcdef123456',
          until: wall + 3_600_000,
          created_at: wall,
          reminded_at: null,
        })
        expect(store.listActiveSnoozes(wall).map((s) => s.ask_id)).toEqual([
          '111122223333',
          'abcdef123456',
        ])
        expect(store.dueSnoozes(wall)).toEqual([])
        // Unsynced: writing snoozes never bumps sync seq or emits sync rows.
        expect(store.meta('seq')).toBe(seqBefore)
        expect(changesSince(store.syncHandle(), 0, 100).rows).toEqual([])
        applyPage(peer.syncHandle(), changesSince(store.syncHandle(), 0, 100).rows)
        expect(peer.listActiveSnoozes(wall)).toEqual([])

        // Advance past second snooze deadline: becomes due, claimed once, releasable on failure.
        wall += 1_800_000
        expect(store.listActiveSnoozes(wall).map((s) => s.ask_id)).toEqual(['abcdef123456'])
        expect(store.dueSnoozes(wall).map((s) => s.ask_id)).toEqual(['111122223333'])
        expect(store.claimSnooze('111122223333', wall)?.reminded_at).toBe(wall)
        expect(store.claimSnooze('111122223333', wall)).toBeNull()
        expect(store.dueSnoozes(wall)).toEqual([])
        store.releaseSnooze('111122223333', second.until)
        expect(store.dueSnoozes(wall).map((s) => s.ask_id)).toEqual(['111122223333'])
        expect(store.claimSnooze('111122223333', wall)?.reminded_at).toBe(wall)

        // Re-snoozing clears reminded_at so the new deadline fires again.
        const resnoozed = store.upsertSnooze('111122223333', wall + 600_000)
        expect(resnoozed.reminded_at).toBeNull()
        expect(store.listActiveSnoozes(wall).map((s) => s.ask_id)).toEqual([
          '111122223333',
          'abcdef123456',
        ])

        // Manual delete removes the row cleanly.
        expect(store.deleteSnooze('abcdef123456')).toBe(true)
        expect(store.deleteSnooze('abcdef123456')).toBe(false)
        expect(store.getSnooze('abcdef123456')).toBeNull()
      } finally {
        store.close()
        peer.close()
      }
    })

    it('migrates a schema 8 database to schema 9 by adding the snoozes table', () => {
      const dir = mkdtempSync(join(tmpdir(), 'aico-web-v8-'))
      const path = join(dir, 'web.db')
      try {
        const first = new WebStore(path, { hostName: 'workstation' })
        first.upsertProjectSettings('aico', { enabled: true })
        first.close()
        const raw = openPrivateDb(path)
        raw.exec(`DROP TABLE snoozes; UPDATE meta SET value = '8' WHERE key = 'schema_version'`)
        raw.close()

        const upgraded = new WebStore(path, { hostName: 'workstation' })
        expect(upgraded.meta('schema_version')).toBe(String(SCHEMA_VERSION))
        expect(upgraded.getProjectSettings('aico')?.enabled).toBe(true)
        expect(upgraded.upsertSnooze('abcdef123456', 2_000_000_000_000).ask_id).toBe('abcdef123456')
        upgraded.close()
      } finally {
        rmSync(dir, { recursive: true, force: true })
      }
    })
  })

  describe('time tracking tables (schema 10)', () => {
    it('keeps time_activity local-only while syncing time_entries and frozen invoices across peers', () => {
      const wall = 1_765_000_000_000
      const hubA = new WebStore(':memory:', { hostName: 'kasadis-gem', now: () => wall })
      const hubB = new WebStore(':memory:', { hostName: 'nate-mbp', now: () => wall })
      try {
        expect(WEB_SYNC_TABLES.some((t) => t.name === 'time_activity')).toBe(false)
        expect(WEB_SYNC_TABLES.some((t) => t.name === 'time_entries')).toBe(true)
        expect(WEB_SYNC_TABLES.some((t) => t.name === 'invoices')).toBe(true)

        const seqBefore = hubA.meta('seq')
        hubA.recordTimeActivity({
          projectId: 'seeyousunday',
          userEmail: 'kasadis@example.com',
          kind: 'ws_input',
          at: wall,
        })
        // Local raw activity never bumps sync seq or replicates to peers.
        expect(hubA.meta('seq')).toBe(seqBefore)
        expect(changesSince(hubA.syncHandle(), 0, 100).rows).toEqual([])

        // Synced time_entries & invoices replicate cleanly across hubs.
        const entry = hubA.createTimeEntry({
          projectId: 'seeyousunday',
          userEmail: 'kasadis@example.com',
          userName: 'Kasadis',
          startedAt: '2026-12-08T10:00:00.000Z',
          endedAt: '2026-12-08T10:40:00.000Z',
          rawMinutes: 40,
          billableMinutes: 45,
          source: 'auto',
          note: 'Initial draft',
        })
        const frozenLines = JSON.stringify([
          { entry_id: entry.id, minutes: 45, rate_cents: 15000, amount_cents: 11250 },
        ])
        hubA.createInvoice(
          {
            id: 'KASADIS-GEM-2026-001',
            number: 'KASADIS-GEM-2026-001',
            projectId: 'seeyousunday',
            clientJson: JSON.stringify({ name: 'Mara Events' }),
            rangeStart: '2026-12-07T00:00:00.000Z',
            rangeEnd: '2026-12-13T23:59:59.999Z',
            lineItemsJson: frozenLines,
            subtotalCents: 11250,
            totalMinutes: 45,
            issuedBy: 'Kasadis',
            issuedAt: '2026-12-14T00:00:00.000Z',
            hubPrefix: 'KASADIS-GEM',
            year: 2026,
            seq: 1,
          },
          [entry.id],
        )

        // Invoiced entries cannot be modified or deleted.
        expect(() => hubA.updateTimeEntry(entry.id, { note: 'tamper' })).toThrow(/Invoiced/)
        expect(() => hubA.deleteTimeEntry(entry.id)).toThrow(/Invoiced/)
        expect(hubA.nextInvoiceSequence('KASADIS-GEM', 2026)).toBe(2)

        applyPage(hubB.syncHandle(), changesSince(hubA.syncHandle(), 0, 100).rows)
        expect(hubB.listTimeActivity({ projectId: 'seeyousunday' })).toEqual([])
        expect(hubB.getTimeEntry(entry.id)).toMatchObject({
          status: 'invoiced',
          invoice_id: 'KASADIS-GEM-2026-001',
        })
        expect(hubB.getInvoice('KASADIS-GEM-2026-001')?.line_items_json).toBe(frozenLines)
      } finally {
        hubA.close()
        hubB.close()
      }
    })

    it('migrates a schema 9 database to schema 10 cleanly', () => {
      const dir = mkdtempSync(join(tmpdir(), 'aico-web-v9-mig-'))
      const path = join(dir, 'web.db')
      try {
        const first = new WebStore(path, { hostName: 'workstation' })
        first.upsertProjectSettings('aico', { enabled: true, billingEnabled: true })
        first.close()
        const raw = openPrivateDb(path)
        raw.exec(
          `DROP TABLE time_activity; DROP TABLE time_entries; DROP TABLE invoices;
           UPDATE meta SET value = '9' WHERE key = 'schema_version'`,
        )
        raw.close()

        const upgraded = new WebStore(path, { hostName: 'workstation' })
        expect(upgraded.meta('schema_version')).toBe(String(SCHEMA_VERSION))
        expect(upgraded.getProjectSettings('aico')?.billing_enabled).toBe(true)
        expect(
          upgraded.recordTimeActivity({
            projectId: 'aico',
            userEmail: 'owner@local',
            kind: 'ws_input',
          }).project_id,
        ).toBe('aico')
        upgraded.close()
      } finally {
        rmSync(dir, { recursive: true, force: true })
      }
    })
  })

  describe('retainer, discounts & project_expenses (schema 11)', () => {
    it('syncs retainer settings, discounts, role, recurring expenses, project_expenses, and locks invoiced expenses', () => {
      const wall = 1_765_500_000_000
      const hubA = new WebStore(':memory:', { hostName: 'kasadis-gem', now: () => wall })
      const hubB = new WebStore(':memory:', { hostName: 'nate-mbp', now: () => wall })
      try {
        expect(WEB_SYNC_TABLES.some((t) => t.name === 'project_expenses')).toBe(true)

        const updated = hubA.upsertProjectSettings('seeyousunday', {
          billingEnabled: true,
          billingClient: 'See You Sunday',
          billingRole: 'Director of Engineering, Security, and Architecture',
          billingBaseRateCents: 17_500,
          billingDiscounts: [
            {
              id: 'np',
              label: 'Non-profit discount',
              kind: 'rate_cents',
              amount: 2_500,
              active: true,
            },
            {
              id: 'ret',
              label: 'Retainer discount',
              kind: 'rate_cents',
              amount: 2_500,
              active: true,
            },
          ],
          billingRetainerCents: 300_000,
          billingRetainerLabel: 'Monthly retainer',
          billingRetainerIncludesHours: true,
          billingRetainerHours: 24,
          billingRetainerRollover: false,
          billingOverageRateCents: 12_500,
          billingRecurringExpenses: [
            {
              id: 'codex',
              description: 'Codex Pro subscription',
              amountCents: 20_000,
              category: 'AI',
              active: true,
            },
            {
              id: 'gemini',
              description: 'Gemini subscription',
              amountCents: 20_000,
              category: 'AI',
              active: true,
            },
          ],
        })
        expect(updated).toMatchObject({
          billing_role: 'Director of Engineering, Security, and Architecture',
          billing_base_rate_cents: 17_500,
          billing_retainer_cents: 300_000,
          billing_retainer_hours: 24,
          billing_retainer_rollover: false,
          billing_overage_rate_cents: 12_500,
        })
        expect(updated.billing_discounts).toHaveLength(2)
        expect(updated.billing_recurring_expenses).toHaveLength(2)

        const exp = hubA.createProjectExpense({
          projectId: 'seeyousunday',
          userEmail: 'kasadis@example.com',
          userName: 'Kasadis',
          incurredOn: '2026-12-10',
          description: 'Domain renewal',
          category: 'Infra',
          amountCents: 1_500,
          note: 'Annual renewal',
        })
        expect(exp).toMatchObject({
          project_id: 'seeyousunday',
          amount_cents: 1_500,
          status: 'draft',
          billable: true,
          invoice_id: null,
        })

        const edited = hubA.updateProjectExpense(exp.id, {
          status: 'approved',
          amountCents: 1_800,
        })
        expect(edited?.status).toBe('approved')
        expect(edited?.amount_cents).toBe(1_800)

        hubA.createInvoice(
          {
            id: 'KASADIS-GEM-2026-010',
            number: 'KASADIS-GEM-2026-010',
            projectId: 'seeyousunday',
            clientJson: JSON.stringify({ name: 'See You Sunday' }),
            rangeStart: '2026-12-01T00:00:00.000Z',
            rangeEnd: '2026-12-31T23:59:59.999Z',
            lineItemsJson: '[]',
            retainerCents: 300_000,
            laborCents: 0,
            expensesCents: 41_800,
            discountCents: 0,
            totalCents: 341_800,
            retainerJson: JSON.stringify({
              label: 'Monthly retainer',
              amount_cents: 300_000,
              includes_hours: true,
            }),
            expensesJson: JSON.stringify([{ id: exp.id, amount_cents: 1_800 }]),
            metaJson: JSON.stringify({
              role_title: 'Director of Engineering, Security, and Architecture',
            }),
            subtotalCents: 341_800,
            totalMinutes: 0,
            issuedBy: 'Kasadis',
            issuedAt: '2027-01-01T00:00:00.000Z',
            hubPrefix: 'KASADIS-GEM',
            year: 2026,
            seq: 10,
          },
          [],
          [exp.id],
        )

        // Invoiced expense is locked against edits & deletes.
        expect(() => hubA.updateProjectExpense(exp.id, { note: 'tamper' })).toThrow(/Invoiced/)
        expect(() => hubA.deleteProjectExpense(exp.id)).toThrow(/Invoiced/)

        // HLC sync replicates settings, project_expenses, and extended invoices cleanly to peer.
        applyPage(hubB.syncHandle(), changesSince(hubA.syncHandle(), 0, 200).rows)
        expect(hubB.getProjectSettings('seeyousunday')).toMatchObject({
          billing_role: 'Director of Engineering, Security, and Architecture',
          billing_base_rate_cents: 17_500,
          billing_retainer_cents: 300_000,
        })
        expect(hubB.getProjectExpense(exp.id)).toMatchObject({
          status: 'invoiced',
          invoice_id: 'KASADIS-GEM-2026-010',
          amount_cents: 1_800,
        })
        expect(hubB.getInvoice('KASADIS-GEM-2026-010')).toMatchObject({
          retainer_cents: 300_000,
          expenses_cents: 41_800,
          total_cents: 341_800,
        })
      } finally {
        hubA.close()
        hubB.close()
      }
    })

    it('migrates a schema 10 database to schema 11 idempotently without losing rows', () => {
      const dir = mkdtempSync(join(tmpdir(), 'aico-web-v10-mig-'))
      const path = join(dir, 'web.db')
      try {
        const first = new WebStore(path, { hostName: 'workstation' })
        first.upsertProjectSettings('seeyousunday', {
          enabled: true,
          billingEnabled: true,
          billingClient: 'See You Sunday',
        })
        first.close()

        // Simulate rewinding schema_version to 10 (table & columns already exist -> idempotent!)
        const raw = openPrivateDb(path)
        raw.exec(
          `DROP TABLE project_expenses; UPDATE meta SET value = '10' WHERE key = 'schema_version'`,
        )
        raw.close()

        const upgraded = new WebStore(path, { hostName: 'workstation' })
        expect(upgraded.meta('schema_version')).toBe(String(SCHEMA_VERSION))
        expect(upgraded.getProjectSettings('seeyousunday')).toMatchObject({
          billing_enabled: true,
          billing_client: 'See You Sunday',
          billing_retainer_cents: 0,
          billing_retainer_includes_hours: true,
          billing_retainer_rollover: false,
        })
        expect(
          upgraded.createProjectExpense({
            projectId: 'seeyousunday',
            userEmail: 'owner@local',
            incurredOn: '2026-12-10',
            description: 'Hosting',
            amountCents: 2_500,
          }).description,
        ).toBe('Hosting')
        upgraded.close()
      } finally {
        rmSync(dir, { recursive: true, force: true })
      }
    })

    it('generates deterministic auto-entry IDs that converge across independent hubs including tombstones (#22)', () => {
      let wall = Date.parse('2026-12-08T10:00:00.000Z')
      const hubA = new WebStore(':memory:', { hostName: 'hub-a', now: () => wall })
      const hubB = new WebStore(':memory:', { hostName: 'hub-b', now: () => wall })
      try {
        const ref = 'seeyousunday:kasadis@example.com:2026-12-08T09:00:00.000Z'
        const expectedId = deterministicAutoEntryId('seeyousunday', 'kasadis@example.com', ref)
        const a = hubA.upsertAutoTimeEntry({
          projectId: 'seeyousunday',
          userEmail: 'kasadis@example.com',
          userName: 'Kasadis',
          startedAt: '2026-12-08T09:00:00.000Z',
          endedAt: '2026-12-08T09:20:00.000Z',
          rawMinutes: 20,
          billableMinutes: 30,
          sourceRef: ref,
        })
        const b = hubB.upsertAutoTimeEntry({
          projectId: 'seeyousunday',
          userEmail: 'kasadis@example.com',
          userName: 'Kasadis',
          startedAt: '2026-12-08T09:00:00.000Z',
          endedAt: '2026-12-08T09:20:00.000Z',
          rawMinutes: 20,
          billableMinutes: 30,
          sourceRef: ref,
        })
        expect(a.id).toBe(expectedId)
        expect(b.id).toBe(expectedId)

        // Syncing hubA <-> hubB converges cleanly on ONE row (never duplicate UUID rows).
        applyPage(hubB.syncHandle(), changesSince(hubA.syncHandle(), 0, 100).rows)
        expect(hubB.listTimeEntries({ projectId: 'seeyousunday' })).toHaveLength(1)

        // Deleting on hubA propagates tombstone to hubB and subsequent upsert does not resurrect it.
        wall += 5_000
        hubA.deleteTimeEntry(a.id)
        applyPage(hubB.syncHandle(), changesSince(hubA.syncHandle(), 0, 100).rows)
        expect(hubB.listTimeEntries({ projectId: 'seeyousunday' })).toHaveLength(0)

        const afterResessionize = hubB.upsertAutoTimeEntryWithStatus({
          projectId: 'seeyousunday',
          userEmail: 'kasadis@example.com',
          startedAt: '2026-12-08T09:00:00.000Z',
          endedAt: '2026-12-08T09:20:00.000Z',
          rawMinutes: 20,
          billableMinutes: 30,
          sourceRef: ref,
        })
        expect(afterResessionize.tombstoned).toBe(true)
        expect(hubB.listTimeEntries({ projectId: 'seeyousunday' })).toHaveLength(0)
      } finally {
        hubA.close()
        hubB.close()
      }
    })

    it('expands contiguous time_activity across boundaries, reconciles overlapping drafts, preserves timestamps, and enforces unique monthly invoice claims (#14, #20, #21)', () => {
      const wall = Date.parse('2026-12-08T12:00:00.000Z')
      const store = new WebStore(':memory:', { hostName: 'hub-a', now: () => wall })
      try {
        // Record continuous 20-minute session crossing UTC midnight (23:45..00:05, events every 3 min).
        const startMs = Date.parse('2026-12-07T23:45:00.000Z')
        for (const offsetMin of [0, 3, 6, 9, 12, 15, 18, 20]) {
          store.recordTimeActivity({
            projectId: 'seeyousunday',
            userEmail: 'kasadis@example.com',
            kind: 'ws_input',
            at: startMs + offsetMin * 60_000,
          })
        }

        // Query Dec 8 (00:00..23:59:59) with 5m idle gap -> expands backward to 23:45!
        const expanded = store.listContiguousTimeActivity({
          projectId: 'seeyousunday',
          fromMs: Date.parse('2026-12-08T00:00:00.000Z'),
          toMs: Date.parse('2026-12-08T23:59:59.999Z'),
          idleGapMs: 5 * 60_000,
        })
        expect(expanded).toHaveLength(8)
        expect(new Date(expanded[0].at).toISOString()).toBe('2026-12-07T23:45:00.000Z')
        expect(new Date(expanded[expanded.length - 1].at).toISOString()).toBe(
          '2026-12-08T00:05:00.000Z',
        )

        // Preserves source updatedAt timestamps when provided (#20).
        const imported = store.createTimeEntry({
          id: 'imported-1',
          projectId: 'seeyousunday',
          userEmail: 'kasadis@example.com',
          startedAt: '2026-12-08T09:00:00.000Z',
          endedAt: '2026-12-08T10:00:00.000Z',
          rawMinutes: 60,
          billableMinutes: 60,
          source: 'manual',
          createdAt: '2026-12-08T10:00:00.000Z',
          updatedAt: '2026-12-08T10:00:00.000Z',
        })
        expect(imported.updated_at).toBe('2026-12-08T10:00:00.000Z')

        // Enforces atomic unique monthly retainer and recurring claims inside createInvoice (#14).
        store.createInvoice(
          {
            id: 'HUB-2026-001',
            number: 'HUB-2026-001',
            projectId: 'seeyousunday',
            clientJson: JSON.stringify({ name: 'Mara' }),
            rangeStart: '2026-12-01T00:00:00.000Z',
            rangeEnd: '2026-12-07T23:59:59.999Z',
            lineItemsJson: '[]',
            retainerCents: 300_000,
            retainerJson: JSON.stringify({
              label: 'Monthly retainer',
              amount_cents: 300_000,
              includes_hours: true,
              billing_months: ['2026-12'],
            }),
            expensesJson: JSON.stringify([
              {
                id: 'recurring:codex',
                kind: 'recurring',
                recurring_template_id: 'codex',
                billing_month: '2026-12',
                amount_cents: 20_000,
              },
            ]),
            metaJson: JSON.stringify({
              retainer_months: ['2026-12'],
              recurring_expense_months: { codex: ['2026-12'] },
            }),
            subtotalCents: 320_000,
            totalMinutes: 0,
            issuedBy: 'Kasadis',
            issuedAt: '2026-12-08T00:00:00.000Z',
          },
          [],
          [],
        )

        expect(() =>
          store.createInvoice(
            {
              id: 'HUB-2026-002',
              number: 'HUB-2026-002',
              projectId: 'seeyousunday',
              clientJson: JSON.stringify({ name: 'Mara' }),
              rangeStart: '2026-12-08T00:00:00.000Z',
              rangeEnd: '2026-12-14T23:59:59.999Z',
              lineItemsJson: '[]',
              retainerCents: 300_000,
              retainerJson: JSON.stringify({
                label: 'Monthly retainer',
                amount_cents: 300_000,
                includes_hours: true,
                billing_months: ['2026-12'],
              }),
              metaJson: JSON.stringify({ retainer_months: ['2026-12'] }),
              subtotalCents: 300_000,
              totalMinutes: 0,
              issuedBy: 'Kasadis',
              issuedAt: '2026-12-15T00:00:00.000Z',
            },
            [],
            [],
          ),
        ).toThrow(BillingConflictError)
      } finally {
        store.close()
      }
    })
  })
})

it('preserves nonbillable time if a former leading visibility event no longer starts a block', () => {
  const store = new WebStore(':memory:', { hostName: 'test' })
  try {
    const data = {
      projectId: 'paper',
      userEmail: 'owner@example.test',
      startedAt: '2026-12-12T10:00:00.000Z',
      endedAt: '2026-12-12T10:04:00.000Z',
      rawMinutes: 4,
      billableMinutes: 15,
      sourceRef: 'leading-attach',
    }
    const entry = store.createTimeEntry({ ...data, billable: false, source: 'auto' })
    const result = store.upsertAutoTimeEntryWithStatus({
      ...data,
      startedAt: '2026-12-12T10:01:00.000Z',
      rawMinutes: 3,
      sourceRef: 'first-input',
    })
    expect(result.superseded).toEqual([])
    expect(store.listTimeEntries()).toEqual([entry])
  } finally {
    store.close()
  }
})

describe('WebStore.inTransaction savepoint nesting, rollback, and sync-clock consistency', () => {
  it('rolls back all writes, seq, and in-memory HLC on uncaught error without leaving gaps', () => {
    const nowMs = 1_760_000_000_000
    const store = new WebStore(':memory:', { hostName: 'hub-a', now: () => nowMs })
    try {
      const seqBefore = Number(store.meta('seq'))
      const hlcBefore = store.meta('hlc_last')

      expect(() =>
        store.inTransaction(() => {
          store.createTimeEntry({
            id: 'tx-e1',
            projectId: 'seeyousunday',
            userEmail: 'owner@example.test',
            startedAt: '2026-12-10T10:00:00.000Z',
            endedAt: '2026-12-10T10:30:00.000Z',
            rawMinutes: 30,
            billableMinutes: 30,
            source: 'manual',
          })
          store.createProjectExpense({
            id: 'tx-x1',
            projectId: 'seeyousunday',
            userEmail: 'owner@example.test',
            incurredOn: '2026-12-10',
            description: 'Hosting',
            amountCents: 2500,
          })
          throw new Error('abort batch')
        }),
      ).toThrow('abort batch')

      expect(store.getTimeEntry('tx-e1')).toBeNull()
      expect(store.getProjectExpense('tx-x1')).toBeNull()
      expect(Number(store.meta('seq'))).toBe(seqBefore)
      expect(store.meta('hlc_last')).toBe(hlcBefore)

      // Subsequent write resumes cleanly with contiguous seq and valid HLC.
      const saved = store.createTimeEntry({
        id: 'tx-e2',
        projectId: 'seeyousunday',
        userEmail: 'owner@example.test',
        startedAt: '2026-12-10T11:00:00.000Z',
        endedAt: '2026-12-10T11:30:00.000Z',
        rawMinutes: 30,
        billableMinutes: 30,
        source: 'manual',
      })
      expect(saved.id).toBe('tx-e2')
      expect(Number(store.meta('seq'))).toBe(seqBefore + 1)
      expect(Number(store.meta('hlc_last'))).toBe(nowMs)
    } finally {
      store.close()
    }
  })

  it('uses savepoints for nested inTransaction so a caught inner failure rolls back cleanly', () => {
    const nowMs = 1_760_000_000_000
    const store = new WebStore(':memory:', { hostName: 'hub-a', now: () => nowMs })
    try {
      const seqBefore = Number(store.meta('seq'))
      store.inTransaction(() => {
        store.createTimeEntry({
          id: 'outer-1',
          projectId: 'seeyousunday',
          userEmail: 'owner@example.test',
          startedAt: '2026-12-10T09:00:00.000Z',
          endedAt: '2026-12-10T09:30:00.000Z',
          rawMinutes: 30,
          billableMinutes: 30,
          source: 'manual',
        })
        try {
          store.inTransaction(() => {
            store.createTimeEntry({
              id: 'inner-rolled-back',
              projectId: 'seeyousunday',
              userEmail: 'owner@example.test',
              startedAt: '2026-12-10T10:00:00.000Z',
              endedAt: '2026-12-10T10:30:00.000Z',
              rawMinutes: 30,
              billableMinutes: 30,
              source: 'manual',
            })
            throw new Error('inner fail')
          })
        } catch {
          // Outer transaction recovers and continues.
        }
        store.createTimeEntry({
          id: 'outer-2',
          projectId: 'seeyousunday',
          userEmail: 'owner@example.test',
          startedAt: '2026-12-10T11:00:00.000Z',
          endedAt: '2026-12-10T11:30:00.000Z',
          rawMinutes: 30,
          billableMinutes: 30,
          source: 'manual',
        })
      })

      expect(store.getTimeEntry('outer-1')).not.toBeNull()
      expect(store.getTimeEntry('inner-rolled-back')).toBeNull()
      expect(store.getTimeEntry('outer-2')).not.toBeNull()
      // Only the 2 committed writes advanced seq (no seq gap from rolled-back inner savepoint).
      expect(Number(store.meta('seq'))).toBe(seqBefore + 2)
      expect(Number(store.meta('hlc_last'))).toBe(nowMs + 1)

      // Invoice lock inside inTransaction throws and preserves both locked row and current schema.
      store.lockTimeEntryFromInvoice('outer-1', 'INV-2026-001')
      expect(() =>
        store.inTransaction(() => {
          store.updateTimeEntry('outer-1', { note: 'tamper' })
        }),
      ).toThrow(/Invoiced time entries cannot be modified/)
      expect(store.getTimeEntry('outer-1')?.status).toBe('invoiced')
      expect(store.meta('schema_version')).toBe(String(SCHEMA_VERSION))
      store.saveSetupThread({
        id: 't1',
        project: 'seeyousunday',
        participant: 'nate',
        updatedAt: nowMs,
      })
      expect(store.setupThreads('nate', 'seeyousunday', 't1')).toHaveLength(1)

      // If SAVEPOINT creation itself throws, txDepth must not leak into future top-level transactions.
      const rawDb = (store as unknown as { db: { exec: (sql: string) => void } }).db
      const origExec = rawDb.exec.bind(rawDb)
      let failOnce = true
      rawDb.exec = (sql: string) => {
        if (failOnce && sql.startsWith('SAVEPOINT ')) {
          failOnce = false
          throw new Error('simulated savepoint failure')
        }
        origExec(sql)
      }
      try {
        store.inTransaction(() => {
          expect(() => store.inTransaction(() => 'never')).toThrow('simulated savepoint failure')
        })
      } finally {
        rawDb.exec = origExec
      }
      // Subsequent top-level transaction still begins/rolls back cleanly (proving txDepth === 0).
      expect(() =>
        store.inTransaction(() => {
          store.createTimeEntry({
            id: 'after-sp-fail-rollback',
            projectId: 'seeyousunday',
            userEmail: 'owner@example.test',
            startedAt: '2026-12-10T12:00:00.000Z',
            endedAt: '2026-12-10T12:30:00.000Z',
            rawMinutes: 30,
            billableMinutes: 30,
            source: 'manual',
          })
          throw new Error('top-level rollback check')
        }),
      ).toThrow('top-level rollback check')
      expect(store.getTimeEntry('after-sp-fail-rollback')).toBeNull()
    } finally {
      store.close()
    }
  })
})
