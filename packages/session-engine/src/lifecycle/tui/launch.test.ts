import { execFileSync, spawnSync } from 'node:child_process'
import { existsSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { describe, expect, it } from 'vitest'
import { paneCommand, parseAgentExitMarker, probePaneSupervisorPython } from './launch'

/** Runs argv[1] under bash on a fresh pty as its session leader (as tmux
 * does), waits for the agent to write its pid to argv[2], then closes the
 * master and reports whether the agent outlived the hangup. */
const PTY_HANGUP_HARNESS = [
  'import json, os, pty, sys, time',
  'pid, fd = pty.fork()',
  'if pid == 0:',
  "    os.execve('/bin/bash', ['/bin/bash', '-c', sys.argv[1]], {'PATH': '/usr/bin:/bin', 'SHELL': '/bin/true'})",
  'deadline = time.time() + 5',
  'while not os.path.exists(sys.argv[2]) and time.time() < deadline:',
  '    time.sleep(0.02)',
  'time.sleep(0.1)',
  'agent = int(open(sys.argv[2]).read())',
  'os.close(fd)',
  'def alive(p):',
  '    try:',
  "        return open(f'/proc/{p}/stat').read().rsplit(')', 1)[1].split()[0] != 'Z'",
  '    except OSError:',
  '        return False',
  'deadline = time.time() + 3',
  'while alive(agent) and time.time() < deadline:',
  '    time.sleep(0.02)',
  'agent_alive = alive(agent)',
  'if agent_alive:',
  '    os.kill(agent, 9)',
  '_, status = os.waitpid(pid, 0)',
  "print(json.dumps({'agent_alive': agent_alive, 'supervisor_status': os.waitstatus_to_exitcode(status)}))",
].join('\n')

describe('pane supervisor', () => {
  it('starts the agent at OOM score 100 and gives the fallback shell its exit status and the old score', () => {
    const dir = mkdtempSync(join(tmpdir(), 'tether-supervisor-'))
    try {
      const shell = join(dir, 'shell')
      writeFileSync(
        shell,
        '#!/bin/sh\necho "exit=$TETHER_AGENT_EXIT adj=$(cat /proc/self/oom_score_adj)"\n',
        { mode: 0o700 },
      )
      const before = readFileSync('/proc/self/oom_score_adj', 'utf8').trim()
      const out = execFileSync(
        '/bin/bash',
        ['-c', paneCommand('cat /proc/self/oom_score_adj; (exit 137)')],
        { encoding: 'utf8', env: { PATH: '/usr/bin:/bin', SHELL: shell } },
      )
      // Past the screen-clear the supervisor prints first.
      const lines = out
        .slice(out.lastIndexOf('[3J') + 3)
        .trim()
        .split('\n')
      expect(lines).toEqual(['100', `exit=137 adj=${before}`])
    } finally {
      rmSync(dir, { recursive: true, force: true })
    }
  })

  it('still starts the agent when the score cannot be changed', () => {
    const out = execFileSync(
      '/bin/bash',
      [
        '-c',
        paneCommand('echo started; (exit 0)').replace(
          /\/proc\/self\/oom_score_adj/g,
          '/nonexistent/x',
        ),
      ],
      { encoding: 'utf8', env: { PATH: '/usr/bin:/bin', SHELL: '/bin/true' } },
    )
    expect(out.slice(out.lastIndexOf('[3J') + 3).trim()).toBe('started')
  })

  describe('exit marker', () => {
    // The supervisor names the file after its own cgroup, as a pane scope.
    // (the cgroup v2 `0::` line; a v1 controller line may come first).
    const cgroup =
      readFileSync('/proc/self/cgroup', 'utf8')
        .split('\n')
        .find((entry) => entry.startsWith('0::')) ?? ''
    const scope = cgroup.slice(cgroup.lastIndexOf('/') + 1)
    const run = (line: string) => {
      const dir = mkdtempSync(join(tmpdir(), 'tether-exits-'))
      try {
        const result = spawnSync('/bin/bash', ['-c', paneCommand(line, dir)], {
          encoding: 'utf8',
          env: { PATH: '/usr/bin:/bin', SHELL: '/bin/true' },
        })
        const path = join(dir, scope)
        return {
          out: result.stdout.slice(result.stdout.lastIndexOf('[3J') + 3).trim(),
          signal: result.signal,
          marker: existsSync(path) ? readFileSync(path, 'utf8') : null,
        }
      } finally {
        rmSync(dir, { recursive: true, force: true })
      }
    }

    it.runIf(scope !== '')('says started while the agent runs and its exit status after', () => {
      const result = run(`cat "${'$'}tether_mark"; (exit 137)`)
      expect(result.out).toBe('started')
      expect(result.marker).toBe('exit 137\n')
      expect(parseAgentExitMarker(result.marker ?? '')).toEqual({ state: 'exit', status: 137 })
    })

    it.runIf(scope !== '')('keeps started when the supervisor is SIGKILLed with the agent', () => {
      const result = run('kill -KILL $$')
      expect(result.signal).toBe('SIGKILL')
      expect(parseAgentExitMarker(result.marker ?? '')).toEqual({ state: 'started' })
    })

    it.runIf(scope !== '')(
      'passes a HUP or TERM on to the agent, records it once the agent is gone, and exits',
      () => {
        // The agent signals its supervisor, which must hand the signal back.
        const agent = (signal: string) =>
          `trap 'echo agent-got-${signal}; kill $!; exit 1' ${signal}; sleep 5 >/dev/null & kill -${signal} $$; wait`
        const hup = run(agent('HUP'))
        expect(hup.out).toBe('agent-got-HUP')
        expect(hup.signal).toBeNull()
        expect(parseAgentExitMarker(hup.marker ?? '')).toEqual({ state: 'signal', signal: 'HUP' })
        const term = run(agent('TERM'))
        expect(term.out).toBe('agent-got-TERM')
        expect(parseAgentExitMarker(term.marker ?? '')).toEqual({ state: 'signal', signal: 'TERM' })
      },
    )

    it.runIf(scope !== '')(
      'gives the agent INT and QUIT back while the supervisor ignores them',
      () => {
        const result = run('grep SigIgn /proc/self/status')
        const ignored = BigInt(`0x${result.out.split(/\s+/)[1] ?? '0'}`)
        expect(ignored & 0x6n).toBe(0n)
      },
    )

    // tmux sends no signal when a pane closes (kill-pane, kill-session, a
    // dead server, respawn -k): it closes the pty master, and the kernel
    // hangs up the session leader only. The agent must still end.
    it.runIf(scope !== '' && existsSync('/usr/bin/python3'))(
      'ends the agent when the pane pty hangs up, and records the HUP',
      () => {
        const dir = mkdtempSync(join(tmpdir(), 'tether-hangup-'))
        try {
          const pidFile = join(dir, 'agent.pid')
          const line = `/bin/sh -c 'echo $$ >${pidFile}; exec /bin/sleep 1000'`
          const out = execFileSync(
            '/usr/bin/python3',
            ['-I', '-c', PTY_HANGUP_HARNESS, paneCommand(line, dir), pidFile],
            { encoding: 'utf8', timeout: 15_000 },
          )
          expect(JSON.parse(out)).toEqual({ agent_alive: false, supervisor_status: 129 })
          const marker = readFileSync(join(dir, scope), 'utf8')
          expect(parseAgentExitMarker(marker)).toEqual({ state: 'signal', signal: 'HUP' })
        } finally {
          rmSync(dir, { recursive: true, force: true })
        }
      },
    )

    it('writes nothing without a marker directory, and rejects unknown markers', () => {
      expect(paneCommand('true')).not.toContain('tether_mark')
      expect(parseAgentExitMarker('exit')).toBeNull()
      expect(parseAgentExitMarker('signal kill')).toBeNull()
    })
  })

  describe('python pane supervisor', () => {
    const python = probePaneSupervisorPython()
    const cgroup =
      readFileSync('/proc/self/cgroup', 'utf8')
        .split('\n')
        .find((entry) => entry.startsWith('0::')) ?? ''
    const scope = cgroup.slice(cgroup.lastIndexOf('/') + 1)

    /** Runs paneCommand under bash on a fresh pty as its session leader, waits
     * for it to exit, and returns stdout + exit status. */
    function runPty(
      command: string,
      env: Record<string, string> = {},
      driver = '',
      timeout = 15_000,
    ): { out: string; status: number } {
      const harness = [
        'import json, os, pty, select, signal, sys, time',
        'cmd = sys.argv[1]',
        'env = json.loads(sys.argv[2])',
        'driver = sys.argv[3]',
        'pid, fd = pty.fork()',
        'if pid == 0:',
        "    os.execve('/bin/bash', ['/bin/bash', '--noprofile', '--norc', '-c', cmd], env)",
        'buf = bytearray()',
        'def drain(secs=0.05):',
        '    end = time.time() + secs',
        '    while time.time() < end:',
        '        r, _, _ = select.select([fd], [], [], max(0.01, end - time.time()))',
        '        if not r: continue',
        '        try:',
        '            chunk = os.read(fd, 4096)',
        '            if not chunk: return False',
        '            buf.extend(chunk)',
        '        except OSError:',
        '            return False',
        '    return True',
        'if driver:',
        '    exec(driver, {"pid": pid, "fd": fd, "drain": drain, "os": os, "signal": signal, "time": time, "buf": buf})',
        'while True:',
        '    try:',
        '        r, _, _ = select.select([fd], [], [], 0.1)',
        '    except (OSError, ValueError):',
        '        break',
        '    if r:',
        '        try:',
        '            chunk = os.read(fd, 4096)',
        '            if not chunk: break',
        '            buf.extend(chunk)',
        '        except OSError:',
        '            break',
        '    wp, st = os.waitpid(pid, os.WNOHANG)',
        '    if wp == pid:',
        '        drain(0.05)',
        '        os.close(fd)',
        '        code = os.WEXITSTATUS(st) if os.WIFEXITED(st) else 128 + os.WTERMSIG(st)',
        '        print(json.dumps({"out": buf.decode("utf-8", "replace"), "status": code}))',
        '        sys.exit(0)',
        '_, st = os.waitpid(pid, 0)',
        'try: os.close(fd)',
        'except OSError: pass',
        'code = os.WEXITSTATUS(st) if os.WIFEXITED(st) else 128 + os.WTERMSIG(st)',
        'print(json.dumps({"out": buf.decode("utf-8", "replace"), "status": code}))',
      ].join('\n')
      const raw = execFileSync(
        python as string,
        ['-I', '-c', harness, command, JSON.stringify({ PATH: '/usr/bin:/bin', ...env }), driver],
        { encoding: 'utf8', timeout },
      )
      return JSON.parse(raw) as { out: string; status: number }
    }

    it('probes system python3 and returns null when none exist', () => {
      expect(probePaneSupervisorPython(['/nonexistent/python3'])).toBeNull()
      if (existsSync('/usr/bin/python3')) expect(python).toBe('/usr/bin/python3')
    })

    it.runIf(python !== null)('stays a single line under 8 KiB with no CR or LF characters', () => {
      const cmd = paneCommand(
        'env -u NO_COLOR agy --flag',
        '/run/user/1000/tether/default/agent-exits',
        python,
      )
      expect(cmd).not.toMatch(/[\r\n]/)
      expect(Buffer.byteLength(cmd, 'utf8')).toBeLessThan(8_192)
    })

    it.runIf(python !== null && scope !== '')(
      'gives the agent its own foreground process group and auto-resumes SIGTSTP',
      () => {
        const dir = mkdtempSync(join(tmpdir(), 'tether-py-tstp-'))
        try {
          const outFile = join(dir, 'result.json')
          const agent = join(dir, 'agent.py')
          writeFileSync(
            agent,
            [
              'import json, os, signal, time',
              'conts = [0]',
              'signal.signal(signal.SIGCONT, lambda s, f: conts.__setitem__(0, conts[0] + 1))',
              'info = {"pid": os.getpid(), "pgid": os.getpgrp(), "sid": os.getsid(0), "tpgid": os.tcgetpgrp(0), "ppid": os.getppid()}',
              'os.kill(os.getpid(), signal.SIGTSTP)',
              'deadline = time.time() + 2',
              'while conts[0] < 1 and time.time() < deadline: time.sleep(0.01)',
              'info["conts"] = conts[0]',
              `open(${JSON.stringify(outFile)}, "w").write(json.dumps(info))`,
            ].join('\n'),
          )
          const res = runPty(paneCommand(`exec ${python} ${agent}`, dir, python), {
            SHELL: '/bin/true',
          })
          expect(res.status).toBe(0)
          const info = JSON.parse(readFileSync(outFile, 'utf8')) as Record<string, number>
          expect(info.pgid).toBe(info.pid)
          expect(info.sid).toBe(info.ppid)
          expect(info.tpgid).toBe(info.pid)
          expect(info.conts).toBeGreaterThanOrEqual(1)
          expect(parseAgentExitMarker(readFileSync(join(dir, scope), 'utf8'))).toEqual({
            state: 'exit',
            status: 0,
          })
        } finally {
          rmSync(dir, { recursive: true, force: true })
        }
      },
    )

    it.runIf(python !== null)(
      'leaves deliberate SIGSTOP untouched until resumed externally',
      () => {
        const dir = mkdtempSync(join(tmpdir(), 'tether-py-sigstop-'))
        try {
          const pidFile = join(dir, 'agent.pid')
          const stateFile = join(dir, 'observed.txt')
          const line = `exec ${python} -c 'import os,signal; open(${JSON.stringify(pidFile)},"w").write(str(os.getpid())); os.kill(os.getpid(),signal.SIGSTOP)'`
          const driver = [
            `deadline = time.time() + 5`,
            `while not os.path.exists(${JSON.stringify(pidFile)}) and time.time() < deadline: drain(0.02)`,
            `ap = int(open(${JSON.stringify(pidFile)}).read())`,
            `time.sleep(0.4)`,
            `st = open(f"/proc/{ap}/stat").read().rsplit(")", 1)[1].split()[0]`,
            `open(${JSON.stringify(stateFile)}, "w").write(st)`,
            `os.kill(ap, signal.SIGCONT)`,
          ].join('\n')
          const res = runPty(paneCommand(line, dir, python), { SHELL: '/bin/true' }, driver)
          expect(readFileSync(stateFile, 'utf8')).toBe('T')
          expect(res.status).toBe(0)
        } finally {
          rmSync(dir, { recursive: true, force: true })
        }
      },
    )

    it.runIf(python !== null && scope !== '')(
      'ends a SIGSTOPped agent on PTY hangup and on SIGTERM, recording signal HUP/TERM',
      () => {
        for (const mode of ['HUP', 'TERM'] as const) {
          const dir = mkdtempSync(join(tmpdir(), `tether-py-${mode}-`))
          try {
            const pidFile = join(dir, 'agent.pid')
            const aliveFile = join(dir, 'alive.txt')
            const line = `exec ${python} -c 'import os,signal,time; open(${JSON.stringify(pidFile)},"w").write(str(os.getpid())); os.kill(os.getpid(),signal.SIGSTOP); time.sleep(60)'`
            const action = mode === 'HUP' ? 'os.close(fd)' : 'os.kill(pid, signal.SIGTERM)'
            const driver = [
              `deadline = time.time() + 5`,
              `while not os.path.exists(${JSON.stringify(pidFile)}) and time.time() < deadline: drain(0.02)`,
              `ap = int(open(${JSON.stringify(pidFile)}).read())`,
              `time.sleep(0.15)`,
              action,
              `end = time.time() + 3`,
              `alive = True`,
              `while time.time() < end:`,
              `    try:`,
              `        if open(f"/proc/{ap}/stat").read().rsplit(")", 1)[1].split()[0] == "Z": alive = False; break`,
              `    except OSError: alive = False; break`,
              `    time.sleep(0.02)`,
              `if alive:`,
              `    try: os.kill(ap, 9)`,
              `    except OSError: pass`,
              `open(${JSON.stringify(aliveFile)}, "w").write("1" if alive else "0")`,
            ].join('\n')
            const res = runPty(paneCommand(line, dir, python), { SHELL: '/bin/true' }, driver)
            expect(readFileSync(aliveFile, 'utf8')).toBe('0')
            expect(res.status).toBe(mode === 'HUP' ? 129 : 143)
            expect(parseAgentExitMarker(readFileSync(join(dir, scope), 'utf8'))).toEqual({
              state: 'signal',
              signal: mode,
            })
          } finally {
            rmSync(dir, { recursive: true, force: true })
          }
        }
      },
    )

    it.runIf(python !== null)(
      'clears SigIgn/SigBlk, preserves unset or set LC_CTYPE, and hands tty + TETHER_AGENT_EXIT + oom_score_adj to fallback shell',
      () => {
        const dir = mkdtempSync(join(tmpdir(), 'tether-py-clean-'))
        try {
          const agentOut = join(dir, 'agent.txt')
          const shellOut = join(dir, 'shell.txt')
          // Probe with /bin/sh (NOT python, since python itself ignores SIGPIPE/SIGXFSZ
          // on startup) so SigIgn==0 proves the supervisor cleared them across exec.
          const shProbe = (target: string, exitCode: number) =>
            [
              '#!/bin/sh',
              "ign=$(awk '/^SigIgn:/{print $2}' /proc/$$/status)",
              "blk=$(awk '/^SigBlk:/{print $2}' /proc/$$/status)",
              'adj=$(cat /proc/$$/oom_score_adj)',
              `has_lc=0; [ "\${LC_CTYPE+x}" = "x" ] && has_lc=1`,
              `printf 'ign=%s\\nblk=%s\\nhas_lc=%s\\nlc=%s\\nexit=%s\\nadj=%s\\n' "$ign" "$blk" "$has_lc" "$LC_CTYPE" "$TETHER_AGENT_EXIT" "$adj" > ${target}`,
              `exit ${exitCode}`,
            ].join('\n')
          const parseKv = (path: string) =>
            Object.fromEntries(
              readFileSync(path, 'utf8')
                .trim()
                .split('\n')
                .map((l) => {
                  const i = l.indexOf('=')
                  return [l.slice(0, i), l.slice(i + 1)]
                }),
            )
          const fallback = join(dir, 'fallback-shell')
          writeFileSync(fallback, `${shProbe(shellOut, 0)}\n`, { mode: 0o700 })
          const agent = join(dir, 'agent.sh')
          writeFileSync(agent, `${shProbe(agentOut, 137)}\n`, { mode: 0o700 })

          const beforeAdj = readFileSync('/proc/self/oom_score_adj', 'utf8').trim()
          // 1. LC_CTYPE unset: must NOT inject C.UTF-8; SigIgn and SigBlk must be 0.
          runPty(paneCommand(`exec ${agent}`, null, python), { SHELL: fallback })
          const a1 = parseKv(agentOut)
          const s1 = parseKv(shellOut)
          expect(BigInt(`0x${a1.ign}`)).toBe(0n)
          expect(BigInt(`0x${a1.blk}`)).toBe(0n)
          expect(a1.has_lc).toBe('0')
          expect(a1.adj).toBe('100')
          expect(BigInt(`0x${s1.ign}`)).toBe(0n)
          expect(BigInt(`0x${s1.blk}`)).toBe(0n)
          expect(s1.has_lc).toBe('0')
          expect(s1.exit).toBe('137')
          expect(s1.adj).toBe(beforeAdj)

          // 2. LC_CTYPE explicitly set: preserved verbatim; fallback owns foreground tty.
          const fgOut = join(dir, 'fg.txt')
          const fgShell = join(dir, 'fg-shell')
          writeFileSync(
            fgShell,
            `#!${python}\nimport os\nopen(${JSON.stringify(fgOut)}, "w").write("1" if os.tcgetpgrp(0) == os.getpgrp() else "0")\n`,
            { mode: 0o700 },
          )
          runPty(paneCommand(`exec ${agent}`, null, python), {
            SHELL: fgShell,
            LC_CTYPE: 'en_US.UTF-8',
          })
          const a2 = parseKv(agentOut)
          expect(a2.has_lc).toBe('1')
          expect(a2.lc).toBe('en_US.UTF-8')
          expect(readFileSync(fgOut, 'utf8')).toBe('1')
        } finally {
          rmSync(dir, { recursive: true, force: true })
        }
      },
    )

    it.runIf(python !== null)('rate-limits repeated SIGTSTP storms without giving up', () => {
      const dir = mkdtempSync(join(tmpdir(), 'tether-py-storm-'))
      try {
        const outFile = join(dir, 'storm.json')
        const agent = join(dir, 'storm.py')
        writeFileSync(
          agent,
          [
            'import json, os, signal, time',
            't0 = time.monotonic()',
            'count = [0]',
            'def on_cont(s, f):',
            '    count[0] += 1',
            '    if count[0] < 12:',
            '        os.kill(os.getpid(), signal.SIGTSTP)',
            'signal.signal(signal.SIGCONT, on_cont)',
            'os.kill(os.getpid(), signal.SIGTSTP)',
            'deadline = time.monotonic() + 10',
            'while count[0] < 12 and time.monotonic() < deadline: time.sleep(0.01)',
            `open(${JSON.stringify(outFile)}, "w").write(json.dumps({"count": count[0], "elapsed": time.monotonic() - t0}))`,
          ].join('\n'),
        )
        const res = runPty(paneCommand(`exec ${python} ${agent}`, null, python), {
          SHELL: '/bin/true',
        })
        expect(res.status).toBe(0)
        const result = JSON.parse(readFileSync(outFile, 'utf8')) as {
          count: number
          elapsed: number
        }
        expect(result.count).toBe(12)
        // Exceeding 10 stops in 2s triggers at least one 0.5s backoff sleep.
        expect(result.elapsed).toBeGreaterThanOrEqual(0.45)
      } finally {
        rmSync(dir, { recursive: true, force: true })
      }
    })
  })
})
