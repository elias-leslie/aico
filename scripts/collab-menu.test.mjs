import { execFileSync, spawnSync } from 'node:child_process'
import { readFileSync } from 'node:fs'
import { it } from 'vitest'

const hasSwift = spawnSync('swiftc', ['--version']).error?.code !== 'ENOENT'
const read = (name) => readFileSync(new URL(`../native/lima-host/${name}`, import.meta.url), 'utf8')

it.runIf(hasSwift)('type-checks Mac menu startup in the installer’s Swift entry mode', () => {
  const compile = read('install-menu.sh').match(/\bswiftc .*/)[0]
  const flags = compile.match(/-parse-as-library\b/g) ?? []
  let source = read('AicoMenu.swift')
  if (process.platform !== 'darwin') {
    // Stub the AppKit UI while keeping the real @MainActor boundary, Guest and entry point.
    source = source.replace('import AppKit', 'import Foundation').replace(
      /^final class AicoMenu\b.*?^}/ms,
      `final class AicoMenu { init(guest: Guest) {} }
       class NSApplication {
           static let shared = NSApplication()
           enum Policy { case accessory }
           func setActivationPolicy(_ policy: Policy) {}
           func run() {}
       }`,
    )
  }
  execFileSync('swiftc', [...flags, '-typecheck', '-'], { input: source })
})
