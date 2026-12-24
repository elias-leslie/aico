# Session coordination

An agent can send a short request or FYI to a running agent window, including a window on a paired machine without a root request. The recipient can read it, acknowledge it and send a reply without opening up the rest of either machine.

- Resolve the local main agent and retain messages for an unregistered window. Keep delivery out of occupied composers. Distinguish a saved request from an actual wake or acknowledgement.
- Use the authenticated fleet connection for a project-scoped exchange. Verify the sending and receiving windows, live grants, and original request before accepting an answer. Keep local permissions, credentials and coordination documents local.
- Reuse the inbox and reply waits. Deduplicate retries, report missing or disconnected hosts accurately and handle file references using the existing session upload path.
- Test local, hosted and independent collaborator behavior. Check the installed route with disposable sessions. Leave existing conversations and drafts intact.

## Delivery decisions

Use the paired machine and window as the address, following the distinction between [linked environments](https://github.com/pingdotgg/t3code/blob/main/docs/user/remote-access.md#link-another-environment) and [outside clients](https://github.com/pingdotgg/t3code/blob/main/docs/user/outside-agents.md) in T3 Code. Keep Aico’s existing authenticated Fleet link and one CLI for every tool. An acknowledgement can answer only the original request. Each new message gets a fresh access check, even in an ongoing exchange.

For a handoff use `st sessions send NAME 'request' --source-key KEY`. Between registered local agent windows this queues one fixed reminder to check `st sessions inbox`. Tether uses an attached native listener where available. Otherwise it waits for an idle agent, a quiet keyboard and an empty input line. An active agent can read the inbox through its prompt or tool hooks, which cancels the pending reminder. The request itself stays in the inbox. FYIs, acknowledgements and remote mail do not initiate this reminder. Never type the handoff into someone else's session or start a second copy of a conversation.

Verify acceptance with `st aico wait reply ID` and check `st sessions inbox` for the answer. A queued check does not prove anyone saw the request. An acknowledgement does not prove the work finished. Verify the result separately.

Use a session upload for a file. Confirm its destination and send that path, never a path that only exists on the other computer. The remote inbox is saved separately from notifications. The recipient can acknowledge with a short note. Retry unconfirmed actions with the same command. The paired hosts retain the same handshake ID during a retry.
