// Both shared Review and personal previews use the same authenticated Fleet
// actor. An absent peer is reserved for the installed owner's local CLI.
import { deliveryPolicy } from './delivery-policy'
import { ReviewDenied } from './deploy-source'

export type ReviewActor = (route?: { dedicated: boolean; ownerGuest: boolean }) => string

export function reviewAccess(
  call: { project: string; source: string },
  peer: string | undefined,
  root: string,
  resolveActor: ReviewActor,
  home: string,
) {
  const actor = resolveActor()
  function policy() {
    let selected: ReturnType<typeof deliveryPolicy>
    try {
      selected = deliveryPolicy(call.project, home)
    } catch {
      throw new ReviewDenied('Review access denied.')
    }
    const { executor, actor: owner } = selected
    if (
      !executor ||
      executor.sourceGithubCli ||
      executor.source !== call.source ||
      (peer === undefined
        ? owner !== actor
        : !executor.reviewPeers ||
          !Object.hasOwn(executor.reviewPeers, peer) ||
          executor.reviewPeers[peer] !== actor)
    )
      throw new ReviewDenied('Review access denied.')
    return { project: call.project, actor: owner, root, executor }
  }
  const ctx = policy()
  function recheck() {
    const route = {
      dedicated: peer !== undefined && !!ctx.executor.reviewSources?.[peer],
      ownerGuest: peer !== undefined && ctx.actor === actor,
    }
    try {
      if (resolveActor(route) === actor && JSON.stringify(policy()) === JSON.stringify(ctx)) return
    } catch {
      // A revoked grant cannot be substituted with the original actor.
    }
    throw new ReviewDenied('Review access changed.')
  }
  return { ctx, actor, recheck }
}
