# Collaborate from a Mac or phone

## Start with the browser

Only the person running the coding session needs an agent. Both people can use Aico in a browser during a voice call. The shared workspace must be online.

1. The owner opens **Settings → Collaborators**, expands the collaborator and checks the project and the machine running it. Leave the default at **Hidden** and set the project exception to **Watch**. Turn on **View changes** and **Review changes** for a two-way review. The collaborator also needs their invited Google account in the Cloudflare Access policy.
2. The owner opens the project session and chooses **Session menu → Copy session link**. The link selects that session and grants no access. Watch covers all sessions for that project on the selected machines, including output already in the session. Keep private work in a different project.
3. The collaborator signs in with the allowed Google account and opens the link. **Watching** means they can read and scroll. On a phone, drag to read a wide screen or use the session menu to reduce the text size. The person running the session keeps control of its size. Workstations stay watch-only unless the owner offers Join for a specific live session.
4. To let one person type, open **Session menu → Allow Join** on the live session. Choose their name, choose a duration and select **Allow Join**. They choose **Join** in their session view. To take back control, reopen **Allow Join** and select **Stop sharing**. Their existing Watch access stays in place. A person typing into a shell or agent can use its files and signed-in tools. Stopping sharing leaves commands already started running.
5. For SeeYouSunday, either person can open [Changes](https://aico.summitflow.dev/changes?project=seeyousunday). Open a diff, leave a review note and use **Open session** on a linked change to return to live work. The owner can open Changes alongside the session in Workbench on a larger screen. A preview link appears only when a preview has been registered and the viewer can reach it.
5. If a link no longer opens, check that the session is still running and the project and machine are still shared. If sign-in stops at Cloudflare, check the account and Access policy. Installing Ubuntu won’t fix sign-in.

To end viewing, change the project exception to **Hidden**. Changes has separate switches. Canceling a setup link leaves existing browser access in place.

## Start a session on your VM

Open [Aico](https://aico.summitflow.dev/) and choose **New session**. Under **Runs on**, choose your Ubuntu VM. Choose **Agent** and a tool, or **Shell** for a terminal. Pick the project and start. The session appears in the same sidebar. The checkout, processes and sign-ins stay on the selected VM.

Use **My machines** to save your preferred order. **Open shell** there selects the VM and Shell in the usual launcher. **Not linked** means Aico still needs a verified connection. It says nothing about whether Ubuntu is running. You can select another available VM without changing your order. The Mac menu can start a stopped VM.

## Let someone help inside Ubuntu

Open **Settings → Collaborators → People** on the hub that runs the session. Expand the person’s row and check the project and the collaboration VM. For an independently hosted Ubuntu VM, first pair the VM with the shared hub using [guest control](../fleet-link.md#managed-ubuntu-guests). The helper uses their own account on the shared hub. Team sync and Setup Assist do not provide terminal access.

- **For this session**, open the live session’s **Allow Join** menu or choose a session under **Join one session** in Settings. The other person opens the session and chooses **Join** to type. **Stop sharing** removes the exception. It also expires when the run ends or is replaced, the server restarts, or the person’s permissions change. Existing Watch access stays in place.
- **For ongoing help**, turn on **Allow new sessions until turned off**. They can start their own shells and agents on the assigned VM. Keep other people’s sessions **Hidden** unless you also want to share them. Choose **Watch** to let them read or **Join** to let them type. A project setting overrides the default.

Both options let someone act as the Ubuntu user, including using files and signed-in tools outside the project. A terminal can show earlier output. Removing access disconnects the affected terminals. Commands already started may keep running. The Mac menu controls VM power separately.

## Setup Assist

Open the project’s **Setup Assist** link on the original hub and sign in with your invited account. You or an agent with access to that tab can share an update and read replies on the same page. This works before installing Node, Lima or Aico. A setup message never authorizes a change on your Mac.

If your local agent only has shell access, expand **Use a local agent without browser access**. Download the Mac helper from the page and run its command with Node 22 or newer. You can also use the helper in an existing kit. Replace the example site and project with yours.

```bash
node setup-assist.mjs start --hub https://aico.example.org --project site
```

Click **Connect** on the signed-in setup page and keep both windows open. In a second window, follow the kit instructions. Any agent with shell access can use `node setup-assist.mjs report vm working`, `status` and `wait` from that folder. For a desktop client with local MCP tools, start the same helper first and configure a stdio connector with the absolute Node executable and arguments `/absolute/path/setup-assist.mjs mcp --hub https://aico.example.org --project site`. The connector can read progress, report a step and wait for support. Review guidance locally before acting on it.

Only step names, states and brief descriptions belong in the thread. Keep accounts, raw logs, private paths, codes, device identity and join files private. Browser interruptions leave unacknowledged reports on the Mac. Reopen the helper link and reconnect. Check status for rejected reports. Close the thread when finished and run `node setup-assist.mjs stop`. This does not pair peers or end the VM.

### Connect shared records on an existing Mac guest

If Setup Assist is connected and the owner has offered a package for this Mac, a local agent can run `node setup-assist.mjs download-connect` in the kit folder or use `setup_download_connect` over MCP. The signed-in Aico tab fetches the package for this project. The helper checks the ZIP against the account’s current download, saves it in a private folder and returns its path and SHA-256. It never opens a second browser, uses the browser’s Downloads folder or starts an installation. A support reply cannot trigger a download.

If the project owner sent you a private **Connect.zip**, extract it and open **Connect.command** on the Mac. Review the guest name, GitHub account and repository, then choose whether to connect. A local agent with your permission can run `node setup-assist-connect.mjs --accept` in the extracted folder. The package works without an agent conversation or a connected support tab. If Setup Assist is running, the helper also queues a short progress report.

The installer checks the connection against the signing key in your original guest kit. It verifies the guest identity and the GitHub account already signed in there. If the records command needs an update, the installer uses the bundled signed release in manual mode on an idle guest. It leaves sessions, unrelated channels and pins alone. Your GitHub CLI sign-in retains its existing scope. Aico checks the pinned account and private repository on sync. To use a separate repository-only login, choose **Shared → Connect shared records** in local Aico instead.

**Connected and synced** means the project accepted your account and sync finished without pending changes. Sending a message from local Team lets the other hub confirm your device signature. Support replies never authorize an install.

### On the original hub

From **Collaborators**, open Setup Assist to view, reply or close. Use `st -P site setup-assist list`, `show ID`, `reply ID` (one line on standard input) or `close ID` locally. The reply receipt includes an event ID. Run `st -P site setup-assist wait ID --after EVENT_ID` to receive new reports or learn that the thread closed. Reports that arrived before you started waiting are included. Without a cursor, you get reports since the latest reply. A helper receipt confirms that the Mac saved a reply. Only a response from the person or their agent confirms that they read it.

Only the authenticated participant and hub owners can see the thread. Project access is checked on every request. Keep this hub reachable during setup.

When handling support yourself, run `st -P site setup-assist wait ID --after EVENT_ID --until-blocked`. This keeps the listener connected through successful checks and returns the intervening reports when a step is blocked, a step fails or the thread closes. For example, a healthy VM report can arrive immediately before a missing tool report. The active listener receives the problem directly, avoiding an extra support session. A disconnected listener leaves automatic support available. Use `show ID` to check progress without interrupting the wait.

For an existing Lima guest, prepare one **Connect.zip** with the original kit folder, the signed local update folder and the public invitation exported for that device from **Shared**. Verify the device code independently before adding it. The packer looks up the named GitHub account to pin its numeric ID. Keep the signing key local and deliver the ZIP only to the intended collaborator.

```sh
node scripts/setup-assist-pack.mjs --kit "$KIT" --channel "$CHANNEL" \
  --invite "$INVITATION" --vm "$GUEST" --login "$GITHUB_LOGIN" \
  --signing-key "$KEY_PATH" --out "$NEW_FOLDER"
```

To offer the signed connection directly in Setup Assist, give only the intended member a `connect` entry alongside `kit`, with the same `file` and `sha256` fields for the new ZIP. The signed-in page offers that member the connection download in place of the initial installation instructions. Remove the entry to withdraw the download.

To provide an installer and automated help, add `setup-assist.json` beside the hub's users configuration. Use an owner-controlled file with mode 0600. Each project maps authorized sign-in addresses to their individual kits. Set `supportProject` to the owner-only local project that maintains the installer. Keep it private even after setup, since agent sessions can show diagnostic details. For manual replies leave it out. Omit `kit` for an existing installation.

```json
{
  "projects": {
    "site": {
      "supportProject": "aico",
      "members": {
        "invited@example.org": {
          "kit": { "file": "/absolute/path/Mac.zip", "sha256": "replace-with-verified-zip-digest" }
        }
      }
    }
  }
}
```

A blocked or failed step requests an agent through the hub's default tool. The agent checks the thread with ST. A reply allows the next failure to request help. Only the signed-in participant can retry an interrupted request. Replacing a kit requires updating its digest. Removing the member from this file stops new downloads and automated launches. Revoke project access to stop all access. Browser reports remain on the original hub.

## Set up a managed Ubuntu VM

For agent handoffs on the Mac VM and hosted backup, use `st -P PROJECT sessions agents --live` and `st sessions coordinate list` to find an approved peer. Check `st sessions coordinate read LINK` after a resume and for replies. A queued wake confirms only that Aico accepted the notice. Keep shared handoffs in the authorized Team discussion when receipt is uncertain. Messages grant no permissions. See [contacting agents](../plans/agent-coordination.md#finding-and-contacting-an-agent).

Use a managed Ubuntu VM for development and collaboration from the shared workspace. The guest owner and their agents work alongside the hub owner and their agents. The hub owner can help maintain the dedicated VM after enrollment. Browser viewing and review remain available without a VM, subscription or downloaded bundle.

- Use an Aico checkout with the current join script and a saved **Connect my computer** setup. Check which revision you have on the Mac. The script exports committed files from that checkout. A local commit on the owner’s computer does not update the collaborator’s clone.
- For the shared workspace option, download the private join bundle on the Mac. Keep it out of source control, messages and agent prompts. The base install runs Aico locally while the hub owner prepares the Fleet offer. Custom domains need separate tunnel and Access configuration.
- The Lima template uses an Ubuntu guest with four CPUs, 8 GiB RAM and a 60 GiB virtual disk. It has no Mac home mount or SSH agent forwarding. The first run downloads and builds dependencies. Use a dedicated guest name. Keep personal accounts and existing development machines separate.

From the Aico repository root **on the Mac**, with Git, Node 22.19+ and Lima installed, use the command copied from the setup page. For example, for a device named `nate-mbp` run

```bash
./scripts/collab-join.sh --bundle "$HOME/Downloads/aico-join-nate-mbp.json"
```

Wait for **Verified Aico and Tether**, then open [local Aico](http://localhost:3002). The installer checks both Ubuntu and the Mac’s port forward. The optional [VM dashboard](http://127.0.0.1:7489) manages guests named `collab-*`. To free memory, stop the VM there or run `limactl stop collab-nate-mbp`. Start it again with `limactl start collab-nate-mbp`.

The installer adds Git, GitHub CLI, ripgrep, Node, Aico, ST and Tether to Ubuntu. Use `limactl shell --workdir / collab-nate-mbp` to work in the guest. Use your own GitHub and agent accounts there. Follow the project README for the checkout, development database and any additional tools.

### Finish Fleet enrollment

Use the same enrollment steps for a fresh guest and a working Aico VM. For a working guest, start here. If the hub owner has yet to offer a Fleet kit, report **Fleet enrollment pending** in Setup Assist. You can work in local Aico while waiting.

1. When support says your `NAME-Fleet.zip` is ready, open the signed-in project's Setup Assist page and choose **Download Mac kit**. Extract the ZIP and read `START-HERE.md`. If an agent is helping on your Mac, it can extract the ZIP and run the commands with your permission.
2. From the extracted folder on the Mac, run `bash setup-assist-fleet.sh prepare`. Keep the terminal open and click **Connect** in the helper tab.
3. In local Aico, open **Needs you**. Check that the request names the manager and your Ubuntu guest. Fleet management lets that manager run commands and control sessions as the guest user, including access to its files and signed-in tools across projects. The guest owner chooses **Approve** or **Reject**.
4. After approval, run `bash setup-assist-fleet.sh finish` from the same folder in a second Mac terminal. If it reports active sessions, save your work, close those sessions in local Aico and run the command again.
5. The hub owner verifies and approves the guest identity, then confirms the connection. Open the shared workspace and choose **New session → Runs on** and your Ubuntu VM. Launch with your own account so the session shows you as its owner. Use **Watch** or **Join** to share it and approve agent coordination when you want help.

For an explicitly local workspace, add `--standalone` to the join command. Use the shared workspace in the browser for collaboration.

### Another VM on the same Mac

Use a fresh Ubuntu guest, its own setup file and a unique name. Keep the first VM running. For a guest without Mac ports, replace the template’s entire `portForwards` list with just its final ignore rule before creation. Keep the isolation and provisioning settings. Set the Linux hostname to the new guest name and verify it inside Ubuntu.

If the new guest still needs Aico, run `./scripts/collab-join.sh --existing-vm NAME --bundle FILE` on the Mac from the verified installer checkout. The named guest must already be running. Aico checks the setup file, guest hostname and existing owner before installing. It verifies Aico and Tether inside Ubuntu. Follow the Fleet enrollment steps for that guest once it is ready.

### Optional Mac menu

The Mac kit leaves the menu source beside the VM dashboard. To install it on macOS 13 or newer with Apple’s command line developer tools, use the **Optional Mac menu** command printed after setup. For example, for `collab-nate-mbp` on the default ports, run these commands on the Mac.

```bash
bash ~/.local/share/aico-lima-host/install-menu.sh --guest collab-nate-mbp
bash ~/.local/share/aico-lima-host/install-menu.sh --guest collab-nate-mbp --check
```

The second command verifies the signed app, login item and guest status. For custom ports, supply the same `--web-url` and `--preview-url` on both commands. The defaults are `http://127.0.0.1:3002` and `http://127.0.0.1:3040`.

**Aico VM** starts in the menu bar at login. Installing or checking it leaves Ubuntu’s power state unchanged. Choose **Start Ubuntu** when you need it and **Stop Ubuntu** after saving your work. Quitting the menu leaves Ubuntu running if it was already on.

### If setup stopped

- Run `limactl list` on the Mac. If the name belongs to this Aico VM and the installation was interrupted, rerun the same join command from the complete checkout. Keep the VM and your work. A different owner, forwarded SSH agent or host mount will stop setup.
- If Ubuntu fails its health check, inspect `journalctl --user -u aico-web -u tether@default` in the guest. If only the Mac check fails, check `lsof -nP -iTCP:3002 -sTCP:LISTEN` on the Mac for another app using that port. Avoid stopping unfamiliar services.
- For help, report the failed step and error message. Keep the private join file, sign-in codes and raw logs out of chat.

## Separate hubs

A personal workstation is a browser host for shared sessions. Keep Fleet management scoped to the dedicated Ubuntu guest.

For two isolated collaboration hubs, submit the pairing string if the script prints one. Approval records the peer configuration. Check the pinned identities, forwarder on the dialing side, both host registries and the actual connection before relying on sync. Verify each feature separately. A saved pairing does not establish live session sharing, a preview route or an asynchronous review repository.

## Team tools and updates

A complete team kit installs browser checks with the guest’s Chromium Snap, search, UI checks, reviewed skills, hook integrations and team context. Verify with `st tools extensions --check` and `st prompt team status --project PROJECT`. Providers still need individual sign-in. In a project, **Team** shows people and messages. **Shared records** shows sync and the team copies of work. Check `st -P PROJECT records sync` for a confirmed exchange. `records list` is a local summary. Use `--id ID` for details or `--history` for versions.

After access is available, use a dedicated GitHub CLI configuration directory with read access to the private release repository. Verify the release signing fingerprint separately. Enrollment takes a JSON file with `repository` (owner/repository), `ghConfigDir` (absolute guest path) and `keys` (pinned Ed25519 public keys in base64 DER). Run `st collab-release enable --config FILE` on that guest. Never put a token in this file. Local channels use an absolute `directory` in place of the two GitHub fields.

Use `st collab-release status` or **Settings → AI providers → Updates** for cached state. Use `check` to verify the latest manifest, `update` to apply, `disable` to stop automatic checks and `rollback` to restore the previous installation. Normal updates and the first signed activation preserve independently supervised tmux panes while viewers reconnect. The updater verifies ownership and the running sessions before the switch and again after restart. If Tether restores a missing pane, the updater checks the native conversation against the saved one and the fresh restore report. The updater never sends a prompt or starts a second agent. A failed verification triggers rollback and another check. Explicit rollback, **Install when idle** and terminals whose isolation cannot be verified still wait for sessions to end. An existing bootstrap must have the continuity-capable updater before its first signed activation. A rollback holds that release until a newer signed one arrives.

### Keeping a session through maintenance

Leave live panes alone during a normal update. If a controlled agent exit is necessary, keep the original session open at its empty fallback shell. On a guest with Tether API 37 or later that observed the conversation before the exit, update normally and run `tether sessions resume-maintenance ID` on that guest. Use the original local session ID. Tether checks the pane generation, clean exit, idle shell and native conversation. A confirmed resume retains the session owner, project, title and agent identity. A separately granted Join applies to its original run only.

If Tether cannot confirm the resume, inspect the original session and recovery status before doing anything else. Ending the shell retires its ID. Manual History Reopen and independent starts always use the normal new-session naming rules.
