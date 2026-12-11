import { execFileSync } from 'node:child_process'
import { accessSync, constants } from 'node:fs'

/** Agents run at OOM score adjust 100 while the pane's other processes keep
 * the inherited 200 (Tether's memory guard re-raises their children), so under
 * a pane cap the kernel kills a large tool before the agent unless the agent
 * is itself far larger. */
export const AGENT_OOM_SCORE_ADJ = 100

/** True when a pane root's `/proc/<pid>/cmdline` argv is the legacy bash
 * supervisor (`/bin/bash --noprofile --norc -c …`), not the Python supervisor
 * or a plain interactive shell. */
export function isLegacySupervisorArgv(argv: readonly string[]): boolean {
  return (
    argv.length >= 5 &&
    argv[0] === '/bin/bash' &&
    argv[1] === '--noprofile' &&
    argv[2] === '--norc' &&
    argv[3] === '-c'
  )
}

/** True when a pane root's `/proc/<pid>/cmdline` argv is the Python supervisor. */
export function isPythonSupervisorArgv(argv: readonly string[]): boolean {
  return argv.length >= 4 && argv[1] === '-SI' && argv[2] === '-c' && /python3$/.test(argv[0] ?? '')
}

/**
 * Candidate system Python interpreters for the pane supervisor. We intentionally
 * prefer fixed system paths over PATH lookup so version managers (pyenv, asdf,
 * uv shims) cannot slow down or break pane launch.
 */
export const PYTHON_SUPERVISOR_CANDIDATES = ['/usr/bin/python3', '/usr/local/bin/python3'] as const

const PYTHON_PROBE_SNIPPET = 'import os,signal,sys,time;os.tcsetpgrp;signal.pthread_sigmask'

/** Check whether a resolved Python path is still executable (cheap stat check). */
export function isExecutableFile(path: string): boolean {
  try {
    accessSync(path, constants.X_OK)
    return true
  } catch {
    return false
  }
}

/**
 * Probe candidate system Python binaries once for the POSIX primitives the pane
 * supervisor relies on (`os.tcsetpgrp`, `signal.pthread_sigmask`). Returns the
 * first usable absolute path, or null when the host must fall back to bash.
 */
export function probePaneSupervisorPython(
  candidates: readonly string[] = PYTHON_SUPERVISOR_CANDIDATES,
): string | null {
  for (const candidate of candidates) {
    if (!isExecutableFile(candidate)) continue
    try {
      execFileSync(candidate, ['-SI', '-c', PYTHON_PROBE_SNIPPET], {
        stdio: 'ignore',
        timeout: 3_000,
      })
      return candidate
    } catch {
      // Try next candidate.
    }
  }
  return null
}

/**
 * Pane supervisor executed as the tmux pane root (`exec /usr/bin/python3 -SI -c …`).
 *
 * Why Python instead of bash:
 * - A non-interactive bash pane root leaves the agent in its own session-leader
 *   process group (an orphaned pgrp under POSIX). Linux silently discards
 *   SIGTSTP in an orphaned pgrp, so any TUI that restores cooked mode and raises
 *   SIGTSTP on Ctrl+Z (agy, claude, codex, pi) wedges waiting forever for SIGCONT.
 * - Putting the agent in its own foreground process group (`setpgid` +
 *   `tcsetpgrp`) makes Ctrl+Z produce a real kernel stop (`WIFSTOPPED`), which
 *   the supervisor immediately resumes with `tcsetpgrp` + `SIGCONT` (while
 *   leaving deliberate `SIGSTOP` freezes and ptraced processes alone).
 * - Preserves every existing Tether contract: screen/scrollback clear,
 *   `oom_score_adj=100` (restored for the fallback shell), `agent-exits` marker
 *   (`started` / `exit N` / `signal HUP|TERM`), `SIGHUP`/`SIGTERM` forwarding
 *   (+ `SIGCONT` so a stopped agent still receives it), `128+N` exit status in
 *   `TETHER_AGENT_EXIT`, zero leaked `SIGPIPE`/`SIGXFSZ`/`LC_CTYPE`, and
 *   `exec`ing the user's interactive shell with terminal ownership restored.
 *
 * Kept Python 3.8+ compatible and compact so the typed `tmux send-keys` line
 * stays single-line and well below tmux's 16 KiB `MAX_IMSGSIZE`.
 */
export const PANE_SUPERVISOR_PY = [
  'import os,signal as S,sys,time',
  'mark_dir,lc,line=sys.argv[1],sys.argv[2],sys.argv[3]',
  "if lc.startswith('set:'):os.environ['LC_CTYPE']=lc[4:]",
  "else:os.environ.pop('LC_CTYPE',None)",
  "try:os.write(1,b'\\033[H\\033[2J\\033[3J')",
  'except OSError:pass',
  'def put(p,t):',
  ' try:',
  "  with open(p,'w') as f:f.write(t)",
  ' except OSError:pass',
  'adj=None',
  'try:',
  " with open('/proc/self/oom_score_adj') as f:adj=f.read().strip()",
  ` put('/proc/self/oom_score_adj','${AGENT_OOM_SCORE_ADJ}')`,
  'except OSError:pass',
  'mark=None',
  'if mark_dir:',
  ' try:',
  "  with open('/proc/self/cgroup') as f:",
  '   for l in f:',
  "    if l.startswith('0::'):",
  "     u=l[3:].strip().rsplit('/',1)[-1]",
  '     mark=os.path.join(mark_dir,u) if u else None',
  ' except OSError:pass',
  " if mark:put(mark,'started\\n')",
  'try:jc=os.isatty(0) and os.tcgetpgrp(0)==os.getpgrp()',
  'except OSError:jc=False',
  'JOB=(S.SIGTSTP,S.SIGTTIN,S.SIGTTOU)',
  'RESET=(S.SIGINT,S.SIGQUIT,S.SIGHUP,S.SIGTERM,S.SIGPIPE,S.SIGXFSZ,S.SIGCHLD)+JOB',
  'def reset_sigs():',
  ' for s in RESET:',
  '  try:S.signal(s,S.SIG_DFL)',
  '  except OSError:pass',
  ' try:S.pthread_sigmask(S.SIG_SETMASK,set())',
  ' except OSError:pass',
  'def exec_shell(code):',
  ' if jc:',
  '  try:os.tcsetpgrp(0,os.getpgrp())',
  '  except OSError:pass',
  " if adj is not None:put('/proc/self/oom_score_adj',adj)",
  ' reset_sigs()',
  " os.environ['TETHER_AGENT_EXIT']=str(code)",
  " for sh in (os.environ.get('SHELL') or '/bin/bash','/bin/bash','/bin/sh'):",
  '  try:os.execvp(sh,[sh])',
  '  except OSError:pass',
  ' os._exit(code)',
  'def sig_child(child,sig):',
  ' try:pg=os.getpgid(child) if jc else os.getpgrp()',
  ' except OSError:pg=child',
  ' for s in (sig,S.SIGCONT):',
  '  try:os.killpg(pg,s)',
  '  except OSError:',
  '   try:os.kill(child,s)',
  '   except OSError:pass',
  'def traced(p):',
  ' try:',
  "  with open('/proc/%d/status'%p) as f:",
  "   return any(l.startswith('TracerPid:') and l.split()[1]!='0' for l in f)",
  ' except OSError:return False',
  'child,stop=0,[]',
  'try:',
  ' for s in (S.SIGINT,S.SIGQUIT)+JOB:S.signal(s,S.SIG_IGN)',
  ' def fwd(sig,_):',
  '  if not stop:stop.append(sig)',
  '  if not child:return',
  '  if not jc:S.signal(sig,S.SIG_IGN)',
  '  sig_child(child,sig)',
  ' S.signal(S.SIGHUP,fwd);S.signal(S.SIGTERM,fwd)',
  ' S.pthread_sigmask(S.SIG_BLOCK,{S.SIGHUP,S.SIGTERM})',
  ' pid=os.fork()',
  ' if pid==0:',
  '  try:',
  '   if jc:',
  '    os.setpgid(0,0)',
  '    try:os.tcsetpgrp(0,os.getpid())',
  '    except OSError:pass',
  '   reset_sigs()',
  "   os.execv('/bin/bash',['/bin/bash','--noprofile','--norc','-c',line])",
  '  finally:os._exit(127)',
  ' child=pid',
  ' if jc:',
  '  try:os.setpgid(child,child)',
  '  except OSError:pass',
  '  try:os.tcsetpgrp(0,child)',
  '  except OSError:pass',
  ' S.pthread_sigmask(S.SIG_UNBLOCK,{S.SIGHUP,S.SIGTERM})',
  ' recent=[]',
  ' while True:',
  '  try:_,st=os.waitpid(child,os.WUNTRACED if jc else 0)',
  '  except InterruptedError:continue',
  '  if not os.WIFSTOPPED(st):break',
  '  if stop:',
  '   sig_child(child,stop[0]);continue',
  '  if os.WSTOPSIG(st) not in JOB or traced(child):continue',
  '  now=time.monotonic();recent=[t for t in recent if now-t<2.0]+[now]',
  '  if len(recent)>10:',
  '   for _ in range(10):',
  '    if stop:break',
  '    time.sleep(0.05)',
  '  try:pg=os.getpgid(child)',
  '  except OSError:pg=child',
  '  try:os.tcsetpgrp(0,pg)',
  '  except OSError:pass',
  '  try:os.killpg(pg,S.SIGCONT)',
  '  except OSError:',
  '   try:os.kill(child,S.SIGCONT)',
  '   except OSError:pass',
  ' S.pthread_sigmask(S.SIG_BLOCK,{S.SIGHUP,S.SIGTERM})',
  ' code=os.WEXITSTATUS(st) if os.WIFEXITED(st) else 128+os.WTERMSIG(st)',
  ' pend=S.sigpending()',
  ' sig=stop[0] if stop else (S.SIGHUP if S.SIGHUP in pend else S.SIGTERM if S.SIGTERM in pend else None)',
  ' if sig is not None:',
  "  if mark:put(mark,'signal %s\\n'%('HUP' if sig==S.SIGHUP else 'TERM'))",
  '  os._exit(128+sig)',
  " if mark:put(mark,'exit %d\\n'%code)",
  ' exec_shell(code)',
  'except Exception:',
  ' if child:',
  '  code=1',
  '  while True:',
  '   try:',
  '    _,st=os.waitpid(child,0)',
  '    code=os.WEXITSTATUS(st) if os.WIFEXITED(st) else 128+os.WTERMSIG(st)',
  '    break',
  '   except InterruptedError:continue',
  '   except ChildProcessError:break',
  "  if mark:put(mark,'exit %d\\n'%code)",
  '  exec_shell(code)',
  ' exec_shell(1)',
].join('\n')
