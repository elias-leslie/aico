# Collab Aico — Symmetric Dual-Hub Plan

**Goal:** Evolve Aico into a lean, self-owned, long-term multi-project collaboration platform for two (or more) agentic engineers across Linux workstations, Proxmox (`davion-gem`), and macOS — with zero single point of failure, hard segmentation on both sides, 100% Cloudflare + Gmail auth, multi-account isolation (AI subscriptions, GitHub, Cloudflare), Proxmox-grade Mac VM manageability, and a universal desktop/mobile Changes feed.

**Long-term architectural invariant (Heavy Path Compatibility):**
Start on the **Light Path** (stock Linux Tether inside isolated Lima `vz` VMs on macOS so there is zero immediate dual-OS Tether maintenance tax), **while keeping every new boundary OS-agnostic** — `VmProvider` (`proxmox` | `lima` | future `native-darwin`), WAN Fleet transport, two-user Gmail identity, Logins scoping, multi-account provider profiles, previews, and the Changes feed — so a native macOS `session-engine` backend can plug in later without redoing any hub, web, fleet, logins, or UI layer.

---

## Target Topology (Option 2: GitHub Async Backbone + Opportunistic P2P WAN Link)

**Zero always-on machine required for collaboration.** Either side can power off at any time without stalling async reviews, time logs, mockups, or shared dev secrets. `davion-gem` remains strictly personal standby (phone app, push sender, backups, personal standby) — collab does not depend on it staying on.

```text
YOUR SIDE (works 100% if others are off)          COLLABORATOR SIDE (e.g., Nate Freeman)
┌──────────────────────────────────────────┐     ┌──────────────────────────────────────────────┐
│ Collab hub: kasadis-gem (or collab VM)   │<───>│ Nate's Mac (Apple Silicon, Lima vz ONLY)     │
│  ├─ Aico Web + Hub                       │ WAN │  ├─ hub: nate-mbp (Lima VM: Aico Web + Hub + │
│  │   https://collab-kasadis-gem.         │Ed255│  │   Tether, mounts: [], localhost:3002 +     │
│  │   summitflow.dev                      │TLS  │  │   https://collab-nate-mbp.summitflow.dev)  │
│  ├─ dev VMs: kasadis-dev-* (seeyousunday)│ via │  ├─ Extra cloned collab-* Lima VMs           │
│  └─ previews: sys-<slug>.summitflow.dev  │ CF  │  ├─ aico-lima-host (scoped LaunchAgent:      │
│                                          │(live│  │   list/start/stop/clone/APFS snapshot)     │
│  Opportunistic direct P2P link when BOTH │only)│  └─ previews: sys-nate-<slug>.summitflow.dev │
│  hubs are online: watch/join, previews,  │     │     (No worker VM on davion-gem to start)    │
│  live WIP, web-DB-only sync              │     │                                              │
└──────────────────────────────────────────┘     └──────────────────────────────────────────────┘
                           \                         /
                            ▼                       ▼
              ┌──────────────────────────────────────────────────┐
              │ GitHub Async Backbone (works across off shifts)  │
              │  1. Project repo: code, <person>/<topic>         │
              │     branches, ROADMAP.md, plans, ADRs            │
              │  2. Private `aico-collab-state` repo (narrow     │
              │     owner-created PAT, daemon syncer only):      │
              │     reviews/, people/<id>/time/YYYY-MM.jsonl,    │
              │     invoices/, mockups/, secrets/<proj>.env.age  │
              └──────────────────────────────────────────────────┘
```

**Naming & Scaling for Many Collaborators:**
- **Owner-qualified device/hub IDs:** `<person>-<device>` (e.g., `kasadis-gem`, `nate-mbp`, `nate-studio`) paired with each node's immutable Ed25519 public-key fingerprint in `/etc/aico/fleet-peers.json`. Avoids generic `mac`/`gem` collisions as collaborators and devices grow.
- **Cloudflare Universal SSL (decided: free 3rd-level names):** Stick with free 1-level wildcard names on `summitflow.dev` (`collab-<hub-id>.summitflow.dev` for hubs, `<project>-<slug>.summitflow.dev` for previews — e.g. `collab-kasadis-gem.summitflow.dev`, `collab-nate-mbp.summitflow.dev`, `sys-nate-map.summitflow.dev`) at $0 with zero cert errors. `previewHostnameTemplate` remains configurable per project for projects with their own domain (`<slug>.seeyousunday.org`).
- **Descriptive preview slugs:** Prefer descriptive slugs (`sys-audit`, `sys-nate-map`, `sys-claim-flow`) defaulting from `<project>-<owner>-<branch-slug>` with automatic numeric suffix fallback only on collision.
- **Collaborator runtime (Nate):** Start with his Mac Lima `vz` VM only (no worker VM on `davion-gem`).

**Segmentation & Fail-Closed Security Guarantees:**
- Personal `davion-sidarli` Aico, `kasadis` home, Neri, homelab backups, `notes`/`notify` DBs, and personal Logins stay completely walled off from `kasadis-gem` / `kasadis-dev-*` and from `aico-collab-state`. Never make a personal hub a sync peer of a collab hub.
- **Collab sync filter (`web` DB only):** Peer-to-peer sync between collab hubs replicates strictly `web` DB tables — never `notes` or `notify`.
- **Fail-closed permissions:** A collaborator with an omitted permissions block or omitted flags in `users.json` (`packages/web-server/src/users.ts`) defaults to `false`. Logins without an explicit `projects` list (`packages/fleet/src/logins.ts`) grant zero projects to collaborators.
- **Per-project session visibility (`yourSessions`):** Per-collaborator, per-project `yourSessions: hidden | watch | join` defaults to **`hidden`**; **`join` is never allowed on personal workstation `davion-sidarli`** (OS boundary: a shell there runs as `kasadis` with sudo). Add explicit `viewChanges` / `reviewChanges` flags. Each hub owner controls only what peers see on their own hub.
- **State-repo isolation:** `aico-collab-state` is private, per-collaboration, holds zero personal data, and uses its own narrow owner-created fine-grained PAT scoped strictly to that repo (agent shells stay blocked from pushing; `main` stays `aico publish`-only; global pre-push verifier + gitleaks scan every daemon push).
- Collaborator Mac Lima VMs run with `mounts: []` (no macOS filesystem mount, no SSH agent forwarding); `aico-lima-host` only manages allowlisted `collab-*` Lima instances (zero arbitrary shell).
- Every hub works 100% independently when any other hub is powered off; unreachable/stopped peers and Git sync lag show calmly as **Off** (never Failed/Late, never raising alerts).

---

## Milestones

### Milestone 1 — Dual-Hub Foundation & Two-User Gmail Auth
- **Origin Gmail identity (`packages/web-server/src/access.ts`, `users.ts`, `server.ts`, `http.ts`):**
  - Extend `AccessVerifier` with `verify(headers)` returning the verified `email` claim from `cf-access-jwt-assertion` (RS256 + `aud` + `iss` + `type === 'app'` + `exp`/`nbf`).
  - Add deployment-configured `users.json` (`AICO_USERS_CONFIG` or `~/.config/aico/users.json`) mapping allowed Gmail addresses to `{ email, name, role: 'owner' | 'collaborator', permissions }` with **fail-closed defaults** (omitted permissions block or flags evaluate to `false`). Absent `users.json` preserves exact single-owner behavior on personal hubs.
  - Reject unlisted Gmail addresses arriving via Cloudflare with `403` (defense in depth).
  - Expose `{ enabled, mode, authenticated, identity, email, name, role }` on `GET /api/auth/session`.
- **Safe mutual viewing & per-user web state (`packages/web-server/src/terminal.ts`, `db.ts`, `api.ts`, `web-frontend`):**
  - Track session `owner_email` metadata and per-user `session_seen` (backward-compatible `web.db` migration).
  - Enforce per-collaborator, per-project `yourSessions: hidden | watch | join` (default **`hidden`**; **`join` is never allowed on personal workstation `davion-sidarli`**). When `watch` or `join` is enabled, `TerminalHub` still opens another user's session read-only by default (drops `data` and `paste` frames server-side and never claims terminal size); explicit **"Join / Type"** switches to interactive mode only when `yourSessions === 'join'`.
  - Gate host-admin routes (host power, backups, host-steward, owner-only Logins mutations) to `role === 'owner'` when multi-user mode is active.
- **Infrastructure (`davion-gem` + Cloudflare):**
  - Provision segmented `collab-gem` (hub) + `collab-dev` (project worker) on `davion-gem`.
  - Expose `collab-kasadis-gem.summitflow.dev` behind Cloudflare Tunnel + 2-Gmail Cloudflare Access policy (and prepare the matching `collab-nate-mbp.summitflow.dev` tunnel token for his Mac).
- **Verification:** Unit + integration tests for JWT email extraction, allowlist refusal, `GET /api/auth/session`, server-enforced read-only terminal input drop + interactive join, per-user `session_seen`, and live smoke test on `collab-gem`.

### Milestone 2 — Opportunistic Direct P2P WAN Link + Lima Mac VM Manageability
- **1-hop peer-hub WAN federation (`packages/fleet/src/settings.ts`, `hub/hub.ts`, `fleet.ts`, `web-server/src/sync/start.ts`):**
  - Support explicit WAN tunnel endpoints (e.g., loopback `cloudflared access tcp` proxies or explicit `wan: true` host endpoints) while retaining Aico's pinned Ed25519 TLS 1.3 allowlist (`/etc/aico/fleet-peers.json`).
  - Link connects **opportunistically** whenever both hubs are online (live watch/join, live previews, live WIP) and degrades calmly to **Off** when either hub is powered off — zero always-on relay required.
  - Restrict collab peer sync strictly to the **`web` DB only** (never `notes` or `notify`).
  - Add **1-hop non-recursive federation** between `mode: 'full'` peer hubs (each hub shares its local + local-worker sessions without relaying back or triggering cross-hub auto-updates).
- **Mac Lima VM setup (`docs/collab/lima-collab.yaml`, bootstrap script):**
  - Repeatable Ubuntu LTS Lima template (`vmType: vz`, `mounts: []`, automatic `localhost` port forwarding, systemd + cgroup v2 + Tether + Aico Web + `cloudflared`).
- **Proxmox-like Mac VM controller (`native/lima-host`):**
  - Scoped macOS LaunchAgent (`aico-lima-host`) allowlisted strictly to `collab-*` Lima instances: `GET /guests`, `POST /guests/:name/start|stop|clone`, `GET/POST/DELETE /guests/:name/snapshots`, `POST /guests/:name/rollback` (stopped-VM APFS CoW `cp -c` snapshots on `vz`).
- **Unified `VmProvider` abstraction (`packages/fleet/src/power.ts`, `packages/ops/src/vm.ts`):**
  - Extract a small `VmProvider` interface with `proxmox` and `lima` backends (leaving room for a future `native-darwin` host backend), preserving the "off is just off" status invariant.
- **Verification:** Fleet unit tests for 1-hop non-recursive federation + WAN endpoint validation, mock HTTP tests for `lima` VM provider + `aico-lima-host` snapshot/clone allowlist guards, and live cross-hub link verification.

### Milestone 3 — Multi-Account Profiles & Extended Aico Logins (AI Subs + GitHub + Cloudflare)
- **Extend Aico Logins (`packages/fleet/src/logins.ts`, `logins-cli.ts`, web Logins UI):**
  - Add optional `projects?: string[]` and `ownerEmail?: string` scope fields to `Login` (no parallel secret stores), **fail-closed**: a Login without `projects` grants zero projects to collaborators.
  - Per-project GitHub & Cloudflare credentials (`tool login` / `API key` scoped to `projects: ['<id>']`) injected into Tether sessions automatically by project, preventing cross-project push/tunnel mistakes.
  - Shared project dev `.env` secrets stored encrypted via **`age`** in `aico-collab-state` (`secrets/<project>.env.age`, encrypted to each hub's public key; private keys live in local Logins) and cached locally for offline use — so secret updates cross non-overlapping shifts with zero plaintext in Git and zero always-on relay.
  - Personal AI subscriptions pinned to `machines: [local]` + `ownerEmail` (never replicated unless explicitly shared).
- **Multi-subscription provider profiles & quota tracking (`packages/session-engine`, `packages/usage`, `packages/context`):**
  - Per-host account profiles (`CLAUDE_CONFIG_DIR`, `CODEX_HOME` + optional shadow-home symlink mode for mid-thread Codex switches, `ANTIGRAVITY_DATA_DIR` / Gemini config dir + `agy usage` polling).
  - Wire `--account <id>` through Tether launch, `st aico create`, and New Session UI; key `usage.db` and `st models route` by `(provider, account_id)`.
- **Verification:** Logins scope/replication tests (project boundary + non-replicated local AI accounts), Tether launch env-isolation tests, and multi-account quota routing tests.

### Milestone 4 — Independent Multi-Test-Server Previews over Cloudflare
- Per-host/per-project wildcard Cloudflare Tunnel + local Caddy routing (e.g., `*.dev.<domain>` on your side, `*.mac.dev.<domain>` on his Mac VM), gated by each project's Cloudflare Access policy so each side's test servers work independently offline.
- Lightweight `aico preview` registry (port pool `3100–3199`, e.g., `aico preview add sys-audit 3104`) synced across linked hubs and surfaced as clickable links in Aico's session/project header (real browser + phone PWA testing).
- **Verification:** Preview registry + Caddy config generation unit tests and live multi-session test on `seeyousunday`.

### Milestone 5 — Universal Filterable "Recent Changes" Feed + Option 2 Async Review
- One unified desktop + mobile **Changes** view (Lantern tokens) aggregating across both hubs, all dev VMs, and all projects:
  - Filters: `Project` · `Author` · `Host` (calm **Off** pill + offline-peer banner when a peer is powered off) · `State` (`Uncommitted WIP`, `Branch / Ready for review`, `Merged`) · `Window` (`24h`, `7d`, `30d`).
  - Compact mobile-friendly cards with project/branch/host/author badges, lazy-polled read-only GitHub PR badge (per-project `GH_CONFIG_DIR`, Actions-jobs fallback for check-runs 403), 1-line summary, `+N/-M` counts, collapsible jade/ember file diffs, clickable Preview URL, and 1-tap **"Open session"** / **"Request review"** / **"Mark reviewed + inline note"**.
- **Branch convention (no mandatory worktree-per-session):** Name collab branches `<person>/<topic>` and coordinate concurrent work via `st lease` + `st commit --paths` and cross-hub touched-file overlap hints (retain `changes.ts` diff visibility for any optional background isolation worktrees). Per-project merge mode chooses between `Changes` + checked-main `aico publish` (with fetch + rebase-or-refuse divergence guard) and GitHub PRs.
- **Option 2 async state sync (`aico-collab-state`):** Daemon syncer pushes/pulls review markers (`reviews/<project>/<sha>/<person>.json`), append-only per-person time logs (`people/<id>/time/YYYY-MM.jsonl`), frozen snapshot invoices, HTML/SVG mockups, and `age`-encrypted `.env` secrets via a narrow owner-created PAT scoped solely to `aico-collab-state`. Live uncommitted WIP uses the opportunistic P2P WAN link when both hubs are online.
- **Verification:** Git aggregator + diff + review-marker + state-repo sync tests, fail-closed permission tests, and mobile/desktop rendered UI verification (`st uilint` + `st browser`).

### Milestone 6 — Shared Project Context, State Sync & Dev Data Hygiene
- Repo-backed `.aico/` project conventions (shared instructions, ADRs, `ROADMAP.md` stay in Git so both hubs share context offline; personal preferences stay in local `context.db`).
- Cross-shift collaboration state (`reviews/`, `people/<id>/time/`, `invoices/`, `mockups/`, `secrets/<project>.env.age`) lives in the private `aico-collab-state` repo (see also `docs/plans/t3-learnings/plan.md` Phases P5–P6).
- Lightweight snapshot/sync helper for gitignored dev databases (e.g., `seeyousunday.db`) using Proxmox/APFS snapshots or project-scoped object storage so manual audit work is never lost.
- **Verification:** Offline-hub smoke test confirming full context, async state sync, and decrypted `.env` availability on each hub when the peer hub is powered off.
