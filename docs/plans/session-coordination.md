# Session coordination

An agent can send a short request or FYI to a running agent window, including a window on a paired machine without a root request. The recipient can read it, acknowledge it and send a reply without opening up the rest of either machine.

- Resolve the local main agent and retain messages for an unregistered window. Keep delivery out of occupied composers. Distinguish a saved request from an actual wake or acknowledgement.
- Use the authenticated fleet connection for a project-scoped exchange. Verify the sending and receiving windows, live grants, and original request before accepting an answer. Keep local permissions, credentials and coordination documents local.
- Reuse the inbox and reply waits. Deduplicate retries, report missing or disconnected hosts accurately and handle file references using the existing session upload path.
- Test local, hosted and independent collaborator behavior. Check the installed route with disposable sessions. Leave existing conversations and drafts intact.

## Delivery decisions

Use the paired machine and window as the address, following the distinction between [linked environments](https://github.com/pingdotgg/t3code/blob/main/docs/user/remote-access.md#link-another-environment) and [outside clients](https://github.com/pingdotgg/t3code/blob/main/docs/user/outside-agents.md) in T3 Code. Keep Aico’s existing authenticated Fleet link and one CLI for every tool. An acknowledgement can answer only the original request. Each new message gets a fresh access check, even in an ongoing exchange.

Claude Code and Pi can receive a notice while their native listeners are attached. Aico keeps its existing hook and [Pi extension](https://docs.pi.dev/latest/extensions) instead of installing an additional [Claude channel](https://code.claude.com/docs/en/channels). For Codex terminal sessions use natural prompt and tool hooks. The [Codex app server](https://developers.openai.com/codex/app-server/) is appropriate only for a thread it manages. For Antigravity use the [pre-invocation hook](https://antigravity.google/docs/hooks/). Built-in shell-capable agent chats can check pending IDs at model calls. Owner-only chats remain local. A truly idle agent without a listener requires another turn or an explicit inbox read. No second resume, automatic approval or terminal paste.

Use a session upload for a file. Confirm its destination and send that path, never a path that only exists on the other computer. The remote inbox is saved separately from notifications. The recipient can acknowledge with a short note. Retry unconfirmed actions with the same command. The paired hosts retain the same handshake ID during a retry.
