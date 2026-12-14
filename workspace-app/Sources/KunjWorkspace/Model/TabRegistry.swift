import AppKit
import KunjWorkspaceCore

/// A tab of the left column: a terminal (`TerminalTab`) or an editor (`EditorTab`).
@MainActor
protocol WorkspaceTab: AnyObject {
    var id: String { get }
    var envId: String { get }
    var kind: TabKind { get }
    var title: String { get }
    /// The tab's process runs (always true for an editor).
    var running: Bool { get }
}

extension TerminalTab: WorkspaceTab {}

/// Every open tab, terminals and editors, per environment id, and which one is active in each.
/// Terminal views are created here and placed by the TerminalColumn; closing a terminal ends its
/// process. Editor tabs share one Monaco page (`editorView`, created with the first one); closing a
/// dirty one asks first.
@MainActor
final class TabRegistry {
    private var tabsByEnv: [String: [any WorkspaceTab]] = [:]
    private var activeByEnv: [String: String] = [:]
    private var counters: [String: Int] = [:]
    var theme: Theme {
        didSet {
            for t in allTerminals { t.apply(theme) }
            if let editorPage { Task { await editorPage.call("setTheme", ["tokens": MonacoWebView.tokens(theme)]) } }
        }
    }
    /// Called after tabs were opened, closed, activated or changed state; the argument is the
    /// environment id whose tabs changed.
    var onChange: ((String) -> Void)?
    /// Go to declaration from an editor tab: the environment, the word, the tab's path and the line.
    var onDefinition: ((Environment, String, String?, Int?) -> Void)?
    /// Language servers for editor tabs (nil until kunj is discovered).
    weak var lsp: LspCoordinator?
    /// A key press went to a tab of this environment (its `lastActivity`).
    var onInput: ((String) -> Void)?
    /// Reads and writes editor tabs' files (set once kunj is discovered; no editor tabs before).
    var fileAccess: FileAccess?
    /// An editor tab saved its file (the Changes column reloads).
    var onSaved: ((EditorTab) -> Void)?
    /// Lists an environment's files, to find the file a terminal link names (set with `fileAccess`).
    var fileLister: FileLister?
    /// Opens a file of an environment in an editor tab, at the link's line when it names one
    /// (a ⌘-click on a path in a terminal).
    var onOpenFile: ((Environment, String, (line: Int, column: Int)?) -> Void)?
    /// A ⌘-clicked link names several files (`token.ts:33` with two `token.ts`): the choice.
    var onChooseFile: ((Environment, [String], (line: Int, column: Int)?) -> Void)?
    /// A ⌘-clicked link names no file of the environment: the message to show.
    var onLinkMessage: ((String) -> Void)?
    private var editorPage: MonacoWebView?
    /// The editor tab the editor page shows on screen (set by the TerminalColumn), so key presses
    /// in the page count as activity of its environment.
    weak var shownEditor: EditorTab? {
        didSet {
            guard shownEditor !== oldValue else { return }
            lsp?.editorShown(shownEditor)
            // another tab (or a terminal) took its place: the one that left the screen
            if let oldValue { saveOnFocusLoss(oldValue) }
            if let shownEditor { Task { await shownEditor.reloadIfChanged() } }
        }
    }
    private var keyMonitor: Any?
    /// UserDefaults: save an editor tab's unsaved edits when it loses focus (Settings › App; off by default).
    static let autoSaveKey = "editorAutoSave"
    private var diskTimer: Timer?
    private var appObservers: [NSObjectProtocol] = []

    init(theme: Theme) {
        self.theme = theme
        // Key presses, not `send(source:data:)`: SwiftTerm also sends the terminal's own replies
        // (device attributes, cursor reports) through it, which are not the user's activity.
        keyMonitor = NSEvent.addLocalMonitorForEvents(matching: .keyDown) { [weak self] event in
            let responder = event.window?.firstResponder
            MainActor.assumeIsolated {
                guard let self else { return }
                if let tab = responder as? TerminalTab {
                    self.onInput?(tab.envId)
                } else if let view = responder as? NSView, let page = self.editorPage, view.isDescendant(of: page),
                          let editor = self.shownEditor {
                    // Typing in the editor page: the editor tab it shows
                    self.onInput?(editor.envId)
                }
            }
            return event
        }
        // A file changed underneath a tab without unsaved edits (an agent, a checkout): the tab on
        // screen follows within 2 s (a stat; the file is read only when its time moved), any tab
        // when it is shown, and the one on screen when the app comes back to the front.
        diskTimer = Timer.scheduledTimer(withTimeInterval: 2, repeats: true) { [weak self] _ in
            MainActor.assumeIsolated {
                guard let editor = self?.shownEditor else { return }
                Task { await editor.reloadIfChanged(ifTouched: true) }
            }
        }
        diskTimer?.tolerance = 0.5
        let center = NotificationCenter.default
        appObservers = [
            center.addObserver(forName: NSApplication.didBecomeActiveNotification, object: nil, queue: .main) { [weak self] _ in
                MainActor.assumeIsolated {
                    guard let editor = self?.shownEditor else { return }
                    Task { await editor.reloadIfChanged() }
                }
            },
            center.addObserver(forName: NSApplication.didResignActiveNotification, object: nil, queue: .main) { [weak self] _ in
                MainActor.assumeIsolated {
                    guard let self, let editor = self.shownEditor else { return }
                    self.saveOnFocusLoss(editor)
                }
            },
        ]
    }

    /// With "save when the editor loses focus" on, saves the tab's unsaved edits without asking
    /// anything: a file that changed on disk meanwhile is left alone (the tab stays unsaved).
    private func saveOnFocusLoss(_ tab: EditorTab) {
        // not while an alert is up: the close and quit prompts ask about this very text, and
        // opening one takes the focus from the editor
        guard UserDefaults.standard.bool(forKey: Self.autoSaveKey), tab.dirty, NSApp.modalWindow == nil else { return }
        Task { await self.save(tab, interactive: false) }
    }

    var allTabs: [any WorkspaceTab] { tabsByEnv.values.flatMap { $0 } }
    var allTerminals: [TerminalTab] { allTabs.compactMap { $0 as? TerminalTab } }
    var allEditors: [EditorTab] { allTabs.compactMap { $0 as? EditorTab } }

    func tabs(for envId: String) -> [any WorkspaceTab] { tabsByEnv[envId] ?? [] }

    func active(for envId: String) -> (any WorkspaceTab)? {
        let tabs = tabs(for: envId)
        return tabs.first { $0.id == activeByEnv[envId] } ?? tabs.first
    }

    /// Opens a tab running `spec` in `env` and makes it active.
    @discardableResult
    func open(spec: TerminalSpec, env: Environment, kind: TabKind, onFinish: ((Int32) -> Void)? = nil) -> TerminalTab {
        let tab = makeTab(env: env, kind: kind, title: spec.title, spec: spec)
        if let onFinish { finishers[tab.id] = onFinish }
        tab.start()
        // after start, so the tab bar sees the process running (its dot)
        onChange?(env.id)
        return tab
    }

    /// A suspended session's tab: the spec is kept (its session and agent are saved in the layout)
    /// but nothing runs; Resume Session replaces it.
    @discardableResult
    func openSuspended(spec: TerminalSpec, env: Environment, kind: TabKind) -> TerminalTab {
        let tab = makeTab(env: env, kind: kind, title: spec.title, spec: spec)
        tab.suspended = true
        tab.show(text: Self.suspendedNote(kind))
        onChange?(env.id)
        return tab
    }

    /// Puts a new tab for `spec` in `old`'s place (same position, active if it was) and drops `old`
    /// without ending its tmux session (the caller does, or it has ended). `start` false makes it a
    /// suspended tab.
    @discardableResult
    func replace(_ old: TerminalTab, env: Environment, spec: TerminalSpec, start: Bool) -> TerminalTab {
        let tab = TerminalTab(id: nextId(env: env, kind: old.kind), envId: env.id, kind: old.kind, title: spec.title,
                              spec: spec, theme: theme)
        tab.onExit = { [weak self] t in self?.exited(t) }
        tab.onTitle = { [weak self] t in self?.onChange?(t.envId) }
        wireLinks(tab, env: env)
        let wasActive = activeByEnv[old.envId] == old.id
        var tabs = tabsByEnv[old.envId] ?? []
        tabs.insert(tab, at: tabs.firstIndex(where: { $0 === old }) ?? tabs.count)
        tabsByEnv[old.envId] = tabs
        remove(old, endSession: false)
        if wasActive || activeByEnv[env.id] == nil { activeByEnv[env.id] = tab.id }
        if start {
            tab.start()
        } else {
            tab.suspended = true
            tab.show(text: Self.suspendedNote(old.kind))
        }
        onChange?(env.id)
        return tab
    }

    /// The environment's suspended tabs, in order.
    func suspendedTabs(for envId: String) -> [TerminalTab] {
        tabs(for: envId).compactMap { $0 as? TerminalTab }.filter(\.suspended)
    }

    static func suspendedNote(_ kind: TabKind) -> String {
        let what = kind == .agent ? "This agent" : "This shell"
        return "\n\u{1b}[90m  \(what) is suspended.\n  Resume Session (right-click the session in the sidebar, or ⌘⇧U) "
            + (kind == .agent ? "continues its conversation." : "starts it again.") + "\u{1b}[0m\n"
    }

    /// A tab without a process showing `text` (`--demo`).
    @discardableResult
    func openDemo(env: Environment, kind: TabKind, title: String, text: String) -> TerminalTab {
        let tab = makeTab(env: env, kind: kind, title: title, spec: nil)
        tab.show(text: text)
        onChange?(env.id)
        return tab
    }

    private func makeTab(env: Environment, kind: TabKind, title: String, spec: TerminalSpec?) -> TerminalTab {
        let tab = TerminalTab(id: nextId(env: env, kind: kind), envId: env.id, kind: kind, title: title, spec: spec,
                              theme: theme)
        tab.onExit = { [weak self] t in self?.exited(t) }
        tab.onTitle = { [weak self] t in self?.onChange?(t.envId) }
        wireLinks(tab, env: env)
        add(tab)
        return tab
    }

    private func wireLinks(_ tab: TerminalTab, env: Environment) {
        tab.onOpenLink = { [weak self] t, link in self?.openLink(link, from: t, env: env) ?? false }
    }

    /// A worktree checked out another branch (`worktreeMoves`): its tabs, which keep running, now
    /// belong to the environment of the new branch (which has none of its own).
    func move(from oldId: String, to env: Environment) {
        guard let tabs = tabsByEnv.removeValue(forKey: oldId) else { return }
        for tab in tabs {
            if let terminal = tab as? TerminalTab {
                terminal.envId = env.id
                wireLinks(terminal, env: env)
            } else if let editor = tab as? EditorTab {
                editor.env = env
            }
        }
        tabsByEnv[env.id, default: []].append(contentsOf: tabs)
        if let active = activeByEnv.removeValue(forKey: oldId) { activeByEnv[env.id] = active }
        onChange?(oldId)
        onChange?(env.id)
    }

    private func nextId(env: Environment, kind: TabKind) -> String {
        let key = "\(env.id)#\(kind.rawValue)"
        let n = (counters[key] ?? 0) + 1
        counters[key] = n
        return "\(key)#\(n)"
    }

    private func add(_ tab: any WorkspaceTab) {
        tabsByEnv[tab.envId, default: []].append(tab)
        activeByEnv[tab.envId] = tab.id
    }

    // MARK: editors

    /// The editor tabs' Monaco page, created with the first editor tab.
    var editorView: MonacoWebView {
        if let editorPage { return editorPage }
        let page = MonacoWebView(mode: "editor")
        page.onMessage = { [weak self] m in self?.editorMessage(m) }
        editorPage = page
        Task { await page.call("setTheme", ["tokens": MonacoWebView.tokens(theme)]) }
        return page
    }
    var hasEditorView: Bool { editorPage != nil }

    /// Opens `path` of `env` in an editor tab and makes it active (an open tab of that file is
    /// activated instead), showing `at` (a search match) when given. The file loads in the
    /// background; when it cannot be read (or is binary or too large) the tab closes and `failed`
    /// gets the reason. nil before kunj is discovered.
    @discardableResult
    func openEditor(env: Environment, path: String, at spot: (line: Int, column: Int, length: Int)? = nil,
                    failed: @escaping (String) -> Void = { _ in }) -> EditorTab? {
        if let open = tabs(for: env.id).lazy.compactMap({ $0 as? EditorTab }).first(where: { $0.path == path }) {
            activate(open)
            if let spot { open.reveal(line: spot.line, column: spot.column, length: spot.length) }
            return open
        }
        guard let access = fileAccess else { return nil }
        let tab = EditorTab(id: nextId(env: env, kind: .editor), env: env, path: path, access: access, page: editorView)
        if let spot { tab.reveal(line: spot.line, column: spot.column, length: spot.length) }
        add(tab)
        onChange?(env.id)
        Task { @MainActor in
            do {
                try await tab.load()
                self.lsp?.editorLoaded(tab)
                self.onChange?(env.id) // the column shows it now that the page has it
            } catch {
                log("editor: cannot open \(path) in \(env.id): \(error)")
                self.remove(tab)
                failed("Cannot open \(path): \(EditorTab.message(error))")
            }
        }
        return tab
    }

    /// A ⌘-clicked file in a terminal opens in an editor tab, at its line (`token.ts:33`,
    /// `bob.ts:44-60`). In a worktree the first candidate that exists; else, and for a relative
    /// link in a container (its files are not on this Mac), the link is looked for among the
    /// environment's files, so a bare `token.ts:33` finds `src/lib/token.ts`: one match opens,
    /// several ask, none says so. Anything that names no file goes to the default opener.
    private func openLink(_ link: String, from tab: TerminalTab, env: Environment) -> Bool {
        guard let onOpenFile else { return false }
        // a worktree's root and the shell's directory with symlinks resolved (`/tmp` → `/private/tmp`)
        func real(_ path: String?) -> String? {
            env.kind == .container ? path : path.map { URL(fileURLWithPath: $0).resolvingSymlinksInPath().path }
        }
        let dir = tab.reportedDirectory.map { $0.hasPrefix("file://") ? URL(string: $0)?.path : $0 } ?? nil
        guard let root = real(env.kind == .container ? "/workspace" : env.path) else { return false }
        let cwd = real(dir)
        let paths = terminalLinkPaths(link, root: root, cwd: cwd)
        let spot = terminalLinkSpot(link)
        if env.kind != .container, let path = paths.first(where: { FileManager.default.fileExists(atPath: root + "/" + $0) }) {
            onOpenFile(env, path, spot)
            return true
        }
        guard let name = terminalLinkName(link), let fileLister else {
            guard env.kind == .container, let path = paths.first else { return false }
            onOpenFile(env, path, spot)
            return true
        }
        Task { @MainActor [weak self] in
            guard let self else { return }
            guard let listing = try? await fileLister.list(env: env) else {
                // no listing (a stopped container): the path as written, as before
                if env.kind == .container, let path = paths.first { self.onOpenFile?(env, path, spot) }
                else { self.onLinkMessage?("Cannot list the files of \(env.branch) to find \(name)") }
                return
            }
            let found = terminalLinkMatches(link, in: listing.paths, root: root, cwd: cwd)
            switch found.count {
            case 0: self.onLinkMessage?("No file \(name) in \(env.branch)")
            case 1: self.onOpenFile?(env, found[0], spot)
            default: self.onChooseFile?(env, found, spot)
            }
        }
        return true
    }

    /// Saves an editor tab (File > Save, ⌘S in the page); `onSaved` follows a save.
    @discardableResult
    func save(_ tab: EditorTab, interactive: Bool = true) async -> Bool {
        let saved = await tab.save(interactive: interactive)
        if saved { onSaved?(tab) }
        return saved
    }

    /// Messages from the editor page: `dirty` and `save` carry only a tab id.
    private func editorMessage(_ m: [String: Any]) {
        switch m["type"] as? String {
        case "dirty":
            guard let tab = editor(id: m["id"]), let dirty = m["dirty"] as? Bool, tab.dirty != dirty else { return }
            tab.dirty = dirty
            onChange?(tab.envId)
        case "save":
            guard let tab = editor(id: m["id"]) else { return }
            Task { await self.save(tab) }
        case "blur":
            // the editor lost the keyboard: a click in a terminal, a column, another window
            guard let tab = editor(id: m["id"]) else { return }
            saveOnFocusLoss(tab)
        case "definition":
            // ⌘-click or F12 on a name: the word and its position come from the page. The language
            // server answers when there is one; else, or when it finds nothing, the search does.
            guard let tab = editor(id: m["id"]), let word = m["word"] as? String else { return }
            let line = m["line"] as? Int
            guard let lsp, let line, let column = m["column"] as? Int else {
                onDefinition?(tab.env, word, tab.path, line)
                return
            }
            Task { @MainActor in
                if !(await lsp.definition(tab, word: word, line: line, column: column)) {
                    self.onDefinition?(tab.env, word, tab.path, line)
                }
            }
        case "references":
            guard let tab = editor(id: m["id"]), let word = m["word"] as? String,
                  let line = m["line"] as? Int, let column = m["column"] as? Int else { return }
            guard let lsp else { return }
            Task { @MainActor in
                if !(await lsp.references(tab, word: word, line: line, column: column)) {
                    lsp.onMessage?("No references to \(word) found (needs a language server for this file; see kunj lsp list)")
                }
            }
        case "hover":
            guard let tab = editor(id: m["id"]), let req = m["req"] as? Int,
                  let line = m["line"] as? Int, let column = m["column"] as? Int else { return }
            lsp?.hover(tab, req: req, line: line, column: column)
        case "lspChange":
            guard let tab = editor(id: m["id"]), let text = m["text"] as? String else { return }
            lsp?.textChanged(tab, text: text)
        case "ready":
            // A page reloaded after its process ended has lost every model: read the files again
            // (unsaved text is gone with the process).
            for tab in allEditors where tab.loaded {
                Task { @MainActor in
                    if (try? await tab.load()) == nil {
                        self.remove(tab)
                    } else {
                        // the server's copy is reopened from the reloaded text
                        self.lsp?.editorClosed(tab)
                        self.lsp?.editorLoaded(tab)
                    }
                    self.onChange?(tab.envId)
                }
            }
        default:
            break
        }
    }

    private func editor(id: Any?) -> EditorTab? {
        guard let id = id as? String else { return nil }
        return allEditors.first { $0.id == id }
    }

    // MARK: activation and closing

    func activate(_ tab: any WorkspaceTab) {
        guard activeByEnv[tab.envId] != tab.id else { return }
        activeByEnv[tab.envId] = tab.id
        onChange?(tab.envId)
    }

    /// The next (`by` 1) or previous (-1) tab of the environment, wrapping.
    /// The order the tab bar shows: shell and agent tabs first, then editor tabs, each in opening order.
    func barOrder(for envId: String) -> [any WorkspaceTab] {
        let tabs = tabs(for: envId)
        return tabs.filter { !($0 is EditorTab) } + tabs.filter { $0 is EditorTab }
    }

    /// Next/previous tab, in the bar's order.
    func cycle(envId: String, by step: Int) {
        let tabs = barOrder(for: envId)
        guard tabs.count > 1, let current = active(for: envId),
              let i = tabs.firstIndex(where: { $0 === current }) else { return }
        activate(tabs[(i + step + tabs.count) % tabs.count])
    }

    /// Closes a tab: a terminal's process ends; a dirty editor asks first (Save closes it once
    /// saved, Don't Save closes it, Cancel keeps it). The tab to its left (else right) becomes active.
    func close(_ tab: any WorkspaceTab) {
        guard let editor = tab as? EditorTab, editor.dirty else { remove(tab); return }
        let alert = NSAlert()
        alert.messageText = "Save changes to \(editor.title)?"
        alert.informativeText = "\(editor.path): your changes are lost if you don't save them."
        alert.addButton(withTitle: "Save")
        alert.addButton(withTitle: "Don't Save")
        alert.addButton(withTitle: "Cancel")
        switch alert.runModal() {
        case .alertFirstButtonReturn:
            Task { @MainActor in
                if await self.save(editor) { self.remove(editor) }
            }
        case .alertSecondButtonReturn:
            remove(editor)
        default:
            break
        }
    }

    /// Closes a tab without asking, unsaved text included (Close Session asked already).
    func discard(_ tab: any WorkspaceTab) {
        remove(tab)
    }

    /// Called with an action tab's exit code (`open(onFinish:)`); dropped when the tab closes first.
    private var finishers: [String: (Int32) -> Void] = [:]

    private func remove(_ tab: any WorkspaceTab, endSession: Bool = true) {
        guard var tabs = tabsByEnv[tab.envId], let i = tabs.firstIndex(where: { $0 === tab }) else { return }
        finishers.removeValue(forKey: tab.id)
        if let terminal = tab as? TerminalTab {
            // closed by the user (quitting goes through closeAll): its tmux session ends too
            if endSession && terminal.spec?.session != nil { onSessionClosed?(terminal) }
            terminal.onExit = nil
            terminal.close()
            terminal.removeFromSuperview()
        } else if let editor = tab as? EditorTab {
            lsp?.editorClosed(editor)
            editor.discard()
        }
        // the neighbour on the left in the bar (else on the right) becomes active
        let shown = barOrder(for: tab.envId)
        let j = shown.firstIndex(where: { $0 === tab }) ?? 0
        let next = j > 0 ? shown[j - 1] : shown.count > 1 ? shown[1] : nil
        tabs.remove(at: i)
        tabsByEnv[tab.envId] = tabs.isEmpty ? nil : tabs
        if activeByEnv[tab.envId] == tab.id {
            activeByEnv[tab.envId] = next?.id
        }
        onChange?(tab.envId)
    }

    /// Ends every terminal's process (the app is quitting). tmux sessions stay: `tmux attach` only
    /// detaches. Editor tabs need nothing (the app asked about unsaved ones before).
    /// A tab with a tmux session was closed: end the session (`sessionKillArguments`).
    var onSessionClosed: ((TerminalTab) -> Void)?

    func closeAll() {
        for tab in allTerminals {
            tab.onExit = nil
            tab.close()
        }
    }

    /// Marks the agent tabs whose session kunj now lists as another agent than Claude (the default
    /// agent may be one), so the tab says so and is saved with it.
    func nameAgents(_ environments: [Environment]) {
        let byId = Dictionary(environments.map { ($0.id, $0) }, uniquingKeysWith: { a, _ in a })
        for tab in allTerminals where tab.kind == .agent && tab.spec?.agent == nil {
            guard let env = byId[tab.envId], let agent = listedAgent(session: tab.spec?.session, in: env) else { continue }
            tab.name(agent)
            onChange?(tab.envId)
        }
    }

    /// A shell that exits 0 (`exit`) and an action whose spec says so close themselves; any other
    /// tab stays, with the exit status printed, so its output can be read.
    private func exited(_ tab: TerminalTab) {
        let code = tab.exited ?? -1
        finishers.removeValue(forKey: tab.id)?(code)
        if code == 0 && (tab.kind == .shell || tab.spec?.closeOnExitZero == true) {
            remove(tab)
            return
        }
        let muted = "\u{1b}[90m"
        let hint = tab.kind == .agent && tab.spec.map(canResumeAgent) == true
            ? " Resume Agent (⌘⇧R) continues its conversation." : ""
        tab.feed(text: "\r\n\(muted)[process exited with code \(code)]\(hint)\u{1b}[0m\r\n")
        onChange?(tab.envId)
    }
}
