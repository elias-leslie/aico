# Project primers and desktop recovery

A primer explains the project, its working environments, where to run checks, how delivery works and where recovery is documented. Read it at the start of an unfamiliar task. Keep current assignments in Team and the plan. Keep durable decisions in project memory. Keep sign-ins and recovery factors outside all three.

## Get oriented

On an installation with the overview command, run the short view first. The full guide is optional.

```sh
st -P "$PROJECT" overview
st -P "$PROJECT" overview --full
st -P "$PROJECT" pulse --brief
st -P "$PROJECT" plan show
st -P "$PROJECT" team work list
st memory search QUERY -s project --scope-id "$PROJECT"
```

The command reads the registered checkout's `docs/PROJECT-PRIMER.md` first. On the primary, it can then read the matching private file under `~/.config/aico/project-primers/`. Without either file, it shows relevant setup and service pointers. Retired projects remain archived and do not open as active work. A short introduction ends at `<!-- overview-end -->` or 1,200 characters. The full file is bounded at 64 KiB. No agent needs to load the entire guide into every session.

On an older install or without Aico, open the file directly. For shared work, put a reviewed primer in the project repository. A collaborator needs the revision that contains it. The primary's private collection is never distributed to guests. An agent running on a different branch can be given a reviewed copy of that one project's primer.

## Keep it current

The primary's **project-primers** routine runs at 03:45 Eastern, before the daily Drive backup. It checks active and retired registrations, builds a private guide per registration, tracks the committed setup files and lists the guides needing review in its run log. A newly registered project gets working pointers immediately through the command and a generated file on the next run. A manual edit is preserved and flagged. Other guides continue updating.

The maintained descriptions are in `/srv/workspaces/project-primers/guides.json`. Update the purpose, work, access, checks, operations, recovery or documentation list when a workflow changes. Compare the current operating documents before accepting a change. Update any shared repository primer in the same work. The routine tracks committed documents and manifests. It cannot infer a hosting change made only in a provider console. It reads no private project content to invent a description. The generated files in `guides/` and the owner copies are mode 0600. The library travels with the encrypted workspace backup, and the local copies with the home backup.

For each site or service, identify the source checkout, the intended audience, the provider console or supported command, how to confirm the live revision and where to find the approved restore procedure. Distinguish the site release from databases and submissions. A local-only project can name the relevant application or tool and how to rebuild it. State when access or recovery is unverified. Include only information that the intended audience should receive. The short view stays focused on the goal and where to start.

Use `st routines log project-primers` to see changes and the review list. Use `st routines run project-primers` after updating guidance. The current collection is in the workspace and home snapshots. A separate initial encrypted Drive checkpoint tagged `project-primers` holds `/Aico-project-primers.zip` with the 27 guides and two operating documents. For that checkpoint only, use an independent authorized restic configuration, list snapshots with that tag, then dump that file from the selected full ID into a new private folder. Prefer a later verified workspace snapshot when available.

## Use the shared SeeYouSunday kit

In the existing project Team folder, download **SeeYouSunday-Desktop-Handoff.zip** and open **START-HERE.txt**. Open a local checkout in the chosen coding app. The kit includes the project primer and a local checks and handback guide. It carries no project source, data, credentials, account names or recovery factors. A working copy or GitHub access is still required for code changes.

The primary's **seeyousunday-desktop-handoff** routine runs at 04:15 Eastern. It verifies the pinned Team folder and file identity, rebuilds the three approved texts with validated numeric tool versions and checks the uploaded bytes. Unchanged bytes skip the write. The two routines run separately from the full Drive backup so one failure cannot block the other. Neither invokes a model. They require the primary to be running.

Review changes to the startup text, checks or the project's committed primer for public-safe content. Refresh the matching SHA-256 entries in `docs/desktop-recovery/approved.json` with those exact reviewed texts. Rebuild and inspect the resulting ZIP locally before running the routine. Changed unreviewed text, missing pins, an unavailable repository or a different Drive file stops that update and leaves the previous file available. Inspect the routine result and the remote checksum. Never add arbitrary files, chats, configuration dumps, secrets or recovery keys to this shared package.
