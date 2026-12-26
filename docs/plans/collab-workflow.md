# Collaborative editing and Review delivery

Elias asked Stoat to coordinate this Aico change. SeeYouSunday is the pilot. This work does not authorize any site release, launch, grant change or collaborator data change.

## Integration

- Use the existing edit and commit hooks to check shared work, refresh clean copies safely and announce affected paths. Preserve local edits and offline work.
- Use Team work for active edits, conflicts, pending changes and delivery results across ST and Aico. Avoid automatic reply loops.
- Reconcile authorized full and filtered checkouts against the Review target. Test the exact combined changes, guard the destination and verify delivery and recovery evidence.
- Verify role and target isolation, overlapping and independent work, stale copies, reconnects and failed deliveries with fixtures. Roll out Aico through managed deployment and distinguish runtime evidence from tests.

## First activation

Preserve independently managed panes on the first signed update as on later updates. Bind preflight and recovery to the same Tether session, program, pane and known native conversation. Verify after switching and after rollback. Tether owns recovery. Never open a duplicate conversation or end a running agent. Keep explicit install-when-idle behavior. A bootstrap updater must learn the new procedure before activating its first release.

## Review and handoff

Gemini 4 Neon reviewers checked edit timing, actor and target binding, receipt reconciliation and the transition from full and filtered checkouts. Native workers own source synchronization, Team and delivery changes. Stoat owns integration, checks and Aico rollout. Keep the active application version distinct from a pending edit or an ambiguous run. Track a genuinely missing rollback target as unknown.

## Working with the shared site

Run `st -P PROJECT delivery prepare --target review` before editing. The command records the checked revision in the current checkout for the session. A full checkout may be safely ahead of Review. A filtered checkout keeps its existing file rules. The edit hook checks the local receipt, announces paths in Team and reports overlaps. The hook does not run a long sync inside the edit deadline. If offline, preserve local work and reconcile after reconnecting. The existing idle sync remains the only periodic refresh.

Run acceptance on the selected commit. Use `delivery preview --target review --dry-run` to check the proposed integration. A real preview requires delivery authorization. If a compatible remote change arrived, the combined result must pass checks. If the same files changed, reconcile first. Use `delivery status --target review` after submission or a disconnect. A Git push, a run number and a transport timeout each leave the actual site unverified until the corresponding evidence arrives. A missing recovery point stays unknown.

## Personal development

The private workflow is opt-in. The hub pins `executor.development.workflow` to `development.yml` alongside the existing Review workflow. A configured guest uses `reviewHub.development` set to true. Verify the member, project, machine and separate actor-specific Worker, hostname, bindings and data before enabling. Keep private resources and credentials out of Team. On SeeYouSunday each participant uses a separate development Worker and the same application source. The app and private delivery workflow are maintained by Laika.

For first installation, the owner hub can share source without deploying. On a clean task branch, place the private build in one accepted commit directly on current Review. Run `st -P PROJECT delivery source --target review --dry-run`, then omit `--dry-run` to fast-forward only the shared source. From that same accepted checkout, run `delivery source --target hunt --dry-run`, then omit `--dry-run` to create the configured personal branch at exactly the shared commit. Existing personal branches stay intact. These commands require a workflow-free source and do not start Actions, change a Worker or update the last verified site receipt.

From a clean task branch based on Review, run `st check --acceptance` then `st -P PROJECT delivery preview --target mine --dry-run`. With approval to update the personal site, omit the dry run. Use `delivery status --target mine` and `delivery history --target mine` to check that person's Worker. A rollback requires a version from the same history. Review and production remain explicit separate destinations.

For Hunt's private Cloudflare database, put an optional `schema.json` or `data.json` in `web/preview/service/development/hunt/` on the task branch. Use a fresh lowercase change ID, `"database": "DB"` and the usual `statements` with `sql` and `params`. Schema operations extend `dev_` staging tables. Data operations insert parameterized rows, for example church details keyed by the original listing ID. NATIONAL remains unchanged. Keep these files out of shared Review. Remove inherited or other people's plans from the task before publishing.

The dry run shows `pendingChanges` with filenames, IDs, digests and intended insert counts. The private workflow checks SQL when publishing, applies schema before data and verifies an existing ID against its digest on retry. Check `changes` in personal status or history for confirmed receipts and row counts. These are saved receipts. A Worker rollback leaves the data in place. If a publish fails after the database update, retry the same plan IDs and contents to reconcile them.

The hub derives the destination from the installed actor. It checks one task against current Review and verifies the same checkout and both tips again before submitting. A prior personal version supplies history only. Each personal destination has its own delivery journal under the existing delivery store. No personal timer or shared Team announcements are needed. A personal preview never promotes a change to Review.

## Verification boundaries

- The managed tests use temporary repositories, simulated Fleet and provider responses and fixture accounts. They cover full and filtered changes, overlapping paths, identity and role changes, first activation, recovery, replay and rollback.
- Read-only checks on the connected Mac guests and Hunt’s hosted guest established checkout and connection state. Guest software updates, private infrastructure activation, website publishing and real account changes are separate operations.

## Identity during maintenance

Aico recovery uses the original session ID. The local maintenance command in [Mac setup](../collab/mac-setup.md) keeps the same record through a controlled agent exit. Display names, colors, lookup and ownership continue to use that record. A fresh run still has a new generation. Do not reassign an ended agent’s name or grant access based on a matching transcript or title. Ordinary History Reopen and Continue are independent sessions.

The hub keeps confirmed Join, agent messaging and delivery checks in its existing local store. Original deadlines and use counts still apply. Reconnects block use until Aico can validate the same session, project, machine and participants. Tether can attest an in-place recovery only after observing the original native conversation. A hub restart drops unsigned challenges. For an approved pair, the hub encrypts all unread notes and the latest 20 read notes with their receipts. Tether queues a single reminder for outstanding requests on verified recovery if none is queued. See [agent coordination](agent-coordination.md#what-survives) for recovery limits. Use the existing authorized Team thread for durable shared handoffs.

For a development backup, request a named reader with `st logins request-read --project seeyousunday --reader NAME`. The reader name is the development database name, for example `seeyousunday-development-hunt-accounts`. Aico verifies the account against the existing approved reader and the database against the recovery inventory. For the first recovery capture only, the owner can place the same inventory format in the private file `directory/pending-development.json` under the recovery root. Only a previously absent pair qualifies. Each approval covers one database for the existing scheduled job. No new job or access is created by installing Aico.
