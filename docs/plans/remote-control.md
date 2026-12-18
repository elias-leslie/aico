# Remote control from Aico

Keep a machine's identity independent of its address. Show which route is available, who can use it and what it permits. Remove browser shortcuts from machine selection. Do not offer to start a second machine when the saved choice is awaiting enrollment. Use one launcher at aico.summitflow.dev and the same authenticated Tether Fleet transport for every registered host. Independent Ubuntu guests can grant their managing hub command and session access without granting either side personal account sync or remote access in return. Reuse owner-controlled sharing in each direction. Keep provider sign-in separate.

1. Add named status, execution, shell, agent delegation and reboot verification to ST. Keep an explicit target and stop on identity changes. Never run the same command elsewhere on failure.
2. Use the existing project, collaborator, launch and Join checks. Support reconnection to the intended session and distinguish current authority from reachability in My machines.
3. Exercise denial, expiry, revocation, target changes, connection loss and cleanup. Check the real installed commands and a live authorized route. Document what requires a live guest and what survives a restart.

## Deployment checks

The normal launch sequence is **New session → Runs on → Agent or Shell → Project → Start**. The application reads projects and tools from the selected machine. Verify the selected host and working directory from a disposable terminal in the same sidebar. Repeating Join must preserve the control grant and the existing sync peer. A machine awaiting initial enrollment keeps its position and requires an explicit alternate selection. After its first session list, the saved order applies during outages.

On December 17, the primary and standby served the updated build. The primary launched a SeeYouSunday shell on the standby. The remote CLI attached to that same shell. A separate shell kept its state through detach and resume. Both test shells ended. The Mac guest's tunnel presented the expected TLS key, and its authenticated roster showed the VM first and the hosted backup second. This verifies transport and placement preferences. An end-to-end session on the Mac guest still requires a verified management handshake.

The project delivery configuration uses the guest’s existing GitHub CLI sign-in for the reviewed personal preview. Check it against the [delivery policy](../collab/delivery.md) independently of shell availability. Preserve live sessions during signed updates and leave personal agent sign-ins alone.

## December 18 follow-up

Check the Mac VM’s connection from the hub and identify where enrollment stops. Verify the actual target, project, installed tools, records and update status without disturbing open terminals. Show whether each sidebar session accepts input, offers Join or permits watching only. Distinguish the installed app, its signed update feed, tool upgrades and the connection to other machines. Test the access transitions and update states, deploy through the managed service and check the live routes. Have Gemini review the results independently and record any outstanding field checks.
