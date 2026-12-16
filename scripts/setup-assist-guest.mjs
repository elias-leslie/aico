// The Mac verifies this file against the guest's original kit before invoking it.
// Only fixed local commands run here. Child output never enters Setup Assist.
import { spawnSync } from 'node:child_process'
import { createHash, createPublicKey, verify, X509Certificate } from 'node:crypto'
import { lstatSync, mkdirSync, readFileSync, writeFileSync } from 'node:fs'
import { homedir } from 'node:os'
import { join } from 'node:path'
import { isDeepStrictEqual as equal } from 'node:util'

process.umask(0o077)
const home = homedir()
const config = join(home, '.config/aico')
const state = join(home, '.local/state/aico')
const handoffs = join(home, 'workspaces/handoffs')
const bin = join(home, '.local/bin')
const manifest = 'collab-release.json'
const invitation = 'project-records.json'
const sha = (data) => createHash('sha256').update(data).digest('hex')
const stat = (path) => lstatSync(path, { throwIfNoEntry: false })
let failure = 'Invalid package.'

function check(ok, reason = failure) {
  if (!ok) {
    failure = reason
    throw new Error(failure)
  }
}

function read(path) {
  const info = stat(path)
  check(info?.isFile() && info.uid === process.getuid() && !(info.mode & 0o022))
  return readFileSync(path)
}

function signed({ payload, signature }, format, keys) {
  const message = Buffer.from(format + '\n' + payload)
  check(
    keys.some((key) => {
      const pub = createPublicKey({ key: Buffer.from(key, 'base64'), type: 'spki', format: 'der' })
      return (
        pub.asymmetricKeyType === 'ed25519' &&
        verify(null, message, pub, Buffer.from(signature, 'base64'))
      )
    }),
  )
  const data = JSON.parse(payload)
  check(data.format === format)
  return data
}

function unpack() {
  const dir = stat('.')
  check(dir.uid === process.getuid() && !(dir.mode & 0o077))
  const envelope = JSON.parse(read('connect.json'))
  const { kit } = JSON.parse(envelope.payload)
  check(typeof kit === 'string' && /^[a-z0-9][a-z0-9._-]*$/i.test(kit))
  const original = join(handoffs, kit)
  check(stat(original)?.isDirectory())
  const { keys } = JSON.parse(read(join(original, 'Updates.json')))
  const plan = signed(envelope, 'aico-setup-connect-v1', keys)
  check(
    /^[a-z0-9][a-z0-9._-]{0,79}$/.test(plan.project) &&
      /^collab-[a-z0-9][a-z0-9-]{0,27}$/.test(plan.vm),
  )
  check(/^[a-z0-9][a-z0-9-]{0,38}\/[\w-][\w.-]*$/i.test(plan.repo))
  check([plan.accountId, plan.repoId].every((id) => Number.isSafeInteger(id) && id > 0))
  const release = signed(JSON.parse(read(manifest)), 'aico-collab-release-v1', keys)
  check(/^[a-f0-9]{64}$/.test(release.sha256) && /^[a-f0-9]{40}$/.test(release.commit))
  check(release.platforms.includes(process.platform + '-' + process.arch))
  const asset = release.sha256 + '.tar.gz'
  const files = ['setup-assist-guest.mjs', invitation, manifest, asset]
  check(equal(Object.keys(plan.files).sort(), files.sort()))
  for (const name of files) check(sha(read(name)) === plan.files[name])
  check(release.size === stat(asset).size && release.sha256 === plan.files[asset])
  const file = JSON.parse(read(invitation))
  check(equal(Object.keys(file.projects), [plan.project]))
  const project = file.projects[plan.project]
  check(project.repoUrl === 'https://github.com/' + plan.repo && project.repoId === plan.repoId)
  check(Object.values(project.devices).some((d) => d.hubUrl === plan.hub))
  check(sha(JSON.stringify(file)).slice(0, 16).toUpperCase() === plan.code.replaceAll('-', ''))
  return { plan, project, keys, release, asset }
}

// Match the records service. Do not forward temporary auth, debug or URL overrides.
function run(tool, ...args) {
  const { PATH, USER, LOGNAME, LANG, XDG_RUNTIME_DIR, DBUS_SESSION_BUS_ADDRESS } = process.env
  const child = spawnSync(tool, args, {
    cwd: home,
    encoding: 'utf8',
    stdio: ['ignore', 'pipe', 'ignore'],
    env: {
      HOME: home,
      PATH: bin + ':' + PATH,
      USER,
      LOGNAME,
      LANG,
      XDG_RUNTIME_DIR,
      DBUS_SESSION_BUS_ADDRESS,
      GH_PROMPT_DISABLED: '1',
      GH_NO_UPDATE_NOTIFIER: '1',
    },
  })
  check(child.status === 0)
  return child.stdout
}
const st = (...args) => run(join(bin, 'st'), ...args)
const records = (plan, ...args) => st('-P', plan.project, 'records', ...args)

function github(plan) {
  const gh = (path) => JSON.parse(run('gh', 'api', '--hostname', 'github.com', path))
  failure = 'Login required.'
  const account = gh('user')
  check(account.login === plan.login && account.id === plan.accountId)
  failure = 'Repository unavailable.'
  const repo = gh('repos/' + plan.repo)
  check(
    repo.id === plan.repoId &&
      repo.full_name === plan.repo &&
      repo.permissions?.push === true &&
      repo.private === true &&
      repo.fork === false &&
      repo.archived === false,
  )
}

function paired(plan, project) {
  failure = 'Existing settings.'
  const path = join(config, invitation)
  if (!stat(path)) return false
  const current = JSON.parse(read(path)).projects[plan.project]
  if (current === undefined || equal(current, project)) return false
  const grant = { ...project, githubCli: { login: plan.login, id: plan.accountId } }
  delete grant.patLoginName
  check(equal(current, grant))
  return true
}

function update({ keys, release, asset }) {
  failure = 'Existing settings.'
  const folder = join(state, 'collab-release')
  check(!stat(join(config, 'release-pin.json')))
  for (const name of ['active.json', 'pending.json', 'disabled']) check(!stat(join(folder, name)))
  // An interrupted first attempt may resume only this exact local manual channel.
  const directory = join(handoffs, 'setup-' + release.sha256)
  const channel = { keys, directory }
  const installed = join(config, manifest)
  const mode = join(folder, 'mode.json')
  const resume = !!stat(installed)
  if (resume)
    check(equal(JSON.parse(read(installed)), channel) && JSON.parse(read(mode)).mode === 'manual')
  else check(!stat(mode))
  failure = 'Update failed.'
  const sessions = JSON.parse(run(join(bin, 'tether'), '--json', 'sessions', 'list'))
  check(
    sessions.items.every((row) => row.host || row.status === 'ended'),
    'Deferred.',
  )
  if (!stat(directory)) mkdirSync(directory, { mode: 0o700 })
  const dir = stat(directory)
  check(dir.isDirectory() && dir.uid === process.getuid() && !(dir.mode & 0o077))
  for (const [name, bytes] of [
    [manifest, read(manifest)],
    [asset, read(asset)],
    ['channel.json', Buffer.from(JSON.stringify(channel))],
  ]) {
    const dest = join(directory, name)
    if (!stat(dest)) writeFileSync(dest, bytes, { mode: 0o600, flag: 'wx' })
    else check(read(dest).equals(bytes))
  }
  const updater = (...args) => JSON.parse(st('collab-release', ...args))
  if (!resume) {
    const verified = updater(
      'enable',
      '--config',
      join(directory, 'channel.json'),
      '--mode',
      'manual',
    )
    check(verified.state === 'Ready to update' && verified.availableCommit === release.commit)
  }
  const result = updater('update')
  check(result.state !== 'Deferred', 'Deferred.')
  check(
    result.state === 'Current' &&
      result.installedCommit === release.commit &&
      result.installedSequence === release.sequence,
  )
}

function connect() {
  const pack = unpack()
  const { plan, project } = pack
  failure = 'Wrong device.'
  // The old guest has no records device command. Check its public certificate and
  // configured name before allowing an update, then confirm with the live service.
  const cert = new X509Certificate(read(join(state, 'fleet-cert.pem')))
  const publicKey = cert.publicKey.export({ format: 'der', type: 'spki' }).toString('base64')
  const dropIn = read(join(home, '.config/systemd/user/aico-web.service.d/10-collab.conf'))
  check(
    dropIn
      .toString()
      .split('\n')
      .includes('Environment=AICO_HOST_NAME=' + plan.vm),
  )
  const device = project.devices[plan.vm]
  check(
    device?.publicKey === publicKey &&
      device.role === 'editor' &&
      equal(device.authors, [project.owner]),
  )
  paired(plan, project)
  github(plan)
  failure = 'Update failed.'
  if (!records(plan, '--help').includes('--github-cli')) {
    update(pack)
    github(plan)
  }
  failure = 'Wrong device.'
  check(equal(JSON.parse(records(plan, 'device')), { name: plan.vm, publicKey }))
  if (!paired(plan, project)) {
    failure = 'Pairing failed.'
    records(plan, 'enroll', join(process.cwd(), invitation), '--code', plan.code, '--github-cli')
    check(paired(plan, project), 'Pairing failed.')
  }
  failure = 'Sync failed.'
  const status = JSON.parse(records(plan, 'sync'))
  check(
    status.enabled &&
      status.canEdit &&
      status.author === project.owner &&
      status.pending === 0 &&
      ['applied', 'published'].includes(status.state),
  )
}

try {
  connect()
  console.log('Connected and synced.')
} catch {
  console.log(failure)
  process.exitCode = 1
}
