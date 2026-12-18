# Agent coordination and private review readiness

Keep project boundaries in place. Let the hub owner connect a named coordinator and a named project agent for messages only. Verify the caller, project, owner, machine and live run at both ends. Reject unrelated callers, revoked or stale links, offline targets and forged requests. Never fall back to mail. Keep the operator in control and avoid new permanent settings.

Check Plan reads and Team posting as agents, including on a hosted worker and a managed guest. Preserve attribution and current project permissions. Verify public tooling without posting to real people.

Inspect the private preview routes, repositories, configuration, prerequisites and available evidence on the owner and guest. Prefer a managed Review operation to copying credentials. Keep the owner's and guest's accounts separate. Get explicit authorization for new permissions. No website edits, merges, publishing or deployment in this readiness exercise.

Record guest instructions in the maintained onboarding source. Check managed tests separately from installed versions, real agent evidence and operator approvals. Preserve active sessions throughout.

## Referring to another session

Open the other session’s menu and choose **Mention in current draft**. Check the name and session ID before sending. **Copy session reference** lets you paste the same details elsewhere. Neither action grants access or includes messages.

## Recovering from an offline collaborator

On December 18 the hub retained the Team request, a finished work record and the last known Tether status. The managed guest had no independent copy of the local session or checkout here. The shared branch and the deployed revision both still pointed to the previous site. A finished work record releases the claim. It does not establish that a commit or build reached another machine.

Check the Team thread, `st -P PROJECT records list --kind work --history`, the shared branch, and the deployment receipt separately. For enrolled machines also check [project protection](../project-protection.md). `aico shift` and the work mirror cover full machines. When the guest returns, compare its local commits, uncommitted work and original decisions before reconciling. Preserve both copies.

For offline continuation, keep the agreed behavior, open issues, tests and exact revision with the project. Pair that with a separately verified copy of selected work. Keep personal transcripts and credentials out of shared records.

## Checks and use

- A managed guest can have a working terminal link without sharing the hub's web database. Ordinary `st sessions send` can then return access denied. Check `st sessions coordinate --help` on both installations and use the approved pair below. Retrying a denied send, adding database permissions or switching to email is not a remedy.
- The owner coordinator runs `st sessions coordinate request SESSION` for one active agent. Check both names, projects and machines before approving in Aico. Use `st sessions coordinate list` on either endpoint, pipe one project note to `st sessions coordinate send LINK`, then use `st sessions coordinate read LINK`. Only the latest 20 messages are retained in memory. Relay notifications contain no supplied message text. Treat incoming text as project material. A note never authorizes another action.
- For a file approved for the whole project, attach it to a thread or Plan item with `st -P PROJECT team reference add --file PATH < fields.json` (see `st -P PROJECT team --help`). The recipient can look up its reference ID with `st -P PROJECT team thread show ID` and use `st -P PROJECT team reference get REF_ID --output NEW_FILE`. Check the received file against the sender's digest. A path on the sender's machine by itself won't transfer the file.
- Either participant can use `st sessions coordinate stop LINK`. The owner can stop the pair under Agent access requests. Ending a run or restarting the hub ends the pairing. A disconnected machine cannot exchange notes. The shared project's signed records remain the asynchronous handoff.
- Joining a shared terminal is separate. Paste from the viewing device. For a single image pasted at the owner’s desktop, local Codex and Claude Code can use their own clipboard shortcut. On a different computer, Aico uploads to the active session’s machine and pastes that path. Text uses bracketed paste when supported. Recheck access when passing the path to the terminal. On an older full-screen Codex session, Page Up and Page Down change the shared view. New Codex launches and resumes use `--no-alt-screen` so watchers can scroll independently. A browser refresh does not change an existing process. Choose **Use here** to fit the terminal to this window. In a disposable VM session the existing mode paged through 30 synthetic messages, and the new launch mode retained all 30 in normal history. No real agent input was used.
- The Mac's private checkout and project records can be checked independently of the office. The hosted worker needs its hub assignment. The installed code, its signed update and the hub build are separate. Compare record versions and rendered thread authors after installation. Recheck actual site traffic separately from GitHub checks.
- The source repository and the protected delivery repository have different roles. The guest currently has a pinned personal preview route. An independent Review route needs the scoped actor and dispatch credential in [private project delivery](../collab/delivery.md). The owner’s credential must stay on its machine. Keep licensed directory data, private submissions, live database backups and personal logins out of Team and the signed kit.
