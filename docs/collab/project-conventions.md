# Collab Aico — Shared Project Conventions & Dev Data Hygiene

## 1. Shared Context vs. Personal Context

- **In the project Git repo (shared, works offline on every hub):**
  - `ROADMAP.md` (Now / Next / Later)
  - `docs/plan.md` and `docs/adr/` (architecture & decisions)
  - `.aico/instructions.md` (project-specific agent rules, test commands, safety notes)
  - `project.identity.json` (project id, runtime metadata, optional preview prefix/domain)
- **Local to each hub (never committed):**
  - Personal memories and global preferences in local `context.db`
  - Personal AI subscriptions in `~/.config/aico/accounts.json` and Aico Logins (`localOnly: true`, `ownerEmail`)

## 2. Branch & Worktree Convention (Avoid Agent Collisions)

- Never have parallel agents edit `main` directly.
- Name branches `<person>/<topic>` (e.g., `nate/map-clusters`, `kasadis/church-audit`) and run concurrent work in dedicated git worktrees (`git worktree add ../wt-<topic> -b <person>/<topic>`).
- Every active worktree's uncommitted changes and commits automatically appear in Aico's **Changes** view (`/changes` or Workbench → **Changes**), alongside any registered preview URL.

## 3. Multi-User Hub Config (`~/.config/aico/users.json`)

On **your** hub (`collab-kasadis-gem.summitflow.dev`):

```json
{
  "users": [
    { "email": "YOUR_GMAIL_HERE", "name": "Owner", "role": "owner" },
    { "email": "nate.freeman.npi@gmail.com", "name": "Nate Freeman", "role": "collaborator" }
  ]
}
```

On **Nate's** Mac Lima hub (`collab-nate-mbp.summitflow.dev`), flip the roles so he owns his hub and local Logins:

```json
{
  "users": [
    { "email": "nate.freeman.npi@gmail.com", "name": "Nate Freeman", "role": "owner" },
    { "email": "YOUR_GMAIL_HERE", "name": "Owner", "role": "collaborator" }
  ]
}
```

## 4. Per-Project Secrets & Multi-Subscription Profiles

- **Shared project secrets** (GitHub org PAT/deploy key, Cloudflare token, dev `.env` secrets such as `SEEYOUSUNDAY_MODERATOR_TOKEN`): store in **Aico Logins** with `projects: ["seeyousunday"]`. They replicate automatically between linked collab hubs and stay cached locally for offline work.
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
