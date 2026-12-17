import { execFileSync, spawnSync } from 'node:child_process'
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { expect, it } from 'vitest'

const swiftVersion = spawnSync('swiftc', ['--version'], { encoding: 'utf8' })
const hasSwift = swiftVersion.status === 0
const swift6 = Number(swiftVersion.stdout?.match(/Swift version (\d+)/i)?.[1]) >= 6
const languageFlags = swift6 ? ['-swift-version', '6'] : []
const read = (name) => readFileSync(new URL(`../native/lima-host/${name}`, import.meta.url), 'utf8')
const source = read('AicoMenu.swift')

it('opens local Aico first in SwiftBar and keeps VM controls accessible while stopped', () => {
  const home = mkdtempSync(join(tmpdir(), 'aico swiftbar-'))
  try {
    const tokenFile = join(home, 'fixture')
    writeFileSync(tokenFile, '')
    writeFileSync(join(home, 'curl'), '#!/bin/bash\nprintf "%s" "$GUESTS"\n', { mode: 0o700 })
    const menu = (status, port = '') =>
      execFileSync('bash', [join(import.meta.dirname, '../native/lima-host/aico-vm.5s.sh')], {
        encoding: 'utf8',
        env: {
          HOME: home,
          PATH: `${home}:${process.env.PATH}`,
          AICO_LIMA_HOST_TOKEN_FILE: tokenFile,
          AICO_HUB_URL: 'https://hub.example.org',
          AICO_WEB_PORT: port,
          GUESTS: status ? JSON.stringify({ guests: [{ name: 'collab-test', status }] }) : '',
        },
      })
    const running = menu('running')
    expect(running.split('\n').find((line) => line.includes('href='))).toContain(
      'href=http://localhost:3002',
    )
    expect(running).toContain('Remote Aico | href=https://hub.example.org')
    const stopped = menu('stopped')
    expect(stopped).toContain('Start VM')
    expect(stopped).toContain('param2=--vm param3=collab-test param4=start')
    expect(running).toContain('param2=--vm param3=collab-test param4=stop')
    expect(running).not.toContain('Authorization')
    expect(stopped).not.toContain('href=http://localhost:3002')
    const unavailable = menu(null, '3012')
    expect(unavailable).toContain('VM dashboard unavailable')
    expect(unavailable).toContain('href=http://localhost:3012')
    expect(unavailable).not.toContain('Aico Off')
    expect(menu('running', '3002@remote.example.org')).toContain('href=http://localhost:3002\n')
  } finally {
    rmSync(home, { recursive: true, force: true })
  }
})

it.runIf(hasSwift && process.platform === 'darwin')(
  'type-checks the AppKit menu in the installer’s Swift entry mode',
  () => {
    const compile = read('install-menu.sh').match(/\bswiftc .*/)[0]
    const flags = compile.match(/-parse-as-library\b/g) ?? []
    execFileSync(
      'swiftc',
      [...flags, ...languageFlags, '-typecheck', '-framework', 'AppKit', '-'],
      {
        input: source,
      },
    )
  },
)

it.runIf(hasSwift)(
  'controls only the existing guest and edits its allocation while stopped',
  () => {
    const root = mkdtempSync(join(tmpdir(), 'aico menu guest-'))
    try {
      const lima = join(root, 'limactl')
      const core = join(root, 'Menu.swift')
      const test = join(root, 'Test.swift')
      const output = join(root, 'test')
      writeFileSync(
        lima,
        `#!/bin/sh
set -eu
cd "$LIMA_HOME"
printf '%s\n' "$*" >> calls
case "$1" in
  list)
    printf '{"name":"collab-test","status":"%s","cpus":%s,"memory":8589934592,"disk":%s}\n' \
      "$(cat state)" "$(cat cpus)" "$(cat disk)"
    ;;
  start) echo Running > state ;;
  stop) test ! -e stop-fails; echo Stopped > state ;;
  edit) echo 2 > cpus; echo 75161927680 > disk ;;
  *) exit 1 ;;
esac
`,
        { mode: 0o700 },
      )
      writeFileSync(join(root, 'state'), 'Stopped\n')
      writeFileSync(join(root, 'cpus'), '4\n')
      writeFileSync(join(root, 'disk'), '64424509440\n')
      writeFileSync(core, source.split('\n#if os(macOS)\n@MainActor', 1)[0])
      writeFileSync(
        test,
        `import Foundation

func require(_ condition: @autoclosure () -> Bool, _ message: String) {
    if !condition() { print(message); exit(1) }
}

func rejects(_ action: () throws -> Void) {
    do { try action() } catch { return }
    print("Expected the request to fail")
    exit(1)
}

@main
struct Smoke {
    static func main() throws {
        let root = URL(fileURLWithPath: CommandLine.arguments[1], isDirectory: true)
        let localWeb = URL(string: "http://127.0.0.1:3002")!
        let guest = Guest(name: "collab-test", lima: root.appendingPathComponent("limactl"),
                          limaHome: root.path, web: localWeb, preview: localWeb)
        let allocation = guest.inspect()
        require(allocation?.state == .stopped && allocation?.cpus == 4, "Expected the existing allocation")
        require(allocation?.memory == 8589934592 && allocation?.disk == 64424509440, "Expected byte counts from Lima")
        let changes = try ResourceChanges(cpus: "", memory: "", disk: "70")
        let shrink = try ResourceChanges(cpus: "", memory: "", disk: "59")
        rejects { try guest.changePower(.restart) }
        rejects { try guest.changeResources(shrink) }
        rejects { _ = try ResourceChanges(cpus: "2 --start", memory: "", disk: "") }
        try guest.changePower(.start)
        require(guest.inspect()?.state == .running, "Start must reach Running")
        rejects { try guest.changeResources(changes) }
        let stopFails = root.appendingPathComponent("stop-fails")
        try Data().write(to: stopFails)
        rejects { try guest.changePower(.restart) }
        try FileManager.default.removeItem(at: stopFails)
        try guest.changePower(.restart)
        require(guest.inspect()?.state == .running, "Restart must reach Running")
        try guest.changePower(.stop)
        require(guest.inspect()?.state == .stopped, "Stop must reach Stopped")
        // Reported allocation is authoritative even if it changes between opening a dialog and saving.
        try guest.changeResources(try ResourceChanges(cpus: "2", memory: "", disk: "70"))
        require(guest.inspect()?.state == .stopped && guest.inspect()?.disk == 75161927680, "Edit must keep Ubuntu off")
        rejects { try guest.changeResources(changesWithSmallerDisk()) }
        try Data("Broken\\n".utf8).write(to: root.appendingPathComponent("state"))
        rejects { try guest.changePower(.start) }
        rejects { try guest.changeResources(changes) }
        let missing = Guest(name: "collab-missing", lima: guest.lima, limaHome: root.path,
                            web: localWeb, preview: localWeb)
        require(missing.inspect() == nil, "Ignore a different guest")
        rejects { try missing.changePower(.start) }
    }

    static func changesWithSmallerDisk() throws -> ResourceChanges {
        try ResourceChanges(cpus: "", memory: "", disk: "69")
    }
}
`,
      )
      execFileSync('swiftc', [...languageFlags, '-parse-as-library', core, test, '-o', output])
      expect(execFileSync(output, [root], { encoding: 'utf8' })).toBe('')
      expect(
        readFileSync(join(root, 'calls'), 'utf8')
          .trim()
          .split('\n')
          .filter((call) => !call.startsWith('list ')),
      ).toEqual([
        'start collab-test --tty=false',
        'stop collab-test --tty=false',
        'stop collab-test --tty=false',
        'start collab-test --tty=false',
        'stop collab-test --tty=false',
        'edit collab-test --tty=false --cpus 2 --disk 70',
      ])
    } finally {
      rmSync(root, { recursive: true, force: true })
    }
  },
)
