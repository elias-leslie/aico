# Aico

**Run terminal AI agents on Linux. Pick up the same work from a browser or phone.**

Aico keeps your sessions running when you close a tab, switch devices or update the web app. Start Claude Code, Codex, Antigravity, Pi or a shell, work with multiple agents and review their questions in one place.

[Try the interactive walkthrough](https://elias-leslie.github.io/portfolio/#demo) · [Install from source](docs/INSTALL.md) · [Explore the architecture](docs/adr/)

[![Aico with synthetic project and session data](docs/images/aico-demo.png)](https://elias-leslie.github.io/portfolio/#demo)

*The Aico interface showing a simulated lab conversation with invented projects and sessions.*

## What happens when you step away?

1. **Start a session.** Pick a project and tool. Tether, the session daemon, owns the terminal independently of the browser.
2. **Review a decision.** Agents can attach a file to a question under **Needs you**. An ordinary file or link goes quietly to **Files → Shared**.
3. **Resume from another device.** Reconnect to the same terminal, including its scrollback. Closing a view detaches it. Ending a session is a separate action.

## Design decisions

| Problem | Design | Evidence |
| --- | --- | --- |
| A client restarts while an agent is working | The daemon owns the tmux session. The web app owns the view. | [Session ownership](docs/adr/0001-tether-owns-sessions.md) |
| A child process outlives its job | Dedicated systemd scopes let the operator act on a specific workload while other sessions continue. | [Incident report](docs/INCIDENT-2026-07-PROCESS-ESCAPES.md) · [Lifecycle tests](packages/session-engine/src/lifecycle/invariants.test.ts) |
| An agent needs a human decision | Files can accompany a question, so the reviewer can see the work before answering. | [File handoff](docs/agent-shares.md) · [Review UI tests](packages/web-frontend/components/asks/NeedsYou.test.tsx) |
| Several agents use the same network | The optional [Ominull](https://github.com/elias-leslie/ominull) integration can attribute Linux connections to sessions. | [Lab evidence and limits](https://github.com/elias-leslie/ominull/blob/main/docs/AGENT_EGRESS.md) |

Process scopes help manage workloads. Agents still run with their host account’s access. Treat remote terminal access as shell access to that account. Read the [remote access guide](docs/remote-access.md) before making a machine reachable beyond localhost.

## Getting started

Install from source:

```bash
git clone https://github.com/elias-leslie/aico.git
cd aico
scripts/install.sh --start   # build, install, start Tether and the web app
```

Then open <http://localhost:3002> for the web app. `scripts/install.sh --dry-run` shows what it would do first. It needs Node.js 22+, npm, Python 3, tmux and systemd 254+; [docs/INSTALL.md](docs/INSTALL.md) has the details.

## Inside the repository

- [Tether](packages/tether/) and the [session engine](packages/session-engine/) own session lifecycle, launch, containment and recovery. The control API uses a private Unix socket.
- The [web server](packages/web-server/) serves the UI, API and terminal connections. The [web frontend](packages/web-frontend/) provides the desktop and mobile views.
- [Fleet](packages/fleet/) supports linked machines. The [enrollment guide](docs/fleet-link.md) explains the permissions each side grants.

The browser workspace formerly called A-Term and the standalone Tether project now live here. The previous floating Electron app is retired. The source installation targets a Linux host with systemd.

<details>
<summary>Session storage and file exchange</summary>

Tether uses `$TETHER_SOCKET` or `$XDG_RUNTIME_DIR/tether/${TETHER_INSTANCE:-default}/control.sock`. If it goes down, open views keep their terminals and report that session control is unavailable.

The web app keeps layout in `~/.local/state/aico/web.db`. Provider credentials belong to each CLI. A share links to an existing file. To provision exchanges, set `TETHER_EXCHANGE_ROOT` with a writable `agent/` subtree and an owner-created `owner/` directory without group or other write access.

</details>

## Development and verification

```bash
npm ci
npm run check
uv sync --locked --directory native/host-steward   # only for Tether's Python operator scripts
```

`npm run check` runs lint, type checks, the TypeScript tests of the shared code, Tether, the web server and front end, and the build. Tether's operator-script tests run with `native/host-steward/.venv/bin/pytest` from the root. The author runs everything through his workspace tool (`st check`). Avoid broad process-name cleanup.

## Documentation

- [Project guide](docs/project-guide.md), [web app guide](docs/web-guide.md) and [install](docs/INSTALL.md).
- [Glossary](docs/glossary.md), [root control](docs/root-control.md), [agent shares](docs/agent-shares.md), [remote access](docs/remote-access.md) and [mobile verification](docs/mobile-verification.md).
- Tether: [README](packages/tether/README.md), [API v1](packages/tether/docs/api-v1.md) and the [decision records](docs/adr/).
- [History](docs/history/README.md) and the [process incident report](docs/INCIDENT-2026-07-PROCESS-ESCAPES.md).
- [Changelog](CHANGELOG.md), [security](SECURITY.md), [Apache 2.0 license](LICENSE), [notice](NOTICE) and [font licenses](packages/ui-kit/fonts/README.md).
