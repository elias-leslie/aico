#!/usr/bin/env node
// Run from the verified Mac refresh. Only the Ubuntu half reads its own
// identity or opens the response. No plaintext crosses Lima or the browser.
import { spawn, spawnSync } from 'node:child_process'
import {
  createDecipheriv,
  createHash,
  createPrivateKey,
  createPublicKey,
  diffieHellman,
  generateKeyPairSync,
  hkdfSync,
  sign,
} from 'node:crypto'
import {
  lstatSync,
  mkdtempSync,
  readFileSync,
  renameSync,
  rmdirSync,
  unlinkSync,
  writeFileSync,
} from 'node:fs'
import { homedir, hostname } from 'node:os'
import { join } from 'node:path'
import { createInterface } from 'node:readline'
import { pathToFileURL } from 'node:url'
import { isDeepStrictEqual, parseArgs } from 'node:util'

const domain = 'aico-setup-connector-v1'
const guestName = /^collab-[a-z0-9][a-z0-9-]{0,24}$/
const hash = /^[a-f0-9]{64}$/
const uuid = /^[a-f0-9]{8}(?:-[a-f0-9]{4}){3}-[a-f0-9]{12}$/
export const digest = (value) => createHash('sha256').update(value).digest('hex')
export function check(ok) {
  if (!ok) throw new Error('Guest connection check failed.')
}
export function validProfile(p) {
  check(
    Object.keys(p).sort().join() ===
      'audience,collaborators,device,guest,host,id,owner,port,project,signer,team,tunnel',
  )
  check(
    guestName.test(p.guest) &&
      /^[a-z0-9][a-z0-9._-]*$/.test(p.project) &&
      uuid.test(p.id) &&
      uuid.test(p.tunnel) &&
      p.host.startsWith(p.guest + '.') &&
      p.host.length <= 253 &&
      p.host.split('.').every((s) => /^[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?$/.test(s)) &&
      /^[a-z0-9-]+\.cloudflareaccess\.com$/.test(p.team) &&
      Number.isInteger(p.port) &&
      p.port > 0 &&
      p.port < 65536 &&
      Array.isArray(p.collaborators) &&
      p.collaborators.length &&
      [p.audience, p.owner, p.device, ...p.collaborators].every((s) => hash.test(s)) &&
      /^MCowBQYDK2VwAyEA[A-Za-z0-9+/]{43}=$/.test(p.signer) &&
      digest(Buffer.from(p.signer, 'base64')) === p.device,
  )
}

export function checkTunnel(bytes, tunnel) {
  check(bytes.length > 0 && bytes.length < 3000)
  const raw = bytes.toString()
  const value = JSON.parse(Buffer.from(raw, 'base64').toString())
  check(/^[a-z0-9+/]+={0,2}$/i.test(raw) && value.t === tunnel && value.s && value.a)
}

export function oneTimeKey() {
  const { publicKey, privateKey } = generateKeyPairSync('x25519')
  return {
    publicKey: publicKey.export({ format: 'der', type: 'spki' }).toString('base64url'),
    privateKey,
  }
}

export function exchangeKey(approval, privateKey, encoded) {
  const publicKey = createPublicKey({
    key: Buffer.from(encoded, 'base64url'),
    format: 'der',
    type: 'spki',
  })
  check(publicKey.asymmetricKeyType === 'x25519')
  return hkdfSync(
    'sha256',
    diffieHellman({ privateKey, publicKey }),
    Buffer.from(approval, 'hex'),
    domain,
    32,
  )
}
export const proofBytes = (approval, recipient) =>
  Buffer.from(JSON.stringify([domain, approval, recipient]))

export function claim(offer, approval, key, validate = validProfile) {
  check(digest(offer) === approval)
  const { profile, publicKey } = JSON.parse(Buffer.from(offer, 'base64url').toString())
  validate(profile)
  check(
    createPublicKey(key).export({ format: 'der', type: 'spki' }).toString('base64') ===
      profile.signer,
  )
  const { publicKey: recipient, privateKey } = oneTimeKey()
  const signature = sign(null, proofBytes(approval, recipient), key).toString('base64url')
  return {
    request: { stage: 'claim', guest: profile.guest, approval, recipient, signature },
    open(sealed) {
      const bytes = Buffer.from(sealed, 'base64url')
      const decipher = createDecipheriv(
        'aes-256-gcm',
        exchangeKey(approval, privateKey, publicKey),
        bytes.subarray(0, 12),
      )
      decipher.setAuthTag(bytes.subarray(-16))
      const token = Buffer.concat([decipher.update(bytes.subarray(12, -16)), decipher.final()])
      checkTunnel(token, profile.tunnel)
      return token
    },
  }
}

export function browserSettings(p, existing, overview) {
  const hub = overview.hub
  check(
    hub.name === p.guest &&
      hub.personalHost === false &&
      hub.interactiveCollabAllowed === true &&
      overview.multiUserEnabled === true &&
      existing.runtime.backend_port === p.port,
  )
  const subject = (user) => digest(user.email.trim().toLowerCase())
  const helpers = overview.users.filter((u) => u.role === 'collaborator')
  check(
    isDeepStrictEqual(overview.users.filter((u) => u.role === 'owner').map(subject), [p.owner]) &&
      isDeepStrictEqual(helpers.map(subject).sort(), p.collaborators) &&
      overview.users.length === helpers.length + 1,
  )
  for (const { permissions: r } of helpers)
    check(
      (r.projects === 'all' || (Array.isArray(r.projects) && r.projects.includes(p.project))) &&
        isDeepStrictEqual(r.hosts, [p.guest]),
    )
  // Keep the permissions separate from identity.json. Bind each account to
  // all its resolved rights, including per-project overrides, ignoring order.
  const accounts = Object.fromEntries(
    overview.users.map((u) => [subject(u), { role: u.role, permissions: u.permissions }]),
  )
  const machines = Object.fromEntries((overview.machineGrants ?? []).map((g) => [g.id, g]))
  const grants = digest(
    JSON.stringify(
      { accounts, machines, dedicated: overview.dedicatedHosts?.[p.guest] },
      (_, value) => {
        if (Array.isArray(value)) return [...value].sort()
        if (!value || typeof value !== 'object') return value
        return Object.fromEntries(
          Object.keys(value)
            .sort()
            .map((key) => [key, value[key]]),
        )
      },
    ),
  )
  const hosts = existing.hosts
  const a = existing.access ?? {}
  const access = { team_domain: p.team, audiences: { [p.host]: p.audience } }
  if (hosts.browser_frontend === p.host && isDeepStrictEqual(a, access))
    return { identity: existing, grants }
  check(
    hosts.browser_frontend === 'localhost' &&
      Object.keys(a).every((k) => ['team_domain', 'audiences'].includes(k)) &&
      (!a.team_domain || a.team_domain === p.team) &&
      isDeepStrictEqual(a.audiences ?? {}, {}),
  )
  return {
    identity: { ...existing, hosts: { ...hosts, browser_frontend: p.host }, access },
    grants,
  }
}

const unitName = 'cloudflared-collab.service'
const unitPath = '/etc/systemd/system/' + unitName
const encrypted = '/etc/credstore.encrypted/aico-collab'
export const unit = `[Unit]
Description=Aico guest browser connector
Wants=network-online.target
After=network-online.target
[Service]
Type=notify
DynamicUser=yes
LoadCredentialEncrypted=aico-collab:${encrypted}
ExecStart=/usr/bin/cloudflared --no-autoupdate tunnel run --token-file %d/aico-collab
Restart=on-failure
[Install]
WantedBy=multi-user.target
`

function run(cmd, args, input) {
  const result = spawnSync(cmd, args, { input, stdio: ['pipe', 'pipe', 'ignore'] })
  check(result.status === 0)
  return result.stdout
}
function root(args, input) {
  return run('/usr/bin/sudo', ['-n', '--', ...args], input)
}
const service = (...args) => root(['/usr/bin/systemctl', '--no-ask-password', ...args])
const web = () =>
  run('/usr/bin/systemctl', ['--user', '--no-ask-password', 'restart', 'aico-web.service'])
export function owned(path) {
  const meta = lstatSync(path)
  check(meta.isFile() && meta.uid === process.getuid() && !(meta.mode & 0o077))
  return readFileSync(path)
}
function replace(path, before, after) {
  const dir = mkdtempSync(path + '.')
  const temp = join(dir, 'settings')
  try {
    writeFileSync(temp, after, { mode: 0o600, flag: 'wx' })
    check(owned(path).equals(before))
    renameSync(temp, path)
  } finally {
    if (lstatSync(temp, { throwIfNoEntry: false })) unlinkSync(temp)
    rmdirSync(dir)
  }
}

// A second inspection must not turn an old approval into consent to new rights.
// Only the original offer fingerprint travels back to the issuer.
export function guestReview(offer, grants, approval) {
  const review = digest(JSON.stringify([digest(offer), grants]))
  if (approval !== undefined) check(approval === review)
  return review
}

async function local(p, path) {
  const res = await fetch('http://127.0.0.1:' + p.port + path, { redirect: 'error' })
  check(res.ok)
  return res.json()
}

export async function guestOverview(p) {
  const [overview, sharing] = await Promise.all([
    local(p, '/api/collab'),
    local(p, '/api/collab/machine-sharing'),
  ])
  check(!sharing.standby && Array.isArray(sharing.grants))
  // The owner's live grants survive a restart. Picker choices are ephemeral.
  const machineGrants = sharing.grants.filter((g) => g.host === p.guest)
  for (const g of machineGrants)
    check(
      uuid.test(g.id) &&
        digest(g.grantor) === p.owner &&
        p.collaborators.includes(digest(g.email)) &&
        (g.scope === 'work' || g.scope === 'join') &&
        /^[a-z0-9][a-z0-9._-]*$/.test(g.project) &&
        (g.expiresAt === null || (Number.isSafeInteger(g.expiresAt) && g.expiresAt > Date.now())),
    )
  return { ...overview, machineGrants }
}

export function guestAccess(p, overview) {
  return overview.users
    .filter((u) => u.role === 'collaborator')
    .map(({ email, permissions: r }) => {
      const machine = overview.machineGrants
        .filter((g) => g.email === email.toLowerCase())
        .map(({ project, scope, expiresAt }) => ({ project, scope, expiresAt }))
      const projectGrants = machine.filter((g) => g.project === p.project)
      const visibility = r.yourSessionsByProject?.[p.project] ?? r.yourSessions
      const effective = visibility === 'join' && !r.interactiveTerminals ? 'watch' : visibility
      return {
        projects: r.projects === 'all' ? 'all' : r.projects.length,
        launch: r.interactiveTerminals || projectGrants.some((g) => g.scope === 'work'),
        sessions: projectGrants.length ? 'join' : effective,
        machine,
      }
    })
}

function idle() {
  const list = run(join(homedir(), '.local/bin/tether'), ['--json', 'sessions', 'list'])
  check(JSON.parse(list).items.every((row) => row.host || row.status === 'ended'))
}
function prerequisites() {
  idle()
  root(['/usr/bin/test', '-x', '/usr/bin/systemd-creds'])
  root(['/usr/bin/test', '-x', '/usr/bin/cloudflared'])
  check(run('/usr/bin/cloudflared', ['tunnel', 'run', '--help']).includes('--token-file'))
  check(
    service('show', '--property=LoadState', '--value', unitName).toString().trim() === 'not-found',
  )
  for (const file of [unitPath, encrypted, '/etc/cloudflared/collab-token']) {
    root(['/usr/bin/test', '!', '-e', file])
    root(['/usr/bin/test', '!', '-L', file])
  }
}

async function verifyWeb(p, reviewed) {
  const health = JSON.parse(
    run('/usr/bin/curl', [
      '--noproxy',
      '*',
      '--retry-connrefused',
      '--retry',
      '30',
      '--retry-delay',
      '1',
      '-fsS',
      'http://127.0.0.1:' + p.port + '/health',
    ]),
  )
  const overview = await guestOverview(p)
  check(isDeepStrictEqual(reviewed, browserSettings(p, reviewed.identity, overview)))
  const hub = overview.hub
  check(
    health.status === 'healthy' &&
      health.tether.status === 'healthy' &&
      hub.publicHost === p.host &&
      hub.browserSignInConfigured === true,
  )
  const denied = run('/usr/bin/curl', [
    '--noproxy',
    '*',
    '-sS',
    '--header',
    'Host: ' + p.host,
    '--header',
    'Cf-Ray: setup-check',
    '-w',
    '\n%{http_code}',
    'http://127.0.0.1:' + p.port + '/health',
  ]).toString()
  check(denied.endsWith('\n403') && JSON.parse(denied.slice(0, -4)).error === 'access_required')
}

export function installedUnit(p, cipher) {
  const metadata = Buffer.from(JSON.stringify({ profile: p, credential: digest(cipher) })).toString(
    'base64url',
  )
  return unit + '# Aico guest ' + metadata + '\n'
}

export function installedProfile(text, guest, cipher) {
  check(text.startsWith(unit + '# Aico guest '))
  const encoded = text.slice((unit + '# Aico guest ').length).trim()
  const { profile } = JSON.parse(Buffer.from(encoded, 'base64url').toString())
  validProfile(profile)
  check(guest === profile.guest && installedUnit(profile, cipher) === text)
  return profile
}

export function rollback(steps) {
  let failed = false
  for (const step of steps) {
    try {
      step()
    } catch {
      failed = true
    }
  }
  check(!failed)
}

async function install(p, path, original, reviewed, token) {
  const next = Buffer.from(JSON.stringify(reviewed.identity, null, 2) + '\n')
  let saved = false
  let wroteUnit = false
  let wroteKey = false
  try {
    prerequisites()
    const cipher = root(
      ['/usr/bin/systemd-creds', 'encrypt', '--with-key=host', '--name=aico-collab', '-', '-'],
      token,
    )
    token.fill(0)
    check(cipher.length > 0)
    root(['/usr/bin/mkdir', '-p', '-m', '0700', '/etc/credstore.encrypted'])
    const create = (file, bytes) =>
      root(['/bin/bash', '-euc', 'umask 077; set -C; cat > "$1"', 'aico', file], bytes)
    create(encrypted, cipher)
    wroteKey = true
    create(unitPath, installedUnit(p, cipher))
    wroteUnit = true
    service('daemon-reload')
    replace(path, original, next)
    saved = true
    web()
    await verifyWeb(p, reviewed)
    service('enable', '--now', unitName)
    service('is-active', '--quiet', unitName)
  } catch {
    rollback([
      ...(wroteUnit
        ? [
            () => service('disable', '--now', unitName),
            () => root(['/usr/bin/unlink', unitPath]),
            () => service('daemon-reload'),
          ]
        : []),
      ...(wroteKey ? [() => root(['/usr/bin/unlink', encrypted])] : []),
      ...(saved ? [() => replace(path, next, original), web] : []),
    ])
    throw new Error('Check guest enrollment.')
  } finally {
    token.fill(0)
  }
}

// This entry runs only in the named Lima guest. The Mac relays public
// metadata and a sealed response, never executable input from the browser.
async function guestRun() {
  const reader = createInterface({ input: process.stdin })
  const lines = reader[Symbol.asyncIterator]()
  try {
    await guestRequest(async () => JSON.parse((await lines.next()).value))
  } finally {
    // The parent waits for a claim before sending the second line. A failed
    // preflight must release stdin even when that line will never arrive.
    reader.close()
  }
}

async function guestRequest(receive) {
  const { guest, offer, approval, stop, resume } = await receive()
  check(
    guestName.test(guest) &&
      process.platform === 'linux' &&
      process.getuid() !== 0 &&
      [guest, 'lima-' + guest].includes(hostname().split('.')[0]),
  )
  if (stop) {
    check(
      root(['/usr/bin/cat', unitPath])
        .toString()
        .startsWith(unit + '# Aico guest '),
    )
    service('disable', '--now', unitName)
    return
  }
  const p = resume
    ? installedProfile(
        root(['/usr/bin/cat', unitPath]).toString(),
        guest,
        root(['/usr/bin/cat', encrypted]),
      )
    : JSON.parse(Buffer.from(offer, 'base64url').toString()).profile
  validProfile(p)
  check(p.guest === guest)
  const path = join(homedir(), '.config/aico/identity.json')
  const original = owned(path)
  const device = (await local(p, '/api/projects/' + p.project + '/records/pairing')).device
  check(device.name === guest && device.publicKey === p.signer)
  if (!resume) prerequisites()
  const overview = await guestOverview(p)
  const next = browserSettings(p, JSON.parse(original), overview)
  if (resume) {
    check(isDeepStrictEqual(next.identity, JSON.parse(original)))
    await verifyWeb(p, next)
    service('daemon-reload')
    const property = (name) =>
      service('show', '--property=' + name, '--value', unitName)
        .toString()
        .trim()
    check(
      property('FragmentPath') === unitPath &&
        !property('DropInPaths') &&
        property('ActiveState') === 'inactive',
    )
    try {
      service('enable', '--now', unitName)
      service('is-active', '--quiet', unitName)
    } catch {
      service('disable', '--now', unitName)
      throw new Error('Unable to resume.')
    }
    return
  }
  const review = guestReview(offer, next.grants, approval)
  if (!approval) {
    console.log(JSON.stringify({ access: guestAccess(p, overview), review }))
    return
  }
  const signingKey = createPrivateKey(owned(join(homedir(), '.local/state/aico/fleet-key.pem')))
  const response = claim(offer, digest(offer), signingKey)
  console.log(JSON.stringify(response.request))
  const { sealed } = await receive()
  check(isDeepStrictEqual(next, browserSettings(p, JSON.parse(original), await guestOverview(p))))
  await install(p, path, original, next, response.open(sealed))
}

export async function relay(active, request) {
  const r = await fetch('http://127.0.0.1:' + active.port + '/connector', {
    method: 'POST',
    redirect: 'error',
    headers: { Authorization: 'Bearer ' + active.key, 'Content-Type': 'application/json' },
    body: JSON.stringify(request),
  })
  if (r.status === 426 || r.status === 404)
    console.error('Reload the signed-in Setup Assist page and reconnect the updated Mac helper.')
  check(r.ok)
  return r.json()
}

async function main() {
  const {
    values: { guest, approve, stop, resume },
  } = parseArgs({
    options: {
      guest: { type: 'string' },
      approve: { type: 'string' },
      stop: { type: 'boolean' },
      resume: { type: 'boolean' },
    },
  })
  check(guestName.test(guest) && [stop, resume, approve].filter(Boolean).length <= 1)
  let offer, active
  if (!stop && !resume) {
    const folder = process.env.AICO_SETUP_ASSIST_DIR ?? join(homedir(), '.aico-setup-assist')
    active = JSON.parse(owned(join(folder, 'active.json')))
    check(Number.isInteger(active.port) && active.key)
    ;({ offer } = await relay(active, { stage: 'inspect', guest }))
    const { profile: p } = JSON.parse(Buffer.from(offer, 'base64url').toString())
    validProfile(p)
    check(p.guest === guest && p.project === active.project)
    console.log('Protected browser for ' + p.project + ' on ' + guest + ' at https://' + p.host)
    console.log(
      'Existing named users keep their project, launch and Join permissions. Review them in local Aico → Collaborators.',
    )
    if (!approve) {
      console.log('Compare this offer fingerprint with the hub owner’s offer', digest(offer))
    } else check(hash.test(approve))
  }
  const source =
    readFileSync(new URL(import.meta.url), 'utf8') +
    '\nawait guestRun().catch(()=>{process.exitCode=1})'
  const child = spawn(
    'limactl',
    [
      'shell',
      '--workdir',
      '/',
      guest,
      '--',
      'bash',
      '-euc',
      'exec flock -xn "$HOME/.local/state/aico/collab-release/lock" node --input-type=module -e "$1"',
      'aico',
      source,
    ],
    { stdio: ['pipe', 'pipe', 'ignore'] },
  )
  const exited = new Promise((resolve) => {
    child.once('error', () => resolve(false))
    child.once('close', (code) => resolve(code === 0))
  })
  child.stdin.on('error', () => {})
  try {
    child.stdin.write(JSON.stringify({ guest, offer, approval: approve, stop, resume }) + '\n')
    if (!stop && !resume) {
      const lines = createInterface({ input: child.stdout })[Symbol.asyncIterator]()
      const request = JSON.parse((await lines.next()).value)
      if (!approve) {
        check(hash.test(request.review))
        for (const [index, item] of request.access.entries()) {
          console.log(
            'Collaborator ' +
              (index + 1) +
              ' · projects ' +
              item.projects +
              ' · new sessions on this project ' +
              (item.launch ? 'on' : 'off') +
              ' · your sessions ' +
              item.sessions,
          )
          for (const grant of item.machine)
            console.log(
              '  ' +
                (grant.scope === 'work' ? 'Work and Join' : 'Join') +
                ' on ' +
                grant.project +
                (grant.expiresAt === null
                  ? ' until revoked'
                  : ' until ' + new Date(grant.expiresAt).toISOString()),
            )
        }
        console.log('To approve this offer and these permissions, run')
        console.log('node setup-assist-route.mjs --guest ' + guest + ' --approve ' + request.review)
      } else {
        check(
          request.stage === 'claim' &&
            request.approval === digest(offer) &&
            request.guest === guest,
        )
        const { sealed } = await relay(active, request)
        check(typeof sealed === 'string')
        child.stdin.write(JSON.stringify({ sealed }) + '\n')
      }
    }
  } finally {
    child.stdin.end()
  }
  check(await exited)
  console.log(
    stop
      ? 'Protected connector stopped and disabled.'
      : approve || resume
        ? 'Connector active. Verify the named browser sign-in.'
        : 'Guest checks passed. Access stays unchanged.',
  )
}

if (process.argv[1] && pathToFileURL(process.argv[1]).href === import.meta.url)
  main().catch(() => {
    console.error(
      'Check the signed-in helper, approved offer, guest identity, idle sessions and connector prerequisites.',
    )
    process.exitCode = 1
  })
