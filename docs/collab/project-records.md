# Shared project records

Open a project's **Shared records** view to create a team item or copy a workflow or milestone. Preview the copy first. A workflow copy contains the diagram, summary and questions. A milestone copy contains its title, target date, confirmation and completion. Both leave the private original in place. Later edits to the team copy sync automatically. Check the text before sharing. Aico rejects unknown fields, many credential patterns, HTML, unsafe links and local paths, but cannot identify every private detail in prose.

## Connect a project

1. Register the same project ID on each participating Aico server. Keep each checkout on its own machine. Run `tether fleet identity full` locally and compare each machine's public key with its administrator over a trusted channel. The command displays the public identity. Keep private keys on their original machines.
2. Use a dedicated, empty, private GitHub repository for this project and this audience. Give only the intended team access. Everyone with repository access can read the full history. Keep code, installers, release manifests and the legacy `collab-state-sync.json` exporter separate. Use the repository's numeric ID and full name from `gh api repos/TEAM/REPOSITORY --jq '{id,full_name,private,fork}'`. Use an original repository with `private` true and `fork` false.
3. Use a separate fine-grained token scoped to that repository on each device. The owner can save it on the Logins page. For approved automated issuance on a personal hub, the local agent can pipe the new token directly from the issuer into `st logins add site-records`. Only Aico and the owner need access. Keep it local. Grant metadata read and Contents read/write for writers, Contents read for readers. Use the login name in the configuration below. Keep the token out of the URL, Git configuration and project records.
4. Save the following example with local values in `~/.config/aico/project-records.json` on each server. A custom `XDG_CONFIG_HOME` or `AICO_PROJECT_RECORDS_CONFIG` overrides the default path. Use a regular file owned by the web service user, mode 0600. Replace the two public-key placeholders and the sample repository ID. Device keys are machine names as configured on each Aico server. The signed document carries a public-key fingerprint and a short author alias. Emails and machine names stay in local configuration.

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
