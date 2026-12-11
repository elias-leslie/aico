# Aico Architecture, UX, Collab & Harness Plan (Owner-Approved)

Canonical implementation plan incorporating T3 Code UX learnings, collab topology/security hardening, client time tracking, harness unhobbling, and test-suite hygiene. Grounded in Aico's settled invariants: web/phone parity, Lantern dark tokens (`packages/ui-kit`), one-door notifications (`packages/notify/src/one-door.test.ts`), "off is just off" (`[G:bfa865f3]`), wire-silence-only model streams (`[M:fb9ffed9]`), and hard personal/collab segmentation (`davion-sidarli` personal vs. collab hubs).

---

## 1. Settled Product & Architecture Decisions

### 1.1 Sidebar, Needs You, System, Search & Menus
- **Unified sidebar, zero duplicate surfaces:**
  - Top row: `[ + ]` + global **Search** (`Alt+K`; never `Ctrl+K`, which hits readline in the session) searching sessions, projects, pages, and note titles. In-session output search leaves the header and becomes a floating find bar (`Alt+F`, or `⋯` → Find in output on phone).
  - **Needs you** stays the single owner-attention backend door (`tether ask`, FIDO key taps, `one-door.test.ts`, phone push), collapsed into the **top group of one unified sidebar list**: key taps first, ask rows inline, `Snoozed N` fold; **Answered** moves to **History**. Eliminates blocked sessions appearing twice in both Needs you and Projects.
  - **System** moves out of the sidebar body to a **footer icon with a worst-state dot** (owner-action Status rows already mirror into Needs you).
  - **Projects** heading links directly to `/projects` (fixing unreachable `/projects`, `/changes`, and `/history` from Panel/Rail). Full-tier `SideList` mirrors the footer + System's children (`Status`, `Backups`, `Machines`, `Routines`), with `Today` + `Recent` merged into **History**.
  - **Owner footer** (6 compact icons, 44px touch targets on phone): `[System•] [Changes] [History] [Usage] [Settings] [↑]`.
  - **Collaborator footer:** `[Changes] [History]`.
  - **Right-click = long-press = `⋯` menu** (≤6 items; include **Pin** on session rows; add `data-no-touch-tip` and suppress Android `<a>` long-press menu so `TouchTips` 450ms hold never clashes).
  - Deduplicate `Providers` in Settings.
- **Desktop Compose button removed:** Desktop typing goes directly to the session; phone keeps its native typing bar.

### 1.2 Session Header & Docked Workbench (No "Surfaces")
- Keep the existing **Workbench** (`WORKBENCH_TABS`); never use "Surfaces", "pane", "terminal", or "A-Term" in user-facing UI (`ui-spec.json`).
- **Desktop:** Workbench docks beside the active session (resizable, hide/show, pop-out preserved). Opening the docked Workbench below `1600px` viewport width auto-folds the left Panel to the `64px` Rail so the session retains usable width.
- **Phone:** Full-screen `/workbench`; `Shell` tab hidden (`ModeToggle` already covers it).
- **Owner tabs:** session-scoped `Files · Changes · Preview · Shell` + visually separated global `Designs · Notes`.
- **Collaborator tabs:** `Changes · Preview · Designs` only (cut `Files` — `/api/files/*` is owner-only and exposes hub paths — and cut `Shell`, since collaborators run sessions on their own hub).
- **`ModeToggle` ↔ `Shell` focus rule:** On desktop, if the `Shell` tab is open, `ModeToggle` focuses it rather than mounting a competing second view (prevents `SizeHolder` ping-pong).
- **Precondition:** Collapse the `PaneSlot`/`TerminalSlot` seam (`lib/utils/slot.ts`, `use-session-view.ts`) before modifying session header or dock UI.
- **Slim session header (P2):** One read-only **where chip** (`host · branch · +N −M`, tap → Workbench Changes), **Preview pill** (P3), Workbench toggle, and `⋯`. Skip Commit/Push/Branch/Script toolbar buttons so `st commit`, `st publish`, and `st check` gates stay intact.

### 1.3 Work Tracking, Roadmap Quick-Edit & Changes
- **Plan (`ROADMAP.md`):** `Now`/`Next`/`Later` in each repo → `/projects`. No task DB and no Issues page.
  - Enable **Roadmap quick-edit** in `/projects`: `+ Add`, move between sections, mark/clear blocked, and delete — writing strictly to `ROADMAP.md` (`--only ROADMAP.md` scoped commit).
  - Add Project **Settings** sheet (`PATCH /api/projects/:id`: name, places, preview hostname template, collaborator access, merge mode, billing config, archive/unarchive; `project.identity.json` fields read-only) and `New project` (`POST /api/project-setup`).
- **Changes (`/changes` & Workbench `Changes`):**
  - Upgrade with **Lantern tokens**, **Author** filter (alongside Project, Host, State, Window), calm **offline-peer banner / Off pill** (never red/Failed/Late), lazy-polled read-only **GitHub PR badge** (per-project `GH_CONFIG_DIR`, Actions-jobs fallback for check-runs 403), collapsible **jade/ember file diffs**, **Open session**, and inline review notes (`Mark reviewed` / `Request review`).
  - **Per-project merge rule:** Our own repos default to `Changes` review + checked-main `aico publish` (with a new **fetch + rebase-or-refuse divergence guard** so two writers never clobber `main`). Client/protected-main repos use GitHub PRs.
- **No mandatory worktree-per-session:** Drop default worktree-per-session in collab docs; keep `<person>/<topic>` branches and cross-hub touched-file overlap hints (retain `changes.ts` diff visibility for any background worktrees).

### 1.4 Collab Sync (Option 2), Security Hardening & Nate Runtime
- **Sync = Option 2 (GitHub async backbone + opportunistic direct P2P WAN TLS link):**
  - **Zero always-on machine required for collab.** `davion-gem` remains strictly personal standby (phone app, push sender, backups, personal standby); turning off `davion-sidarli`, `davion-gem`, or Nate's Mac never stalls async collab.
  - **Project GitHub repo:** code, `<person>/<topic>` branches, `ROADMAP.md`, plans, ADRs, `.aico/instructions.md` (`main` remains `aico publish`-only).
  - **Private `aico-collab-state` repo (one per collaboration, zero personal data):** pushed by a new Aico daemon syncer using its own narrow, owner-created fine-grained PAT scoped strictly to `aico-collab-state` (agent shells still cannot push; global pre-push verifier + gitleaks still scan every push):
    - Review markers & notes: `reviews/<project>/<sha>/<person>.json` (kept out of client repos).
    - Append-only per-person time logs: `people/<id>/time/YYYY-MM.jsonl` (each hub writes only its own folder → zero merge conflicts; never in project/client repos).
    - Frozen snapshot invoices: `invoices/<project>/<id>.json`.
    - Shared mockups: HTML/SVG under `mockups/<project>/` (PNGs size-capped, latest-only).
    - Shared dev `.env` secrets: `secrets/<project>.env.age` encrypted with `age` to each hub's public key (private keys stay in local Logins; crosses non-overlapping shifts with zero plaintext in Git).
    - Optional opt-in "Share WIP" patch/bundle (default WIP stays live-only).
  - **Opportunistic direct P2P WAN TLS link** (pinned Ed25519 TLS 1.3 via Cloudflare Tunnel) whenever both hubs are online: live session watch/join, live dev previews, live uncommitted WIP, and `web`-only live sync.
  - **Status rule:** A collaborator's machine being off or Git sync lag shows calmly as **Off** — never Failed, Late, or alerting (`[G:bfa865f3]`).
- **Collab security fixes (fail-closed):**
  - **Default-deny permissions:** Missing permissions block or omitted boolean flags in `packages/web-server/src/users.ts` evaluate to `false`. Logins without a `projects` list in `packages/fleet/src/logins.ts` grant access to zero projects for collaborators.
  - **Per-collaborator, per-project `yourSessions`:** `hidden | watch | join` (default **`hidden`**). **`join` is never allowed on personal workstation `davion-sidarli`** (OS boundary: a shell on `davion-sidarli` runs as `kasadis` with full sudo). Add explicit `viewChanges` and `reviewChanges` flags.
  - **Per-hub directionality:** Each hub's owner controls what peers see on that hub; the Hub & Permissions UI states this explicitly.
  - **Collab sync filter (`web` DB only):** Restrict collab peer sync (`packages/web-server/src/sync/start.ts` and sync engine) to `web` tables only — never `notes` or `notify`. Never peer a personal hub with a collab hub.
- **Nate runtime:** **Mac Lima VM only to start** (`vmType: vz`, `mounts: []`, scoped `aico-lima-host`). No worker VM for Nate on `davion-gem`.

### 1.5 Preview, Routines, Updates & Snooze
- **Preview tab & shared Designs:** Embed live `previews.ts` URLs with owner/host/branch badges and viewport presets (`Phone 390`, `Tablet 820`, `Desktop fill`, rotate — hidden on phone). Add `{collaborator: true}` + `canAccessProject` + sync/proxy for `/api/mockups*` so collaborators see Designs. For the personal agent browser VM, ship an `"Open watch view"` new-tab link (personal hub only; `browser-automation` sends `X-Frame-Options` and accepts `OWNER_EMAILS` only). Skip server-Chromium JPEG streaming and native mobile emulators until a native mobile app project starts.
- **Provider CLI updates & model catalog (`↑`):** Footer `↑` icon (mist + amber dot) → confirm sheet (`host · tool · installed → latest · live sessions`; Off hosts shown as Off and skipped) → transient systemd unit (no timeout) streaming to `Show log` → ~3s auto-clear on success, sticky ember ring on failure. Store `updateCommand` and install path in **per-host tool rows** (data, not adapter code) and warn on in-place npm upgrades with live sessions. Probes write `models.discovered.json` overlay (7-day `new` badge; `st models route` never auto-adopts).
- **Routines, deploy watching & caretaker:** Add `/routines` route reusing `RoutinesBody` + `PATCH/DELETE /api/routines/:kind` (creation stays CLI/agent). `st service rebuild` registers bounded post-deploy health checks writing `deploy:<project>` Status rows ("off is just off"). **No `approval: owner` gate on routine restarts** (`[G:e1f1777c]`, `[G:c4b3f43b]`): cheap routine detects → `caretaker` auto-runs allowlisted fixes → non-allowlisted failures wake a short-lived fixing agent → only owner-only boundaries hit Needs you.
- **Local ask-only Snooze:** Local `snoozes` table (never synced — Needs you is per-hub-owner), **asks only** (never sessions, notices, or key taps; distinct from `Check in later`). Presets: `1h · This evening · Tomorrow morning · Pick a time`; `Snoozed N` fold; never mutate `ask.state`; wake via existing 1-min `note-reminders` tick through `Notifier` (`interrupt: 'reminder'`).

### 1.6 Client Time Tracking & PDF Invoicing (`packages/time`)
- **Scope:** Enabled per-project (billing/client work segmented off personal workstation `davion-sidarli`). Same `Time` tab under billing-enabled projects for owner and collaborators.
- **Activity & rounding:**
  - Capture **human-active draft blocks** from existing session WS (input/visibility) + server events (chat, ask answered, review, authored commits) — no separate 60s heartbeat endpoint.
  - Show **unattended agent hours** beside draft blocks for optional manual inclusion; support manual edit, notes, and `Add time`.
  - Round each billable work block **up to 15-minute increments** (rounding increment and idle threshold live in project/billing config rows, not hardcoded).
- **Sync & invoice integrity:**
  - Raw activity stays local; grouped `time_entries` sync via append-only per-person `people/<id>/time/YYYY-MM.jsonl` in `aico-collab-state` (plus live `web` sync when online).
  - Issued `invoices` embed a **frozen line-item snapshot** + hub-prefixed invoice number (immune to HLC LWW edits) and **refuse to close a billing period until every collaborator's sync watermark is past the period end**.
- **Output:** Dark on-screen UI (`uilint`-clean Lantern tokens) + white `@media print` stylesheet for browser Print → PDF.

### 1.7 Harness Unhobbling & Engineering Test Rule
- **Unhobbling (P0b, measured before/after across `claude-code`, `codex`, `pi`, `agy`):**
  - Add structural `tmux -S` `/proc`/directory guard in `aico-hook guard` **before** demoting `[G:a947225f]`.
  - Trim global `NEVER_CUT` floor (~20.3 KB → <7 KB, fitting `claude-code` hook under 9,500 B without dropping core prompts) by re-scoping project guardrails (`aico`, `neri`), merging duplicate login guardrails losslessly, moving host-incident fossils to `operations`/reference, removing `work-role:unknown` from coordinator rules, and gating write-heavy prompts from read-only roles.
  - Stop injecting unenforced `budgetHint` into prompts; add `agy` to `delivery.json`/`context_budgets`; remove dynamic `ago(...)` from static launch prefix; stop `publicationStatus()` spawning `codex app-server` on `SubagentStart`/non-Codex sessions; narrow `agy` tool hooks safely; clean dead `trial-due.sh`, stale `CLAUDE_CODE_AUTO_COMPACT_WINDOW`, `STYLE_WARN` fossil, and 9 legacy Codex `orch_*.toml` roles (keep `CLAUDE_CODE_SUBAGENT_MODEL: sonnet` until measured). Never weaken `aico-hook guard`, `bwrap`, `tether-shim`, caretaker allowlist, `tether ask`, or `[M:fb9ffed9]`.
- **Test Rule (mandatory for all phases):**
  - **No 10-mock mirror tests and no literal-copy or CSS-class assertions.** Test real behavior, state machines, security boundaries, and API/protocol contracts; verify rendered UI with `st uilint` and `st browser`.
  - Pure DOM-free `packages/web-frontend` `.test.ts` files run in Vitest `node` environment (`// @vitest-environment node`).
  - Delete superseded brittle frontend tests in the **same commit** that rewrites each component; boy-scout split monoliths touched along the way (`logins.ts`, `collab.ts`, `ProviderSignIn.tsx`, `CollaboratorsPage.tsx`).

---

## 2. Execution Phases & Dependencies

| Phase | Scope | Depends On | Effort |
|---|---|---|---|
| **P0a** | **Pre-pass Hygiene & Canonical Docs:** Write this plan, update `ROADMAP.md`, amend `docs/plans/collab-aico.md` & `docs/collab/project-conventions.md` (Option 2 + drop mandatory worktrees); remove stale `.claude/worktrees/agent-a936f7c4aafca5ebd`, obsolete `.dev-tools/w3e-build`/`w3h-build`, `native/st-sdk/.wheel-test/`; switch pure DOM-free `web-frontend` `.test.ts` files to Vitest `node` environment; adopt Test Rule. | — | S |
| **P0b** | **Harness Unhobbling Trim:** Structural `tmux -S` guard in `aico-hook` (before demoting `[G:a947225f]`), skip `codex app-server` on `SubagentStart`/non-codex, remove `budgetHint` & static `ago(...)`, register `agy` in `delivery.json`, remove `STYLE_WARN`/dead hooks/stale Codex `orch_*` roles, re-scope `context.db` `NEVER_CUT` floor (measured before/after). | — *(parallel to P0a)* | M |
| **P1** | **Sidebar, Search, Slot Collapse & Menus:** Collapse `PaneSlot`/`TerminalSlot` seam first; ship top-of-sidebar global Search (`Alt+K`), unified Needs you top group (Answered → History), footer (`System• · Changes · History · Usage · Settings`), `Projects` → `/projects` link, `SideList` mapping, right-click/long-press/`⋯` menus (`Pin`, `data-no-touch-tip`), remove desktop Compose button, deduplicate Settings Providers; delete superseded NeedsYou/SystemSection tests inline. *(Session header stays intact until P2.)* | P0a | M–L |
| **P2** | **Docked Workbench & Header Slimming:** Dock Workbench on desktop (`<1600px` Panel → Rail auto-fold), full-screen phone `/workbench`, session-scoped `Files · Changes · Shell` + global `Designs · Notes`, `ModeToggle` ↔ `Shell` focus rule, slim session header (`Alt+F` find bar, read-only `where chip`, Workbench toggle, `⋯`); delete superseded header tests inline. | P1 | L |
| **P3** | **Preview Tab, Viewports & Shared Designs:** Add Workbench `Preview` tab, viewport presets (`390`/`820`/`Fill`/rotate, hidden on phone), header `Preview` pill, collaborator `/api/mockups*` access/sync, personal-hub `"Open watch view"` link for agent browser VM. | P2 | M |
| **P4a** | **Provider CLI Updates & Model Catalog:** Per-host tool rows (`updateCommand`/install path), footer `↑` + confirm sheet (Off hosts skipped, live-session warning) + transient systemd stream + `models.discovered.json` 7-day `new` overlay. | P1 *(P4a–d parallel)* | M |
| **P4b** | **Routines, Deploy Watch & Caretaker Wake:** `/routines` page + `PATCH/DELETE /api/routines/:kind`, `st service rebuild` post-deploy `deploy:<project>` rows, caretaker allowlist + short-lived fixing agent wake on non-allowlisted failures (zero owner-approval gate on routine restarts). | P1 | M |
| **P4c** | **Project Settings & Roadmap Quick-Edit:** Project Settings sheet (`PATCH /api/projects/:id`), `New project` (`POST /api/project-setup`), and `/projects` Roadmap quick-edit (`+ Add`, move/block/delete, `--only ROADMAP.md` scoped commit). | P1 | M |
| **P4d** | **Local Ask-Only Snooze:** Local `snoozes` table (unsynced, asks only), presets + `Snoozed N` fold, wake via 1-min `note-reminders` tick through `Notifier` (`interrupt: 'reminder'`). | P1 | S |
| **P5** | **Collab Option 2 Sync, Security Hardening & Changes Upgrade:** Fail-closed permissions (`users.ts`, `fleet/logins.ts`), `yourSessions: hidden|watch|join` (default `hidden`, `join` blocked on `davion-sidarli`), `web`-only peer sync; `aico-collab-state` daemon syncer (narrow owner PAT, reviews, mockups, `age` `.env`, watermark tracking) + opportunistic P2P WAN TLS link + calm Off status; Changes UI upgrade (Lantern tokens, Author filter, offline-peer banner, read-only PR badge, collapsible jade/ember diffs, Open session, inline review notes, per-project Changes-vs-PRs merge mode + `aico publish` divergence guard); collaborator Workbench (`Changes · Preview · Designs`) & footer (`Changes · History`); Hubs & Permissions UI. | P2, P3, P4c | M–L |
| **P6** | **Client Time Tracking & PDF Invoicing (`packages/time`):** Per-project billing toggle (off `davion-sidarli`), human-active draft blocks (WS + server events + commits) + unattended agent hours beside for optional inclusion, 15-min block round-up (config-driven), append-only `people/<id>/time/YYYY-MM.jsonl` sync, frozen-snapshot `invoices` with peer-watermark period-close guard, Project `Time` tab, dark UI + white `@media print` PDF invoice. | P4c, P5 | M–L |
| **P7** | **Targeted Post-Pass Cleanup:** Split `engine.ts` and `aico-root-watch.py` (standalone milestones with live gates), extract `notes-*` to `packages/notes` and isolate `shopping-repair*`/`owners/` out of `web-server`, clear dep-cruiser/fallow baselines, dedupe `shellQuote`, test-gate speed pass (60–100s target), and harness-agnostic prompt audit follow-ups. | P5, P6 | L |
