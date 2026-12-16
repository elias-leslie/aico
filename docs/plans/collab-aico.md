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
