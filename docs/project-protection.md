# Recover a project without the original Aico machine

Start with **My machines** → **Backup and sync**. Check which project, when the machine last reported and whether there is a separately verified copy. A local copy can survive a bad edit. If the machine is gone, use its independent repository. Keep recovery access and a copy of these instructions somewhere outside the affected machine.

## Recover first

1. Use a clean Linux account with Python 3.11 or newer, restic and the recovery files from a trusted checkout. A Drive repository also needs rclone. The standalone command requires only `packages/ops/scripts/project_protection.py`, `packages/ops/scripts/project_archive.py` and `packages/ops/data/project-protection.json` in that directory layout.
2. Obtain the approved private recovery policy and the **replica** recovery key using the independent recovery account. The local key and original Aico installation are unnecessary. Update file references in the private copy for the recovery machine. Keep the same project and device labels. Use an absolute path for the new restore directory. Keep the folder private and allow space for the archive and restored files.
3. Inspect the available generations. For suspected corruption use the last known good full snapshot ID in place of `latest`.

```sh
tool=(python3 -B packages/ops/scripts/project_protection.py --project "$PROJECT")
replica=(--file "$POLICY" --target replica)
"${tool[@]}" list "${replica[@]}"
"${tool[@]}" verify latest "${replica[@]}"
"${tool[@]}" restore latest "${replica[@]}" --to "$NEW_FOLDER"
```

Restic checks the encrypted storage. Aico validates the archive structure, file permissions, hashes, revision and manifest in a new private folder before making the result available. Compare the reported manifest hash with the original protected receipt when available. A restored directory contains the selected files and their revision reference. It contains no Git history. Obtain the matching trusted checkout separately, compare before merging, preserve newer edits and avoid two active writers. Never activate jobs, secrets, agent hooks or deployment scripts from the restored data without reviewing them.

For SeeYouSunday use the matching project recovery instructions in `ops/backups.md`. Check the directory data, source rights, raw polygons, decisions and holds together. Reconcile current removals before using an older edition. Hosted signups, deployments, accounts and DNS have their own project recovery procedures. For complete Aico and office recovery use [the travel guide](travel-recovery.md).

## Enroll only the selected work

A customer or collaborator controls their own enrollment. Existing guests retain their update setting. An administrator can prepare a policy for an authorized project. Keep it outside the project, owned by the local account and mode 0600. The machine name must match the Aico device alias. An example for a disposable local project follows. Replace the example paths with the actual approved selection and secret references.

```json
{
  "schema": 1,
  "project": "example",
  "device": "collab-demo",
  "root": "/work/example",
  "include": ["README.md", "src", "data"],
  "required": ["README.md", "src", "data/pilot.db"],
  "passwordFile": "/private/example/local-password",
  "replica": {
    "repository": "/mnt/independent/example/collab-demo",
    "passwordFile": "/private/example/replica-password"
  }
}
```

- Select only approved relative paths. List each essential database and input individually under `required`. A required directory must have eligible contents. Select a SQLite database by its name. Aico consolidates committed journal changes in isolated scratch. An input change during capture invalidates that attempt. Hidden files, credential filenames, private keys and dependency directories are excluded. Links in selected trees can block capture. Review file contents for embedded credentials and unrelated information. The selection applies to tracked and untracked files.
- Keep identity files, personal memories, browser profiles and provider logins out of the selection. Store separate keys through the existing approved recovery process. Never put secret values in the policy, arguments, reports or chat. Replacing a device requires a fresh enrollment. Avoid copying a signing identity.
- Without `replica`, only the encrypted local repository is maintained. For another disk, use a separately initialized restic repository. Local paths never count as off-site. The Mac host needs a consistent encrypted project export outside the Lima disk for Time Machine. Independently check local backup inclusion and restoration. Aico does not inspect the personal disk.
- On an approved **owner** machine use `rclone:NAME:Folder/PROJECT/DEVICE` and a private `rcloneConfig` file for a dedicated Drive destination. Keep office credentials off collaborator systems. On a guest use a pre-provisioned project-specific append-only receiver over `rest:https://HOST/PROJECT/DEVICE/` with an approved private `authFile` for the restic REST backend. It contains username and password fields. Isolate each writer at the server, block deletion and access to other repositories, and verify independent recovery access. A service in the same office has the same outage risk. Use a genuinely independent off-site endpoint before relying on the off-site label. An HTTPS URL alone cannot prove a different physical location, server-side access policy or a forwarding job to Drive.
- Provision the **replica** before enrollment. The command initializes only a missing local repository. Where practical, use [restic’s shared chunker parameters](https://restic.readthedocs.io/en/stable/045_working_with_repos.html#copying-snapshots-between-repositories) when preparing a new pair. Use independent recovery keys. An isolated repository per device prevents unwanted access to other contributors’ backups.
- Optional `reportTo` takes a numeric `repoId` and `recipient`, the verified receiving device’s SHA-256 fingerprint. Both devices require an active grant on that project and an authenticated Team connection. Only the named recipient can receive the signed project report. The report carries counts and times. It omits project contents, credentials and message text. Removing the report preference stops future sharing. Removal of the device grant prevents that peer’s cached report being selected. A live machine without a receipt still has unknown coverage.

After reviewing the scope, run the first line to preview. The second line enrolls and schedules **only when that transfer is approved**. Omit `--schedule` for manual operation. The existing scheduler lists the routine under Routines.

```sh
st -P "$PROJECT" protection plan --file "$POLICY"
st -P "$PROJECT" protection enroll --file "$POLICY" --schedule
st -P "$PROJECT" protection status
st protection machines
```

Use `st -P "$PROJECT" protection run` for an immediate checkpoint after an important decision, hold, handoff or before a migration. Use `protection schedule` for an enrolled manual project. Schedule checks run every five minutes on the enrolled host. Exposure under 15 minutes is a target while online. Capture, bandwidth, sleep and ongoing writes can extend it. The local repository holds pending copies through a replica outage. Confirmation matches the copy to the source snapshot ID and tree. Check the last successful restore separately. A new installation or missing report is unconfirmed. For authorized agents, CLI `status` reads the local receipt without a repository request.

## Verify and plan retention

The first copy and subsequent weekly checks restore a generation in private scratch. For an extra verification, use `st -P "$PROJECT" protection verify latest --target replica`. Confirm a separate machine can restore without the office each quarter, before travel and after changing recovery access. Keep the existing monthly Aico drill. Time a real rehearsal before committing to a recovery estimate.

```sh
st -P "$PROJECT" protection retention --target replica
st backup retention srv-workspaces --target native --json
st backup retention workspaces --target drive --json
st backup snapshots srv-workspaces --target native --all --json
```

Retention commands are previews. They never expire or prune a point. The project policy selects recent, hourly, daily, weekly and monthly points in UTC. Choose `"retention": "personal"` for a shorter preview. Apply contractual limits separately. Monitor repository capacity and protect the last verified generation. An older T7 point needs a matching completed capture receipt and read-only subvolume on the configured disk. Missing proof hides that point without deleting it.
