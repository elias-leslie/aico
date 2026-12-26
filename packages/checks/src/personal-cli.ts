import { parseArgs } from 'node:util'
import type { deliveryPolicy } from './delivery-policy'
import { DeploymentError } from './deploy-source'
import { matchesDevelopmentTarget } from './development-domain'
import { personalPreviewRequest, runPersonalPreview } from './development-preview'
import { checkedTaskPreview } from './preview-source'

type Policy = ReturnType<typeof deliveryPolicy>
const invalid = () =>
  new DeploymentError(
    'Use preview --target mine [--dry-run], status or history --target mine, or rollback --target mine --version VERSION.',
  )
const stale = () =>
  new DeploymentError(
    'Could not verify this personal preview. Check its status before dispatching again.',
  )

// A guest requests only its own destination. The hub derives the account,
// target ref, workflow, environment and worker independently from its policy.
export async function personalCli(
  [action, ...args]: string[],
  project: string,
  registered: string,
  policy: Policy,
  origin: string | null,
  select: (root: string) => string,
) {
  if (!['preview', 'history', 'status', 'rollback'].includes(action)) return
  const owner = policy.executor && !policy.executor.sourceGithubCli && policy.executor.development
  const guest = policy.reviewHub?.development === true
  const target = policy.executor?.targets?.[policy.actor]
  if (!guest && (!owner || !matchesDevelopmentTarget(project, policy.actor, target))) return
  const { values, tokens } = parseArgs({
    args,
    tokens: true,
    options: {
      target: { type: 'string' },
      json: { type: 'boolean' },
      version: { type: 'string' },
      component: { type: 'string' },
      'dry-run': { type: 'boolean' },
      status: { type: 'boolean' },
    },
  })
  if (!values.target && (action === 'preview' || action === 'rollback')) throw invalid()
  if ((values.target ?? 'mine') !== 'mine') return
  if (
    Object.keys(values).length !== tokens.length ||
    values.status ||
    values.component !== undefined ||
    (action !== 'preview' && values['dry-run']) ||
    (action === 'rollback') !== (values.version !== undefined)
  )
    throw invalid()
  const source = guest ? policy.reviewHub?.source : policy.executor?.source
  if (!source || (guest && owner)) throw invalid()
  const root =
    action === 'preview'
      ? select(guest ? (policy.reviewHub?.checkout ?? registered) : registered)
      : registered
  const input = personalPreviewRequest({
    op: 'personal-preview',
    project,
    source,
    action: values['dry-run'] ? 'check' : action,
    ...(action === 'preview' ? checkedTaskPreview(root, source, policy.actor) : {}),
    ...(action === 'rollback' ? { version: values.version } : {}),
  })
  if (!input) throw invalid()
  let result: Record<string, unknown>
  if (guest) {
    if (!origin) throw stale()
    const response = await fetch(
      origin + '/api/projects/' + encodeURIComponent(project) + '/delivery/personal-preview',
      {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        redirect: 'error',
        body: JSON.stringify(input),
      },
    ).catch(() => null)
    if (response?.status === 403)
      throw new DeploymentError('This project has no authorized personal preview for this session.')
    if (response?.status === 409)
      throw new DeploymentError(
        'The task or preview changed. Check delivery history --target mine and reconcile the changes.',
      )
    if (response?.status === 422)
      throw new DeploymentError(
        'Check the task branch and acceptance result before requesting a personal preview.',
      )
    if (response?.status === 423)
      throw new DeploymentError('A delivery is in progress. Check the personal preview status.')
    if (!response?.ok) throw stale()
    result = (await response.json().catch(() => null)) as Record<string, unknown>
  } else result = await runPersonalPreview(input, undefined, root, () => policy.actor)
  if (
    !result ||
    result.actor !== policy.actor ||
    result.target !== policy.actor ||
    result.project !== project ||
    result.branch !== 'preview/' + policy.actor ||
    result.source !== source ||
    ('revision' in input && result.guestRevision !== input.revision) ||
    ('version' in input && result.version !== input.version) ||
    result.state !==
      (input.action === 'check'
        ? 'dry_run'
        : input.action === 'status' || input.action === 'history'
          ? 'observed'
          : 'submitted')
  )
    throw stale()
  return result
}
