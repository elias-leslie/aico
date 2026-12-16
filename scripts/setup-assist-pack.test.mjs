// st check vitest -- --config scripts/vitest.config.mjs scripts/setup-assist-pack.test.mjs
import { spawnSync } from 'node:child_process'
import { createHash, generateKeyPairSync, sign, verify } from 'node:crypto'
import { copyFileSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { expect, it, onTestFinished } from 'vitest'

const sha = (v) => createHash('sha256').update(v).digest('hex')
function fixture() {
  const dir = mkdtempSync(join(tmpdir(), 'assist-pack-'))
  onTestFinished(() => rmSync(dir, { recursive: true, force: true }))
  const file = (name) => join(dir, name)
  const write = (name, value, mode = 0o600) => writeFileSync(file(name), value, { mode })
  const { privateKey, publicKey } = generateKeyPairSync('ed25519')
  write('key', privateKey.export({ format: 'pem', type: 'pkcs8' }))
  mkdirSync(file('Mac-kit'))
  write(
    'Mac-kit/Updates.json',
    JSON.stringify({
      keys: [publicKey.export({ format: 'der', type: 'spki' }).toString('base64')],
    }),
  )
  const project = {
    repoUrl: 'https://github.com/example/work',
    repoId: 12,
    owner: 'member',
    members: {},
    devices: {
      'collab-mac': { role: 'editor', authors: ['member'], publicKey: 'fake' },
      hub: { hubUrl: 'https://aico.example.test' },
    },
  }
  const invite = { projects: { work: project } }
  write('invite', JSON.stringify(invite))
  const archive = sha('sample') + '.tar.gz'
  write(archive, 'sample')
  const payload = JSON.stringify({
    format: 'aico-collab-release-v1',
    sha256: sha('sample'),
    size: 6,
    sequence: 4,
  })
  const signature = sign(
    null,
    Buffer.from('aico-collab-release-v1\n' + payload),
    privateKey,
  ).toString('base64')
  write('collab-release.json', JSON.stringify({ payload, signature }))
  write('gh', `#!/bin/sh\nprintf '%s' '{"login":"member","id":321}'\n`, 0o700)
  for (const name of ['setup-assist', 'setup-assist-connect', 'setup-assist-guest'])
    write(name + '.mjs', '// test code')
  copyFileSync(new URL('./setup-assist-pack.mjs', import.meta.url), file('pack.mjs'))
  const run = () =>
    spawnSync(
      process.execPath,
      [
        'pack.mjs',
        '--kit',
        'Mac-kit',
        '--invite',
        'invite',
        '--channel',
        dir,
        '--vm',
        'collab-mac',
        '--login',
        'member',
        '--signing-key',
        'key',
        '--out',
        'result',
      ],
      { cwd: dir, encoding: 'utf8', env: { PATH: dir + ':' + process.env.PATH } },
    )
  return { run, file, write, publicKey, archive, project, invite }
}

it('binds the guest, account and only the public invitation to a signed local release', () => {
  const { run, file, publicKey, archive } = fixture()
  const res = run()
  expect(res.status, res.stderr).toBe(0)
  const { payload, signature } = JSON.parse(readFileSync(file('result/connect.json')))
  expect(
    verify(
      null,
      Buffer.from('aico-setup-connect-v1\n' + payload),
      publicKey,
      Buffer.from(signature, 'base64'),
    ),
  ).toBe(true)
  const plan = JSON.parse(payload)
  expect(plan).toMatchObject({
    login: 'member',
    accountId: 321,
    repoId: 12,
    project: 'work',
    vm: 'collab-mac',
    helperSha256: sha('// test code'),
  })
  expect(Object.keys(plan.files).sort()).toEqual(
    [archive, 'collab-release.json', 'setup-assist-guest.mjs', 'project-records.json'].sort(),
  )
  for (const [name, sum] of Object.entries(plan.files))
    expect(sha(readFileSync(file('result/' + name)))).toBe(sum)
  expect(sha(readFileSync(file('result/Connect.zip')))).toBe(JSON.parse(res.stdout).sha256)
  expect(run().status).toBe(1)
})
it('rejects changed release bytes, other devices and nonempty membership without printing private input', () => {
  const { run, write, archive, invite, project } = fixture()
  project.members = { 'private-address': { author: 'member' } }
  write('invite', JSON.stringify(invite))
  const result = run()
  expect(result.status).toBe(1)
  expect(result.stderr).not.toContain('private-address')
  project.members = {}
  project.devices['collab-mac'].authors = ['other']
  write('invite', JSON.stringify(invite))
  expect(run().status).toBe(1)
  project.devices['collab-mac'].authors = ['member']
  write('invite', JSON.stringify(invite))
  write(archive, 'incorrect')
  expect(run().status).toBe(1)
})
