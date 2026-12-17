# Browser work alongside the owner

Approved December 17. [Decision and interactive examples](/srv/workspaces/agent-reviews/st-browser-20261217/plan.html). Browser Automation owns the browser and its trusted transitions. Aico owns login policy, entry points, project discussions and the review experience.

1. Keep personal Chrome exceptional. Observe with the existing viewer by choice, preserve the desktop and never silently change the target.
2. Use Aico Logins for private sign-in. A browser label alone cannot grant access. Separate private automation and project test data. Exercise failure, pause, renewal, authorization and concurrency with synthetic accounts. Keep secrets out of the model, logs, previews and screenshots.
3. Make the current agent visible without capturing user input. Extend Team Preview with one or two versioned views and feedback tied to what was reviewed. Keep normal agent conversations independent.
4. Demonstrate a controlled two-viewer trial without exposing owner Watch. Measure latency, cleanup and correctness. Capture verified results and remaining limits. Use existing services and access. Roll out the approved changes to Aico and Browser Automation. Keep the two-viewer experiment local.

## Local verification on December 17

The owner can open **Logins → Watch agent browser** when the personal viewer is configured. The link comes from the same owner-only response as Preview. Selecting **Add login → Account login** uses the existing site account store. The page explains that signed-in content can still identify the user. Provider logins stay separate.

Team can compare one or two matched image captures, record pins on the reviewed revision and reference it from an agent discussion. The phone layout offers A/B switching. The desktop layout supports linked scrolling. Private files on this hub are read through its own Team route. For a file held elsewhere the participant must already have the original or a permitted copy. The viewer verifies the bytes against the posted digest. Sharing a link adds no file permission. A reported commit alone cannot prove which code a site serves.

The focused Team gate passed 165 tests. Eight Team server tests passed. The Logins and Preview suites passed 29 tests. The desktop and phone checks used isolated fixtures with synthetic data. [Desktop compare](/srv/workspaces/agent-reviews/st-browser-20261217/team-capture-interaction.png) and [phone switch](/srv/workspaces/agent-reviews/st-browser-20261217/team-capture-phone-interaction-mobile.png).

### Two-viewer experiment

[Run the local trial](/srv/workspaces/agent-reviews/st-browser-20261217/limited-view.html) or [inspect the measured desktop run](/srv/workspaces/agent-reviews/st-browser-20261217/trial-1d562151419c.png). Two MessageChannels in one browser receive a generated 800 × 450 image from one presenter. A first image-transfer test displayed two blank images despite matching. The revised test checks against the original source and checks for visible pixels. The revised desktop run matched 30 of 30 pairs with 3.9 ms median and 11.4 ms p95 for local image delivery. The test also covers a refused third viewer, handoff, dropped access, a simulated sign-in and redirect, and clearing the views. Uncompressed frames are only suitable here as a local test.

This first experiment tested delivery within a browser only. The follow-up [two-viewer trial](/srv/workspaces/agent-reviews/st-browser-20261217/live-view-trial-report.md) used separate browser profiles with independent connections. Both viewers matched the source pixels for all 20 frames. The slower viewer acknowledged each published frame in 7.21 ms median, 8.14 ms p95. Including the managed capture, the median was 653 ms and p95 was 678 ms. An unauthorized third viewer received no frames. The test covered disconnects, explicit handback, stale input, revocation, redirects and a private login page. This measured a local connection with synthetic users. The released collaborative workflow uses shared captures. Continuous remote video remains experimental.

### Release verification

The two-hub integration tests ran distinct identities on temporary HTTP hubs with signed records sync. The receiving hub checked file permission, missing files, digests and revocation. Signed post references survive sync and point to the reviewed revision. Selecting **Post and ask** in [a Team discussion](team-agents.md) is the way to address a local project agent. Incoming chat never dispatches work. Tests exercise refusal of guessed session IDs and private history, receipt recovery after a lost response, and a signed reply under a public nickname. CLI checks exercised a real local session against a test server. No messages were sent into an active project as a test.

The owner can use **Logins → Login profiles** to choose a saved website account. **Watch agent browser** is private to the owner. The browser keeps the profile in the VM and checks current login access before use. An account may still be identifiable in ordinary signed-in site content. Browser state stays separate from individual AI provider sign-ins. [Browser rollout, measurements and exceptions](/srv/workspaces/projects/browser-automation/docs/quiet-browsers.md).

The [earlier direct guest check](/srv/workspaces/verification/seeyousunday-nate-guest-2026-12-17.md) verified the guest shell, project directory, preview branch and installed tools through a protected browser session. The [shared launcher](remote-control.md) now uses **New session → Runs on** in the same window. It requires a verified management link before it can run work on the Mac VM. Team and records remain on the principal hub for visiting accounts.

### Browser follow-up

The primary and standby have the same Browser Automation code. Live [desktop](/srv/workspaces/agent-reviews/st-browser-20261217/watch-marker-live.png) and [phone-sized](/srv/workspaces/agent-reviews/st-browser-20261217/watch-marker-live-mobile.png) checks showed the named click marker on the right button after scrolling. Hiding activity and replacing the control suppressed the ring. [Twelve production handbacks](/srv/workspaces/agent-reviews/st-browser-20261217/watch-handbacks-live.json) took 1.32 seconds at the median and 1.48 seconds at p95 to confirm the new role. All retired routes were rejected. [Concurrent idle and Chrome permission checks](/srv/workspaces/agent-reviews/st-browser-20261217/quiet-concurrency.md) preserved foreground input in isolated Linux profiles.
