// Only the signed-in participant can carry a live offer. Aico forwards a
// device proof and an encrypted response, never the tunnel credential.
import { lstatSync } from 'node:fs'
import { createConnection } from 'node:net'
import { join } from 'node:path'
import { objectBody, requiredString } from './http'
import { GUEST } from './maintenance-link'
import { active, recordConfigPath, recordProjects } from './project-record-config'
import { HttpError } from './tether'

export interface ConnectorRequest {
  id: string
  project: string
  email: string
  participant: string
  request: Record<string, unknown>
}

function exchange(path: string, input: string): Promise<unknown> {
  return new Promise((resolve, reject) => {
    const socket = createConnection(path)
    let raw = ''
    socket.on('connect', () => socket.end(input))
    socket.on('error', reject)
    socket.setEncoding('utf8').on('data', (part) => {
      raw += part
      if (raw.length > 8192) socket.destroy(new Error('Invalid offer'))
    })
    socket.on('end', () => {
      try {
        resolve(JSON.parse(raw))
      } catch {
        reject(new Error('Unavailable'))
      }
    })
  })
}

export async function requestConnector({
  id,
  email,
  project,
  participant,
  request,
}: ConnectorRequest) {
  const guest = requiredString(request, 'guest', { pattern: GUEST })
  const inspect = request.stage === 'inspect'
  if (!inspect && request.stage !== 'claim') throw new HttpError(422, 'Invalid connection step.')
  const proof = inspect
    ? {}
    : {
        approval: requiredString(request, 'approval', { pattern: /^[a-f0-9]{64}$/ }),
        recipient: requiredString(request, 'recipient', { pattern: /^[a-zA-Z0-9_-]{59}$/ }),
        signature: requiredString(request, 'signature', { pattern: /^[a-zA-Z0-9_-]{86}$/ }),
      }
  function enrolled() {
    const cfg = recordProjects(recordConfigPath()).get(project)
    const member = cfg?.members.get(email)
    const device = cfg?.devices.get(guest)
    const now = Date.now()
    if (
      !active(member, now) ||
      !active(device, now) ||
      member.role !== 'editor' ||
      device.role !== 'editor' ||
      !device.authors.includes(member.author)
    )
      throw new Error()
    return device.id
  }
  try {
    const device = enrolled()
    const folder = process.env.XDG_RUNTIME_DIR || '/run/user/' + process.getuid?.()
    const path = join(folder, 'aico-' + id.replaceAll('-', '') + '.sock')
    const stat = lstatSync(path)
    if (!stat.isSocket() || stat.uid !== process.getuid?.() || stat.mode & 0o077) throw new Error()
    const body = JSON.stringify({
      id,
      project,
      guest,
      owner: participant,
      device,
      stage: request.stage,
      ...proof,
    })
    const result = objectBody(await exchange(path, body))
    if (enrolled() !== device) throw new Error()
    if (inspect)
      return { offer: requiredString(result, 'offer', { pattern: /^[a-zA-Z0-9_-]{1,4096}$/ }) }
    return { sealed: requiredString(result, 'sealed', { pattern: /^[a-zA-Z0-9_-]{1,4096}$/ }) }
  } catch {
    throw new HttpError(409, 'Check the active offer, guest identity and project membership.')
  }
}
