# Collab Aico

Elias and Nate each work in their own checkout, using their own accounts and agent of choice. Either can work while the other is offline. A personal Aico server can serve authorized project sessions in the browser without becoming a replication peer of an outside collaborator.

## What goes where

| What | How it travels | What to expect |
| --- | --- | --- |
| Code, diagrams in source, project docs, roadmap, ADRs and test definitions | Project Git repository | Fetch the branch on the other machine. Uncommitted work stays in its checkout. |
| Team guidance, general and project memory approved for sharing, roles, skills, Aico, Tether, hooks and ST extensions | Owner-signed stable release per audience | Enroll each guest once. A change to ST browser arrives with the next published build. A local edit or live session can defer installation. |
| Shared decisions, knowledge, workflow diagrams, dates, reviews, work notes, handoffs, dependencies, incidents and delivery requests | Signed changes in a dedicated private records repository | Edits queue offline. Conflicts keep both versions until resolved. A copy of a local item becomes a distinct team item. |
| Project conversation and mentions | Team, local to a hub until enrolled in records | Anyone in the room can read a mention. Earlier local history remains on its original hub for the original audience. |
| Files, screenshots and recordings | Protected files on the originating hub | A remote link requires that hub and access there. Put durable project assets in the project repository when appropriate. |
| Presence, a short shared status and permitted active sessions | Visible browser activity and authorized Fleet connections | Live information expires. Signing into one site does not grant access to other session contents. |
| Private memories, provider accounts, keys, logins, browser profiles, personal drafts, time, invoices, notifications, session transcripts and untracked databases | Stay local to the relevant trust boundary | No bulk state export or automatic cross-person access. Local administrators can access their own guest. |

Use [Mac setup](../collab/mac-setup.md), [project conventions](../collab/project-conventions.md), [project records](../collab/project-records.md) and [delivery](../collab/delivery.md). Use a separate channel, project repository and records audience for unrelated clients. Only pair dedicated collaboration hubs with one another. Do not enable the legacy state exporter for this flow.

## Agent and tool inventory

- Aico CLI, project registry, ST checks, scoped commits and project delivery stay in the common command surface. Codex, Claude Code, Antigravity and Pi use their supported integrations. Aico’s built-in agent also loads the installed baseline. Never copy personal model sessions, mutate third-party tools or treat incoming messages as executable instructions.
- The portable extension set includes browser checks, code search, UI checks, GitHub delivery and Cloudflare integration. Actual privileges depend on the guest’s own credentials. Native host administration, the personal browser, backup controls, private hunt tools and unrelated workspaces are local. Keep skill discovery lazy and inspect the capability manifest for each installation.
- Baseline changes come from the reviewed team definitions. Local instructions and settings live in the Aico databases. Team knowledge received through records is reference material. For shared behavioral changes review the source, advance the baseline and issue a signed update.
- For context cost, inspect actual delivery with `st prompt measure --audit` and `st tools manifest --density adaptive --format json --profile agent_startup --project PROJECT`. Check CLI, web, resumed and blank sessions separately. Reuse startup context and request history only when useful. Avoid extra model calls for presence, sync or delivery.
- The design follows [Anthropic’s harness review](https://claude.dev/blog/unhobbling-agent-harnesses/) and the [T3 comparison](t3-learnings/plan.md). Keep interactive work on its host, use a small shared state layer, and measure cost before adding helpers.

## Setup Assist

Use the original hub and the collaborator's own browser login before the guest is ready. Bind the Mac helper to loopback. Exchange progress and plain replies through the signed-in tab, with manual reporting if local tools are unavailable. A failed step wakes a support agent on the owner's selected project. Keep the installer, replies and diagnostic text separate from commands, credentials and machine pairing. Test duplicate delivery, a disconnected tab, access changes, interrupted installation and a signed-in resume. Check the real Mac separately when its owner is available.

## Release and acceptance

Start from the accepted Aico commit and accepted tool sources. Pack the reviewed project baseline and toolkit with `bash scripts/collab-team.sh --pack NEW_DIR --root "$PWD" --project PROJECT`. Build a first-install bundle with `python3 scripts/collab-bundle.py --commit FULL_SHA --team NEW_DIR --out Aico.bundle`. Both use the same filtered source export. The bundle adds the Lima bootstrap and excludes Git history.

For an approved release, use `st collab-release pack --commit FULL_SHA --team NEW_DIR --sequence N --signing-key KEY_PATH --out OUT`. Use a strictly increasing sequence for every update, including toolkit-only changes. Publish the manifest and its named archive together as one stable release on the private channel. Keep signing material out of GitHub, kits and shared devices. Verify the downloaded manifest, signature, size and hash independently. A local commit or a Git push to a tool project does not publish a release.

Verify enrollment using an authorized account on each machine. Compare device fingerprints over an existing trusted channel. Exercise offline edits in both directions, a conflict, a mention and an authenticated download. Check that an unrelated project stays hidden. Test one update with an open session, then a clean activation and rollback. Test deployment against a private sample only when authorized. The public site has its own release decision.

## One project, separate workspaces

Open Team once on desktop or web to get a reusable window alongside the current agent. Small screens and blocked pop-ups use the inline view. In **All messages**, choose a discussion or start one by name. Sending the first message makes the discussion visible to everyone in the room. Drafts, intended recipients, replies and attachments stay separate while switching discussions. **Copy link** uses the shared HTTPS hub where configured. A link never adds a member.

Use **Preview** for a design review. Choose a page on one site, include matching paths on the other sites and optionally enter the revision under discussion. The reported commit is context supplied by the sender. A branch preview can change while the link stays the same. Keep the protected preview and Team side by side. Only a participant with independent access can open a preview or view a running agent session.

**Copy for agent** points a chosen agent to a named discussion or a message. The agent reads a bounded excerpt in its own project, without marking the conversation read or automatically acting on messages. A message reference can include nearby messages from the project room. Conversations, work notes and attachments grant no access to a terminal or private session.

### Coordinating changes

Open **Work** to see active work across all discussions, including work started by agents. Add a meaningful title, branch and repository paths. A folder covers descendants. A shared branch alone is a warning. Finish your entry when done. Conflicted versions remain visible for reconciliation in Shared records.

The agent commands are available outside Team. For example, in a project named site the following commands inspect the selected discussion, check the current work list and claim a file.

```sh
st -P site team read --topic "Welcome page"
st -P site team work list
st -P site team work check --branch preview/design --path web/welcome.tsx
st -P site team work start --title "Adjust welcome heading" --topic "Welcome page" --branch preview/design --path web/welcome.tsx
st -P site team work finish --id ID
```

List reports a local snapshot. Check syncs before comparing paths. Start checks before and after saving so it can report a simultaneous claim and the new ID even if the exchange fails. These are advisory records across independently available machines. Resolve overlaps with the other editor, keep offline work on a separate branch and check again before sharing. Use the returned ID to finish only your own active entry.

## Machine choice and covering for a teammate

Open **My machines** beside Projects to see which VM is online, which can start on demand, and where the next session will run. Add machines, move them up or down and save. The order follows the signed-in account across the hub and its trusted standby. A shared project, a records pairing or a setup report alone cannot connect a VM.

In **New session**, select a machine under **Runs on**, choose an agent or shell and select the project. This overrides the order for this session. An unlinked first choice stays visible until the user chooses another machine or enrollment completes. A previously connected machine that goes offline can yield to an eligible backup. Starting a session can wake a VM. Once a launch is submitted Aico never retries it on a different machine. Reopening a running session stays on its original machine. A checkout and uncommitted work stay on that machine too.

In **My machines → Session sharing**, the owner of an eligible collaboration VM can let a named collaborator join their current and future interactive project sessions there. Choose a duration or **Until revoked**. The grant stays on the issuing hub. Stop sharing there to disconnect a viewer who relies on it. The underlying session and commands keep running. A terminal can reach the VM user's files and signed-in tools outside the project. Use the existing single-session Join control when covering only one session.

An iPhone can use Aico through Safari or its Home Screen web app, with the same account permissions as the desktop browser. The person controlling a terminal can answer its prompts. Hub-level approvals and device enrollment stay with the owner. The Android notification app is optional for this workflow.

## VM support and update boundaries

[Guest control](../fleet-link.md#managed-ubuntu-guests) lets the shared hub manage the Ubuntu VM. The hub owner can share individual sessions and allow ongoing launches for named collaborators. A separate maintenance grant on Collaborators can cover status, selected coding tools and signed updates. Each scope can be off, require an approval or stay enabled until revoked. A signed profile and a working protected route must be in place first. Installing Aico alone leaves access off. The guest keeps local controls and their own provider logins.

A manual guest can select **Install when idle** for a verified release. The request applies to that exact release and can be canceled. The Mac menu controls Lima and changes CPU, memory and disk capacity while Ubuntu is stopped. The menu and Setup Assist helper are installed on macOS separately from an Ubuntu update. Confirm both versions on the guest before reporting completion.
