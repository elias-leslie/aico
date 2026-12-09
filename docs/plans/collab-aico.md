# Collab Aico — Symmetric Dual-Hub Plan

**Goal:** Evolve Aico into a lean, self-owned, long-term multi-project collaboration platform for two (or more) agentic engineers across Linux workstations, Proxmox (`davion-gem`), and macOS — with zero single point of failure, hard segmentation on both sides, 100% Cloudflare + Gmail auth, multi-account isolation (AI subscriptions, GitHub, Cloudflare), Proxmox-grade Mac VM manageability, and a universal desktop/mobile Changes feed.

**Long-term architectural invariant (Heavy Path Compatibility):**
Start on the **Light Path** (stock Linux Tether inside isolated Lima `vz` VMs on macOS so there is zero immediate dual-OS Tether maintenance tax), **while keeping every new boundary OS-agnostic** — `VmProvider` (`proxmox` | `lima` | future `native-darwin`), WAN Fleet transport, two-user Gmail identity, Logins scoping, multi-account provider profiles, previews, and the Changes feed — so a native macOS `session-engine` backend can plug in later without redoing any hub, web, fleet, logins, or UI layer.

---

## Target Topology (Symmetric Peer-to-Peer Hubs, N Collaborators)

```text
YOUR SIDE (works 100% if others are off)          COLLABORATOR SIDE (e.g., Nate Freeman)
┌──────────────────────────────────────────┐     ┌──────────────────────────────────────────────┐
│ davion-gem (Proxmox)                     │     │ Nate's Mac (Apple Silicon, Lima vz)          │
│  ├─ hub: kasadis-gem (Aico Web + Hub)    │<───>│  ├─ hub: nate-mbp (Lima VM: Aico Web + Hub + │
│  │   https://collab-kasadis-gem.         │ WAN │  │   Tether, mounts: [], localhost:3002 +     │
│  │   summitflow.dev                      │Ed255│  │   https://collab-nate-mbp.summitflow.dev)  │
│  ├─ dev VMs: kasadis-dev-* (seeyousunday)│TLS  │  ├─ Extra cloned collab-* Lima VMs           │
│  └─ previews: sys-<slug>.summitflow.dev  │ via │  ├─ aico-lima-host (scoped LaunchAgent:      │
│                                          │ CF  │  │   list/start/stop/clone/APFS snapshot)     │
│  Proxmox API -> power/wake/snapshots     │     │  └─ previews: sys-nate-<slug>.summitflow.dev │
└──────────────────────────────────────────┘     └──────────────────────────────────────────────┘
                                         \         /
                                    GitHub (per-project)
                                   async source of truth
```

**Naming & Scaling for Many Collaborators:**
- **Owner-qualified device/hub IDs:** `<person>-<device>` (e.g., `kasadis-gem`, `nate-mbp`, `nate-studio`) paired with each node's immutable Ed25519 public-key fingerprint in `/etc/aico/fleet-peers.json`. Avoids generic `mac`/`gem` collisions as collaborators and devices grow.
- **Cloudflare Universal SSL awareness:** Free Cloudflare Universal SSL covers one subdomain level (`*.summitflow.dev`). Default 3rd-level templates (`collab-<hub-id>.summitflow.dev` and `<project>-<slug>.summitflow.dev`, e.g., `sys-nate-map.summitflow.dev`) work at $0 with zero cert errors; `previewHostnameTemplate` is configurable per project so projects on their own domain (`<slug>.seeyousunday.org`) or with Cloudflare ACM (`<slug>.<project>.summitflow.dev`) work identically.
- **Descriptive preview slugs:** Prefer descriptive slugs (`sys-audit`, `sys-nate-map`, `sys-claim-flow`) defaulting from `<project>-<owner>-<branch-slug>` with automatic numeric suffix fallback only on collision.

**Segmentation guarantees:**
- Personal `davion-sidarli` Aico, `kasadis` home, Neri, homelab backups, and personal Logins stay completely walled off from `kasadis-gem` / `kasadis-dev-*`.
- Collaborator Mac Lima VMs run with `mounts: []` (no macOS filesystem mount, no SSH agent forwarding); `aico-lima-host` only manages allowlisted `collab-*` Lima instances (zero arbitrary shell).
- Every hub works 100% independently when any other hub is powered off; unreachable/stopped hosts show cleanly as **Off** (never Failed/Late).

---

## Milestones

### Milestone 1 — Dual-Hub Foundation & Two-User Gmail Auth
- **Origin Gmail identity (`packages/web-server/src/access.ts`, `users.ts`, `server.ts`, `http.ts`):**
  - Extend `AccessVerifier` with `verify(headers)` returning the verified `email` claim from `cf-access-jwt-assertion` (RS256 + `aud` + `iss` + `type === 'app'` + `exp`/`nbf`).
  - Add deployment-configured `users.json` (`AICO_USERS_CONFIG` or `~/.config/aico/users.json`) mapping allowed Gmail addresses to `{ email, name, role: 'owner' | 'collaborator' }`. Absent `users.json` preserves exact single-owner behavior on personal hubs.
  - Reject unlisted Gmail addresses arriving via Cloudflare with `403` (defense in depth).
  - Expose `{ enabled, mode, authenticated, identity, email, name, role }` on `GET /api/auth/session`.
- **Safe mutual viewing & per-user web state (`packages/web-server/src/terminal.ts`, `db.ts`, `api.ts`, `web-frontend`):**
  - Track session `owner_email` metadata and per-user `session_seen` (backward-compatible `web.db` migration).
  - Add server-enforced **read-only watch mode** in `TerminalHub` (`?mode=watch` or automatic default when opening another user's session): drops `data` and `paste` frames server-side and never claims terminal size; explicit **"Join / Type"** control switches to interactive mode (`?mode=join` or `{ __ctrl: true, interactive: true }`).
  - Gate host-admin routes (host power, backups, host-steward, owner-only Logins mutations) to `role === 'owner'` when multi-user mode is active.
- **Infrastructure (`davion-gem` + Cloudflare):**
  - Provision segmented `collab-gem` (hub) + `collab-dev` (project worker) on `davion-gem`.
  - Expose `gem.collab.summitflow.dev` behind Cloudflare Tunnel + 2-Gmail Cloudflare Access policy (and prepare the matching `mac.collab.summitflow.dev` tunnel token for his Mac).
- **Verification:** Unit + integration tests for JWT email extraction, allowlist refusal, `GET /api/auth/session`, server-enforced read-only terminal input drop + interactive join, per-user `session_seen`, and live smoke test on `collab-gem`.

### Milestone 2 — Symmetric WAN Federation + Lima Mac VM Manageability
- **1-hop peer-hub WAN federation (`packages/fleet/src/settings.ts`, `hub/hub.ts`, `fleet.ts`):**
  - Support explicit WAN tunnel endpoints (e.g., loopback `cloudflared access tcp` proxies or explicit `wan: true` host endpoints) while retaining Aico's pinned Ed25519 TLS 1.3 allowlist (`/etc/aico/fleet-peers.json`).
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
  - Add optional `projects?: string[]` and `ownerEmail?: string` scope fields to `Login` (no parallel secret stores).
  - Per-project GitHub & Cloudflare credentials (`tool login` / `API key` scoped to `projects: ['<id>']`) injected into Tether sessions automatically by project, preventing cross-project push/tunnel mistakes.
  - Shared project dev secrets (`.env` values) replicated across peer hubs via existing Fleet Logins replication (cached locally for offline use).
  - Personal AI subscriptions pinned to `machines: [local]` + `ownerEmail` (never replicated unless explicitly shared).
- **Multi-subscription provider profiles & quota tracking (`packages/session-engine`, `packages/usage`, `packages/context`):**
  - Per-host account profiles (`CLAUDE_CONFIG_DIR`, `CODEX_HOME` + optional shadow-home symlink mode for mid-thread Codex switches, `ANTIGRAVITY_DATA_DIR` / Gemini config dir + `agy usage` polling).
  - Wire `--account <id>` through Tether launch, `st aico create`, and New Session UI; key `usage.db` and `st models route` by `(provider, account_id)`.
- **Verification:** Logins scope/replication tests (project boundary + non-replicated local AI accounts), Tether launch env-isolation tests, and multi-account quota routing tests.

### Milestone 4 — Independent Multi-Test-Server Previews over Cloudflare
- Per-host/per-project wildcard Cloudflare Tunnel + local Caddy routing (e.g., `*.dev.<domain>` on your side, `*.mac.dev.<domain>` on his Mac VM), gated by each project's Cloudflare Access policy so each side's test servers work independently offline.
- Lightweight `aico preview` registry (port pool `3100–3199`, e.g., `aico preview add sys-audit 3104`) synced across linked hubs and surfaced as clickable links in Aico's session/project header (real browser + phone PWA testing).
- **Verification:** Preview registry + Caddy config generation unit tests and live multi-worktree test on `seeyousunday`.

### Milestone 5 — Universal Filterable "Recent Changes" Feed + Async Review
- One unified desktop + mobile **Changes** view aggregating across both hubs, all dev VMs, and all projects:
  - Filters: `Project` · `Engineer` · `Host` · `State` (`Uncommitted WIP`, `Branch / Ready for review`, `Merged`) · `Window` (`24h`, `7d`, `30d`).
  - Compact mobile-friendly cards with project/branch/host/author badges, 1-line summary, `+N/-M` counts, inline unified diff viewer, clickable Preview URL, and 1-tap **"Open session"** / **"Ready for review"** / **"Mark reviewed + note"**.
- Default collab sessions to worktree-per-session (`<engineer>/<topic>`) with cross-hub touched-file overlap hints (extending `st lease`).
- **Verification:** Git aggregator + diff + review-marker API tests, mobile/desktop rendered UI verification (`st uilint` + `st browser`).

### Milestone 6 — Shared Project Context & Dev Data Hygiene
- Repo-backed `.aico/` project conventions (shared instructions, ADRs, `ROADMAP.md` stay in Git so both hubs share context offline; personal preferences stay in local `context.db`).
- Lightweight snapshot/sync helper for gitignored dev databases (e.g., `seeyousunday.db`) using Proxmox/APFS snapshots or project-scoped object storage so manual audit work is never lost.
- **Verification:** Offline-hub smoke test confirming full context + secret availability on each hub when the peer hub is disconnected.
