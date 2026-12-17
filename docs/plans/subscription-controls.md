# Subscription controls

Elias approved the December 17 [audit recommendations](/srv/workspaces/agent-reviews/usage-20261217/audit.md). Preserve project time, work notes, ordinary system checks, owner-requested actions and the existing low-volume overnight tests. Do not change credentials or buy credits.

1. Report recent token activity independently of historical credit draws. Keep provider reset and credit balances intact. Show requests with known routes separately so temporary and already-collected calls are never silently added together.
2. Put owner controls and links in Usage & limits. Separate automatic billing review from work tracking, and autonomous repairs from monitoring. Let the owner limit background review volume and keep changes durable across restarts.
3. Batch changed billing work. Start routine repairs on an eligible lighter route, retain the approved fallback behavior and account for disabled or unavailable routes.
4. Test permissions, persistence, disabled states, usage windows and fallback accounting with synthetic data. Use the managed service workflow and verify the resulting running UI without spending real provider calls merely for testing.

## What changed on December 17

Open **Usage & limits → Automatic AI** for the switches, today's billing request count, optional limit, and model activity by source and project. **Scheduled routines** opens the jobs themselves. Time tracking, health checks, manually requested reviews and existing live test schedules continue independently. The controls start on, preserving existing behavior. A blank limit means unlimited. Each actual fallback request counts toward the daily cap.

The noon [subscription audit](/srv/workspaces/agent-reviews/usage-20261217/audit.md) attributed about 70% of recorded Codex requests over 24 hours to this coordinator and its 74 cumulative descendant threads. Four Codex requests were identified as scheduled live checks. Historical credit draw was zero over seven days. Requests, tokens, provider allowance and purchased credits measure different things. The audit is a snapshot. Temporary activity coverage starts at rollout and is local to each machine. Some provider records overlap. A repair launch is counted separately from the model calls inside that session.

Billing checks changed entries in batches and revalidates eligibility before dispatch. Routine repairs try the configured lighter Antigravity route first. Turning off a trigger prevents new calls from that trigger. An agent already working continues. The local ledger stores routing, timestamps, completion and available counts, with no prompts, answers or login data. Unconfirmed requests remain visible and count against the cap.

## Verification

The automated tests cover owner and collaborator permissions, persisted settings, usage windows, disabled routes, concurrent reservations, rejected prompts, fallback counts, changed billing eligibility and continued time tracking. Synthetic provider tests avoided real calls. Normal activity on the workstation showed automatic SeeYouSunday reviews and a Caretaker diagnosis on Gemini Carbon, plus a repair launch on Gemini Neon. At 1:11 p.m. Eastern the ledger showed ten Billing attempts. Eight Carbon requests completed. One initially marked unconfirmed later recorded a silent provider response. The Codex Sol fallback completed. The initial and fallback calls counted separately. The live API rejected a negative limit with HTTP 400 and preserved the settings.

[Independent user test](/srv/workspaces/agent-reviews/usage-20261217/tester-report.md) led to explicit On and Off labels and full provider names. Rechecked the running interface at [1344 px](/srv/workspaces/agent-reviews/usage-20261217/controls-final-desktop.png) and [390 px](/srv/workspaces/agent-reviews/usage-20261217/controls-final-mobile.png). Both passed the six applicable Aico UI checks without overflow. No live switches, paid plans or provider logins were changed for these checks.
