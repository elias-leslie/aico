#!/usr/bin/env node
import { execFileSync } from 'node:child_process'
import {
  createHash,
  createPrivateKey,
  createPublicKey,
  generateKeyPairSync,
  randomUUID,
  sign,
} from 'node:crypto'
import {
  closeSync,
  constants,
  fstatSync,
  fsyncSync,
  linkSync,
  lstatSync,
  mkdirSync,
  openSync,
  readFileSync,
  realpathSync,
  renameSync,
  unlinkSync,
  writeFileSync,
} from 'node:fs'
import { homedir } from 'node:os'
import { basename, dirname, join, resolve } from 'node:path'
import { parseArgs } from 'node:util'

const format = 'aico-maintenance-profile-v1'
const guestPattern = /^collab-[a-z0-9][a-z0-9-]{0,24}$/
const labelPattern = /^[a-z0-9][a-z0-9._-]{0,79}$/
const dnsLabel = '[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?'
const dnsName = new RegExp(`^${dnsLabel}(?:\\.${dnsLabel})+$`)
const teamDomain = new RegExp(`^${dnsLabel}\\.cloudflareaccess\\.com$`)
const audience = /^[a-f0-9]{64}$/
const email = /^[!-~]{1,64}@[A-Za-z0-9.-]{1,189}$/
const usage = `node scripts/collab-maintenance-profile.mjs --config PUBLIC_METADATA.json
  --signing-key FILE --kit ORIGINAL_KIT_DIR --out NEW_PROFILE.json
Run as the Aico user on the original Linux hub. Use the trusted kit signing key.
Metadata must contain target {host, origin, project}, browser {host, teamDomain, audience},
and manager {hub, email, audience}. The two Access audiences must be distinct.
The hub reuses or creates its own private maintenance key. The public target is saved
only when its owner-private credential file already exists. The profile contains public metadata.`

class Problem extends Error {}

function requireValue(condition, message) {
  if (!condition) throw new Problem(message)
}

function matches(pattern, value) {
  return typeof value === 'string' && value === value.trim() && pattern.test(value)
}

function record(value) {
  return value !== null && typeof value === 'object' && !Array.isArray(value)
}

function fields(value, names, message) {
  requireValue(
    record(value) &&
      Object.keys(value).length === names.length &&
      names.every((name) => Object.hasOwn(value, name)),
    message,
  )
}

function validTarget(target) {
  if (
    !record(target) ||
    !matches(guestPattern, target.host) ||
    !matches(labelPattern, target.project)
  )
    return false
  if (typeof target.origin !== 'string' || !URL.canParse(target.origin)) return false
  const url = new URL(target.origin)
  return (
    url.origin === target.origin &&
    url.protocol === 'https:' &&
    url.port === '' &&
    url.hostname.startsWith(`${target.host}.`) &&
    url.hostname.length <= 253 &&
    matches(dnsName, url.hostname)
  )
}

function metadata(value) {
  fields(
    value,
    ['target', 'browser', 'manager'],
    'Expected public target, browser and manager metadata.',
  )
  const { target, browser, manager } = value
  fields(target, ['host', 'origin', 'project'], 'Invalid maintenance target metadata.')
  fields(browser, ['host', 'teamDomain', 'audience'], 'Invalid browser Access metadata.')
  fields(manager, ['hub', 'email', 'audience'], 'Invalid manager metadata.')
  requireValue(
    validTarget(target) &&
      typeof browser.host === 'string' &&
      target.origin === `https://${browser.host}`,
    'Use the exact HTTPS origin for this named guest.',
  )
  requireValue(
    matches(teamDomain, browser.teamDomain) && matches(audience, browser.audience),
    'Check the browser Access team and audience.',
  )
  requireValue(
    matches(labelPattern, manager.hub) &&
      matches(email, manager.email) &&
      manager.email.split('@').length === 2 &&
      matches(audience, manager.audience) &&
      manager.audience !== browser.audience,
    'Check the manager identity and distinct maintenance audience.',
  )
  return { target, browser, manager }
}

function inspect(path) {
  try {
    return lstatSync(path)
  } catch (error) {
    if (error.code === 'ENOENT') return null
    throw error
  }
}

function privateFile(info, { readOnly = false } = {}) {
  return (
    info?.isFile() &&
    info.uid === process.getuid() &&
    ((info.mode & 0o7777) === 0o600 || (readOnly && (info.mode & 0o7777) === 0o400))
  )
}

function readPrivate(path, message, options) {
  requireValue(privateFile(inspect(path), options), message)
  const fd = openSync(path, constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK)
  try {
    requireValue(privateFile(fstatSync(fd), options), message)
    return readFileSync(fd)
  } finally {
    closeSync(fd)
  }
}

function ed25519(bytes, message) {
  const key = createPrivateKey(bytes)
  requireValue(key.asymmetricKeyType === 'ed25519', message)
  return key
}

function publicDer(key) {
  return createPublicKey(key).export({ format: 'der', type: 'spki' })
}

function maintenanceDirectory() {
  const config = join(homedir(), '.config')
  const aico = join(config, 'aico')
  const directory = join(aico, 'maintenance')
  for (const path of [config, aico, directory]) {
    if (!inspect(path)) {
      try {
        mkdirSync(path, { mode: 0o700 })
      } catch (error) {
        if (error.code !== 'EEXIST') throw error
      }
    }
    const info = inspect(path)
    const mode = path === directory ? 0o077 : 0o002
    requireValue(
      info?.isDirectory() && info.uid === process.getuid() && !(info.mode & mode),
      'Use an owner-private maintenance directory under your Aico configuration.',
    )
  }
  return directory
}

function atomicWrite(path, bytes, replace = false) {
  const scratch = join(dirname(path), `.maintenance-${randomUUID()}`)
  const fd = openSync(scratch, 'wx', 0o600)
  try {
    try {
      writeFileSync(fd, bytes)
      fsyncSync(fd)
    } finally {
      closeSync(fd)
    }
    if (replace) renameSync(scratch, path)
    else linkSync(scratch, path)
  } finally {
    if (!replace || inspect(scratch)) unlinkSync(scratch)
  }
}

function hubKey(directory, releasePublic) {
  const path = join(directory, 'signing.pem')
  if (inspect(path)) {
    const existing = ed25519(
      readPrivate(path, 'Check the owner-private maintenance key file.'),
      'The maintenance key must be Ed25519.',
    )
    requireValue(
      !publicDer(existing).equals(releasePublic),
      'Use distinct maintenance and kit signing keys.',
    )
    return existing
  }
  const { privateKey } = generateKeyPairSync('ed25519')
  atomicWrite(path, privateKey.export({ type: 'pkcs8', format: 'pem' }))
  return privateKey
}

function targetPlan(directory, target) {
  // The issuer checks only metadata on the credential file. Aico reads it when sending a request.
  const credential = inspect(join(directory, `${target.host}.credentials.json`))
  if (!credential) return { status: 'awaiting-credentials' }
  requireValue(
    privateFile(credential),
    'Use the authorized owner-private 0600 credential file for this guest.',
  )
  const path = join(directory, 'targets.json')
  const prior = inspect(path) ? readPrivate(path, 'Check the owner-private targets file.') : null
  const targets = prior ? JSON.parse(prior) : []
  requireValue(
    Array.isArray(targets) && targets.every(validTarget),
    'Check the existing maintenance targets.',
  )
  const existing = targets.filter(({ host }) => host === target.host)
  requireValue(
    existing.length === 0 ||
      (existing.length === 1 &&
        existing[0].origin === target.origin &&
        existing[0].project === target.project),
    'This guest already has a conflicting maintenance target.',
  )
  if (existing.length) return { status: 'registered' }
  return {
    status: 'registered',
    path,
    prior,
    content: JSON.stringify([...targets, target], null, 2) + '\n',
  }
}

function issue({ config, kit, 'signing-key': keyFile, out }) {
  requireValue([config, kit, keyFile, out].every(Boolean), usage)
  requireValue(process.platform === 'linux', 'Run this issuer on the original Linux hub.')
  const { target, browser, manager } = metadata(JSON.parse(readFileSync(config, 'utf8')))
  const pinned = JSON.parse(readFileSync(join(kit, 'Updates.json'), 'utf8')).keys
  const releaseKey = ed25519(
    readPrivate(keyFile, 'Use the original kit signing key in an owner-private file.', {
      readOnly: true,
    }),
    'The kit signing key must be Ed25519.',
  )
  const releasePublic = publicDer(releaseKey)
  requireValue(
    Array.isArray(pinned) && pinned.includes(releasePublic.toString('base64')),
    'The signing key differs from the original kit’s pinned keys.',
  )

  const output = join(realpathSync(dirname(resolve(out))), basename(out))
  requireValue(!inspect(output), 'Choose a new profile output file.')
  const directory = maintenanceDirectory()
  requireValue(
    dirname(output) !== realpathSync(directory) ||
      !/^(signing\.pem|targets\.json|.*\.credentials\.json)$/.test(basename(output)),
    'Choose a profile path separate from private connection files.',
  )
  const fd = openSync(directory, constants.O_RDONLY | constants.O_DIRECTORY | constants.O_NOFOLLOW)
  try {
    // flock locks the inherited open file description. The parent holds it until the descriptor closes.
    execFileSync('/usr/bin/flock', ['--exclusive', '3'], {
      stdio: ['ignore', 'ignore', 'ignore', fd],
      env: { PATH: '/usr/bin:/bin' },
    })
    const plan = targetPlan(directory, target)
    const managerPublic = publicDer(hubKey(directory, releasePublic))
    const payload = JSON.stringify({
      format,
      browser,
      manager: {
        ...manager,
        guest: target.host,
        project: target.project,
        publicKey: managerPublic.toString('base64'),
      },
    })
    const signature = sign(null, Buffer.from(`${format}\n${payload}`), releaseKey).toString(
      'base64',
    )
    atomicWrite(output, JSON.stringify({ payload, signature }) + '\n')
    try {
      if (plan.path) {
        if (plan.prior) {
          requireValue(
            readPrivate(plan.path, 'The targets file changed during issuance.').equals(plan.prior),
            'The targets file changed during issuance.',
          )
        }
        atomicWrite(plan.path, plan.content, plan.prior !== null)
      }
    } catch (error) {
      unlinkSync(output)
      throw error
    }
    return {
      profile: output,
      target: target.host,
      registration: plan.status,
      managerFingerprint: createHash('sha256').update(managerPublic).digest('hex'),
    }
  } finally {
    closeSync(fd)
  }
}

try {
  process.umask(0o077)
  const options = Object.fromEntries(
    ['config', 'signing-key', 'kit', 'out'].map((name) => [name, { type: 'string' }]),
  )
  const { values } = parseArgs({ options: { ...options, help: { type: 'boolean' } } })
  console.log(values.help ? usage : JSON.stringify(issue(values)))
} catch (error) {
  console.error(
    error instanceof Problem
      ? error.message
      : 'Could not issue the profile. Check the input files and hub settings.',
  )
  process.exitCode = 1
}
