// Pairing only imports public, project-scoped trust. The two device owners compare
// codes over an independent channel. A file alone never chooses a local login.
import { createHash, randomUUID } from 'node:crypto'
import { mkdirSync, renameSync, unlinkSync, writeFileSync } from 'node:fs'
import { dirname } from 'node:path'
import { isDeepStrictEqual } from 'node:util'
import { enrollmentCode, publicKeyOf, validName } from '@aico/fleet/identity'
import { validateStateRepoUrl } from './collab-state-sync'
import { objectBody, optionalString, requiredString } from './http'
import {
  active,
  configContents,
  parseRecordProjects,
  projectConfig,
  type RecordProject,
} from './project-record-config'
import {
  githubAccount,
  newRepositoryId,
  type RecordGitOptions,
  RecordsBlocked,
  RecordsOffline,
  syncProjectRecords,
} from './project-record-git'
import { HttpError } from './tether'
import { canAccessProject, type UserDirectory } from './users'

interface Context {
  id: string
  path: string
  name: string
  publicKey: string
  current?: RecordProject
  users: UserDirectory
  git: RecordGitOptions
}

const invalid = () =>
  new HttpError(422, 'Choose the correct Aico file and check the project and code.')
const conflict = () =>
  new HttpError(409, 'The project settings changed. Refresh and check the device again.')
const defaultLogin = (id: string) => id.slice(0, 72) + '-records'

function editors({ current, users, id, git, name }: Context) {
  if (!current) return []
  const local = current.devices.get(name)
  if (local?.role !== 'editor' || !local.authors.includes(current.owner)) return []
  const options = [{ email: '', name: 'My other device', author: current.owner }]
  for (const row of users.list()) {
    const email = row.email.toLowerCase()
    const member = current.members.get(email)
    if (
      row.role !== 'collaborator' ||
      (member && (!active(member, git.now()) || member.role !== 'editor'))
    )
      continue
    const resolved = users.resolve({ viaCloudflare: true, email })
    if (resolved.ok && canAccessProject(resolved.user, id))
      options.push({ email, name: row.name, author: member?.author ?? '' })
  }
  return options
}

export function pairingInfo(ctx: Context) {
  const { name, publicKey, id } = ctx
  return {
    device: { name, publicKey },
    code: enrollmentCode(name, publicKey),
    login: defaultLogin(id),
    editors: editors(ctx),
  }
}

function deviceRows(project: RecordProject) {
  return Object.fromEntries(
    [...project.devices].map(([name, device]) => [
      name,
      {
        publicKey: publicKeyOf(device.key),
        ...(device.hubUrl && { hubUrl: device.hubUrl }),
        role: device.role,
        authors: device.authors,
        ...(device.expiresAt !== undefined && { expiresAt: device.expiresAt }),
      },
    ]),
  )
}

function invitation(project: RecordProject, owner: string) {
  const { id, repoId, repoUrl } = project
  const file = {
    projects: {
      [id]: {
        repoUrl,
        repoId,
        patLoginName: defaultLogin(id),
        owner,
        devices: deviceRows(project),
        members: {},
      },
    },
  }
  // Bind the alias, project, repository, every signer, and attachment origins.
  const code = createHash('sha256')
    .update(JSON.stringify(file))
    .digest('hex')
    .slice(0, 16)
    .toUpperCase()
    .match(/.{4}/g)
    ?.join('-')
  return { file, code }
}

function matches(input: unknown, code: string | undefined) {
  return (
    typeof input === 'string' &&
    code &&
    input.replace(/[ -]/g, '').toUpperCase() === code.replaceAll('-', '')
  )
}

function addEditor(ctx: Context, body: Record<string, unknown>, prior: Record<string, unknown>) {
  const project = ctx.current
  if (!project) throw conflict()
  const editor = editors(ctx).find((entry) => entry.email === body.email)
  const author = requiredString(body, 'author', { pattern: /^[a-z0-9][a-z0-9_-]{0,62}$/ })
  if (!editor || (editor.author && editor.author !== author))
    throw new HttpError(403, 'Choose an active editor on this project.')
  const raw = requiredString(body, 'file').trim()
  const peer = objectBody(
    JSON.parse(
      raw.startsWith('aico-peer:') ? Buffer.from(raw.slice(10), 'base64url').toString() : raw,
    ),
  )
  const name = requiredString(peer, 'name')
  const publicKey = requiredString(peer, 'publicKey')
  if (name === ctx.name || !validName(name) || !matches(body.code, enrollmentCode(name, publicKey)))
    throw invalid()
  const devices = deviceRows(project)
  const members = objectBody(prior.members)
  const existing = project.devices.get(name)
  if (
    existing &&
    (publicKeyOf(existing.key) !== publicKey ||
      !active(existing, ctx.git.now()) ||
      existing.role !== 'editor' ||
      !isDeepStrictEqual(existing.authors, [author]))
  )
    throw new HttpError(409, 'This device name already has a different key or grant.')
  if (!editor.author) {
    if (
      author === project.owner ||
      [...project.members.values()].some((m) => m.author === author) ||
      [...project.devices.values()].some((d) => d.authors.includes(author))
    )
      throw new HttpError(409, 'That author already belongs to someone. Choose a different name.')
    members[editor.email] = { author, role: 'editor' }
    devices[ctx.name].authors = [...devices[ctx.name].authors, author]
  }
  const expiresAt = project.members.get(editor.email)?.expiresAt
  if (!existing)
    devices[name] = {
      publicKey,
      role: 'editor',
      authors: [author],
      ...(expiresAt !== undefined && { expiresAt }),
    }
  return { author, config: { ...prior, members, devices } }
}

function accept(ctx: Context, body: Record<string, unknown>) {
  const input = objectBody(JSON.parse(requiredString(body, 'file')))
  const grant = objectBody(input.projects)[ctx.id]
  const cfg = projectConfig(ctx.id, grant, !!ctx.git.allowLocalRepo)
  const { file, code } = invitation(cfg, cfg.owner)
  if (!isDeepStrictEqual(file, input) || !matches(body.code, code)) throw invalid()
  const local = cfg.devices.get(ctx.name)
  if (
    !active(local, ctx.git.now()) ||
    publicKeyOf(local.key) !== ctx.publicKey ||
    local.role !== 'editor' ||
    !isDeepStrictEqual(local.authors, [cfg.owner])
  )
    throw new HttpError(
      422,
      'This invitation does not match this device and author. Ask for a new one.',
    )
  const { patLoginName: _login, ...settings } = file.projects[ctx.id]
  return settings
}

function save(path: string, previous: string | undefined, updated: object) {
  mkdirSync(dirname(path), { recursive: true, mode: 0o700 })
  const tmp = path + '.' + randomUUID()
  writeFileSync(tmp, JSON.stringify(updated, null, 2) + '\n', { mode: 0o600, flag: 'wx' })
  try {
    if (configContents(path) !== previous) throw conflict()
    renameSync(tmp, path)
  } catch (error) {
    unlinkSync(tmp)
    throw error
  }
}

export async function pairRecords(
  ctx: Context,
  body: Record<string, unknown>,
  stillActive: () => boolean,
) {
  const { path, id, git, current } = ctx
  try {
    const raw = configContents(path)
    const root = raw === undefined ? { projects: {} } : objectBody(JSON.parse(raw))
    const projects = objectBody(root.projects)
    if (current && body.action === 'invite') {
      const { author, config } = addEditor(ctx, body, objectBody(projects[id]))
      projects[id] = config
      const project = parseRecordProjects(root, git.allowLocalRepo).get(id)
      if (!project) throw invalid()
      const result = invitation(project, author)
      save(path, raw, root)
      return result
    }
    // Older guests may have installed this very invitation before saving a login.
    // Never replace a working login, an existing CLI pin or any prior grants.
    if (
      current &&
      (body.action !== 'enroll' ||
        body.githubCli !== true ||
        !current.patLoginName ||
        git.secrets.hasSecret(current.patLoginName))
    )
      throw new HttpError(409, 'This project is already connected. No settings changed.')
    if (!current && Object.hasOwn(projects, id)) throw conflict()
    const login =
      optionalString(body, 'login', { pattern: /^[a-z0-9][a-z0-9._-]{0,79}$/i }) ?? defaultLogin(id)
    const action = body.action
    if (action !== 'enroll' && action !== 'start') throw invalid()
    const invited = action === 'enroll' ? accept(ctx, body) : undefined
    if (
      current &&
      !isDeepStrictEqual(projects[id], { ...invited, patLoginName: current.patLoginName })
    )
      throw conflict()
    if (body.githubCli !== undefined && (body.githubCli !== true || body.login !== undefined))
      throw invalid()
    if (!body.githubCli && !git.secrets.hasSecret(login))
      throw new HttpError(409, 'Save the token in local Logins or choose your GitHub CLI sign-in.')
    const auth = body.githubCli ? { githubCli: await githubAccount() } : { patLoginName: login }
    if (action === 'start') {
      const repoUrl = validateStateRepoUrl(requiredString(body, 'repoUrl'))
      const owner = requiredString(body, 'author', { pattern: /^[a-z0-9][a-z0-9_-]{0,62}$/ })
      const hubUrl = optionalString(body, 'hubUrl')
      if (!repoUrl) throw invalid()
      const repoId = await newRepositoryId(repoUrl, auth, git)
      projects[id] = {
        repoUrl,
        repoId,
        owner,
        ...auth,
        members: {},
        devices: {
          [ctx.name]: {
            publicKey: ctx.publicKey,
            role: 'editor',
            authors: [owner],
            ...(hubUrl && { hubUrl }),
          },
        },
      }
    } else projects[id] = { ...invited, ...auth }
    const project = parseRecordProjects(root, git.allowLocalRepo).get(id)
    if (!project) throw invalid()
    await syncProjectRecords(project, git, () => {}, current ? 'login' : action)
    if (!stillActive() || (current?.patLoginName && git.secrets.hasSecret(current.patLoginName)))
      throw conflict()
    save(path, raw, root)
  } catch (error) {
    if (error instanceof HttpError) throw error
    if (error instanceof RecordsBlocked) throw new HttpError(409, error.message)
    if (error instanceof RecordsOffline)
      throw new HttpError(503, 'Couldn’t reach the repository. No settings changed.')
    throw invalid()
  }
}
