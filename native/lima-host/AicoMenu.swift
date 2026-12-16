import AppKit

enum State: String {
    case running = "Running", stopped = "Stopped", unavailable = "Unavailable"
}

struct Guest {
    let name: String
    let lima: URL
    let web: URL
    let preview: URL

    init?() {
        func setting(_ key: String) -> String? {
            Bundle.main.object(forInfoDictionaryKey: key) as? String
        }
        func localURL(_ key: String) -> URL? {
            guard let value = setting(key), let url = URL(string: value),
                  let port = url.port, (1...65535).contains(port),
                  value == "http://127.0.0.1:\(port)" || value == "http://127.0.0.1:\(port)/"
            else { return nil }
            return url
        }
        guard let guest = setting("AicoGuestName"),
              guest.range(of: #"^collab-[a-z0-9][a-z0-9-]{0,27}\z"#, options: .regularExpression) != nil,
              let path = setting("AicoLimaPath"), path.hasPrefix("/"), path.hasSuffix("/limactl"),
              let web = localURL("AicoWebURL"), let preview = localURL("AicoPreviewURL")
        else { return nil }
        self.name = guest
        self.lima = URL(fileURLWithPath: path)
        self.web = web
        self.preview = preview
    }

    // Read only status output. A running guest must never inherit a pipe to this app.
    private func run(_ command: String) -> Data? {
        let process = Process()
        process.executableURL = lima
        process.arguments = command == "list" ? ["list", "--format", "json", name] : [command, name]
        process.environment = [
            "HOME": NSHomeDirectory(), "USER": NSUserName(),
            "PATH": lima.deletingLastPathComponent().path + ":/usr/bin:/bin:/usr/sbin:/sbin"
        ]
        process.standardInput = FileHandle.nullDevice
        process.standardError = FileHandle.nullDevice
        let output = command == "list" ? Pipe() : nil
        if let output { process.standardOutput = output }
        else { process.standardOutput = FileHandle.nullDevice }
        do { try process.run() } catch { return nil }
        let data = output?.fileHandleForReading.readDataToEndOfFile() ?? Data()
        process.waitUntilExit()
        return process.terminationStatus == 0 ? data : nil
    }

    func status() -> State {
        struct Instance: Decodable {
            let name: String
            let status: String
        }
        guard let data = run("list") else { return .unavailable }
        let decoder = JSONDecoder()
        let row = (try? decoder.decode(Instance.self, from: data))
            ?? (try? decoder.decode([Instance].self, from: data))?.first
        guard let row, row.name == name else { return .unavailable }
        return State(rawValue: row.status) ?? .unavailable
    }

    func change(to target: State) -> State {
        // Recheck immediately before acting. Never create a missing guest.
        let current = status()
        guard current != .unavailable, current != target else { return current }
        _ = run(target == .running ? "start" : "stop")
        return status()
    }
}

@MainActor
final class AicoMenu: NSObject, NSMenuDelegate {
    private let guest: Guest
    private let operations = DispatchQueue(label: "AicoMenu.Lima", qos: .userInitiated)
    private let item = NSStatusBar.system.statusItem(withLength: NSStatusItem.variableLength)
    private let menu = NSMenu()
    private let heading = NSMenuItem()
    private let power = NSMenuItem()
    private let web = NSMenuItem()
    private let preview = NSMenuItem()
    private let refresh = NSMenuItem()
    private var state = State.unavailable
    private var checking = false
    private var changing = false

    init(guest: Guest) {
        self.guest = guest
        super.init()
        menu.autoenablesItems = false
        menu.delegate = self
        heading.isEnabled = false
        menu.addItem(heading)
        let name = NSMenuItem(title: guest.name, action: nil, keyEquivalent: "")
        name.isEnabled = false
        menu.addItem(name)
        menu.addItem(.separator())
        add(power, "Start Ubuntu", "play", #selector(toggle))
        menu.addItem(.separator())
        add(web, "Open Local Aico", "macwindow", #selector(openWeb))
        add(preview, "Open Preview", "safari", #selector(openPreview))
        menu.addItem(.separator())
        add(refresh, "Refresh", "arrow.clockwise", #selector(check), "r")
        add(NSMenuItem(), "Quit Aico Menu", "power", #selector(quit), "q")
        item.menu = menu
        item.button?.title = " Aico"
        show("Checking Ubuntu…", symbol: "hourglass")
        check()
    }

    private func add(_ row: NSMenuItem, _ title: String, _ icon: String, _ action: Selector,
                     _ shortcut: String = "") {
        row.title = title
        row.image = NSImage(systemSymbolName: icon, accessibilityDescription: nil)
        row.target = self
        row.action = action
        row.keyEquivalent = shortcut
        menu.addItem(row)
    }

    private func show(_ title: String, symbol: String) {
        let running = state == .running
        heading.title = title
        item.button?.image = NSImage(systemSymbolName: symbol, accessibilityDescription: title)
        item.button?.imagePosition = .imageLeading
        item.button?.toolTip = "\(title) · \(guest.name)"
        power.title = running ? "Stop Ubuntu…" : "Start Ubuntu"
        power.image = NSImage(systemSymbolName: running ? "stop" : "play", accessibilityDescription: nil)
        power.isEnabled = !changing && state != .unavailable
        web.isEnabled = !changing && running
        preview.isEnabled = web.isEnabled
        refresh.isEnabled = !changing
    }

    private func update(_ state: State) {
        self.state = state
        switch state {
        case .running: show("Ubuntu is running", symbol: "play.circle.fill")
        case .stopped: show("Ubuntu is stopped", symbol: "stop.circle")
        case .unavailable: show("Can’t check Ubuntu in Lima", symbol: "exclamationmark.triangle")
        }
    }

    func menuWillOpen(_ menu: NSMenu) { check() }

    @objc private func check() {
        guard !checking, !changing else { return }
        checking = true
        operations.async { [guest] in
            let current = guest.status()
            DispatchQueue.main.async { [weak self] in
                self?.checking = false
                if self?.changing == false { self?.update(current) }
            }
        }
    }

    private func alert(_ title: String, _ details: String) -> NSAlert {
        NSApp.activate(ignoringOtherApps: true)
        let alert = NSAlert()
        alert.messageText = title
        alert.informativeText = details
        return alert
    }

    @objc private func toggle() {
        guard !changing, state != .unavailable else { return }
        changing = true
        let stop = state == .running
        if stop {
            let prompt = alert("Stop Ubuntu?", "Save your work first. Running commands and agent sessions in \(guest.name) will be interrupted.")
            prompt.addButton(withTitle: "Cancel")
            prompt.addButton(withTitle: "Stop Ubuntu")
            guard prompt.runModal() == .alertSecondButtonReturn else {
                changing = false
                check()
                return
            }
        }
        let target: State = stop ? .stopped : .running
        show(stop ? "Stopping Ubuntu…" : "Starting Ubuntu…", symbol: "hourglass")
        operations.async { [guest] in
            let current = guest.change(to: target)
            DispatchQueue.main.async { [weak self] in
                guard let self else { return }
                self.changing = false
                self.update(current)
                if current != target {
                    self.alert(stop ? "Couldn’t confirm Ubuntu stopped" : "Couldn’t confirm Ubuntu started",
                               "Check \(guest.name) in Lima, then choose Refresh.").runModal()
                }
            }
        }
    }

    @objc private func openWeb() { NSWorkspace.shared.open(guest.web) }
    @objc private func openPreview() { NSWorkspace.shared.open(guest.preview) }
    @objc private func quit() { NSApp.terminate(nil) }
}

@main
struct AicoMenuApp {
    @MainActor
    static func main() {
        guard let configuration = Guest() else {
            FileHandle.standardError.write(Data("Aico Menu needs a valid guest and local URLs.\n".utf8))
            exit(1)
        }
        if CommandLine.arguments.dropFirst().first == "--status" {
            let state = configuration.status()
            print(state.rawValue)
            exit(state == .unavailable ? 1 : 0)
        }
        let application = NSApplication.shared
        application.setActivationPolicy(.accessory)
        let controller = AicoMenu(guest: configuration)
        withExtendedLifetime(controller) { application.run() }
    }
}
