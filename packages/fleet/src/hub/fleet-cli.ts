// Enrollment crosses the owner's existing Needs-you surface. Only public key
// material is displayed or copied; root pins it after the exact ask is approved.
import { spawn } from 'node:child_process'
import { lstatSync, readFileSync, writeFileSync } from 'node:fs'
import { hostname } from 'node:os'
import { join } from 'node:path'
import { aicoDataDir } from '@aico/shared/data-dir'
import { writeFileDurable } from '@aico/shared/durable-file'
import { runExec } from '../exec'
import { hostsFilePath, loadHosts } from '../hosts'
import { enrollmentCode, fingerprint, loadIdentity, machineName } from '../identity'
import {
  DEFAULT_UPDATE_PINS,
  readUpdateKeys,
  SIGNED_RELEASE,
  signRelease,
  verifyRelease,
} from '../releases'
import { forgetLogin, pushToolLogins, receiveLogins, secretsDir, toolEnvironment } from '../secrets'
import { fleetFile, readSettings } from '../settings'
import { approvePin, type Pin, parsePins, readPins } from '../trust'
import { runCommand } from './host-admin'
import { probeLocalProviders } from './host-admin-probe'
import type { HubPorts } from './types'
import { pushRelease, receiveUpdate, updateResult } from './update'

async function input(limit: number): Promise<string> {
  const chunks: Buffer[] = []
  let size = 0
  for await (const chunk of process.stdin) {
    size += Buffer.byteLength(chunk)
    if (size > limit) throw new Error('Fleet delivery exceeds its size limit')
    chunks.push(Buffer.from(chunk))
  }
  return Buffer.concat(chunks).toString()
}

export function enrollmentQuestion(pin: Pin): string {
  if (pin.manage) {
    const until =
      pin.manage.expiresAt === null ? 'revoked' : new Date(pin.manage.expiresAt).toISOString()
    return `Allow ${pin.name} to run commands and control sessions on ${pin.manage.guest} until ${until} (code ${enrollmentCode(pin.name, pin.publicKey)})?`
  }
  return `Allow ${pin.name} to join Aico as ${pin.role} with key ${fingerprint(pin.publicKey)} (code ${enrollmentCode(pin.name, pin.publicKey)})?`
}

export function enrollmentBody(pin: Pin): string {
  if (pin.manage)
    return `This grants ${pin.name} the VM user's shell, files and signed-in tools across all projects on ${pin.manage.guest}. Removing the grant disconnects the link. Already started work may continue. Check key ${fingerprint(pin.publicKey)} before approving.`
  return `Role: ${pin.role}. Compare this machine’s code and full key fingerprint before approving.\nPublic key: ${pin.publicKey}`
}

export function approvedEnrollment(pin: Pin, value: unknown): boolean {
  if (!value || typeof value !== 'object') return false
  const ask = value as Record<string, unknown>
  return (
    ask.state === 'answered' &&
    ask.answer === 'Approve' &&
    ask.question === enrollmentQuestion(pin) &&
    ask.body === enrollmentBody(pin)
  )
}

/** Stage only the receiving half. The name stays untrusted until the exact
 * owner approval is recorded by root. No reverse host, login or sync entry. */
function prepareManager(pin: Pin, socket: string): void {
  if (!pin.manage) throw new Error('Use a management identity issued for this guest.')
  const file = fleetFile(process.env)
  const stat = lstatSync(file)
  if (!stat.isFile() || stat.uid !== process.getuid?.() || stat.mode & 0o022)
    throw new Error('Check the owner and permissions of this guest’s Fleet configuration.')
  const before = readFileSync(file, 'utf8')
  const settings = readSettings(process.env, socket)
  if (
    settings?.machine !== pin.manage.guest ||
    settings.mode === 'worker' ||
    settings.listen.address !== '127.0.0.1'
  )
    throw new Error('Use a configured guest with a loopback Fleet listener.')
  const peers = settings.peers.filter((p) => p.name === pin.name)
  const current = readPins(settings.allowlist).find(
    (p) => p.name === pin.name || p.publicKey === pin.publicKey,
  )
  if (
    current &&
    (!peers.length ||
      current.name !== pin.name ||
      current.publicKey !== pin.publicKey ||
      current.manage?.guest !== pin.manage.guest)
  )
    throw new Error('This identity is already pinned. Check the existing machine link.')
  const peer = peers[0]
  if (peer) {
    if (
      peers.length !== 1 ||
      !peer.wan ||
      !peer.peerHub ||
      peer.dial !== false ||
      peer.personal ||
      peer.databases?.length !== 0 ||
      peer.tools?.length !== 0 ||
      peer.syncUsers?.length
    )
      throw new Error('A different machine link already uses this name. Keep web sync separate.')
    return
  }
  const next = JSON.parse(before)
  next.peers.push({
    name: pin.name,
    endpoint: settings.listen, // Never dialed. Connections arrive at this listener.
    wan: true,
    peerHub: true,
    dial: false,
    personal: false,
    databases: [],
    tools: [],
  })
  if (readFileSync(file, 'utf8') !== before)
    throw new Error('The Fleet configuration changed. Check it before enrolling.')
  writeFileDurable(file, `${JSON.stringify(next, null, 2)}\n`, { mode: 0o600 })
}

/** What `tether fleet` takes from the Tether that runs it. */
export interface FleetCliPorts extends HubPorts {
  /** One JSON request to this Tether's control socket. */
  callSocket(
    method: string,
    path: string,
    body?: unknown,
  ): Promise<{ status: number; body: unknown }>
}

export async function runFleet(
  args: string[],
  paths: { socket: string },
  io: { out(text: string): void; err(text: string): void },
  ports: FleetCliPorts,
): Promise<number> {
  const [command, ...rest] = args
  if (command === 'receive-logins') {
    for (const name of receiveLogins(await input(1024 * 1024))) io.out(`${name} written`)
    return 0
  }
  if (command === 'forget-login') {
    forgetLogin(rest[0] || '')
    io.out('Login removed')
    return 0
  }
  if (command === 'tool') {
    const [tool, separator, executable, ...argv] = rest
    if (!tool || separator !== '--' || !executable)
      throw new Error('Usage: tether fleet tool TOOL -- COMMAND [ARGS]')
    return new Promise((resolve) => {
      const child = spawn(executable, argv, { stdio: 'inherit', env: toolEnvironment(tool) })
      child.once('error', () => resolve(1))
      child.once('close', (code) => resolve(code ?? 1))
    })
  }
  if (command === 'login-status') {
    const probed = await probeLocalProviders({
      logins: ports.tools.logins,
      run: runCommand,
    })
    io.out(JSON.stringify(probed))
    return 0
  }
  if (command === 'push-logins') {
    const settings = readSettings(process.env, paths.socket)
    if (!settings || !rest[0]) throw new Error('Usage: tether fleet push-logins MACHINE [TOOL]')
    for (const name of await pushToolLogins(settings, rest[0], rest[1])) io.out(`${name} written`)
    return 0
  }
  if (command === 'sign-update') {
    const release = rest[0]
    if (!release) throw new Error('Usage: tether fleet sign-update RELEASE')
    const envelope = signRelease(
      release,
      join(secretsDir(), 'update-signing-key'),
      ports.apiVersion,
    )
    writeFileSync(join(release, SIGNED_RELEASE), envelope, { mode: 0o600 })
    io.out('Release signed')
    return 0
  }
  if (command === 'push-update') {
    const [name, release, instance = 'default'] = rest
    const settings = readSettings(process.env, paths.socket)
    if (!settings || !name || !release)
      throw new Error('Usage: tether fleet push-update MACHINE RELEASE [INSTANCE]')
    const entry = loadHosts(hostsFilePath(process.env)).hosts.find((host) => host.name === name)
    if (!entry) throw new Error('Machine has no hosts entry')
    const result = await pushRelease(
      release,
      { entry, control: join(settings.peerRoot, name, 'exec.sock'), instance },
      ports,
    )
    io.out(result.stdout || result.output)
    return result.code ?? 1
  }
  if (command === 'verify-update') {
    if (!rest[0]) throw new Error('Usage: tether fleet verify-update ENVELOPE [PINS]')
    verifyRelease(readFileSync(rest[0], 'utf8'), readUpdateKeys(rest[1] || DEFAULT_UPDATE_PINS))
    io.out('Signed release verified')
    return 0
  }
  if (command === 'update-result') {
    const result = updateResult(rest[0] || '', rest[1] || '')
    io.out(JSON.stringify(result))
    return 0
  }
  if (command === 'receive-update') {
    const result = receiveUpdate(
      await input(64 * 1024 * 1024),
      {
        instance: rest[0] || '',
        socket: rest[1] || '',
        stateDir: rest[2] || null,
        id: rest[3] || '',
      },
      ports,
    )
    io.out(result.stdout || result.output)
    return result.code ?? 1
  }
  if (!command || command === 'help' || command === '--help') {
    io.out(
      'Usage: tether fleet identity ROLE | enroll PUBLIC_FILE | approve PUBLIC_FILE ASK_ID ALLOWLIST | exec SOCKET -- COMMAND [ARGS]',
    )
    io.out(
      'Guest control: tether fleet identity collaborator --manage GUEST (--until-revoked | --expires-at UNIX_MS)',
    )
    io.out(
      'On the guest: tether fleet enroll PUBLIC_FILE --prepare-manager stages a receive-only peer and asks for approval. Load the new peer at the next Tether start.',
    )
    io.out(
      'On your own hardware: stage with enroll PUBLIC_FILE --stage-manager on the VM. Add --hosted-guest GUEST to enroll and approve on the owner hub with a staged copy of the VM allowlist.',
    )
    io.out(
      'Also: push-logins MACHINE [TOOL] | login-status | tool TOOL -- COMMAND [ARGS] | sign-update RELEASE | push-update MACHINE RELEASE [INSTANCE]',
    )
    return command ? 0 : 2
  }
  if (command === 'exec') {
    const at = rest.indexOf('--')
    if (at !== 1 || !rest[0] || !rest[2])
      throw new Error('Usage: tether fleet exec SOCKET -- COMMAND [ARGS]')
    return runExec(rest[0], rest.slice(2))
  }
  if (command === 'identity') {
    const role = rest[0]
    if (role !== 'full' && role !== 'worker' && role !== 'collaborator')
      throw new Error('Usage: tether fleet identity full|worker|collaborator')
    let manage: Pin['manage']
    if (rest.length > 1) {
      const [, flag, guest, duration, ms] = rest
      if (
        role !== 'collaborator' ||
        flag !== '--manage' ||
        !guest ||
        !(
          (duration === '--until-revoked' && rest.length === 4) ||
          (duration === '--expires-at' &&
            rest.length === 5 &&
            ms &&
            /^\d+$/.test(ms) &&
            Number(ms) > Date.now())
        )
      )
        throw new Error(
          'Usage: tether fleet identity collaborator --manage GUEST (--until-revoked | --expires-at UNIX_MS)',
        )
      manage = { guest, expiresAt: duration === '--until-revoked' ? null : Number(ms) }
    }
    const identity = loadIdentity(aicoDataDir(), machineName(hostname()))
    const pin = {
      name: identity.name,
      role,
      publicKey: identity.publicKey,
      ...(manage && { manage }),
    }
    parsePins([pin])
    io.out(
      JSON.stringify({
        ...pin,
        code: enrollmentCode(identity.name, identity.publicKey),
      }),
    )
    return 0
  }
  if (command === 'enroll' || command === 'approve') {
    const path = rest[0]
    if (!path) throw new Error('Give the public enrollment file')
    // A private setup bundle can be selected by mistake. Never echo input
    // fragments in a JSON parser error or pass the bundle to the ask.
    const source = readFileSync(path, 'utf8')
    let enrollment: unknown
    try {
      enrollment = JSON.parse(source)
    } catch {
      throw new Error('Expected a JSON file from tether fleet identity.')
    }
    const [pin] = parsePins([enrollment])
    if (!pin) throw new Error('Missing public enrollment identity')
    const local = machineName(hostname())
    const flags = rest.slice(command === 'enroll' ? 1 : 3)
    // An administrator of both machines can prepare the VM's public allowlist
    // on the owning hub. No guest socket, remote write or reverse link is involved.
    const hosted = flags[0] === '--hosted-guest'
    if (
      hosted &&
      (flags.length !== 2 ||
        !pin.manage ||
        pin.name !== local ||
        pin.manage.guest !== flags[1] ||
        (command === 'enroll' && loadIdentity(aicoDataDir(), local).publicKey !== pin.publicKey))
    )
      throw new Error('Use this hub’s management identity for the named hosted VM.')
    if (
      pin.manage &&
      ((!hosted && pin.manage.guest !== local) ||
        (pin.manage.expiresAt !== null && pin.manage.expiresAt <= Date.now()))
    )
      throw new Error('This management request expired or belongs to a different guest.')
    if (command === 'enroll') {
      if (flags.length && !hosted) {
        if (flags.length !== 1 || !['--prepare-manager', '--stage-manager'].includes(flags[0]))
          throw new Error(
            'Usage: tether fleet enroll PUBLIC_FILE [--prepare-manager | --stage-manager | --hosted-guest GUEST]',
          )
        prepareManager(pin, paths.socket)
        if (flags[0] === '--stage-manager') {
          io.out('Manager route staged. Approval and root installation are still required.')
          return 0
        }
      }
      const answer = await ports.callSocket('POST', '/v1/asks', {
        question: enrollmentQuestion(pin),
        options: ['Approve', 'Reject'],
        recommended: 0,
        body: enrollmentBody(pin),
        requester: 'fleet-enrollment',
        ...(hosted && { blocking: true }),
      })
      io.out(JSON.stringify(answer.body))
      return answer.status === 201 || answer.status === 200 ? 0 : 1
    }
    const askId = rest[1]
    const allowlist = rest[2]
    if (!askId || !allowlist || (flags.length && !hosted))
      throw new Error(
        'Usage: tether fleet approve PUBLIC_FILE ASK_ID ALLOWLIST [--hosted-guest GUEST]',
      )
    const answer = await ports.callSocket('GET', `/v1/asks/${encodeURIComponent(askId)}`)
    if (
      answer.status !== 200 ||
      (answer.body as { id?: string })?.id !== askId ||
      (hosted && (answer.body as { requester?: string })?.requester !== 'fleet-enrollment') ||
      !approvedEnrollment(pin, answer.body)
    )
      throw new Error('The owner has not approved this exact machine, role and key')
    approvePin(allowlist, pin, enrollmentCode(pin.name, pin.publicKey), askId)
    io.out(`${pin.name} is approved.`)
    return 0
  }
  io.err(
    'Usage: tether fleet identity ROLE | enroll PUBLIC_FILE | approve PUBLIC_FILE ASK_ID ALLOWLIST | exec SOCKET -- COMMAND [ARGS]',
  )
  return 2
}
