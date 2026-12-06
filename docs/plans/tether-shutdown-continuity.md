# Normal shutdown and startup

The owner shut the workstation down for vacation. Tether restored an idle conversation with a false crash report and a recovery checklist.

Tether now saves evidence of an orderly system or user manager stop in its existing continuity snapshot. No preparation command is needed. After startup, the short resume instruction leaves finished conversations idle and lets unfinished work continue. Queued input is preserved. An unexplained server loss or an actual crash still follows the recovery path.

Deployed to the workstation on December 6, 2026 in `b402afb1`. Four dependency updates cleared the release security scan. Full acceptance passed with 5,673 JavaScript tests and 1,659 Python tests. Both running local sessions kept their IDs and generations through the deployed restart. The separate `tether@dev` lifecycle harness passed 13 checks, including daemon restart and cleanup.

The 119 focused tests cover the original false crash, a long time powered off, shutdown and restore races, deferred restore, and unexpected loss. Shutdown and startup were simulated in those tests. The workstation stayed up during verification.
