// Both shared Review and personal previews use the same authenticated Fleet
// actor. An absent peer is reserved for the installed owner's local CLI.
import { deliveryPolicy } from './delivery-policy'
import type { DispatchExecutor } from './delivery-types'
import { ReviewDenied } from './deploy-source'

export type ReviewActor = (route?: { dedicated: boolean; ownerGuest: boolean }) => string

// The same editor may use a full checkout on both a signed Team device and
// a dedicated hosted machine. Source filtering and device identity are distinct.
export function dedicatedReviewPeer(executor: DispatchExecutor, peer: string) {
  if (executor.reviewSources?.[peer]) return true
  const grant = executor.reviewDirectoryPeers?.[peer]
  return grant?.identity === 'dedicated' && grant.actor === executor.reviewPeers?.[peer]
}

// Full source history is a separate, installed opt-in for an already paired
// dedicated mirror. Neither Team membership nor a directory grant implies it.
export function hubReviewPack(executor: DispatchExecutor, peer: string, actor: string) {
  const grant = executor.reviewDirectoryPeers?.[peer]
  return (
    grant?.transport === 'hub' &&
    grant.identity === 'dedicated' &&
    grant.actor === actor &&
    executor.reviewPeers?.[peer] === actor &&
    !!executor.reviewMembers?.[actor] &&
    !Object.hasOwn(executor.reviewSources ?? {}, peer)
  )
}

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
      dedicated: peer !== undefined && dedicatedReviewPeer(ctx.executor, peer),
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
