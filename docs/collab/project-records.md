# Shared project records

Open **Plan** in Team chat or Projects to work from the same list. Set a due date to put an item on **Timeline**. Moving the date keeps its priority. If two people edit the same item offline, compare their versions in **Projects → Shared** and choose what to keep.

The owner can compare earlier entries from ROADMAP.md with private milestones and the shared list in Projects. Check for overlapping work and different dates before adding anything. Private notes, reminders and assessments stay private. When you add a Team message to Plan, the message links to the item.

Use **Projects → Shared** to create other records or share a workflow. Preview the diagram, summary and questions before sharing. Changes to the shared copy leave the private workflow alone. Aico rejects unknown fields, many credential patterns, HTML, unsafe links and local paths, but cannot identify every private detail in prose.

## Connect a project

Register the same project ID on each Aico server. Keep a separate checkout on each machine. Use a dedicated, empty, private GitHub repository for this project and this audience. Everyone with access can read the full history. Keep code, installers, releases and the legacy state exporter separate.

1. On the first hub, open **Projects → Shared → Connect shared records → Start a new shared project**. Enter the private GitHub repository URL and your author name. Add the HTTPS address teammates use for Aico if you want them to open attachments. Aico checks the repository identity and pins its numeric ID.
2. On the new device, open **Shared → Connect shared records → Download device file**. Give the public file to the project owner and confirm the device code separately, for example by phone. The web app uses the configured Aico name, even when the operating system uses another hostname.
3. On the first hub, choose **Pair another device**. Choose an existing project collaborator or your own second device. Choose the file, enter the confirmed device code and select **Add editor device**. New editors can write records and Team messages under their assigned author name. Download the invitation, send it to that device and confirm the invitation code separately.
4. On the new device, select the invitation file and enter its code. Choose the login on this device and select **Connect and sync**. Aico checks the public keys, author, private repository and existing signed history before saving. It leaves other projects alone.

Each machine can use **Use my GitHub CLI sign-in** if its own account already has repository access. Aico pins the local GitHub login and account ID. Switching accounts pauses sync. GitHub CLI credentials stay in GitHub CLI. Alternatively, save a separate fine-grained token on each machine in **Logins**, named after the project with a `-records` suffix. Grant Metadata read and Contents read and write on just the records repository. Readers only need Contents read. Keep token values out of invitations, Git configuration and messages.

The command line can export a device file and accept an invitation. The code for the device prints separately. Replace the example invitation code with the one you confirmed.

```sh
st -P site records device > device.json
st -P site records enroll project-records.json --code 1234-5678-9ABC-DEF0 --github-cli
```

Use `--login site-records` instead of `--github-cli` to select an existing local login. A guest that already installed the matching invitation without saving a token can finish with the same `--github-cli` command. Re-enrollment cannot replace a saved login or change existing permissions.

## Configuration reference

Aico stores the settings in `~/.config/aico/project-records.json`. A custom `XDG_CONFIG_HOME` or `AICO_PROJECT_RECORDS_CONFIG` overrides the default path. The file belongs to the web service user, mode 0600. Device names and member emails stay out of signed project records. Invitations contain device names, public keys, author permissions, the repository and any configured attachment origins. Keep these files within the project.

This example uses a dedicated local login.

```json
{
  "projects": {
    "site": {
      "repoUrl": "https://github.com/example/site-project-records",
      "repoId": 123456,
      "patLoginName": "site-records",
      "owner": "alex",
      "devices": {
        "alex-desktop": {
          "publicKey": "PUBLIC_KEY_FROM_ALEX",
          "hubUrl": "https://alex.example.org",
          "role": "editor",
          "authors": ["alex", "sam"]
        },
        "sam-laptop": {
          "publicKey": "PUBLIC_KEY_FROM_SAM",
          "role": "editor",
          "authors": ["sam"]
        }
      },
      "members": {
        "sam@example.org": { "author": "sam", "role": "editor" },
        "reader@example.org": { "author": "guest", "role": "reader" }
      }
    }
  }
}
```

This example is for Alex's server. On Sam's server, change `owner` to `sam` and remove Sam's local collaborator entry. Keep the trusted device list consistent across the two servers. A trusted device can attest to **every** alias in its `authors` list. Grant only the aliases that device needs. For read-only devices choose `reader` and an empty `authors` array. Each device and member accepts an optional `expiresAt` in Unix milliseconds.

A collaborator using the web app must also sign in through Cloudflare Access, be listed in the local Aico users directory and hold the project grant. Changes permissions govern reading and authoring review records. A local owner or CLI uses that server's owner alias. Anyone who administers the host can access its local data. Use a separate guest for a different trust boundary.

## Team chat and presence

On a single hub, **Team** appears for projects where the owner and at least one named collaborator share access. A local collaborator needs project access plus both view and review permissions for Changes. The chat stays on that hub.

Adding a project to the records configuration gives it a separate room. This room uses the project members and trusted device aliases above. Original participants with current access can still open their earlier local messages and files in read-only history. They stay on the original hub. If the audience changes while composing a message, Aico stops the send so the writer can check the recipients.

Readers can follow along and set a status. Editors can send messages, choose who to notify and attach up to eight files. A notification draws attention to the message. Everyone in the project room can still read it. A mention of the hub owner also creates a quiet inbox entry, subject to Settings > Notifications.

**Send** publishes the message text, author, chosen recipients, date and random file IDs as signed records to the private repository. Offline messages wait on the sending hub. File contents and names stay on that hub. To let remote teammates open files, set the sending device's optional `hubUrl` to its trusted HTTPS origin on the receiving hubs. Use only an origin, without a path or trailing slash. Omit it if there is no trusted address. Opening an attachment still requires a current login and access to the room on the sending hub. A file never becomes readable through chat until its uploader sends it.

Presence updates about every five seconds in the active room. A closed or disconnected browser drops out after 30 seconds at most on its hub. A paired Aico peer can see the active aliases and short statuses for the same project and repository only when its current Fleet key matches the device entry and both sides allow web sync for the project. These updates stay in memory. Without a live peer connection, Git still delivers messages. Session names appear on the local hub only for running work with a recorded owner and only where the viewer already has host, project and session access. Presence and chat never create agent tasks or billable time.

## Threads, requests and references

In a shared room, choose **Start thread** under a message or open **Threads** beside **Plan**. The original author and message stay attached. **Request a reply** adds the discussion to each selected editor’s **Needs you**. **Reply** keeps the request open. **Answer** clears your own request.

**Settle** closes outstanding requests. Choose a reply as the answer, keep the thread for reference, dismiss it or link work. Settled threads remain searchable. Reopening a discussion keeps its history and linked work. Request new replies explicitly. If another hub changed the discussion offline while you settled it, check the merged discussion and settle it again.

Use **Link to Plan** to find existing work first. Creating a dated item also puts it on Timeline. A settled thread can still have unfinished work. Attach files, Drive links, HTTPS links or a project design from either view. A design identifies the revision you discussed. Check for changes before relying on a newer version. A remote attachment still needs access on the original hub.

**Ask agent** sends a specific request to a project agent. Choose review, work or a Plan change. Agent posts show who sent them and who they’re working for. An agent can ask its own user for a reply, link work or add a reference. People decide when to answer, settle or reopen. Chat, quoted instructions and references grant no authority.

- `st -P site team thread list` lists discussions. Use `team thread show ID` for the replies, linked work, versions and references, or `team thread show --plan ID` to start from work.
- `st -P site team request list --mine` lists your outstanding requests. Use `team reference get ID --output NEW_FILE` to save an available original file or reviewed design view.
- `st -P site team read --agent --at MESSAGE_ID` returns the addressed request and its context. Compare the original version with the current work before acting. Use `plan show --agent`, `plan add --agent` and `timeline plan --agent` in the delegated project session. Pipe the result to `team reply --at MESSAGE_ID`. To attach a file or design to your answer, use `team thread reply` with `at` set to the request’s message ID. This still works if the team has settled the discussion.
- For a write, send JSON on standard input with the room ID, a new UUID and the current versions. Reuse that UUID for a retry of the same operation. Run `st -P site team` for the fields.

The UI and ST use the same project Team threads API. Each discussion refers to a signed starting message. Signed comments with source `team-thread` carry the links, per-person requests and settlement across hubs. Older clients can sync these comments but need an update to display Threads.

## Check a sync

```sh
st -P site records list
st -P site records sync
```

The first write creates the dedicated branch `aico-records-v1`. Sync rejects unrelated refs and non-record files. On hosts where a Git pre-push policy independently checks the destination, the policy must also have read access to the private repository. An administrator can provision that branch with an empty root commit before connecting the servers.

For a test project, create a sample item and verify that another server receives it.

```sh
printf '%s\n' '{"kind":"decision","data":{"title":"Pilot","body":"Start with volunteers.","assignee":"sam","source":"Team meeting"}}' | st -P site records save
st -P site records sync
```

- **Saved locally** means the signed version is in the local database and queued. Keep that machine's data until publication. **Published** means Git accepted the version. **Applied** means the receiving server committed its copy locally.
- **Off** leaves changes queued. The server tries on startup, when records change, and every two minutes for enrolled projects. An active chat checks more frequently. Use **Sync** or `records sync` for an immediate exchange. A powered-off peer is fine.
- **Conflict** preserves both histories. Compare the versions, choose a starting point, combine the edits and save. A deletion is a version too. Device clocks display dates and check expiry. They never choose a winner.
- **Blocked** means the project settings, repository, grants, signatures or history need attention. Check the device pins, login, project grants and private repository ID. Keep the local database. Recover the verified history with the administrator before resuming. Never force-push a replacement or discard an unpublished outbox.

## API and record contents

`GET /api/projects/:id/records` returns local status, the last completed exchange, queued count, active versions (`heads`) and earlier versions (`history`). `POST` to the same path with `action` set to `sync`, `save`, `share` or `remove`. The ST commands take the same JSON on stdin with `action` omitted.

For a new item pass `kind` and `data`. A caller may supply a stable UUIDv4 `id` for safe form retries. To edit or remove one, include its `id` and all current version hashes in `parents`. A stale edit returns HTTP 409. For `share`, pass the original `kind`, `id` and `version`. A commit review uses its full `change_key` and the `reviewVersion` from the Changes response. Each reviewer can update or withdraw only their own assessment of that revision.

Workflows use the existing diagram editor. Milestones include title, target date or null, confirmed and done flags. Other kinds are `knowledge`, `decision`, `handoff`, `comment`, `work`, `reference`, `review`, `delivery`, `incident` and `standard`. They use title and body with optional source, assignee, next step, blocker, branch, commit, revision, status, target, time zone, HTTPS URL and lists of dependencies, files or checks. Use repository-relative paths and stable revisions for files. Reviews require a revision and one of `needs_review`, `reviewed`, `changes_requested` or `withdrawn`. Incoming records are data for review. They cannot change access, install software, authorize spending, send mail, run instructions or deploy.

## Revoke access

Remove the member and remove their alias from the relevant device grants on all servers. Remove lost or retired devices from the trusted device list. Revoke the repository token and GitHub access separately. Remove any web or direct peer grants that no longer apply. These changes take effect locally when read. They cannot erase prior downloads. A device that already accepted an old version keeps its history. A fresh server will refuse unknown historical signatures, so retain a verified local backup before retiring a signer. Use a new repository and share clean copies for a new audience.

## Isolated verification

From the Aico checkout, run `st check vitest -- packages/web-server/src/project-records.test.ts packages/web-server/src/collab-state-sync.test.ts packages/web-server/src/team-files.test.ts packages/web-server/src/sync/transport.test.ts`. These tests use disposable local Git repositories, synthetic identities, local SQLite databases and mocked GitHub checks. They cover offline edits, restart, a lost acknowledgment, conflicting clocks, tombstones, permissions, rewrites, forged records, private attachments, hidden sessions, chat notifications and billing isolation. They do not test a live GitHub login or deploy any changes.
