// A collaborator's own VM can be updated from the shared hub. A session Join,
// a hosted fallback or an invitation alone does not establish VM ownership.
import { createHash } from 'node:crypto'
import { requestExec } from '@aico/fleet/exec'
import { collabGuest } from '@aico/fleet/trust'
import { controlSocketPath } from '@aico/tether-client/term'
import {
  type AicoReleaseOp,
  type AicoReleaseStatus,
  sanitizePeerReleaseSnapshot,
  type TetherHostLike,
} from './collab-release'
import type { CollabInviteRow } from './db'
import { objectBody, type RequestContext, type Router } from './http'
import type { SharingRoster } from './machine-sharing'
import { HttpError } from './tether'
import { canAccessHost, canCollaboratorInteractOnHost, type UserDirectory } from './users'

const base = '/api/collab/my-releases'
const guestTimeoutMs = 20_000
const actions = ['check', 'update', 'install-when-idle', 'cancel-install'] as const
type Action = (typeof actions)[number]
type Invite = Pick<
  CollabInviteRow,
  'status' | 'email' | 'device_slug' | 'enrolled_device' | 'domain_mode' | 'peer_hostname'
>
type Guest = { host: string; ownerHash: string; action?: Action; digest?: string }
type Dependencies = {
  invites: () => Invite[]
  roster: () => Promise<SharingRoster>
  resolve: UserDirectory['resolve']
  localHostName: string
  dedicatedHosts: () => Readonly<Record<string, string>>
  run?: (guest: Guest, signal: AbortSignal, timeoutMs: number) => Promise<unknown>
  timeoutMs?: number
}

// Use the guest's existing detached updater. Check its *own* owner on every
// request, before contacting the local service. No shell, proxy settings,
// redirects, arbitrary URL, credentials or user-supplied command arguments.
const guestRequest = `
import hashlib,http.client,json,pathlib,socket,sys
host,owner,action,digest,timeout_ms=sys.argv[1:]
config=pathlib.Path.home()/".config/aico"
users=json.loads((config/"users.json").read_text())["users"]
if socket.gethostname().split(".")[0].lower() not in (host,"lima-"+host) or not any(
    u["role"]=="owner" and hashlib.sha256(u["email"].strip().lower().encode()).hexdigest()==owner
    for u in users):
    print('{"status":403}')
    sys.exit()
port=json.loads((config/"identity.json").read_text())["runtime"]["backend_port"]
client=http.client.HTTPConnection("127.0.0.1",port,timeout=int(timeout_ms)/1000)
path="/api/collab/release"
if action:
    client.request("POST",path+"/"+action,json.dumps({"digest":digest} if digest else {}),
                   {"Content-Type":"application/json"})
else:
    client.request("GET",path)
response=client.getresponse()
print(json.dumps({"status":response.status,"data":json.load(response) if response.status<300 else None}))
`

async function runGuest(
  { host, ownerHash, action, digest }: Guest,
  signal: AbortSignal,
  timeoutMs: number,
) {
  const result = await requestExec(
    controlSocketPath(host),
    [
      '/usr/bin/python3',
      '-I',
      '-c',
      guestRequest,
      host,
      ownerHash,
      action ?? '',
      digest ?? '',
      String(timeoutMs),
    ],
    Buffer.alloc(0),
    signal,
  )
  if (!result.ended || result.code !== 0) throw new Error('Guest did not complete the request')
  return JSON.parse(result.stdout) as unknown
}

function operation(op: AicoReleaseOp | null) {
  if (!op) return null
  const { id, action, status, startedAt, finishedAt } = op
  return { id, action, status, startedAt, finishedAt }
}

function summary(data: AicoReleaseStatus) {
  if (
    data.installKind !== 'collab-guest' ||
    !Number.isInteger(data.busySessions) ||
    data.busySessions < 0
  )
    throw new HttpError(502, 'This machine did not report its Aico version.')
  const {
    platform,
    source,
    enabled,
    mode,
    state,
    installed,
    installedSequence,
    installedCommit,
    available,
    availableCommit,
    availableDigest,
    checkedAt,
    busySessions,
    queuedInstall,
    activeOp,
  } = data
  return {
    platform,
    ...(data.managedByWorkstation === true && { managedByWorkstation: true }),
    source,
    enabled,
    mode,
    state,
    installed,
    installedSequence,
    installedCommit,
    available,
    availableCommit,
    availableDigest,
    checkedAt,
    busySessions,
    supportsLiveUpdate: data.supportsLiveUpdate === true,
    queuedInstall: queuedInstall ? { id: queuedInstall.id, digest: queuedInstall.digest } : null,
    activeOp: operation(activeOp),
  }
}

// Fleet guests do not necessarily exchange sync/hello or share a backup
// receipt. Ask the guest for just the public release fields. This path never
// forwards a URL, an action, owner data or a project's inventory.
async function readGuestSnapshot(host: string) {
  const result = await requestExec(
    controlSocketPath(host),
    [
      '/usr/bin/python3',
      '-I',
      '-c',
      `
import http.client,json,pathlib,socket,sys
host,timeout=sys.argv[1:]
if socket.gethostname().lower().split(".")[0] not in (host,"lima-"+host):
    sys.exit(1)
port=json.loads((pathlib.Path.home()/".config/aico/identity.json").read_text())["runtime"]["backend_port"]
c=http.client.HTTPConnection("127.0.0.1",int(port),timeout=int(timeout)/1000)
c.request("GET","/api/collab/release")
r=c.getresponse()
if r.status!=200:
    sys.exit(1)
d=json.load(r)
if d.get("installKind")!="collab-guest":
    sys.exit(1)
print(json.dumps(dict(commit=d.get("installedCommit"),sequence=d.get("installedSequence"),
    teamVersion=(d.get("team") or {}).get("version"),mode=d["mode"],state=d["state"],
    localChannel=d.get("source")=="directory" and not d.get("managedByWorkstation"),
    available=d.get("available"),checkedAt=d.get("checkedAt"))))
`,
      host,
      String(guestTimeoutMs),
    ],
    Buffer.alloc(0),
    AbortSignal.timeout(guestTimeoutMs),
  )
  if (result.ended && result.code === 0) return JSON.parse(result.stdout) as unknown
}

export function guestReleaseReader(read = readGuestSnapshot) {
  const pending = new Map<string, Promise<unknown>>()
  return async (
    roster: SharingRoster,
    now: () => number,
    target?: string,
  ): Promise<TetherHostLike[]> => {
    const items: (TetherHostLike & { control?: string; machineFingerprint?: string })[] =
      roster.items
    return Promise.all(
      items.map(async (peer) => {
        const { name, machineFingerprint } = peer
        const short = peer.hostname?.toLowerCase().split('.')[0]
        if (
          (target !== undefined && target !== name) ||
          !collabGuest.test(name) ||
          peer.state !== 'connected' ||
          !(short === name || short === 'lima-' + name) ||
          peer.control !== controlSocketPath(name) ||
          !machineFingerprint ||
          !/^[a-f0-9]{64}$/.test(machineFingerprint) ||
          !/^[a-f0-9]{64}$/.test(roster.machineFingerprint ?? '') ||
          machineFingerprint === roster.machineFingerprint ||
          items.filter((item) => item.name === name).length !== 1
        )
          return peer
        const key = name + ':' + machineFingerprint
        try {
          // Dispatch must not reuse a status read started before the owner clicked.
          let reading = target === undefined ? pending.get(key) : read(name)
          if (!reading) {
            reading = read(name).finally(() => pending.delete(key))
            pending.set(key, reading)
          }
          const release = sanitizePeerReleaseSnapshot(await reading)
          if (release) return { ...peer, release, releaseObservedAt: now() }
        } catch {
          // A disconnected or older guest must not hide healthy peers.
        }
        return peer
      }),
    )
  }
}

export function registerGuestReleases(router: Router, d: Dependencies) {
  // Bound the status/dispatch exchange only. The detached installation keeps running.
  const timeoutMs = d.timeoutMs ?? guestTimeoutMs
  const reads = new Map<
    string,
    { controller: AbortController; result: Promise<unknown>; viewers: Set<RequestContext['res']> }
  >()
  async function exchange({ res }: RequestContext, guest: Guest, fingerprint: string) {
    if (res.destroyed) throw new Error('Viewer disconnected')
    const key = [guest.host, guest.ownerHash, fingerprint].join(':')
    // A read started before a mutation cannot confirm its result.
    if (guest.action) reads.delete(key)
    let pending = reads.get(key)
    if (!pending) {
      const controller = new AbortController()
      const signal = AbortSignal.any([controller.signal, AbortSignal.timeout(timeoutMs)])
      pending = {
        controller,
        result: (d.run ?? runGuest)(guest, signal, timeoutMs),
        viewers: new Set(),
      }
      if (!guest.action) reads.set(key, pending)
    }
    const read = pending
    read.viewers.add(res)
    const leave = () => {
      if (read.viewers.delete(res) && read.viewers.size === 0) {
        if (reads.get(key) === read) reads.delete(key)
        read.controller.abort()
      }
    }
    res.once('close', leave)
    try {
      return await read.result
    } finally {
      res.off('close', leave)
      leave()
    }
  }
  const owned = ({ user }: RequestContext) => {
    if (!user?.multiUser || user.role !== 'collaborator' || !user.email) return []
    const live = d.resolve({ viaCloudflare: true, email: user.email })
    if (
      !live.ok ||
      live.user.role !== 'collaborator' ||
      !live.user.permissions.linkPeerHub ||
      !live.user.permissions.interactiveTerminals
    )
      return []
    const hosts = new Set<string>()
    const dedicated = d.dedicatedHosts()
    const grants = live.user.permissions.hosts
    // A managed VM can use a separate Fleet link without web-sync pairing.
    // Shared-site invites use the selected device name. Preserve the hostname
    // check for older invites. Neither may choose between hosts or claim a fallback.
    const personal = !Array.isArray(grants)
      ? []
      : grants.filter(
          (h) => collabGuest.test(h) && h !== d.localHostName && !Object.hasOwn(dedicated, h),
        )
    for (const invite of d.invites()) {
      if (
        (invite.status !== 'paired' && invite.status !== 'setup') ||
        !invite.enrolled_device ||
        invite.email.toLowerCase() !== user.email.toLowerCase()
      )
        continue
      const host = 'collab-' + invite.enrolled_device
      if (
        invite.status === 'setup' &&
        (personal.length !== 1 ||
          personal[0] !== host ||
          invite.domain_mode !== 'host' ||
          (invite.peer_hostname === null
            ? invite.device_slug !== invite.enrolled_device
            : invite.peer_hostname.toLowerCase().split('.')[0] !== host))
      )
        continue
      if (
        collabGuest.test(host) &&
        host !== d.localHostName &&
        canAccessHost(live.user, host, d.localHostName) &&
        canCollaboratorInteractOnHost(live.user, host, { localHostName: d.localHostName })
      )
        hosts.add(host)
    }
    return [...hosts]
  }
  const call = async (ctx: RequestContext, action?: Action) => {
    const host = ctx.params.host
    const email = ctx.user?.email?.toLowerCase()
    if (!email || !host || !owned(ctx).includes(host))
      throw new HttpError(403, 'Choose your own linked VM.')
    const digest = action && action !== 'check' ? objectBody(await ctx.body()).digest : undefined
    if (
      action &&
      action !== 'check' &&
      (typeof digest !== 'string' || !/^[a-f0-9]{64}$/.test(digest))
    )
      throw new HttpError(422, 'Choose a verified release first.')
    const roster = await d.roster()
    const matches = roster.items.filter((p) => p.name === host)
    const peer = matches[0] as
      | (SharingRoster['items'][number] & { peerHub?: boolean; control?: string })
      | undefined
    const short = peer?.hostname?.toLowerCase().split('.')[0]
    if (
      matches.length !== 1 ||
      !peer?.peerHub ||
      peer.control !== controlSocketPath(host) ||
      peer.state !== 'connected' ||
      !(short === host || short === 'lima-' + host) ||
      !peer.machineFingerprint ||
      !/^[a-f0-9]{64}$/.test(peer.machineFingerprint) ||
      !/^[a-f0-9]{64}$/.test(roster.machineFingerprint ?? '') ||
      peer.machineFingerprint === roster.machineFingerprint
    )
      throw new HttpError(409, 'Your VM is not connected to this hub. Check My machines.')
    if (!owned(ctx).includes(host)) throw new HttpError(403, 'Access to this VM changed.')
    const ownerHash = createHash('sha256').update(email).digest('hex')
    try {
      const result = (await exchange(
        ctx,
        {
          host,
          ownerHash,
          action,
          digest: typeof digest === 'string' ? digest : undefined,
        },
        peer.machineFingerprint,
      )) as { status: number; data: AicoReleaseStatus & { op: AicoReleaseOp } }
      if (!owned(ctx).includes(host) || result.status === 403)
        throw new HttpError(403, 'Only this VM’s owner can manage its updates.')
      if (result.status === 503) throw new HttpError(503, 'The VM update service is unavailable.')
      if (result.status === 400 || result.status === 409 || result.status === 422)
        throw new HttpError(
          result.status,
          'Check the current release and active sessions before trying again.',
        )
      if (![200, 202].includes(result.status) || !result.data) throw new Error()
      if (!action) return summary(result.data)
      if (!result.data.op || result.data.op.action !== action) throw new Error()
      return { op: operation(result.data.op) }
    } catch (error) {
      if (error instanceof HttpError) throw error
      throw new HttpError(502, 'Could not confirm the update status. Refresh before trying again.')
    }
  }
  router.on('GET', base, (ctx) => ({ hosts: owned(ctx) }), { collaborator: true })
  router.on('GET', base + '/:host', (ctx) => call(ctx), { collaborator: true })
  for (const action of actions)
    router.on('POST', base + '/:host/' + action, (ctx) => call(ctx, action), { collaborator: true })
}
