# Browser work alongside the owner

Approved December 17. [Decision and interactive examples](/srv/workspaces/agent-reviews/st-browser-20261217/plan.html). Browser Automation owns the browser and its trusted transitions. Aico owns login policy, entry points, project discussions and the review experience.

1. Keep personal Chrome exceptional. Observe with the existing viewer by choice, preserve the desktop and never silently change the target.
2. Use Aico Logins for private sign-in. A browser label alone cannot grant access. Separate private automation and project test data. Exercise failure, pause, renewal, authorization and concurrency with synthetic accounts. Keep secrets out of the model, logs, previews and screenshots.
3. Make the current agent visible without capturing user input. Extend Team Preview with one or two versioned views and feedback tied to what was reviewed. Keep normal agent conversations independent.
4. Demonstrate a controlled two-viewer trial without exposing owner Watch. Measure latency, cleanup and correctness. Capture verified results and remaining limits. No paid service, new credentials, access expansion, publication or production deployment.

## Local verification on December 17

The owner can open **Logins → Watch agent browser** when the personal viewer is configured. The link comes from the same owner-only response as Preview. Selecting **Add login → Account login** uses the existing site account store. The page explains that signed-in content can still identify the user. Provider logins stay separate.

Team can compare one or two matched image captures, record pins on the reviewed revision and reference it from an agent discussion. The phone layout offers A/B switching. The desktop layout supports linked scrolling. Private files on this hub are read through its own Team route. For a file held elsewhere the participant must already have the original or a permitted copy. The viewer verifies the bytes against the posted digest. Sharing a link adds no file permission. A reported commit alone cannot prove which code a site serves.

The focused Team gate passed 165 tests. Eight Team server tests passed. The Logins and Preview suites passed 29 tests. The desktop and phone checks used isolated fixtures with synthetic data. [Desktop compare](/srv/workspaces/agent-reviews/st-browser-20261217/team-capture-interaction.png) and [phone switch](/srv/workspaces/agent-reviews/st-browser-20261217/team-capture-phone-interaction-mobile.png).

### Two-viewer experiment

[Run the local trial](/srv/workspaces/agent-reviews/st-browser-20261217/limited-view.html) or [inspect the measured desktop run](/srv/workspaces/agent-reviews/st-browser-20261217/trial-1d562151419c.png). Two MessageChannels in one browser receive a generated 800 × 450 image from one presenter. A first image-transfer test displayed two blank images despite matching. The revised test checks against the original source and checks for visible pixels. The revised desktop run matched 30 of 30 pairs with 3.9 ms median and 11.4 ms p95 for local image delivery. The test also covers a refused third viewer, handoff, dropped access, a simulated sign-in and redirect, and clearing the views. Uncompressed frames are only suitable here as a local test.

The experiment has no remote transport or real identity checks. These numbers cannot predict network latency. A live presenter remains outside the released UI. Keep private Watch separate. Use the capture workflow until the actual cross-hub preview permissions, revocation and network performance can be verified on two authorized systems. No production deployment was made.
