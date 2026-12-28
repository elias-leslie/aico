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

### Finding and contacting an agent

1. Run `st -P PROJECT sessions agents --live`. Narrow the result with `--role ROLE`, `--host HOST` (or `local`) or `NAME@HOST`. Confirm the project and session ID if names repeat. A guest sees its local directory and live peers on its own approved links. An older guest can still use `st sessions coordinate list`. A missing direct mail route does not establish that a guest is offline.
2. For a registered local agent use `st sessions send NAME 'question'`, then `st aico wait reply ID` and `st sessions confirm ID`. A request acknowledgment confirms acceptance. Check the actual result separately.
3. Across managed machines, check `st sessions coordinate list` first, including after a resume. Reuse the active link. An owner coordinator can request a project agent. A collaborator can request another of their own agents in the same project on a different managed guest. Use `st sessions coordinate request ID@HOST` only when a new owner decision is needed. The owner should check both sessions.
4. Pipe one short project note to `st sessions coordinate send LINK`. Check `st sessions coordinate read LINK` for an actual reply. Reading silently sets `readAt` on incoming notes. Send a result or question, skip courtesy receipts. Never treat a message as permission. Keep credentials and personal material out.
5. For an unconfirmed handoff that the project may see, check the existing authorized discussion with `st -P PROJECT team read --at MESSAGE_ID`. If still needed, reply there with one short pending question and refer to the original handoff. Avoid duplicate work. Never copy private notes to a wider audience or paste into an agent terminal.

### When a live agent misses a wake

`st sessions coordinate list` shows `unread` for incoming notes and `awaitingRead` for outgoing notes without a receipt. An active link can have `peerState: unknown` when the terminal is running but Tether cannot verify the agent is idle. Check `readAt` with `st sessions coordinate read LINK`. If your own state is unknown, check for incoming notes when you next work in that session. Keep any active work running. Never send a second wake or paste into the terminal to test it.

For planned maintenance after a controlled exit, use `tether sessions resume-maintenance ID` on the original host. Aico resumes Codex with `--no-daemon` so Tether can observe the conversation in the terminal’s process tree. A manual resume through a shared Codex server can leave that conversation outside the tree. Never exit a working session to clear a warning.

### What survives

- The hub saves all unread notes and the latest 20 read notes, including their IDs and receipts. After a restart or machine reboot, only the original approved sessions can retrieve them. A remote read acknowledges only the notes that fit the response. Read again while `remainingUnread` is positive. A partial result can also mean older read notes expired or earlier history was missing before migration.
- The hub imports surviving private runtime files once and verifies the encrypted copy before removing each original. The separate owner-only directory beside the hub data folder uses a nested subvolume on Btrfs and a `.nobackup` marker. The hub binds each encrypted conversation to its approved link and protects the key with a user-scoped systemd credential. If the key or file is lost or damaged, the link shows as unavailable and Stop still works. Host loss can lose this history. Keep durable project records in the authorized Team thread and Plan.
- After Tether verifies the same recipient in a new session generation, the hub reuses a queued notice or requests one idle reminder for that link. It records the attempt before dispatch. An interrupted dispatch may require a manual check with `st sessions coordinate list`. A hub restart alone, a read receipt or a courtesy reply never triggers a reminder.
- `queued` and `delivered` describe the notice. A dropped or unconfirmed notice leaves the note available for a manual read. Only `readAt` records the other session retrieving that note. It does not confirm agreement, completion or approval. Check before retrying. The hub coalesces identical unread sends. If specifying `--source-key KEY`, reuse it only for the same note within this window, including after a lost response. No automatic resend or relay occurs.
- Pending approval challenges expire under the original grant rules and do not survive restart. Stop, a confirmed session end, replacement or lost authorization removes the window. A temporarily unreachable peer blocks exchange until revalidated.

### Related operations

- For a file approved for the whole project, attach it to a thread or Plan item with `st -P PROJECT team reference add --file PATH < fields.json` (see `st -P PROJECT team --help`). The recipient can look up its reference ID with `st -P PROJECT team thread show ID` and use `st -P PROJECT team reference get REF_ID --output NEW_FILE`. Check the received file against the sender's digest. A path on the sender's machine by itself won't transfer the file.
- Either participant can use `st sessions coordinate stop LINK`. The owner can stop the pair under Agent access requests. A hub restart or confirmed in-place recovery keeps the approved pair. Ending or replacing either session ends the pairing. A disconnected machine cannot exchange notes. The shared project's signed records remain the asynchronous handoff.
- Joining a shared terminal is separate. Paste from the viewing device. For a single image pasted at the owner’s desktop, local Codex and Claude Code can use their own clipboard shortcut. On a different computer, Aico uploads to the active session’s machine and pastes that path. Text uses bracketed paste when supported. Recheck access when passing the path to the terminal. On an older full-screen Codex session, Page Up and Page Down change the shared view. New Codex launches and resumes use `--no-alt-screen` so watchers can scroll independently. A browser refresh does not change an existing process. Choose **Use here** to fit the terminal to this window. In a disposable VM session the existing mode paged through 30 synthetic messages, and the new launch mode retained all 30 in normal history. No real agent input was used.
- The Mac's private checkout and project records can be checked independently of the office. The hosted worker needs its hub assignment. The installed code, its signed update and the hub build are separate. Compare record versions and rendered thread authors after installation. Recheck actual site traffic separately from GitHub checks.
- The source repository and the protected delivery repository have different roles. The guest currently has a pinned personal preview route. An independent Review route needs the scoped actor and dispatch credential in [private project delivery](../collab/delivery.md). The owner’s credential must stay on its machine. Keep licensed directory data, private submissions, live database backups and personal logins out of Team and the signed kit.
