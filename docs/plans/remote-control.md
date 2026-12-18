# Remote control from Aico

Keep a machine's identity independent of its address. Show which route is available, who can use it and what it permits. Remove browser shortcuts from machine selection. Do not offer to start a second machine when the saved choice is awaiting enrollment. Use one launcher at aico.summitflow.dev and the same authenticated Tether Fleet transport for every registered host. Independent Ubuntu guests can grant their managing hub command and session access without granting either side personal account sync or remote access in return. Reuse owner-controlled sharing in each direction. Keep provider sign-in separate.

1. Add named status, execution, shell, agent delegation and reboot verification to ST. Keep an explicit target and stop on identity changes. Never run the same command elsewhere on failure.
2. Use the existing project, collaborator, launch and Join checks. Support reconnection to the intended session and distinguish current authority from reachability in My machines.
3. Exercise denial, expiry, revocation, target changes, connection loss and cleanup. Check the real installed commands and a live authorized route. Document what requires a live guest and what survives a restart.

## Deployment checks

The normal launch sequence is **New session → Runs on → Agent or Shell → Project → Start**. The application reads projects and tools from the selected machine. Verify the selected host and working directory from a disposable terminal in the same sidebar. Repeating Join must preserve the control grant and the existing sync peer. A machine awaiting initial enrollment keeps its position and requires an explicit alternate selection. After its first session list, the saved order applies during outages.

On December 17, the primary and standby served the updated build. The primary launched a SeeYouSunday shell on the standby. The remote CLI attached to that same shell. A separate shell kept its state through detach and resume. Both test shells ended. The Mac guest's tunnel presented the expected TLS key, and its authenticated roster showed the VM first and the hosted backup second. This verifies transport and placement preferences. At that point an end-to-end session on the Mac guest still required a verified management handshake.

The project delivery configuration uses the guest’s existing GitHub CLI sign-in for the reviewed personal preview. Check it against the [delivery policy](../collab/delivery.md) independently of shell availability. Preserve live sessions during signed updates and leave personal agent sign-ins alone.

## December 18 follow-up

Check the Mac VM’s connection from the hub and identify where enrollment stops. Verify the actual target, project, installed tools, records and update status without disturbing open terminals. Show whether each sidebar session accepts input, offers Join or permits watching only. Distinguish the installed app, its signed update feed, tool upgrades and the connection to other machines. Test the access transitions and update states, deploy through the managed service and check the live routes. Have Gemini review the results independently and record any outstanding field checks.

In the shared Team view, support editing a discussion with clear authorship and preserved history. Keep requests to eligible project agents separate from terminal input. Check both the hub owner and a collaborator, including when the collaborator's preferred machine is offline. Verify the controls on the deployed hub without sending a test message to anyone.

### Field checks and handoff

- Open **New session** on the main hub. For Nate the saved first choice is the Ubuntu VM on his Mac, with the office guest second. Both were connected on December 18. The hub opened a new test shell in the Mac guest’s project checkout on the expected branch. Its own web and preview services answered. A sleeping Mac or a stopped VM still needs to wake before it can answer.
- Use **Team → Threads → Ask agent**. Select an eligible session or a machine and an installed tool that handles Team requests. **Review and suggest**, **Link or add to Plan** and **Do the work and report back** describe the task. An agent request does not grant keyboard control. Watch access remains read-only until the owner allows Join for that session. Session badges distinguish typing, joining, watching and disconnection.
- Authors can revise their own open discussions. The signed original, replies and history survive. Settle or reopen separately. A post already sent as an agent instruction cannot be silently rewritten. Refer to the particular thread in a follow-up request.
- The shared project primer, Team prompt and toolkit are deliberately scoped. Personal provider accounts, private prompts and personal memories stay on their own system. Use `st -P seeyousunday overview`, `team thread list --search Largo`, `team thread show ID`, `team request list --mine` and `team work list` with the same project selection. Both guests returned the original Largo thread and its reply. Only enrolled signing devices can publish work claims. The hosted worker reads current work from the hub.
- In the lower left, **Aico updates for my machines** checks the linked guest’s signed feed. Tool upgrades have their own status. Install when idle respects running sessions. A new guest release is independent of the hub build number. Never close someone’s session to clear an update.
- Check the separate project protection status before relying on a VM as a recovery point. On December 18 neither guest was enrolled in that backup. The office Drive snapshot covers the office working copy. An unpublished guest edit or local-only attachment needs its own backup. See [project protection](../project-protection.md).

### Acceptance on December 18

The hub, standby and hosted VM passed their service checks. The signed Mac update used the existing approval channel and retained manual mode. Its installed release 13 manifest matched the staged digest, and the shared records had no outstanding changes. In a new Mac shell the version 12 work and thread queries failed with HTTP 403. On release 13 the same queries, assigned requests, project overview and overlap check succeeded. The hosted guest passed those checks too. The two existing hosted sessions stayed active.

The hub picker was exercised without sending a post. Both VMs offered Claude Code, Codex and Pi. The CLI generated Team startup guidance for those adapters on both machines without missing sections or exceeding its budget. That does not change text already loaded into an existing conversation. Agent dispatch, reply, thread history, access loss and a slow receipt were checked with automated tests. We did not sign in as a collaborator, drive their provider accounts, or send a live request on their behalf.

Gemini 4 Neon reviewed launch eligibility, receipt latency, signed edit replay, session-scoped reads, update checks and pack compatibility. A separate packer regression test covers rebuilding older guest releases that predate primers. The installer continues to check the reviewed primer on releases that support it.
