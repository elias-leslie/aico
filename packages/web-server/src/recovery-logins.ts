import { LoginStore, loginMachine } from '@aico/fleet/logins'
import { loginPeers } from '@aico/fleet/logins-client'
import { API_CSP } from './guard'
import { objectBody, RAW, type RequestContext, type Router, requiredString } from './http'
import { recoveryProject } from './status-recovery-config'
import { HttpError } from './tether'
import { canAccessProject, type RequestUser, type UserDirectory } from './users'

const path = '/api/logins/recovery'
const suffix = '-recovery-identity'
const projectId = /^[a-z0-9][a-z0-9._-]{0,79}$/
const revisionId = /^[a-f0-9]{64}$/
type Options = {
  publicHost: string | null
  users: UserDirectory
  teamReaders?: (user: RequestUser) => boolean
  project: (id: string) => { name: string } | null | undefined
  env?: NodeJS.ProcessEnv
}

// A local owner alias, a machine and a service token are not signed-in people.
// The server verifies the Access assertion. Recheck the live directory after
// any request body read, immediately before accessing the local login store.
export function registerRecoveryLogins(router: Router, opts: Options) {
  const { publicHost, users } = opts
  const env = opts.env ?? process.env
  function access({ req, user }: RequestContext) {
    if (
      !publicHost ||
      req.headers.host !== publicHost ||
      (req.method === 'POST' && req.headers.origin !== 'https://' + publicHost) ||
      user?.mode !== 'cloudflare-access' ||
      !user.multiUser ||
      !user.email
    )
      throw new HttpError(
        403,
        'Sign in through Cloudflare Access on the Aico hub. If this computer connects locally, open the same page on your phone.',
      )
    const resolved = users.resolve({ viaCloudflare: true, email: user.email })
    if (!resolved.ok || !resolved.user.multiUser || resolved.user.role !== user.role)
      throw new HttpError(403, 'Sign in to Aico again.')
    const peers = loginPeers(env)
    if (!peers.full || peers.hosted)
      throw new HttpError(403, 'Open the owner hub to recover a backup.')
    const owner =
      user.role === 'owner'
        ? { owner: true, role: 'owner', machine: loginMachine(), userEmail: user.email }
        : undefined
    return { user: resolved.user, email: user.email, owner, store: new LoginStore(env) }
  }
  function eligible(email: string, project: string) {
    const current = users.resolve({ viaCloudflare: true, email })
    return (
      current.ok &&
      current.user.role === 'collaborator' &&
      current.user.email === email &&
      canAccessProject(current.user, project)
    )
  }
  router.on(
    'GET',
    path,
    (ctx) => {
      const { user, email, owner, store } = access(ctx)
      const readerProject = opts.teamReaders?.(user) ? recoveryProject : undefined
      if (!owner) {
        const keys = store.recoveryGrantsForRecipient(email).flatMap(({ project, revision }) => {
          const registered = opts.project(project)
          return registered && canAccessProject(user, project)
            ? [{ project, revision, label: registered.name }]
            : []
        })
        return { keys, readerProject }
      }
      const grants = store.recoveryGrants(owner)
      const keys = store.recoveryCandidates(owner).flatMap(({ name, revision }) => {
        const project = name.slice(0, -suffix.length)
        const registered = opts.project(project)
        if (!registered) return []
        const recipients = grants
          .filter((g) => g.name === name && g.revision === revision)
          .map((g) => g.email)
        const people = users
          .list()
          .filter((person) => eligible(person.email, project))
          .map(({ name, email }) => ({ name, email }))
        return [
          {
            project,
            revision,
            label: registered.name,
            ...(project === recoveryProject ? { recipients } : { granted: recipients[0] }),
            people,
          },
        ]
      })
      return { keys, readerProject }
    },
    { collaborator: true },
  )

  router.on(
    'POST',
    path + '/grant',
    async (ctx) => {
      const body = objectBody(await ctx.body())
      const { owner, store } = access(ctx)
      if (!owner) throw new HttpError(403, 'Only the owner can change recovery access.')
      const project = requiredString(body, 'project', { pattern: projectId })
      const revision = requiredString(body, 'revision', { pattern: revisionId })
      const email = requiredString(body, 'email')
      const name = project + suffix
      const changed = new HttpError(
        409,
        'Recovery access changed. Refresh the page and check the current key and recipient.',
      )
      if (body.action === 'allow') {
        if (!opts.project(project) || !eligible(email, project))
          throw new HttpError(403, 'Choose a current project collaborator.')
      } else if (body.action !== 'revoke')
        throw new HttpError(422, 'Choose whether to allow or revoke access.')
      try {
        store.grantRecovery(
          name,
          owner,
          { project, revision, email },
          body.action === 'revoke' ? 'revoke' : project === recoveryProject ? 'add' : 'allow',
        )
      } catch {
        throw changed
      }
      return { ok: true }
    },
    { ownerOnly: true },
  )

  // Browser attachment only. No JSON secret, display, agent relay or shared URL.
  router.on(
    'POST',
    path + '/download/:project/:revision',
    (ctx) => {
      const { project, revision } = ctx.params
      const { user, owner, email, store } = access(ctx)
      const unavailable = new HttpError(
        403,
        'Recovery key unavailable. Check your project access and reload the recovery page.',
      )
      if (
        ctx.req.headers['sec-fetch-mode'] !== 'navigate' ||
        !projectId.test(project) ||
        !revisionId.test(revision) ||
        !opts.project(project) ||
        !canAccessProject(user, project)
      )
        throw unavailable
      let key: Buffer
      try {
        key = store.recoveryKey(project + suffix, { project, revision, email }, owner)
      } catch {
        throw unavailable
      }
      const { res } = ctx
      const erase = () => key.fill(0)
      res.once('close', erase)
      res.setHeader('Cache-Control', 'private, no-store')
      res.setHeader('Content-Type', 'application/octet-stream')
      res.setHeader('Content-Length', key.length)
      res.setHeader('Content-Disposition', 'attachment; filename="' + project + '-recovery.agekey"')
      res.setHeader('Content-Security-Policy', API_CSP)
      res.setHeader('X-Content-Type-Options', 'nosniff')
      res.end(key, erase)
      return RAW
    },
    { collaborator: true },
  )
}
