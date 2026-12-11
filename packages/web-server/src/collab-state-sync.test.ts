import { execFileSync } from 'node:child_process'
import { existsSync, mkdtempSync, readFileSync, renameSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, beforeEach, describe, expect, it } from 'vitest'
import {
  type CollabStateSecretProvider,
  CollabStateSync,
  validateStateRepoUrl,
} from './collab-state-sync'
import { WebStore } from './db'

function memorySecrets(map: Record<string, string> = {}): CollabStateSecretProvider {
  return {
    hasSecret: (name) => Boolean(map[name]?.trim()),
    readSecret: (name) => map[name]?.trim() || null,
  }
}

function generateAgeKeypair(): { publicKey: string; secretKey: string } {
  const out = execFileSync('age-keygen', [], {
    encoding: 'utf8',
    stdio: ['ignore', 'pipe', 'pipe'],
  })
  const pub = out.match(/public key:\s*(age1[0-9a-z]+)/)?.[1]
  const sec = out
    .split('\n')
    .map((l) => l.trim())
    .find((l) => l.startsWith('AGE-SECRET-KEY-'))
  if (!pub || !sec) throw new Error('age-keygen did not output expected keypair')
  return { publicKey: pub, secretKey: sec }
}

describe('Option 2 Private aico-collab-state Syncer', () => {
  let root: string
  let bareRepo: string

  beforeEach(() => {
    root = mkdtempSync(join(tmpdir(), 'aico-collab-state-test-'))
    bareRepo = join(root, 'aico-collab-state.git')
    execFileSync('git', ['init', '--bare', '-b', 'main', bareRepo], { stdio: 'pipe' })
  })

  afterEach(() => {
    rmSync(root, { recursive: true, force: true })
  })

  it('runs calmly as unconfigured when repoUrl is unset and validates URLs without embedded credentials', async () => {
    const syncer = new CollabStateSync({
      dataDir: join(root, 'hub-idle'),
      configPath: join(root, 'hub-idle-config.json'),
      hostName: 'collab-kasadis-gem',
      secrets: memorySecrets(),
    })

    const initial = syncer.status()
    expect(initial.state).toBe('unconfigured')
    expect(initial.configured).toBe(false)
    expect(initial.repoUrl).toBeNull()

    const afterSync = await syncer.syncNow()
    expect(afterSync.state).toBe('unconfigured')
    expect(afterSync.detail).toContain('Not configured')

    // Rejects embedded tokens, plain HTTP, and flag injection.
    expect(() =>
      validateStateRepoUrl('https://ghp_secret123@github.com/org/aico-collab-state.git'),
    ).toThrow(/embed credentials/i)
    expect(() => validateStateRepoUrl('http://github.com/org/aico-collab-state.git')).toThrow(
      /https/i,
    )
    expect(() => validateStateRepoUrl('--upload-pack=evil')).toThrow(/cannot start with "-"/i)
    expect(validateStateRepoUrl('https://github.com/elias-leslie/aico-collab-state.git/')).toBe(
      'https://github.com/elias-leslie/aico-collab-state.git',
    )

    // HTTPS repo without PAT in Logins stays calmly 'off' and never leaks any secret field.
    const patValue = 'github_pat_super_secret_do_not_expose'
    const withHttps = new CollabStateSync({
      dataDir: join(root, 'hub-https'),
      configPath: join(root, 'hub-https-config.json'),
      hostName: 'collab-kasadis-gem',
      secrets: memorySecrets(),
    })
    withHttps.updateConfig({
      repoUrl: 'https://github.com/elias-leslie/aico-collab-state.git',
      patLoginName: 'aico-collab-state-pat',
    })
    const waitPat = await withHttps.syncNow()
    expect(waitPat.state).toBe('off')
    expect(waitPat.patConfigured).toBe(false)
    expect(JSON.stringify(waitPat)).not.toContain(patValue)
  })

  it('syncs reviews, append-only per-person time logs, watermarks, invoices, and size-capped mockups across two hubs', async () => {
    const storeB = new WebStore(':memory:', { hostName: 'collab-nate-mbp' })
    try {
      let clockA = Date.parse('2026-12-11T10:00:00.000Z')
      let clockB = Date.parse('2026-12-11T14:00:00.000Z')

      const hubA = new CollabStateSync({
        dataDir: join(root, 'hub-a'),
        configPath: join(root, 'hub-a.json'),
        hostName: 'collab-kasadis-gem',
        allowLocalRepo: true,
        secrets: memorySecrets(),
        now: () => (clockA += 1000),
      })
      hubA.updateConfig({ repoUrl: bareRepo, personId: 'kasadis' })

      const hubB = new CollabStateSync({
        dataDir: join(root, 'hub-b'),
        configPath: join(root, 'hub-b.json'),
        hostName: 'collab-nate-mbp',
        store: storeB,
        allowLocalRepo: true,
        secrets: memorySecrets(),
        now: () => (clockB += 1000),
      })
      hubB.updateConfig({ repoUrl: bareRepo, personId: 'nate' })

      const sha = 'a1b2c3d4e5f60718293a4b5c6d7e8f9012345678'

      // Hub A writes a review while Hub B is off.
      await hubA.writeReview({
        projectId: 'seeyousunday',
        sha,
        status: 'needs_review',
        note: 'Check church map cluster bounds',
        updatedByEmail: 'eliasleslie@gmail.com',
        updatedByName: 'Kasadis',
      })
      expect(hubA.status().state).toBe('synced')

      // Hub B comes online, syncs, and ingests Hub A's review into WebStore.
      const statusB = await hubB.syncNow()
      expect(statusB.state).toBe('synced')
      const ingested = storeB.listChangeReviews().get(`seeyousunday:${sha}`)
      expect(ingested).toMatchObject({
        status: 'needs_review',
        note: 'Check church map cluster bounds',
        updated_by_name: 'Kasadis',
      })

      // Both hubs write independent per-person time logs without syncing first (non-overlapping shifts).
      await hubA.appendTimeEntry(
        {
          id: 't-k-1',
          project_id: 'seeyousunday',
          started_at: '2026-12-11T09:00:00.000Z',
          minutes: 45,
          note: 'Checkout test sheet',
        },
        { push: false },
      )
      await hubB.appendTimeEntry(
        {
          id: 't-n-1',
          project_id: 'seeyousunday',
          started_at: '2026-12-11T13:30:00.000Z',
          minutes: 60,
          note: 'Hero CTA spacing',
        },
        { push: false },
      )

      // Hub A pushes, then Hub B rebases cleanly onto Hub A and pushes (zero conflict).
      expect((await hubA.syncNow()).state).toBe('synced')
      expect((await hubB.syncNow()).state).toBe('synced')
      expect((await hubA.syncNow()).state).toBe('synced')

      const allTimeOnA = hubA.readTimeEntries({ projectId: 'seeyousunday', month: '2026-12' })
      expect(allTimeOnA.map((e) => `${e.person_id}:${e.id}`)).toEqual([
        'kasadis:t-k-1',
        'nate:t-n-1',
      ])
      const watermarksOnA = hubA.readWatermarks()
      expect(watermarksOnA.kasadis?.synced_at).toBeTruthy()
      expect(watermarksOnA.nate?.synced_at).toBeTruthy()

      // Explicit watermark advance works and syncs cleanly to peers.
      const advanced = await hubA.writeWatermark('kasadis', '2026-12-11T23:59:59.000Z')
      expect(advanced.synced_at).toBe('2026-12-11T23:59:59.000Z')
      await hubB.syncNow()
      expect(hubB.readWatermarks().kasadis?.synced_at).toBe('2026-12-11T23:59:59.000Z')

      // Frozen snapshot invoices: written once, synced to Hub B, immutable afterwards.
      await hubA.writeInvoice('seeyousunday', 'KG-0001', {
        id: 'KG-0001',
        project_id: 'seeyousunday',
        invoice_number: 'KG-0001',
        issued_at: '2026-12-11T16:00:00.000Z',
        lines: [{ description: 'Checkout', minutes: 105 }],
      })
      await expect(
        hubA.writeInvoice('seeyousunday', 'KG-0001', {
          id: 'KG-0001',
          project_id: 'seeyousunday',
          issued_at: '2026-12-12T00:00:00.000Z',
        }),
      ).rejects.toThrow(/frozen/i)

      await hubB.syncNow()
      const invoicesOnB = hubB.readInvoices('seeyousunday')
      expect(invoicesOnB).toHaveLength(1)
      expect(invoicesOnB[0]?.id).toBe('KG-0001')

      // Shared mockups: HTML/SVG + latest-only PNG capped at maxMockupPngBytes.
      hubA.updateConfig({ maxMockupPngBytes: 64 * 1024 })
      await hubA.writeMockupAsset('seeyousunday', 'checkout.html', '<h1>Checkout</h1>')
      await hubA.writeMockupAsset('seeyousunday', 'preview.png', Buffer.alloc(1024, 0x89))
      await expect(
        hubA.writeMockupAsset('seeyousunday', 'huge.png', Buffer.alloc(70 * 1024, 0x89)),
      ).rejects.toThrow(/exceeds size cap/i)
      await expect(
        hubA.writeMockupAsset('seeyousunday', '../escape.html', '<p>nope</p>'),
      ).rejects.toThrow(/Invalid mockup filename/i)

      await hubB.syncNow()
      const mockupsOnB = hubB.listMockups('seeyousunday')
      expect(mockupsOnB.map((m) => m.filename)).toEqual(['checkout.html', 'preview.png'])
    } finally {
      storeB.close()
    }
  })

  it('encrypts shared .env with age to multiple recipients with zero plaintext in git and decrypts on peer hub', async () => {
    const kasadisKey = generateAgeKeypair()
    const nateKey = generateAgeKeypair()

    const hubA = new CollabStateSync({
      dataDir: join(root, 'hub-age-a'),
      configPath: join(root, 'hub-age-a.json'),
      hostName: 'collab-kasadis-gem',
      allowLocalRepo: true,
      secrets: memorySecrets({ 'aico-collab-age-key': kasadisKey.secretKey }),
    })
    hubA.updateConfig({
      repoUrl: bareRepo,
      personId: 'kasadis',
      ageRecipients: [kasadisKey.publicKey, nateKey.publicKey],
    })

    const hubB = new CollabStateSync({
      dataDir: join(root, 'hub-age-b'),
      configPath: join(root, 'hub-age-b.json'),
      hostName: 'collab-nate-mbp',
      allowLocalRepo: true,
      secrets: memorySecrets({ 'aico-collab-age-key': nateKey.secretKey }),
    })
    hubB.updateConfig({
      repoUrl: bareRepo,
      personId: 'nate',
    })

    const secretPlaintext =
      'STRIPE_TEST_KEY=sk_test_super_secret_987654\nDATABASE_URL=postgres://dev\n'
    const res = await hubA.encryptProjectEnv('seeyousunday', secretPlaintext)
    expect(res.path).toBe('secrets/seeyousunday.env.age')
    expect(res.recipients).toBe(2)

    // Verify ZERO plaintext exists anywhere in the local state clone.
    const encryptedOnDisk = readFileSync(
      join(hubA.getRepoDir(), 'secrets', 'seeyousunday.env.age'),
      'utf8',
    )
    expect(encryptedOnDisk).toContain('-----BEGIN AGE ENCRYPTED FILE-----')
    expect(encryptedOnDisk).not.toContain('sk_test_super_secret_987654')
    expect(existsSync(join(hubA.getRepoDir(), 'secrets', 'seeyousunday.env'))).toBe(false)

    // Peer Hub B pulls and decrypts with Nate's private key from Logins.
    expect((await hubB.syncNow()).state).toBe('synced')
    const decryptedOnB = await hubB.decryptProjectEnv('seeyousunday')
    expect(decryptedOnB).toBe(secretPlaintext)
  })

  it('reports calm off/stale status when remote is unreachable and catches up once reachable again', async () => {
    const hub = new CollabStateSync({
      dataDir: join(root, 'hub-offline'),
      configPath: join(root, 'hub-offline.json'),
      hostName: 'collab-kasadis-gem',
      allowLocalRepo: true,
      secrets: memorySecrets(),
    })
    hub.updateConfig({ repoUrl: bareRepo, personId: 'kasadis' })
    expect((await hub.syncNow()).state).toBe('synced')

    // Simulate remote becoming unreachable by moving bareRepo temporarily.
    const parked = `${bareRepo}.parked`
    renameSync(bareRepo, parked)

    const offlinePull = await hub.syncNow()
    expect(offlinePull.state).toBe('off')
    expect(offlinePull.pendingPush).toBe(false)

    // Local write while offline queues commit calmly as 'stale' without throwing.
    await hub.writeReview({
      projectId: 'seeyousunday',
      sha: 'deadbeef1234567',
      status: 'reviewed',
      note: 'Reviewed offline on flight',
    })
    const queuedStatus = hub.status()
    expect(queuedStatus.state).toBe('stale')
    expect(queuedStatus.pendingPush).toBe(true)

    // Remote returns: next sync pushes queued commit and transitions cleanly to 'synced'.
    renameSync(parked, bareRepo)
    const recovered = await hub.syncNow()
    expect(recovered.state).toBe('synced')
    expect(recovered.pendingPush).toBe(false)
    expect(recovered.lastPushAt).toBeTruthy()
  })
})
