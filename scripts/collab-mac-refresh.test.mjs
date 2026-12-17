import { execFileSync, spawnSync } from 'node:child_process'
import { createHash, generateKeyPairSync, verify } from 'node:crypto'
import {
  copyFileSync,
  existsSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  rmSync,
  writeFileSync,
} from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { expect, it } from 'vitest'

const hash = (bytes) => createHash('sha256').update(bytes).digest('hex')

it('signs only the committed Mac companion files against the original kit key', () => {
  const root = mkdtempSync(join(tmpdir(), 'aico-mac-refresh-'))
  try {
    const cwd = join(root, 'source')
    const kit = join(root, 'original kit')
    const out = join(root, 'new refresh')
    const privateKeyPath = join(root, 'signer.pem')
    const { privateKey, publicKey } = generateKeyPairSync('ed25519')
    writeFileSync(privateKeyPath, privateKey.export({ type: 'pkcs8', format: 'pem' }), {
      mode: 0o600,
    })
    mkdirSync(kit)
    const original = JSON.stringify({
      keys: [publicKey.export({ type: 'spki', format: 'der' }).toString('base64')],
    })
    writeFileSync(join(kit, 'Updates.json'), original)
    writeFileSync(join(kit, 'mac-local-state.json'), 'must never travel')
    mkdirSync(join(cwd, 'scripts'), { recursive: true })
    mkdirSync(join(cwd, 'native/lima-host'), { recursive: true })
    copyFileSync(
      new URL('./collab-mac-refresh.mjs', import.meta.url),
      join(cwd, 'scripts/pack.mjs'),
    )
    writeFileSync(join(cwd, 'native/lima-host/AicoMenu.swift'), 'committed menu\n')
    writeFileSync(join(cwd, 'native/lima-host/install-menu.sh'), 'committed installer\n')
    const helper = join(cwd, 'scripts/setup-assist.mjs')
    writeFileSync(join(cwd, 'scripts/setup-assist-route.mjs'), 'committed route\n')
    writeFileSync(join(kit, 'connector.json'), 'never include device state')
    writeFileSync(helper, 'committed helper\n')
    const git = (...args) =>
      execFileSync('git', args, {
        cwd,
        env: { ...process.env, GIT_CONFIG_GLOBAL: '/dev/null' },
        encoding: 'utf8',
        stdio: ['ignore', 'pipe', 'pipe'],
      }).trim()
    git('init', '--quiet')
    git('add', '.')
    git('-c', 'user.name=Test', '-c', 'user.email=test@example.invalid', 'commit', '-qm', 'Fixture')
    const commit = git('rev-parse', 'HEAD')
    writeFileSync(helper, 'uncommitted helper\n')
    const args = [
      join(cwd, 'scripts/pack.mjs'),
      '--commit',
      commit,
      '--kit',
      kit,
      '--guest',
      'collab-test',
      '--signing-key',
      privateKeyPath,
      '--out',
      out,
    ]
    const result = JSON.parse(execFileSync(process.execPath, args, { encoding: 'utf8' }))
    const expectedFiles = [
      'AicoMenu.swift',
      'install-menu.sh',
      'setup-assist.mjs',
      'setup-assist-route.mjs',
      'READ-ME.md',
      'SHA256SUMS',
      'SHA256SUMS.sig',
    ]
    const inspectZip = [
      '-I',
      '-c',
      'import hashlib,json,sys,zipfile; z=zipfile.ZipFile(sys.argv[1]); print(json.dumps({name:hashlib.sha256(z.read(name)).hexdigest() for name in z.namelist()}))',
      result.zip,
    ]
    const archive = JSON.parse(execFileSync('python3', inspectZip, { encoding: 'utf8' }))
    expect(archive).toEqual(
      Object.fromEntries(expectedFiles.map((file) => [file, hash(readFileSync(join(out, file)))])),
    )
    expect(archive['setup-assist.mjs']).toBe(hash('committed helper\n'))
    expect(archive['setup-assist-route.mjs']).toBe(hash('committed route\n'))
    expect(readFileSync(join(out, 'READ-ME.md'), 'utf8')).toContain('--guest collab-test --stop')
    expect(readFileSync(join(out, 'READ-ME.md'), 'utf8')).toContain('--guest collab-test --resume')
    const instructions = readFileSync(join(out, 'READ-ME.md'), 'utf8')
    expect(instructions).toContain('exact `--approve` command printed by the inspection')
    expect(instructions).not.toContain('--approve FINGERPRINT')
    expect(readFileSync(join(out, 'READ-ME.md'), 'utf8')).toContain(
      'Reload the signed-in Setup Assist tab',
    )
    expect(archive['AicoMenu.swift']).toBe(hash('committed menu\n'))
    expect(readFileSync(join(kit, 'Updates.json'), 'utf8')).toBe(original)
    expect(readFileSync(join(out, 'READ-ME.md'), 'utf8')).toContain('--guest collab-test --refresh')
    const sums = readFileSync(join(out, 'SHA256SUMS'))
    expect(sums.toString()).toBe(
      expectedFiles
        .slice(0, 5)
        .map((name) => `${archive[name]}  ${name}\n`)
        .join(''),
    )
    expect(result.manifestSha256).toBe(hash(sums))
    expect(result.sha256).toBe(hash(readFileSync(result.zip)))
    expect(verify(null, sums, publicKey, readFileSync(join(out, 'SHA256SUMS.sig')))).toBe(true)
    expect(spawnSync(process.execPath, args).status).toBe(1)

    const wrong = generateKeyPairSync('ed25519').privateKey
    writeFileSync(privateKeyPath, wrong.export({ type: 'pkcs8', format: 'pem' }))
    const wrongOut = join(root, 'wrong key')
    const failed = spawnSync(process.execPath, [...args.slice(0, -1), wrongOut], {
      encoding: 'utf8',
    })
    expect(failed.status).toBe(1)
    expect(failed.stderr).toContain('original kit’s pinned keys')
    expect(existsSync(wrongOut)).toBe(false)
  } finally {
    rmSync(root, { recursive: true, force: true })
  }
})
