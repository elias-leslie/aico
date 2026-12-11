import {
  AGENT_OOM_SCORE_ADJ,
  isExecutableFile,
  isLegacySupervisorArgv,
  isPythonSupervisorArgv,
  PANE_SUPERVISOR_PY,
  PYTHON_SUPERVISOR_CANDIDATES,
  probePaneSupervisorPython,
} from './pane-supervisor'
import type { TuiSpec } from './spec'

export {
  AGENT_OOM_SCORE_ADJ,
  isExecutableFile,
  isLegacySupervisorArgv,
  isPythonSupervisorArgv,
  PANE_SUPERVISOR_PY,
  PYTHON_SUPERVISOR_CANDIDATES,
  probePaneSupervisorPython,
}

const BASE_TUI_ENV = {
  COLORTERM: 'truecolor',
  CLICOLOR: '1',
} as const

/** PATH inherited by the no-profile/no-RC launch gate. */
export function paneGatePath(base: NodeJS.ProcessEnv = process.env): string {
  return base.PATH ?? ''
}

/** PATH used to resolve a TUI command after its declarative env is applied. */
export function effectiveTuiPath(spec: TuiSpec, base: NodeJS.ProcessEnv = process.env): string {
  return spec.env?.PATH ?? paneGatePath(base)
}

export function shellQuote(value: string): string {
  return /^[A-Za-z0-9_@%+=:,./-]+$/.test(value) ? value : `'${value.replace(/'/g, "'\\''")}'`
}

/** Set in the pane's fallback shell to the agent's exit status. */
export const AGENT_EXIT_ENV = 'TETHER_AGENT_EXIT'

/** What the pane supervisor wrote to `<agentExitDir>/<pane scope unit>`:
 * `started` while the agent runs, `exit N` once it exited with status N, or
 * `signal NAME` when the supervisor itself was told to stop (HUP or TERM).
 * A pane whose marker still says `started` after its scope ended was killed
 * with the agent still running: nothing got to write the exit. */
export type AgentExitMarker =
  | { state: 'started' }
  | { state: 'exit'; status: number }
  | { state: 'signal'; signal: string }

export function parseAgentExitMarker(text: string): AgentExitMarker | null {
  const line = text.trim()
  if (line === 'started') return { state: 'started' }
  const exit = /^exit ([0-9]{1,3})$/.exec(line)
  if (exit) return { state: 'exit', status: Number(exit[1]) }
  const signal = /^signal ([A-Z]{2,8})$/.exec(line)
  if (signal) return { state: 'signal', signal: signal[1] as string }
  return null
}

/** The shell line typed into a freshly-created session to launch the TUI, or
 * null for a bare shell (empty command). Any per-TUI env is exported inline so
 * it applies to the launched process. Universal — never branches on slug. */
export function launchLine(spec: TuiSpec): string | null {
  if (spec.command.length === 0) return null
  const delivered = spec.deliveredContext
  const env: Record<string, string> = {
    ...BASE_TUI_ENV,
    ...(spec.env ?? {}),
    ...(delivered?.env ?? {}),
  }
  const prefix = [
    '/usr/bin/env',
    '-u',
    'NO_COLOR',
    ...Object.entries(env).map(([k, v]) => `${k}=${shellQuote(v)}`),
  ]
  // A delivered launch exports the agent's own pid beside the delivered marker: the
  // shell becomes the agent (exec), so its $$ is the agent's pid, which is what lets
  // the aico CLI tell this process from one it starts.
  const command = env.AICO_CONTEXT_DELIVERED
    ? ['sh', '-c', shellQuote('export AICO_CONTEXT_PID=$$; exec "$@"'), 'sh']
    : []
  return [
    ...prefix,
    ...command,
    ...spec.command.map(shellQuote),
    ...(delivered?.arguments ?? []),
    ...(delivered?.instructions ? [] : instructionArguments(spec)),
  ].join(' ')
}

/** The chosen instructions as shell words read from the snapshot file at
 * launch, so the content never travels through tmux. Fixed adapter flags only. */
function instructionArguments(spec: TuiSpec): string[] {
  const chosen = spec.chosenInstructions
  if (!chosen || !spec.instructions) return []
  const content = `$(cat ${shellQuote(chosen.file)})`
  const value = spec.instructions.key
    ? `"${spec.instructions.key}='''${content}'''"`
    : `"${content}"`
  return [...spec.instructions.arguments.map(shellQuote), value]
}

/** Native ID semantics belong to the selected TUI adapter, never the caller. */
export function isResumeSessionId(spec: TuiSpec | undefined, value: unknown): value is string {
  return typeof value === 'string' && Boolean(spec?.resume?.sessionIdPattern.test(value))
}

/** Fixed adapter argv prefix; the launch gate supplies one quoted session ID. */
export function resumeLaunchLine(spec: TuiSpec): string | null {
  if (!spec.resume) return null
  return `${launchLine(spec)} ${spec.resume.arguments.map(shellQuote).join(' ')}`
}

/**
 * Build the command Aico sends only after the pane's containment identity is
 * verified. `null` replaces the no-RC gate with the user's real interactive
 * shell. A TUI is followed by that same shell so exiting the agent leaves a
 * usable prompt rather than a dead pane.
 *
 * When `pythonPath` is given, the supervisor runs as a single-line Python
 * process (`exec <python> -SI -c …`) that puts the agent in its own foreground
 * process group (`setpgid` + `tcsetpgrp`) and automatically resumes terminal
 * job-control stops (`SIGTSTP`/`SIGTTIN`/`SIGTTOU`) with `SIGCONT` while
 * leaving deliberate `SIGSTOP` freezes and ptraced processes alone. Without
 * `pythonPath`, it falls back to the legacy bash supervisor.
 */
export function paneCommand(
  line: string | null,
  agentExitDir: string | null = null,
  pythonPath: string | null = null,
): string {
  const interactiveShell = `exec "\${SHELL:-/bin/bash}"`
  // `runInPaneArgs` types this line into the already-contained no-RC gate. Clear
  // the typed launcher from both the visible grid and scrollback before the TUI
  // (or the shell's first prompt) paints, preserving the clean first frame without
  // racing tmux's cgroup move. History is cleared last: with tmux's
  // scroll-on-clear (on by default) the screen clear moves the typed line into
  // history, so clearing history first left it there.
  const clearTypedLauncher = "printf '\\033[H\\033[2J\\033[3J'"
  if (line === null) return `${clearTypedLauncher}; ${interactiveShell}`
  if (pythonPath) {
    const code = shellQuote(`exec(${JSON.stringify(PANE_SUPERVISOR_PY)})`)
    return `exec ${shellQuote(pythonPath)} -SI -c ${code} ${shellQuote(agentExitDir ?? '')} "\${LC_CTYPE+set:$LC_CTYPE}" ${shellQuote(line)}`
  }
  // Legacy bash fallback (hosts without python3, or callers passing null):
  // Replace the no-RC gate itself with a small supervisor shell. Leaving the
  // gate as the pane root while the TUI ran as its child made every healthy
  // workload indistinguishable from a contaminated pre-launch gate during
  // restart reconciliation. The supervisor is deliberately a different exact
  // argv; after the TUI exits it still execs the user's interactive shell.
  // The agent's exit status is exported into the fallback shell's
  // environment, where Tether's crash recovery reads it from /proc: 128+N
  // means a signal (an OOM kill is 137), 0 a clean /exit.
  const lowerOomScore = `{ read -r tether_adj </proc/self/oom_score_adj && echo ${AGENT_OOM_SCORE_ADJ} >/proc/self/oom_score_adj; } 2>/dev/null`
  const restoreOomScore = `{ [ -n "$tether_adj" ] && echo "$tether_adj" >/proc/self/oom_score_adj; } 2>/dev/null`
  if (!agentExitDir) {
    const supervisorScript = `${clearTypedLauncher}; ${lowerOomScore}; ${line}; export ${AGENT_EXIT_ENV}=$?; ${restoreOomScore}; ${interactiveShell}`
    return `exec /bin/bash --noprofile --norc -c ${shellQuote(supervisorScript)}`
  }
  // With `agentExitDir`, the supervisor also records the agent's fate in a
  // file named after its own pane scope (the cgroup v2 `0::` line of
  // /proc/self/cgroup, all builtins): `started`, then `exit N`. When every
  // process in the pane is SIGKILLed nothing can write, so the file keeps
  // `started`: that is how crash recovery tells such a kill from an exit,
  // since the scope itself then ends with a clean result.
  //
  // A closed pane (kill-pane, kill-session, a dead tmux server, respawn -k)
  // sends no signal: the pty hangs up, the kernel sends SIGHUP to the session
  // leader (this shell) only, and only that leader's death used to hang up
  // the agent. Bash runs a trap only once a foreground child exits, so the
  // agent runs as an async child the shell `wait`s on (a trap interrupts
  // `wait`). The HUP and TERM traps pass the signal (plus CONT, in case the
  // agent was stopped) on to the pane's process group as the kernel would (to
  // the agent alone when this shell leads no group), wait for the agent, then
  // record `signal NAME` and exit. The shell ignores INT and QUIT while the
  // agent runs (a ^C is the agent's); the agent gets them back, with the
  // terminal as stdin. The shell starts ignoring them only after forking the
  // agent: from bash 5.3 an async subshell's `trap -` cannot undo a
  // disposition its parent ignored.
  const dir = shellQuote(agentExitDir)
  const markStart = `tether_cg=; tether_mark=; { while read -r tether_l; do case $tether_l in 0::*) tether_cg=\${tether_l#0::} ;; esac; done </proc/self/cgroup; } 2>/dev/null; [ -n "\${tether_cg##*/}" ] && tether_mark=${dir}/\${tether_cg##*/} && { printf 'started\\n' >"$tether_mark"; } 2>/dev/null`
  const stop = `tether_stop() { trap '' "$1"; kill -"$1" -$$ 2>/dev/null || kill -"$1" "$tether_pid" 2>/dev/null; kill -CONT -$$ 2>/dev/null || kill -CONT "$tether_pid" 2>/dev/null; wait; [ -n "$tether_mark" ] && { printf 'signal %s\\n' "$1" >"$tether_mark"; } 2>/dev/null; exit "$2"; }; trap 'tether_stop HUP 129' HUP; trap 'tether_stop TERM 143' TERM`
  const run = `( trap - INT QUIT; ${line} ) <&0 & tether_pid=$!; trap '' INT QUIT; wait "$tether_pid"; export ${AGENT_EXIT_ENV}=$?`
  const markEnd = `{ [ -n "$tether_mark" ] && printf 'exit %s\\n' "$${AGENT_EXIT_ENV}" >"$tether_mark"; } 2>/dev/null; trap - HUP TERM INT QUIT`
  const supervisorScript = `${clearTypedLauncher}; ${lowerOomScore}; ${markStart}; ${stop}; ${run}; ${markEnd}; ${restoreOomScore}; ${interactiveShell}`
  return `exec /bin/bash --noprofile --norc -c ${shellQuote(supervisorScript)}`
}
