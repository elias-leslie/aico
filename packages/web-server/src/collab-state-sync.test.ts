import { execFileSync } from 'node:child_process'
import {
  chmodSync,
  existsSync,
  mkdtempSync,
  readFileSync,
  renameSync,
  rmSync,
  writeFileSync,
} from 'node:fs'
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

  it('restricts HTTPS repo validation to https://github.com and scopes PAT extraHeader strictly to that origin (#11)', async () => {
    // Reject arbitrary HTTPS hosts, lookalike hostnames, custom ports, and queries/fragments
    expect(() => validateStateRepoUrl('https://evil.example/org/repo.git')).toThrow(/github\.com/i)
    expect(() => validateStateRepoUrl('https://github.com.evil.com/org/repo.git')).toThrow(
      /github\.com/i,
    )
    expect(() => validateStateRepoUrl('https://github.com:8443/org/repo.git')).toThrow(
      /github\.com/i,
    )
    expect(() => validateStateRepoUrl('https://github.com/org/repo.git?foo=1')).toThrow(/query/i)
    expect(() => validateStateRepoUrl('https://github.com/only-owner')).toThrow(/owner and repo/i)
    expect(() => validateStateRepoUrl('https://github.com/org/a/b')).toThrow(/owner and repo/i)
    expect(validateStateRepoUrl('https://github.com/elias-leslie/aico-collab-state.git')).toBe(
      'https://github.com/elias-leslie/aico-collab-state.git',
    )

    // Verify Git auth header key is strictly scoped to http.https://github.com/.extraHeader (NEVER unscoped http.extraheader).
    const logFile = join(root, 'git-env.log')
    const fakeGit = join(root, 'fake-git.sh')
    writeFileSync(
      fakeGit,
      `#!/usr/bin/env bash
if [[ "$*" == *"ls-remote"* || "$*" == *"fetch"* ]]; then
  printf 'COUNT=%s|KEY0=%s|VAL0=%s\\n' "\${GIT_CONFIG_COUNT:-}" "\${GIT_CONFIG_KEY_0:-}" "\${GIT_CONFIG_VALUE_0:-}" >> "${logFile}"
  exit 1
fi
exec git "$@"
`,
      { mode: 0o755 },
    )
    chmodSync(fakeGit, 0o755)

    const syncer = new CollabStateSync({
      dataDir: join(root, 'hub-auth-scope'),
      configPath: join(root, 'hub-auth-scope.json'),
      hostName: 'collab-kasadis-gem',
      gitBin: fakeGit,
      secrets: memorySecrets({ 'aico-collab-state-pat': 'ghp_testtoken12345' }),
    })
    syncer.updateConfig({ repoUrl: 'https://github.com/elias-leslie/aico-collab-state.git' })
    await syncer.syncNow()

    const captured = readFileSync(logFile, 'utf8')
    expect(captured).toContain(
      'COUNT=1|KEY0=http.https://github.com/.extraHeader|VAL0=AUTHORIZATION: basic ',
    )
    expect(captured).not.toContain('KEY0=http.extraheader')
  })

  it('isolates checkouts per (repoUrl, branch) and never pushes previous repo history when switching repos (#10)', async () => {
    const repoA = join(root, 'repo-a.git')
    const repoB = join(root, 'repo-b.git')
    execFileSync('git', ['init', '--bare', '-b', 'main', repoA], { stdio: 'pipe' })
    execFileSync('git', ['init', '--bare', '-b', 'main', repoB], { stdio: 'pipe' })

    const hub = new CollabStateSync({
      dataDir: join(root, 'hub-switch'),
      configPath: join(root, 'hub-switch.json'),
      hostName: 'collab-kasadis-gem',
      allowLocalRepo: true,
      secrets: memorySecrets(),
    })

    // Write sensitive billing entry to Repo A (even with an unpushed local commit pending!).
    hub.updateConfig({ repoUrl: repoA, branch: 'main', personId: 'kasadis' })
    const dirA = hub.getRepoDir()
    await hub.appendTimeEntry(
      {
        id: 'secret-a-1',
        project_id: 'client-a',
        started_at: '2026-12-01T10:00:00.000Z',
        minutes: 60,
        note: 'Confidential Client A billing',
      },
      { push: false },
    )
    expect(hub.status().pendingPush).toBe(true)

    // Switch to brand-new empty Repo B -> must use isolated checkout and NEVER push Repo A history!
    hub.updateConfig({ repoUrl: repoB, branch: 'main', personId: 'kasadis' })
    const dirB = hub.getRepoDir()
    expect(dirB).not.toBe(dirA)
    expect(hub.status().pendingPush).toBe(false)

    const statusB = await hub.syncNow()
    expect(statusB.state).toBe('synced')
    expect(hub.readTimeEntries()).toEqual([])

    // Verify bare Repo B has ZERO refs / ZERO commits leaked from Repo A!
    const refsB = execFileSync('git', ['--git-dir', repoB, 'for-each-ref'], {
      encoding: 'utf8',
    }).trim()
    expect(refsB).toBe('')

    // Switching branches on Repo A also uses an isolated checkout directory.
    hub.updateConfig({ repoUrl: repoA, branch: 'staging' })
    expect(hub.getRepoDir()).not.toBe(dirA)
    expect(hub.getRepoDir()).not.toBe(dirB)

    // Switching repos while a syncNow() is actively in-flight serializes cleanly and never leaks A into C.
    const repoC = join(root, 'repo-c.git')
    execFileSync('git', ['init', '--bare', '-b', 'main', repoC], { stdio: 'pipe' })
    const slowGit = join(root, 'slow-git.sh')
    writeFileSync(
      slowGit,
      `#!/usr/bin/env bash
if [[ "$*" == *"fetch"* ]]; then
  sleep 0.15
fi
exec git "$@"
`,
      { mode: 0o755 },
    )
    chmodSync(slowGit, 0o755)
    const hubRace = new CollabStateSync({
      dataDir: join(root, 'hub-race'),
      configPath: join(root, 'hub-race.json'),
      hostName: 'collab-kasadis-gem',
      gitBin: slowGit,
      allowLocalRepo: true,
      secrets: memorySecrets(),
    })
    hubRace.updateConfig({ repoUrl: repoA, branch: 'main', personId: 'kasadis' })
    await hubRace.appendTimeEntry(
      {
        id: 'race-a-1',
        project_id: 'client-a',
        started_at: '2026-12-01T10:00:00.000Z',
        minutes: 30,
      },
      { push: false },
    )
    const inFlightSync = hubRace.syncNow()
    // Switch config to empty repoC while repoA sync is mid-fetch!
    hubRace.updateConfig({ repoUrl: repoC, branch: 'main', personId: 'kasadis' })
    const nextSync = hubRace.syncNow()
    await Promise.all([inFlightSync, nextSync])

    const refsC = execFileSync('git', ['--git-dir', repoC, 'for-each-ref'], {
      encoding: 'utf8',
    }).trim()
    expect(refsC).toBe('')
  })

  it('resolves expense revisions by monotonic updated_at (tombstones winning ties) before date sorting (#19)', async () => {
    const hub = new CollabStateSync({
      dataDir: join(root, 'hub-exp-order'),
      configPath: join(root, 'hub-exp-order.json'),
      hostName: 'collab-kasadis-gem',
      allowLocalRepo: true,
      secrets: memorySecrets(),
    })
    hub.updateConfig({ repoUrl: bareRepo, personId: 'kasadis' })

    // Create on Jan 20, move earlier to Jan 10, then delete at Jan 10 (and even same-timestamp tie!).
    await hub.appendExpense(
      {
        id: 'exp-move-del',
        project_id: 'seeyousunday',
        user_email: 'kasadis@example.com',
        incurred_on: '2026-01-20',
        description: 'Moved expense',
        amount_cents: 2_500,
        status: 'draft',
        updated_at: '2026-01-20T10:00:00.000Z',
      },
      { push: false },
    )
    await hub.appendExpense(
      {
        id: 'exp-move-del',
        project_id: 'seeyousunday',
        user_email: 'kasadis@example.com',
        incurred_on: '2026-01-10',
        description: 'Moved expense',
        amount_cents: 2_500,
        status: 'draft',
        updated_at: '2026-01-20T10:05:00.000Z',
      },
      { push: false },
    )
    await hub.appendExpense(
      {
        id: 'exp-move-del',
        project_id: 'seeyousunday',
        user_email: 'kasadis@example.com',
        incurred_on: '2026-01-10',
        description: 'Moved expense',
        amount_cents: 2_500,
        status: 'draft',
        deleted: true,
        updated_at: '2026-01-20T10:05:00.000Z', // Tie with live edit -> tombstone wins!
      },
      { push: false },
    )

    // Cross-month move (Feb 05 -> Jan 15 -> deleted) also stays deleted.
    await hub.appendExpense(
      {
        id: 'exp-cross-month',
        project_id: 'seeyousunday',
        user_email: 'kasadis@example.com',
        incurred_on: '2026-02-05',
        description: 'Cross-month expense',
        amount_cents: 4_000,
        status: 'draft',
        updated_at: '2026-02-05T10:00:00.000Z',
      },
      { push: false },
    )
    await hub.appendExpense(
      {
        id: 'exp-cross-month',
        project_id: 'seeyousunday',
        user_email: 'kasadis@example.com',
        incurred_on: '2026-01-15',
        description: 'Cross-month expense',
        amount_cents: 4_000,
        status: 'draft',
        deleted: true,
        updated_at: '2026-02-05T10:10:00.000Z',
      },
      { push: false },
    )

    const resolved = hub.readExpenses({ projectId: 'seeyousunday' })
    expect(resolved).toHaveLength(2)
    expect(resolved.every((e) => e.deleted === true)).toBe(true)
  })

  it('never advances billing watermarks on review/mockup writes or unpublished offline billing commits (#24)', async () => {
    const hub = new CollabStateSync({
      dataDir: join(root, 'hub-wm'),
      configPath: join(root, 'hub-wm.json'),
      hostName: 'collab-kasadis-gem',
      allowLocalRepo: true,
      secrets: memorySecrets(),
    })
    hub.updateConfig({ repoUrl: bareRepo, personId: 'kasadis' })

    // 1. Review and mockup writes MUST NOT create or advance billing watermarks.
    await hub.writeReview({
      projectId: 'seeyousunday',
      sha: '1122334455667788',
      status: 'reviewed',
      note: 'Looks good',
    })
    await hub.writeMockupAsset('seeyousunday', 'hero.html', '<p>Hi</p>')
    expect(hub.readWatermarks()).toEqual({})

    // 2. Unpublished local billing entry (push: false or remote offline) MUST NOT advance watermark.
    const parked = `${bareRepo}.offline`
    renameSync(bareRepo, parked)
    await hub.appendTimeEntry({
      id: 'offline-t-1',
      project_id: 'seeyousunday',
      user_email: 'kasadis@example.com',
      started_at: '2026-12-10T10:00:00.000Z',
      minutes: 30,
      note: 'Offline entry',
    })
    expect(hub.status().state).toBe('stale')
    expect(hub.readWatermarks()).toEqual({})

    // 3. Once remote is back and syncNow publishes the billing commit, watermark advances!
    renameSync(parked, bareRepo)
    const synced = await hub.syncNow()
    expect(synced.state).toBe('synced')
    const wms = Object.values(hub.readWatermarks())
    expect(wms).toHaveLength(1)
    expect(wms[0]?.email).toBe('kasadis@example.com')
  })

  it('caches immutable raw reviews and invalidates on writeReview, incoming sync, repo switch, and nested file replacement', async () => {
    const bareRepoCache = join(root, 'remote-cache.git')
    const bareRepo2 = join(root, 'remote-cache-2.git')
    execFileSync('git', ['init', '--bare', '-b', 'main', bareRepoCache], { stdio: 'pipe' })
    execFileSync('git', ['init', '--bare', '-b', 'main', bareRepo2], { stdio: 'pipe' })

    const hubA = new CollabStateSync({
      dataDir: join(root, 'cache-a'),
      configPath: join(root, 'cache-a.json'),
      hostName: 'hub-a',
      allowLocalRepo: true,
    })
    const hubB = new CollabStateSync({
      dataDir: join(root, 'cache-b'),
      configPath: join(root, 'cache-b.json'),
      hostName: 'hub-b',
      allowLocalRepo: true,
    })
    hubA.updateConfig({ repoUrl: bareRepoCache, personId: 'kasadis' })
    hubB.updateConfig({ repoUrl: bareRepoCache, personId: 'nate' })

    const sha = 'a1b2c3d4e5f6a1b2'
    await hubA.writeReview({
      projectId: 'seeyousunday',
      sha,
      status: 'needs_review',
      note: 'Initial review',
      updatedAt: '2026-12-10T10:00:00.000Z',
    })

    // First read populates immutable cache; mutating the returned Map cannot poison cache.
    const first = hubA.readReviews()
    const entry = first.get(`seeyousunday:${sha}`)
    expect(entry).toMatchObject({ status: 'needs_review', note: 'Initial review' })
    expect(Object.isFrozen(entry)).toBe(true)
    first.clear()
    expect(hubA.readReviews().get(`seeyousunday:${sha}`)).toMatchObject({
      status: 'needs_review',
      note: 'Initial review',
    })

    // 1. Local writeReview invalidates cache immediately.
    await hubA.writeReview({
      projectId: 'seeyousunday',
      sha,
      status: 'reviewed',
      note: 'Approved locally',
      updatedAt: '2026-12-10T10:05:00.000Z',
    })
    expect(hubA.readReviews().get(`seeyousunday:${sha}`)).toMatchObject({
      status: 'reviewed',
      note: 'Approved locally',
    })

    // 2. Incoming sync invalidates cache immediately.
    await hubB.syncNow()
    expect(hubB.readReviews().get(`seeyousunday:${sha}`)).toMatchObject({
      status: 'reviewed',
      note: 'Approved locally',
    })
    await hubB.writeReview({
      projectId: 'seeyousunday',
      sha,
      status: 'needs_review',
      note: 'Follow-up from Nate',
      updatedAt: '2026-12-10T10:10:00.000Z',
    })
    await hubA.syncNow()
    expect(hubA.readReviews().get(`seeyousunday:${sha}`)).toMatchObject({
      status: 'needs_review',
      note: 'Follow-up from Nate',
    })

    // 3. Direct out-of-band nested file replacement (atomic rename & same-dir overwrite) invalidates cache.
    const nestedFile = join(hubA.getRepoDir(), 'reviews', 'seeyousunday', sha, 'nate.json')
    const tmpNested = `${nestedFile}.tmp`
    writeFileSync(
      tmpNested,
      JSON.stringify({
        schema_version: 1,
        project_id: 'seeyousunday',
        sha,
        change_key: `seeyousunday:${sha}`,
        person_id: 'nate',
        status: 'reviewed',
        note: 'Replaced out-of-band',
        updated_by_email: 'nate@example.com',
        updated_by_name: 'Nate',
        updated_at: '2026-12-10T10:15:00.000Z',
      }),
    )
    renameSync(tmpNested, nestedFile)
    expect(hubA.readReviews().get(`seeyousunday:${sha}`)).toMatchObject({
      status: 'reviewed',
      note: 'Replaced out-of-band',
    })

    // 4. Switching repo target clears stale reviews from previous checkout.
    hubA.updateConfig({ repoUrl: bareRepo2, personId: 'kasadis' })
    expect(hubA.readReviews().size).toBe(0)
  })
})
