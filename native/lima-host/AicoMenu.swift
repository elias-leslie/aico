#if os(macOS)
import AppKit
import Darwin
#else
import Foundation
#endif

private let bytesInGiB: UInt64 = 1 << 30

private func gibibytes(_ bytes: UInt64?) -> String {
    guard let bytes else { return "Unavailable" }
    let amount = Double(bytes) / Double(bytesInGiB)
    return "\(amount.formatted(.number.precision(.fractionLength(0...1)))) GiB"
}

enum State: String, Sendable {
    case running = "Running", stopped = "Stopped", unavailable = "Unavailable"
}

struct Instance: Decodable, Sendable {
    let name: String
    let status: String
    let cpus: Int?
    let memory: UInt64?
    let disk: UInt64?

    var state: State { State(rawValue: status) ?? .unavailable }
}

struct HostCapacity: Sendable {
    let cpus: Int
    let memory: UInt64
    let availableMemory: UInt64?
    let freeDisk: UInt64?

    static func read(guestDirectory: URL) -> HostCapacity {
        let info = ProcessInfo.processInfo
        let volume = try? guestDirectory.resolvingSymlinksInPath().resourceValues(forKeys: [.volumeAvailableCapacityKey])
        return HostCapacity(
            cpus: info.activeProcessorCount,
            memory: info.physicalMemory,
            availableMemory: availableRAM(),
            freeDisk: volume?.volumeAvailableCapacity.flatMap { UInt64(exactly: $0) }
        )
    }

    private static func availableRAM() -> UInt64? {
        #if os(macOS)
        var stats = vm_statistics64()
        let capacity = MemoryLayout<vm_statistics64>.stride / MemoryLayout<integer_t>.stride
        var count = mach_msg_type_number_t(capacity)
        let host = mach_host_self()
        defer { mach_port_deallocate(mach_task_self_, host) }
        let result = withUnsafeMutablePointer(to: &stats) { pointer in
            pointer.withMemoryRebound(to: integer_t.self, capacity: capacity) { values in
                host_statistics64(host, HOST_VM_INFO64, values, &count)
            }
        }
        guard result == KERN_SUCCESS else { return nil }
        // Free and inactive pages give an estimate without counting compressed memory as spare.
        return (UInt64(stats.free_count) + UInt64(stats.inactive_count)) * UInt64(getpagesize())
        #else
        return nil
        #endif
    }
}

struct GuestError: LocalizedError {
    let message: String
    init(_ message: String) { self.message = message }
    var errorDescription: String? { message }
}

struct ResourceChanges: Sendable {
    let cpus: Int?
    let memoryGiB: UInt64?
    let diskGiB: UInt64?

    init(cpus: String, memory: String, disk: String) throws {
        func wholeNumber<T: FixedWidthInteger>(_ text: String) throws -> T? {
            let value = text.trimmingCharacters(in: .whitespacesAndNewlines)
            guard !value.isEmpty else { return nil }
            guard value.utf8.allSatisfy({ (48...57).contains($0) }),
                  let number = T(value), number > 0 else {
                throw GuestError("Enter positive whole numbers, or leave a field blank to keep its current value.")
            }
            return number
        }
        self.cpus = try wholeNumber(cpus)
        self.memoryGiB = try wholeNumber(memory)
        self.diskGiB = try wholeNumber(disk)
    }

    func flags(for instance: Instance, on host: HostCapacity) throws -> [String] {
        guard instance.state == .stopped else {
            throw GuestError("Stop Ubuntu before changing its resources.")
        }
        var flags: [String] = []
        if let cpus, cpus != instance.cpus {
            guard cpus <= host.cpus else {
                throw GuestError("This Mac has \(host.cpus) logical CPU cores available.")
            }
            flags += ["--cpus", String(cpus)]
        }
        if let memoryGiB {
            guard memoryGiB <= host.memory / bytesInGiB else {
                throw GuestError("Set RAM to at most \(host.memory / bytesInGiB) GiB on this Mac.")
            }
            if memoryGiB * bytesInGiB != instance.memory { flags += ["--memory", String(memoryGiB)] }
        }
        if let diskGiB {
            guard let disk = instance.disk, disk > 0 else {
                throw GuestError("Lima did not report the current disk capacity. Check this guest in Lima first.")
            }
            // Lima's --disk flag uses float32 and reports the resulting capacity as signed bytes.
            guard diskGiB <= UInt64(Int64.max) / bytesInGiB,
                  UInt64(exactly: Float(diskGiB)) == diskGiB else {
                throw GuestError("Enter a disk capacity Lima can represent in GiB.")
            }
            let requested = diskGiB * bytesInGiB
            guard requested >= disk else {
                throw GuestError("The virtual disk can only be expanded. Its current capacity is \(gibibytes(disk)).")
            }
            if requested > disk { flags += ["--disk", String(diskGiB)] }
        }
        return flags
    }

    func matches(_ instance: Instance) -> Bool {
        if let cpus, instance.cpus != cpus { return false }
        if let memoryGiB, instance.memory != memoryGiB * bytesInGiB { return false }
        if let diskGiB, instance.disk != diskGiB * bytesInGiB { return false }
        return true
    }
}

enum PowerAction: String, Sendable {
    case start = "Start", stop = "Stop", restart = "Restart"

    var progress: String {
        switch self {
        case .start: return "Starting Ubuntu…"
        case .stop: return "Stopping Ubuntu…"
        case .restart: return "Restarting Ubuntu…"
        }
    }
}

struct Guest: Sendable {
    let name: String
    let lima: URL
    let limaHome: String
    let web: URL
    let preview: URL

    static func fromBundle(_ bundle: Bundle = .main) -> Guest? {
        func setting(_ key: String) -> String? {
            bundle.object(forInfoDictionaryKey: key) as? String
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
              let home = setting("AicoLimaHome"), home.hasPrefix("/"),
              let web = localURL("AicoWebURL"), let preview = localURL("AicoPreviewURL")
        else { return nil }
        return Guest(name: guest, lima: URL(fileURLWithPath: path), limaHome: home, web: web, preview: preview)
    }

    private func run(_ arguments: [String], captureOutput: Bool = false) -> Data? {
        let process = Process()
        process.executableURL = lima
        process.arguments = arguments
        process.environment = [
            "HOME": NSHomeDirectory(), "USER": NSUserName(), "LIMA_HOME": limaHome,
            "PATH": lima.deletingLastPathComponent().path + ":/usr/bin:/bin:/usr/sbin:/sbin"
        ]
        process.standardInput = FileHandle.nullDevice
        process.standardError = FileHandle.nullDevice
        // The VM host agent must never inherit a pipe to this app.
        let output = captureOutput ? Pipe() : nil
        if let output { process.standardOutput = output }
        else { process.standardOutput = FileHandle.nullDevice }
        do { try process.run() } catch { return nil }
        let data = output?.fileHandleForReading.readDataToEndOfFile() ?? Data()
        process.waitUntilExit()
        return process.terminationStatus == 0 ? data : nil
    }

    func inspect() -> Instance? {
        guard let data = run(["list", "--format", "json", name], captureOutput: true) else { return nil }
        let decoder = JSONDecoder()
        if let instance = try? decoder.decode(Instance.self, from: data) {
            return instance.name == name ? instance : nil
        }
        return (try? decoder.decode([Instance].self, from: data))?.first { $0.name == name }
    }

    func hostCapacity() -> HostCapacity {
        let dir = URL(fileURLWithPath: limaHome, isDirectory: true).appendingPathComponent(name, isDirectory: true)
        return HostCapacity.read(guestDirectory: dir)
    }

    func changePower(_ action: PowerAction) throws {
        let state = inspect()?.state ?? .unavailable
        switch action {
        case .start:
            if state == .running { return }
            guard state == .stopped else { throw GuestError("Check the existing guest in Lima before starting it.") }
        case .stop, .restart:
            if action == .stop, state == .stopped { return }
            guard state == .running else { throw GuestError("Ubuntu must be running to \(action.rawValue.lowercased()) it.") }
            guard run(["stop", name, "--tty=false"]) != nil, inspect()?.state == .stopped else {
                throw GuestError("Lima could not confirm a graceful shutdown. Check the guest in Lima.")
            }
            if action == .stop { return }
        }
        guard run(["start", name, "--tty=false"]) != nil, inspect()?.state == .running else {
            throw GuestError("Lima could not confirm that Ubuntu started. Check the guest in Lima.")
        }
    }

    func changeResources(_ changes: ResourceChanges) throws {
        guard let instance = inspect() else { throw GuestError("Check the existing guest in Lima first.") }
        let flags = try changes.flags(for: instance, on: hostCapacity())
        guard !flags.isEmpty else { return }
        guard run(["edit", name, "--tty=false"] + flags) != nil else {
            throw GuestError("Lima refused to edit the guest. Check `limactl edit --help`. Disk expansion requires Lima 1.1 or newer.")
        }
        guard let updated = inspect(), updated.state == .stopped, changes.matches(updated) else {
            throw GuestError("Lima did not report all the requested settings. Check the current allocation before trying again.")
        }
    }
}

#if os(macOS)
@MainActor
final class AicoMenu: NSObject, NSMenuDelegate {
    private let guest: Guest
    private let operations = DispatchQueue(label: "AicoMenu.Lima", qos: .userInitiated)
    private let item = NSStatusBar.system.statusItem(withLength: NSStatusItem.variableLength)
    private let menu = NSMenu()
    private let heading = NSMenuItem()
    private let power = NSMenuItem()
    private let restart = NSMenuItem()
    private let allocation = NSMenuItem()
    private let hostCpu = NSMenuItem()
    private let hostMemory = NSMenuItem()
    private let hostDisk = NSMenuItem()
    private let resources = NSMenuItem()
    private let web = NSMenuItem()
    private let preview = NSMenuItem()
    private let refresh = NSMenuItem()
    private let quitItem = NSMenuItem()
    private var instance: Instance?
    private var capacity: HostCapacity?
    private var state: State { instance?.state ?? .unavailable }
    private var checking = false
    private var changing = false

    init(guest: Guest) {
        self.guest = guest
        super.init()
        menu.autoenablesItems = false
        menu.delegate = self
        note(heading)
        note(NSMenuItem(title: guest.name, action: nil, keyEquivalent: ""))
        menu.addItem(.separator())
        add(power, "Start Ubuntu", "play", #selector(toggle))
        add(restart, "Restart Ubuntu…", "arrow.clockwise", #selector(reboot))
        menu.addItem(.separator())
        for row in [allocation, hostCpu, hostMemory, hostDisk] { note(row) }
        add(resources, "Change Resources…", "slider.horizontal.3", #selector(configure))
        menu.addItem(.separator())
        add(web, "Open Local Aico", "macwindow", #selector(openWeb))
        add(preview, "Open Preview", "safari", #selector(openPreview))
        menu.addItem(.separator())
        add(refresh, "Refresh", "arrow.clockwise", #selector(check), "r")
        add(quitItem, "Quit Aico Menu", "power", #selector(quit), "q")
        item.menu = menu
        item.button?.title = " Aico"
        check()
    }

    private func note(_ row: NSMenuItem) {
        row.isEnabled = false
        menu.addItem(row)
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
        let ready = !changing && !checking
        heading.title = title
        item.button?.image = NSImage(systemSymbolName: symbol, accessibilityDescription: title)
        item.button?.imagePosition = .imageLeading
        item.button?.toolTip = "\(title) · \(guest.name)"
        power.title = running ? "Stop Ubuntu…" : "Start Ubuntu"
        power.image = NSImage(systemSymbolName: running ? "stop" : "play", accessibilityDescription: nil)
        power.isEnabled = ready && state != .unavailable
        restart.isEnabled = ready && running
        resources.title = running ? "Stop Ubuntu to change resources" : "Change Resources…"
        resources.isEnabled = ready && state == .stopped
        web.isEnabled = ready && running
        preview.isEnabled = web.isEnabled
        refresh.isEnabled = ready
        quitItem.isEnabled = !changing
    }

    private func update(_ instance: Instance?, _ capacity: HostCapacity) {
        self.instance = instance
        self.capacity = capacity
        let cpus = instance?.cpus.map { "\($0) vCPU" } ?? "CPU unavailable"
        allocation.title = "Ubuntu allocation: \(cpus) · \(gibibytes(instance?.memory)) RAM · \(gibibytes(instance?.disk)) disk"
        hostCpu.title = "Mac CPU: \(capacity.cpus) logical cores"
        if let available = capacity.availableMemory {
            hostMemory.title = "Mac RAM: ~\(gibibytes(available)) available of \(gibibytes(capacity.memory))"
        } else {
            hostMemory.title = "Mac RAM: \(gibibytes(capacity.memory)) total"
        }
        hostDisk.title = "Mac disk space on Ubuntu’s volume: \(capacity.freeDisk.map { gibibytes($0) + " free" } ?? "Unavailable")"
        switch state {
        case .running: show("Ubuntu is running", symbol: "play.circle.fill")
        case .stopped: show("Ubuntu is stopped", symbol: "stop.circle")
        case .unavailable: show("Can’t check Ubuntu in Lima", symbol: "exclamationmark.triangle")
        }
    }

    func menuWillOpen(_ menu: NSMenu) {
        DispatchQueue.main.async { [weak self] in self?.check() }
    }

    @objc private func check() {
        guard !checking, !changing else { return }
        checking = true
        show("Checking Ubuntu…", symbol: "hourglass")
        operations.async { [guest] in
            let instance = guest.inspect()
            let capacity = guest.hostCapacity()
            DispatchQueue.main.async { [weak self] in
                guard let self else { return }
                self.checking = false
                if !self.changing { self.update(instance, capacity) }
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

    @objc private func toggle() { changePower(state == .running ? .stop : .start) }
    @objc private func reboot() { changePower(.restart) }

    private func changePower(_ action: PowerAction) {
        guard !checking, !changing, state != .unavailable else { return }
        if action != .start {
            let prompt = alert("\(action.rawValue) Ubuntu?", "Save your work first. Running commands and agent sessions in \(guest.name) will be interrupted.")
            prompt.addButton(withTitle: "Cancel")
            prompt.addButton(withTitle: "\(action.rawValue) Ubuntu")
            guard prompt.runModal() == .alertSecondButtonReturn else { return }
        }
        perform(action.progress, failure: "Couldn’t \(action.rawValue.lowercased()) Ubuntu") { try $0.changePower(action) }
    }

    @objc private func configure() {
        guard !checking, !changing, let instance, instance.state == .stopped, let capacity else { return }
        let prompt = alert("Change Ubuntu resources", "Enter whole numbers for the settings you want to change. Disk capacity can only grow. Changes take effect on the next start.")
        let labels = ["Virtual CPUs", "RAM (GiB)", "Disk capacity (GiB)"]
        let current = [instance.cpus.map(String.init) ?? "Unavailable", gibibytes(instance.memory), gibibytes(instance.disk)]
        let inputs = current.map { value in
            let input = NSTextField(string: "")
            input.placeholderString = value
            return input
        }
        var rows: [[NSView]] = []
        for (label, input) in zip(labels, inputs) {
            input.widthAnchor.constraint(equalToConstant: 100).isActive = true
            input.setAccessibilityLabel(label)
            rows.append([NSTextField(labelWithString: label), input])
        }
        let grid = NSGridView(views: rows)
        grid.columnSpacing = 12
        grid.frame.size = grid.fittingSize
        prompt.accessoryView = grid
        prompt.addButton(withTitle: "Save Changes")
        prompt.addButton(withTitle: "Cancel")
        prompt.window.initialFirstResponder = inputs[0]
        while prompt.runModal() == .alertFirstButtonReturn {
            do {
                let changes = try ResourceChanges(cpus: inputs[0].stringValue, memory: inputs[1].stringValue, disk: inputs[2].stringValue)
                guard try !changes.flags(for: instance, on: capacity).isEmpty else { return }
                perform("Saving resources…", failure: "Couldn’t save Ubuntu resources") { try $0.changeResources(changes) }
                return
            } catch {
                alert("Check resource settings", error.localizedDescription).runModal()
            }
        }
    }

    private func perform(_ progress: String, failure: String, operation: @escaping @Sendable (Guest) throws -> Void) {
        changing = true
        show(progress, symbol: "hourglass")
        operations.async { [guest] in
            let errorMessage: String?
            do {
                try operation(guest)
                errorMessage = nil
            } catch {
                errorMessage = error.localizedDescription
            }
            let instance = guest.inspect()
            let capacity = guest.hostCapacity()
            DispatchQueue.main.async { [weak self] in
                guard let self else { return }
                self.changing = false
                self.update(instance, capacity)
                if let errorMessage { self.alert(failure, errorMessage).runModal() }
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
        guard let guest = Guest.fromBundle() else {
            FileHandle.standardError.write(Data("Aico Menu needs a valid guest and local URLs.\n".utf8))
            exit(1)
        }
        if CommandLine.arguments.dropFirst().first == "--status" {
            let state = guest.inspect()?.state ?? .unavailable
            print(state.rawValue)
            exit(state == .unavailable ? 1 : 0)
        }
        let application = NSApplication.shared
        application.setActivationPolicy(.accessory)
        let controller = AicoMenu(guest: guest)
        withExtendedLifetime(controller) { application.run() }
    }
}
#endif
