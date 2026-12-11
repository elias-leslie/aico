# Projects → Services Plan

Approved December 11, 2026 (design reference: Workbench mockup `6527814f8e8e`; handoff: `/srv/workspaces/handoffs/aico-services-2026-12-11/BRIEF.md`).

## Goals
1. **Reconciled, live-sourced Services directory inside `/projects` (sidebar unchanged):**
   - Add an `Overview | Services` view switch at the top of `/projects`, and reuse the exact same reconciled component/environment view inside `ProjectDetail → Environments` scoped to one project.
   - Single source of truth: reconcile existing live sources (`projects` registry + `environments` + `runtime` places, `project.identity.json`, cached host/Proxmox machine & unit state, and `Status` service rows) with zero hardcoded project lists, zero separate registry, and zero per-render remote SSH calls.
   - Surface accurate addresses with **Open ↗** and **Copy** (flagging `Local only` loopback URLs, ignoring inherited port defaults, and handling missing addresses and externally managed apps).
2. **Honest state reconciliation & complete machine inventory:**
   - Distinguish `Running`, `Partial`, `On demand`, `Stopped`, `Machine off`, `Setup needed`, `Failed`, `Unknown`, `Stale`, and transitional (`Starting` / `Stopping`) states.
   - Powered-off hosts never trigger failures, late reports, or accidental wake-ups; forwarding sockets on the workstation never falsely mark an off guest's app as running; stopped workers reconcile separately (`Partial`) from site availability; listening on-demand sockets with idle processes report `On demand`; declared-but-uninstalled units and unmapped running services stay honest and read-only.
   - Reconcile all non-template Proxmox guests + physical hosts into Machines/Services while excluding templates from power controls, and fix all-project `st service status` so one missing `project.identity.json` never halts the remaining projects.
3. **Safe, per-component live service controls (owner-only, where supported):**
   - Expand rows to inspect individual components (web, API, job workers, sockets, schedules, supporting services) with **Start**, **Stop**, **Restart**, and **Autostart** strictly where existing permissions and adapters support them.
   - **Restart stays on the current live release** (never invokes `rebuild`/deploy); **Autostart** is independent of current running state and machine boot autostart; live interruptions require explicit confirmation naming Project, Environment, Component, and Impact (`Only this service changes. <machine> stays on.`).
   - Preserve clear ownership boundaries with deep-links: power in **Machines**, diagnostics/logs in **Status**, schedules in **Routines**, recovery in **Backups**.
4. **First Test environment exercise & safe verification:**
   - Model SeeYouSunday's local Test environment cleanly (`http://127.0.0.1:3040` local-only, `/api/health`, separate batch CLI, no managed unit/LAN URL yet) without making hosting/database/deploy decisions.
   - Verify all controls, partial outages, unavailable machines, and desktop (`1440×900`) + phone (`390×844`) layouts with safe fixtures and read-only live checks — zero production operational changes.

## Stages
- **Stage 1 (`astra-services-backend`, GPT-6.3 Astra):** Resilient `st service status` when `project.identity.json` is absent; full non-template machine inventory reconciliation (excluding templates from power); live Services reconciliation service & `/api/services` + `/api/projects/:id/services` endpoints; safe owner-only per-unit `start`/`stop`/`restart` (live release only, no rebuild) and independent `autostart` endpoints with strict allowlisting and safe fixture tests.
- **Stage 2 (`astra-services-frontend`, GPT-6.3 Astra):** `/projects` `Overview | Services` view with search, Environment tier & State filters, compact expandable rows, Open + Copy, per-component controls & live interruption confirm dialog, deep-links (`Status`, `Machines`, `Routines`, `Backups`), reuse inside `ProjectDetail → Environments`, Machines non-template guest display, and safe fixture tests (incl. SeeYouSunday Test env, partial outages, unavailable machines, collaborator read-only).
- **Stage 3 (Deploy & Live Verification):** Rebuild Aico web/server only, run read-only desktop + phone authenticated browser verification (`st browser --local-ai`) + `st uilint`, remove completed `ROADMAP.md` line, and report verified results.
