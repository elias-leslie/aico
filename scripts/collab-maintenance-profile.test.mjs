import { execFile, execFileSync, spawnSync } from 'node:child_process'
import { createHash, createPublicKey, generateKeyPairSync, verify } from 'node:crypto'
import {
  chmodSync,
  existsSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  rmSync,
  statSync,
  symlinkSync,
  writeFileSync,
} from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { fileURLToPath } from 'node:url'
import { promisify } from 'node:util'
import { expect, it } from 'vitest'

const run = promisify(execFile)
const script = fileURLToPath(new URL('./collab-maintenance-profile.mjs', import.meta.url))
const guestScript = fileURLToPath(new URL('./collab-maintenance.py', import.meta.url))
const linux = process.platform === 'linux'
const guest = 'collab-test'
const other = 'collab-next'
const browserAudience = 'a'.repeat(64)
const maintenanceAudience = 'b'.repeat(64)
const encode = (value) => JSON.stringify(value) + '\n'

function publicMetadata(host = guest) {
  return {
    target: { host, origin: `https://${host}.example.org`, project: 'test-project' },
    browser: {
      host: `${host}.example.org`,
      teamDomain: 'test.cloudflareaccess.com',
      audience: browserAudience,
    },
    manager: { hub: 'master', email: 'fixture@example.org', audience: maintenanceAudience },
  }
}

function fixture(test) {
  const root = mkdtempSync(join(tmpdir(), 'aico-maintenance-issuer-'))
  const home = join(root, 'hub')
  const directory = join(home, '.config/aico/maintenance')
  const settings = join(directory, 'targets.json')
  const keyPath = join(directory, 'signing.pem')
  const credentials = (name) => join(directory, `${name}.credentials.json`)
  const kit = join(root, 'original kit')
  const release = join(root, 'test-release-key.pem')
  mkdirSync(home)
  mkdirSync(kit)
  const { privateKey, publicKey } = generateKeyPairSync('ed25519')
  writeFileSync(release, privateKey.export({ type: 'pkcs8', format: 'pem' }), { mode: 0o600 })
  const pinnedKey = publicKey.export({ type: 'spki', format: 'der' }).toString('base64')
  writeFileSync(join(kit, 'Updates.json'), encode({ keys: [pinnedKey] }))
  const env = { ...process.env, HOME: home }
  function inputs(value, name) {
    const config = join(root, `${name}.config.json`)
    const out = join(root, `${name}.json`)
    writeFileSync(config, encode(value))
    return {
      out,
      args: [script, '--config', config, '--signing-key', release, '--kit', kit, '--out', out],
    }
  }
  return Promise.resolve()
    .then(() =>
      test({
        root,
        directory,
        settings,
        keyPath,
        credentials,
        kit,
        release,
        publicKey,
        pinnedKey,
        env,
        inputs,
      }),
    )
    .finally(() => rmSync(root, { recursive: true, force: true }))
}

it.runIf(linux)(
  'issues a guest-verifiable profile and waits for a private credential file to register the target',
  () =>
    fixture(({ directory, settings, keyPath, credentials, pinnedKey, env, inputs }) => {
      const metadata = publicMetadata()
      const first = inputs(metadata, 'first')
      const receipt = JSON.parse(
        execFileSync(process.execPath, first.args, { encoding: 'utf8', env }),
      )
      expect(receipt).toMatchObject({
        profile: first.out,
        target: guest,
        registration: 'awaiting-credentials',
      })
      expect(existsSync(settings)).toBe(false)
      expect(statSync(directory).mode & 0o777).toBe(0o700)
      expect(statSync(keyPath).mode & 0o777).toBe(0o600)
      expect(statSync(first.out).mode & 0o777).toBe(0o600)
      const originalKey = readFileSync(keyPath)
      const peer = createPublicKey(originalKey).export({ type: 'spki', format: 'der' })
      expect(receipt.managerFingerprint).toBe(createHash('sha256').update(peer).digest('hex'))
      const peerKey = peer.toString('base64')
      const py = `
import importlib.util, json, sys
from pathlib import Path
m = importlib.util.spec_from_file_location('maintenance', sys.argv[1])
owner = importlib.util.module_from_spec(m)
m.loader.exec_module(owner)
browser, manager = owner.verified_profile(Path(sys.argv[2]).read_bytes(), [sys.argv[3]], sys.argv[4])
print(json.dumps({'browser': browser, 'manager': manager}))
`
      const verified = execFileSync(
        'python3',
        ['-I', '-B', '-c', py, guestScript, first.out, pinnedKey, guest],
        {
          encoding: 'utf8',
        },
      )
      expect(JSON.parse(verified)).toEqual({
        browser: metadata.browser,
        manager: {
          ...metadata.manager,
          guest,
          project: metadata.target.project,
          publicKey: peerKey,
        },
      })

      // Issuance only tests the file's mode and owner. It never needs a credential value.
      writeFileSync(credentials(guest), 'test fixture without credential values', { mode: 0o600 })
      const existing = { ...publicMetadata(other).target, notes: 'keep unrelated fields' }
      writeFileSync(settings, encode([existing]), { mode: 0o600 })
      const second = inputs(metadata, 'second')
      const registered = JSON.parse(execFileSync(process.execPath, second.args, { env }))
      expect(registered.registration).toBe('registered')
      expect(readFileSync(second.out)).toEqual(readFileSync(first.out))
      expect(readFileSync(keyPath)).toEqual(originalKey)
      expect(JSON.parse(readFileSync(settings))).toEqual([existing, metadata.target])
      expect(statSync(settings).mode & 0o777).toBe(0o600)
      const third = inputs(metadata, 'third')
      expect(JSON.parse(execFileSync(process.execPath, third.args, { env })).registration).toBe(
        'registered',
      )
      expect(JSON.parse(readFileSync(settings))).toEqual([existing, metadata.target])
    }),
)

it.runIf(linux)(
  'refuses a distinct existing target, symlinked credentials and reused output names',
  () =>
    fixture(({ root, directory, settings, keyPath, credentials, env, inputs }) => {
      mkdirSync(directory, { recursive: true, mode: 0o700 })
      const basic = publicMetadata()
      const existing = [{ ...basic.target, project: 'different' }]
      const initialTargets = encode(existing)
      writeFileSync(settings, initialTargets, { mode: 0o600 })
      writeFileSync(credentials(guest), '', { mode: 0o600 })
      const conflict = inputs(basic, 'conflict')
      const failed = spawnSync(process.execPath, conflict.args, { encoding: 'utf8', env })
      expect(failed.status).toBe(1)
      expect(failed.stderr).toContain('conflicting maintenance target')
      expect(existsSync(keyPath)).toBe(false)
      expect(existsSync(conflict.out)).toBe(false)
      expect(readFileSync(settings, 'utf8')).toBe(initialTargets)

      const otherFile = join(root, 'unrelated')
      writeFileSync(otherFile, 'unrelated', { mode: 0o600 })
      symlinkSync(otherFile, credentials(other))
      const link = inputs(publicMetadata(other), 'link')
      const noLink = spawnSync(process.execPath, link.args, { encoding: 'utf8', env })
      expect(noLink.status).toBe(1)
      expect(noLink.stderr).toContain('0600 credential file')
      expect(readFileSync(otherFile, 'utf8')).toBe('unrelated')
      expect(existsSync(link.out)).toBe(false)

      writeFileSync(conflict.out, 'existing file')
      const noReplace = spawnSync(process.execPath, conflict.args, { encoding: 'utf8', env })
      expect(noReplace.status).toBe(1)
      expect(noReplace.stderr).toContain('new profile output file')
      expect(readFileSync(conflict.out, 'utf8')).toBe('existing file')
    }),
)

it.runIf(linux)(
  'rejects mismatched or exposed kit keys and malformed public metadata before generating the hub key',
  () =>
    fixture(({ kit, keyPath, release, env, inputs }) => {
      const malformed = publicMetadata()
      malformed.browser.host = [malformed.browser.host]
      const typed = inputs(malformed, 'wrong type')
      expect(spawnSync(process.execPath, typed.args, { encoding: 'utf8', env }).stderr).toContain(
        'exact HTTPS origin',
      )
      const insecure = publicMetadata()
      insecure.manager.audience = insecure.browser.audience
      const shared = inputs(insecure, 'shared audience')
      expect(spawnSync(process.execPath, shared.args, { encoding: 'utf8', env }).stderr).toContain(
        'distinct maintenance audience',
      )
      const signed = inputs(publicMetadata(), 'invalid kit')
      chmodSync(release, 0o644)
      expect(spawnSync(process.execPath, signed.args, { encoding: 'utf8', env }).stderr).toContain(
        'owner-private file',
      )
      chmodSync(release, 0o600)
      writeFileSync(join(kit, 'Updates.json'), encode({ keys: [] }))
      expect(spawnSync(process.execPath, signed.args, { encoding: 'utf8', env }).stderr).toContain(
        'pinned keys',
      )
      expect(existsSync(keyPath)).toBe(false)
      expect(existsSync(signed.out)).toBe(false)
    }),
)

it.runIf(linux)(
  'serializes issuers so concurrent targets use one hub key and both are preserved',
  () =>
    fixture(async ({ directory, settings, credentials, publicKey, env, inputs }) => {
      mkdirSync(directory, { recursive: true, mode: 0o700 })
      writeFileSync(credentials(guest), '', { mode: 0o600 })
      writeFileSync(credentials(other), '', { mode: 0o600 })
      const first = inputs(publicMetadata(), 'parallel-first')
      const second = inputs(publicMetadata(other), 'parallel-second')
      const results = await Promise.all(
        [first, second].map(({ args }) => run(process.execPath, args, { env })),
      )
      expect(results.map(({ stdout }) => JSON.parse(stdout).registration)).toEqual([
        'registered',
        'registered',
      ])
      const profiles = [first, second].map(({ out }) => JSON.parse(readFileSync(out)))
      for (const { payload, signature } of profiles) {
        expect(
          verify(
            null,
            Buffer.from(`aico-maintenance-profile-v1\n${payload}`),
            publicKey,
            Buffer.from(signature, 'base64'),
          ),
        ).toBe(true)
      }
      const managerPins = profiles.map(({ payload }) => JSON.parse(payload).manager.publicKey)
      expect(managerPins[0]).toBe(managerPins[1])
      expect(
        JSON.parse(readFileSync(settings))
          .map(({ host }) => host)
          .sort(),
      ).toEqual([guest, other].sort())
    }),
)
