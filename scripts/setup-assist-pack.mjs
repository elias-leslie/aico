#!/usr/bin/env node
// Create a private, single-device handoff. Nothing here publishes it or grants new access.
import { execFileSync } from 'node:child_process'
import { createHash, createPrivateKey, createPublicKey, sign, verify } from 'node:crypto'
import { lstatSync, mkdirSync, readFileSync, writeFileSync } from 'node:fs'
import { basename, join, resolve } from 'node:path'
import { parseArgs } from 'node:util'

class PackError extends Error {}
const usage = `node scripts/setup-assist-pack.mjs --kit ORIGINAL_KIT_DIR --channel SIGNED_RELEASE_DIR
  --invite PUBLIC_INVITATION --vm NAME --login GITHUB_USER --signing-key FILE --out NEW_DIR
Use the guest's original kit and a project invitation for that exact device.
The new folder contains a private Mac ZIP. No credentials are bundled or sent.`

const hash = (bytes) => createHash('sha256').update(bytes).digest('hex')
function check(ok, message) {
  if (!ok) throw new PackError(message)
}

function pack(args) {
  const { kit, channel, invite, vm, login, out } = args
  check([kit, channel, invite, vm, login, out, args['signing-key']].every(Boolean), usage)
  check(/^[a-zA-Z0-9][a-zA-Z0-9-]*$/.test(login), 'Check the GitHub login.')
  const original = JSON.parse(readFileSync(join(kit, 'Updates.json')))
  const meta = lstatSync(args['signing-key'])
  check(
    meta.isFile() && !(meta.mode & 0o077) && meta.uid === process.getuid(),
    'Use a private signing key.',
  )
  const signer = createPrivateKey(readFileSync(args['signing-key']))
  const pub = createPublicKey(signer)
  check(
    pub.asymmetricKeyType === 'ed25519' &&
      original.keys.includes(pub.export({ format: 'der', type: 'spki' }).toString('base64')),
    'The signing key differs from the original kit.',
  )
  const manifest = readFileSync(join(channel, 'collab-release.json'))
  const { payload: body, signature: sig } = JSON.parse(manifest)
  check(
    verify(null, Buffer.from('aico-collab-release-v1\n' + body), pub, Buffer.from(sig, 'base64')),
    'The release signature is invalid.',
  )
  const release = JSON.parse(body)
  check(
    release.format === 'aico-collab-release-v1' && /^[0-9a-f]{64}$/.test(release.sha256),
    'Invalid release.',
  )
  const archive = release.sha256 + '.tar.gz'
  const bytes = readFileSync(join(channel, archive))
  check(
    hash(bytes) === release.sha256 && bytes.length === release.size,
    'The release archive changed.',
  )

  const invitation = readFileSync(invite)
  const parsed = JSON.parse(invitation)
  const [project] = Object.keys(parsed.projects)
  const row = parsed.projects[project]
  const exact = (obj, keys) => Object.keys(obj).every((k) => keys.includes(k))
  const repo = /^https:\/\/github\.com\/([a-zA-Z0-9._-]+\/[a-zA-Z0-9._-]+)$/.exec(row.repoUrl)?.[1]
  const device = row.devices[vm]
  const hub = Object.values(row.devices).find((d) => d.hubUrl)?.hubUrl
  check(
    repo &&
      Number.isSafeInteger(row.repoId) &&
      row.repoId > 0 &&
      new URL(hub).origin === hub &&
      hub.startsWith('https://') &&
      device?.role === 'editor' &&
      device.authors.includes(row.owner) &&
      exact(parsed, ['projects']) &&
      exact(parsed.projects, [project]) &&
      exact(row.members, []) &&
      exact(row, ['repoUrl', 'repoId', 'patLoginName', 'owner', 'members', 'devices']) &&
      Object.values(row.devices).every((d) =>
        exact(d, ['publicKey', 'hubUrl', 'role', 'authors', 'expiresAt']),
      ),
    'Use a public invitation for this device. Private configuration files cannot be packaged.',
  )
  const code = hash(JSON.stringify(parsed)).slice(0, 16).toUpperCase().match(/.{4}/g).join('-')
  const user = JSON.parse(
    execFileSync('gh', ['api', '--hostname', 'github.com', 'users/' + login], {
      stdio: ['ignore', 'pipe', 'ignore'],
    }),
  )
  check(
    user.login === login && Number.isSafeInteger(user.id) && user.id > 0,
    'Check the GitHub account.',
  )
  const script = (name) => readFileSync(new URL(name, import.meta.url))
  const files = {
    'setup-assist-guest.mjs': script('setup-assist-guest.mjs'),
    'project-records.json': invitation,
    'collab-release.json': manifest,
    [archive]: bytes,
  }
  const helper = script('setup-assist.mjs')
  const payload = JSON.stringify({
    format: 'aico-setup-connect-v1',
    hub,
    project,
    vm,
    kit: basename(resolve(kit)),
    login,
    accountId: user.id,
    repo,
    repoId: row.repoId,
    code,
    helperSha256: hash(helper),
    files: Object.fromEntries(Object.entries(files).map(([name, data]) => [name, hash(data)])),
  })
  const signature = sign(null, Buffer.from('aico-setup-connect-v1\n' + payload), signer).toString(
    'base64',
  )
  const items = {
    ...files,
    'connect.json': JSON.stringify({ payload, signature }) + '\n',
    'setup-assist-connect.mjs': script('setup-assist-connect.mjs'),
    'setup-assist.mjs': helper,
    'Connect.command':
      '#!/bin/bash\nset -eu\nexport PATH="$PATH:/opt/homebrew/bin:/usr/local/bin"\ncd -- "$(dirname -- "$0")"\nexec node ./setup-assist-connect.mjs\n',
  }
  mkdirSync(out, { mode: 0o700 })
  for (const [name, content] of Object.entries(items))
    writeFileSync(join(out, name), content, {
      flag: 'wx',
      mode: name === 'Connect.command' ? 0o700 : 0o600,
    })
  const zip = 'Connect.zip'
  execFileSync('python3', ['-I', '-m', 'zipfile', '-c', zip, ...Object.keys(items)], {
    cwd: out,
    stdio: 'ignore',
  })
  return {
    project,
    vm,
    login,
    repo,
    sequence: release.sequence,
    zip: join(out, zip),
    sha256: hash(readFileSync(join(out, zip))),
  }
}

try {
  process.umask(0o077)
  const options = Object.fromEntries(
    ['kit', 'channel', 'invite', 'vm', 'login', 'signing-key', 'out'].map((k) => [
      k,
      { type: 'string' },
    ]),
  )
  const { values } = parseArgs({ options: { ...options, help: { type: 'boolean' } } })
  console.log(values.help ? usage : JSON.stringify(pack(values)))
} catch (error) {
  // Parser and tool diagnostics may include private input.
  console.error(
    error instanceof PackError
      ? error.message
      : 'Could not package the connection. Check the invitation, original kit, release, GitHub account and output folder.',
  )
  process.exitCode = 1
}
