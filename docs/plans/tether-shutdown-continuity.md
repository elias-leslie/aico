# Normal shutdown and startup

The owner shut the workstation down for vacation. Tether restored an idle conversation with a false crash report and a recovery checklist.

Extend the existing continuity snapshot and shutdown-state probe. Record an intentional host/user-manager stop durably, without requiring the owner to prepare a reboot. Restore the conversation with a short instruction to stay idle if its last turn finished, or continue only unfinished work. Preserve queued input, placement and admission. A routine Tether restart must not excuse a lost server; actual power cuts and agent crashes keep their recovery path.

Verification: reproduce the false classification in the existing restore tests; cover shutdown/startup across a long absence, stopping panes, daemon restart, stale markers, deferred restore, and unexpected loss. Run focused tests and managed checks, independent review, then deploy the Tether manual worker and verify the live release. No physical shutdown is required or authorized for testing.
