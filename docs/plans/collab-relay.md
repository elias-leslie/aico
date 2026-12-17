# Aico collaboration over the internet

Elias and Nate need to open Aico from a phone, laptop or desktop, see which machines are available, share work and pick up from each other. Keep normal browsing, DNS, the main agent workspace and local development independent of any new service. No WARP, VPN, paid activation, R2 or reliance on Ultra. Retain one browser entry point, Access and outbound Tunnel, per-account machine preferences, authorized Fleet management and wakeable fallback VMs.

## Rollout and acceptance

**Finish the ongoing Ubuntu connection first.** A successful Setup Assist message, editor role, active tunnel, or Team presence proves only that specific step. Keep onboarding open until the named helper can start a new project session without the Mac browser or the Mac agent doing any work.

| Area | Evidence on December 17 | What closes it |
| --- | --- | --- |
| Records and Team | Both sides reported published records, no pending edits and simultaneous presence. Drive and three preview choices were visible. | Keep signed Git history authoritative. Recheck a pull and publication after updating either guest. |
| Local development | The Mac agent reported version 9, four CPUs, 8 GiB RAM, 47 GiB free, healthy Aico, Tether, jobs and preview. Claude Code, Codex, Gemini, Pi and Aico Agent were available. | Keep local work on loopback. Check the refreshed menu, its login item and resource display separately. People sign into providers themselves. |
| Guest access | The owner granted ongoing launch and Join on the Ubuntu VM. The Mac agent verified the signed refresh, installed the helper and passed the guest prerequisites. The older browser tab did not support connector activation. | Complete the authenticated enrollment below. Test the actual remote session independently. |
| Main hub, standby and hosted guest | The installed job now reads accepted Git objects from the registered checkout. All three reached the same release. The hosted VM passed direct web and Tether checks, and its Gemini launcher is ready. | Use Team on the main hub for hosted sessions. The hosted VM's own Team room is local. Independent publishing requires its own scoped repository access and a signing identity on every reader and the relay. |
| Performance and review | Independent Neon and Astra reviews completed. A two-peer relay test delivered 32 of 32 events with 23 ms p95. A 25-event burst used four refresh requests, down from 50. | These measure relay and refresh behavior. Include Git transfer and browser rendering when measuring visible message delivery. |

### Ongoing access to an independently hosted Ubuntu VM

1. Prepare the restricted browser address, current signed helper and exact device offer before the first connection. Verify that the tab supports the exchange while the operator is present. Reuse the existing signed-in session. If a legacy tab cannot handle the offer, reconnect with the current page before calling setup complete.
2. Have the local agent inspect the offer and confirm the device, site, existing accounts and permissions. Install only the approved connector on an idle guest. Keep its credential encrypted inside Ubuntu. Preserve local loopback access and independent login choices.
3. From the authorized account, open the protected guest address, check the machine and project, start a fresh SeeYouSunday shell, verify its host and project root, then end only the test session. Verify an unauthorized request is rejected. Check that the service is enabled on boot and that the Mac helper can go away without breaking access. Test a reboot only when it will not interrupt work.
4. Keep the independent browser entry distinct from a Fleet launch target. Offer a direct link for the appropriate users. Reserve automatic placement for machines whose availability and project access the launcher can check. A remote browser session can manage a running Ubuntu guest. The Mac menu controls VM power and resizing. A sleeping Mac cannot serve its guest.
5. For future collaborators, repeat these checks with their own accounts, VM, signing identity and access duration. A solo installation needs none of the sharing steps. Preserve per-machine manual updates, pins and explicit revocation. Never treat a shared public device fingerprint as a login secret.

Once verified, add the independent hub to the server owner's private `~/.config/aico/browser-hubs.json` on each serving hub. Use a JSON array of objects with `host` (guest name), `origin` (exact HTTPS origin starting with the guest name), `project` and `accounts` (the approved account digests from the offer). Set mode 0600. **My machines** and **New session** show a link only to listed accounts with host and project access. The application sends no credentials or draft, makes no background request to the site and never compares the site to available Fleet machines. Remove the link when decommissioning a guest. Revoke access on the guest itself.

### Long sessions

The live terminal can lose older rows when an agent redraws its screen. The browser also limits a seed to 20,000 history rows. A live Codex session had just 1,071 retained rows even though Aico could return the original user message from the saved transcript. Raising the terminal limit cannot address both cases.

Use the existing paged transcript for a **Beginning** action and earlier reading, leaving terminal input and rendering intact. Read the first page directly, then fetch pages in either direction near the viewport. Keep the visible message anchored as pages arrive, cap mounted rows, cancel stale requests on session changes and follow live output only after **Return to live**. Prefer the saved conversation for agents. Use bounded terminal pages for shells where available. Explain when history is missing or trimmed. Keep owner history private and recheck session access on every shared read.

This follows the separation between [T3 Code’s virtualized conversation](https://github.com/pingdotgg/t3code/blob/main/apps/web/src/components/chat/MessagesTimeline.tsx) and its [bounded terminal history](https://github.com/pingdotgg/t3code/blob/main/docs/user/terminal.md). Validate fast opening and steady memory on desktop and phone, a live agent producing output, switching sessions, an expired grant, compaction and a terminal redraw. This is a design recommendation pending implementation.

## Reviewed architecture

1. Review this plan independently with Gemini 4 Neon and a fresh Astra 6.3. Resolve omissions against the running hub and the code before implementation.
2. Keep signed Git records and per-machine outboxes as durable history. Add a small Workers Free service with a hibernating SQLite Durable Object per authorized project. Aico servers connect outbound without a browser. Authenticate each connection against enrolled project device keys and the exact repository, check expiry and revocation, and reject replay and oversized input. Push changes, availability and presence. Authorize locally before displaying anything. Use the existing Aico request and approval paths for grants, wake, handoff and commands. Keep sessions, credentials, terminal streams and file bytes off the relay.
3. Deliver Team changes to open clients promptly, including collaborators on separate machines. Preserve offline edits, fallback polling, duplicate suppression, reconnect and catch-up. Surface actual connection state and last confirmed availability. Keep signed work claims, discussions, review links, terminal sharing, per-account routing and approval boundaries intact. Sleeping machines cannot run commands. Never relaunch uncertain work on another machine.
4. Give Team a private, project-specific Google Drive library for shared designs and large files. Support browsing, opening and attaching authorized files. Use file-specific access or existing Drive sharing, a separate application grant for uploads and explicit ownership. Never repurpose backup or notes credentials. Preserve room and Drive access checks and avoid public sharing. Keep local attachments working, improve upload performance and distinguish file availability from publication of a message. Large transfers must avoid buffering whole files or blocking chat.
5. Check live Cloudflare and Drive capabilities. Deploy only scoped, authenticated free infrastructure through existing authorized channels. Keep the same protocol if Workers Paid is chosen later. Document configuration, enrollment, operational diagnostics, usage limits and rollback. Test current hub, standby, hosted guest and Nate's environment where reachable, and identify any missing authorization or offline target precisely. Never equate simulations with two live machines.
6. Exercise two independent identities and peers, browser and phone layouts, isolation, offline recovery, duplicate delivery, expired or revoked grants, reconnect, relay loss, uploads, idle and burst load. Compare delivery latency, request volume and transfer behavior with the previous polling path. Keep fallback usable without external dependencies. Run managed checks, commit scoped changes and rebuild the live app.
7. At completion, fresh Neon and Astra 6.3 reviewers independently exercise the implementation, including performance and optimization. Fix findings, rerun affected paths and report evidence, costs and any remaining limitations.

## Decisions and coverage

- Both directions matter. On the owning Aico, an explicit, expiring or ongoing machine grant should let the other person launch and direct agents as themselves and take over project sessions on the approved environment. Show the effective scope before granting. Invalidate on revocation, identity change or expiry. Provider sign-in is always manual. Leave all account selection and credentials alone.
- A device can announce confirmed Git checkpoints and short-lived presence only. Treat every hint as untrusted. Verify device signatures and local project membership, keep a deployment-controlled allowlist, coalesce a trailing refresh when a tip arrives during sync, and never echo a failed or unchanged exchange. Keep terminal authority and approval decisions on the granting hub. Distinguish sync availability from a launchable VM.
- Retain signed v1 message compatibility. Use query-free private Drive references and the viewer's own Drive access. Keep large transfers on Drive's resumable path. Never give access to unrelated folders or application backups. Keep Team usable while files transfer.

## Implementation and test guide

The independent design reviews agreed on keeping Git verification authoritative, avoiding a change to signed v1 messages, and keeping presence separate from terminal access. The implementation sends only small signed notifications about Git checkpoints and temporary presence. A receive event schedules ordinary record synchronization. A failed relay leaves Git sync, local queues and local access in place. Reconnecting reads current Git history. No remote execution, approval, key distribution, chat body, attachment or private focus text is relayed.

### Local and shared work

Open the installed app locally on each machine. The Mac menu opens its loopback forward to the Ubuntu guest. The browser at the main Aico address uses the signed-in account and its approved hosts. Select **My machines** to choose an order or opt into **Best available**. This balances spare CPU and memory against the time for a project availability check on each eligible online machine. An explicit host always wins. A session stays where it was created. A project must exist there. Switching machines starts from the files present there, so commit or share a checkpoint before handing off.

An owner can use Team alone on one Aico. Local messages retain their original audience. To share between a person's own machines or between collaborators, enroll each in the same signed records project. Keep separate signed repositories and separate Drive folders for different audiences. The relay is optional per project. Private data and local work remain available without it. External code providers still require network access. Everyone signs into their own coding tools manually.

Use **My machines → Session sharing** on the granting hub. Select a verified collaboration VM, teammate, project and duration. Choose Join for existing work, or Join and start sessions for coverage that includes new agent tasks. Check which access the recipient already has. Each owner decides independently. A shell on that VM can access that OS user's files and signed-in tools. Use a dedicated development environment. Revoking closes access dependent on the grant. Running work and independent user permissions remain. A records device, a relay connection or a Setup Assist report alone cannot launch agents.

### Project files

Open **Drive** in Team. The project folder opens in Google Drive using the viewer's own Google session. Upload designs and large files there, then attach their private links to a discussion. Recently shared links come from authorized Team messages. Google checks each viewer. An Aico grant does not change Drive permissions or ownership. Remove Drive sharing separately when access ends. Files uploaded by a collaborator into a shared My Drive folder normally count against that collaborator's storage. Ordinary small attachments use the original hub. Signed records carry their references and message text. A publication receipt does not guarantee the originating hub is reachable.

Keep optional settings under the service user's private ~/.config/aico directory, owned by the service user and mode 0600. Each local file overrides its entire bundled counterpart, even when invalid. An empty projects map disables that feature. A signed guest receives just the selected project. Pass --team-drive FILE, --team-relay FILE and --review-sites FILE to scripts/collab-team.sh --pack after --project PROJECT. Verify both the invitation's repo ID and the installed device fingerprint before relying on the relay.

- team-drive.json uses {"projects":{"site":{"folderId":"GOOGLE_FOLDER_ID"}}}.
- team-relay.json uses {"projects":{"site":{"origin":"https://relay.example.org","repoId":1234}}}.

### Relay deployment and rollback

Use the workstation's approved records registry. Name **all** projects in a deployment to that Worker. The generator exports device public keys, permitted author aliases and expiry times. Update the Worker when enrolling or revoking devices. Each hub independently checks its latest roster. Removing access locally immediately rejects incoming hints from that signer. Remove revoked devices from every project roster, update Git and Drive access, and redeploy to stop remote delivery.

Run the following with an authorized Workers Scripts connection for the target account and a new private temporary directory outside the checkout. Use a dedicated worker name. Check for unrelated existing scripts before installation. Do not share the temporary configuration.

```sh
umask 077
node scripts/team-relay/config.mjs WORKER_NAME PROJECT > "$PRIVATE_DIR/wrangler.json"
wrangler deploy --config "$PRIVATE_DIR/wrangler.json" --no-bundle --dry-run
wrangler deploy --config "$PRIVATE_DIR/wrangler.json" --no-bundle
node --test scripts/team-relay/worker.test.mjs
st check vitest -- packages/web-server/src/project-team.test.ts
```

The expected unauthenticated response is 403. Only a fresh proof for an enrolled key can open a room. In Team, check the connection in People and verify a message in each direction. Relay delivery latency excludes signed Git push and fetch time. Idle protocol pings do not create presence writes. The free plan can reject requests at quota. Inspect Workers and Durable Object usage before choosing paid capacity. No client or protocol change is needed to raise the plan. To pause a project, remove its endpoint from the local configuration and keep the remaining projects. To undo a Worker change restore the reviewed previous version with a current allowlist. Disabling relay access requires no rollback of signed history.
