# Collab Aico — Shared Project Conventions & Dev Data Hygiene

## 1. Shared Context vs. State Repo vs. Personal Context

- **In the project Git repo (shared, works offline on every hub):**
  - `ROADMAP.md` (Now / Next / Later)
  - `docs/plan.md` and `docs/adr/` (architecture & decisions)
  - Project documentation for humans and agents. Reusable agent prompts live in the Aico context database.
  - `project.identity.json` (project id, runtime metadata, optional preview prefix/domain)
- **In a dedicated private [project records repository](project-records.md)**, team edits to shared workflows, timelines, decisions, handoffs and reviews travel as signed changes. A machine can publish them while its teammates are offline. GitHub access exposes the entire repository, including its history. Personal notes, billing, credentials and attachments stay out. The older `aico-collab-state` exporter can include time, invoices and secrets. Keep it separate and disabled for team use.
- **Local to each hub (never committed, never synced to collab peers):**
  - Personal memories and global preferences in local `context.db`
  - Personal `notes.db` and `notify.db` (collab peer-to-peer sync is restricted strictly to the **`web` DB only**; never peer a personal hub with a collab hub)
  - Personal AI subscriptions in `~/.config/aico/accounts.json` and Aico Logins (`localOnly: true`, `ownerEmail`)

## 2. Branch Convention & Overlap Coordination (No Mandatory Worktrees)

- Never have parallel agents edit `main` directly.
- Name branches `<person>/<topic>` (e.g., `nate/map-clusters`, `kasadis/church-audit`).
- **No mandatory worktree-per-session:** Separate hubs already have separate clones; on the same host, concurrent agents coordinate via `st lease` + `st commit --paths`, and across hubs Aico surfaces touched-file overlap hints. Optional background isolation worktrees remain visible in **Changes** (`/changes` or Workbench → **Changes**).
- Every active branch's commits (and live uncommitted WIP when the peer hub is online) appear in **Changes** alongside any registered preview URL and lazy-polled read-only GitHub PR badge.
- **Merge mode (per project):** Owned repos default to `Changes` review + checked-main `aico publish` (with fetch + rebase-or-refuse divergence guard); client/protected-main repos use GitHub PRs.

## 3. Multi-User Hub Config (`~/.config/aico/users.json`) & Fail-Closed Permissions

Permissions are **fail-closed**: omitting a collaborator's `permissions` block or any boolean flag defaults to **`false`**. Each hub's owner controls only what peers see on that hub, and an offline peer shows calmly as **Off** (never Failed/Late).

- Per-project `yourSessions`: `"hidden" | "watch" | "join"` — defaults to **`"hidden"`**.
- **`"join"` is never permitted on personal workstation `davion-sidarli`** (OS wall: a shell there runs as `kasadis` with sudo).
- Explicit `viewChanges` and `reviewChanges` flags gate the Changes feed and review markers.

Use **Settings → Collaborators** to update an existing account. Host access and project access are both required. The following example grants browser viewing and review for one project on a named hub. Substitute the actual hub name shown in Settings. A personal hub may share Watch while keeping interactive access off.

```json
{
  "users": [
    { "email": "owner@example.org", "name": "Owner", "role": "owner" },
    {
      "email": "viewer@example.org",
      "name": "Viewer",
      "role": "collaborator",
      "permissions": {
        "projects": ["seeyousunday"],
        "hosts": ["collab-kasadis-gem"],
        "yourSessions": "hidden",
        "yourSessionsByProject": { "seeyousunday": "watch" },
        "viewChanges": true,
        "reviewChanges": true,
        "interactiveTerminals": false,
        "managePreviews": false,
        "linkPeerHub": false
      }
    }
  ]
}
```

The Changes switches apply across the granted projects and machines. The session exceptions are per project. On a separate collaborator hub, the collaborator owns their own account and decides what they share in return. See [Browser and Mac setup](mac-setup.md).

## 4. Per-Project Secrets & Multi-Subscription Profiles

- Keep development credentials in authorized local stores. Supply each teammate with their own project-scoped access. Never put a secret in shared records, chat, team memory or a build.
- Use the dedicated records login only for that records repository. Keep publisher credentials in the trusted executor and use the [delivery policy](delivery.md) for each actor.
- **Personal AI subscriptions** (Claude, Codex, Antigravity, Gemini): keep `localOnly: true` + `ownerEmail` in Aico Logins and list non-secret config directories (`CLAUDE_CONFIG_DIR`, `CODEX_HOME` + optional `shadowHome`, `ANTIGRAVITY_DATA_DIR`) in `~/.config/aico/accounts.json`.

## 5. Gitignored Dev Database Snapshots (e.g. `seeyousunday.db`)

Use `scripts/dev-db-snapshot.sh` for safe SQLite WAL online backups before risky migrations or data audits:

```bash
# Snapshot (safe while Next.js / pipeline is running in WAL mode)
scripts/dev-db-snapshot.sh backup /srv/workspaces/projects/seeyousunday/data/seeyousunday.db

# List snapshots
scripts/dev-db-snapshot.sh list /srv/workspaces/projects/seeyousunday/data/seeyousunday.db

# Restore (stop writers first)
scripts/dev-db-snapshot.sh restore /srv/workspaces/projects/seeyousunday/data/seeyousunday.db <snapshot-file>
```
