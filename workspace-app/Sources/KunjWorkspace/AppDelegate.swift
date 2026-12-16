import AppKit
import KunjWorkspaceCore

@MainActor
final class AppDelegate: NSObject, NSApplicationDelegate {
    private let screenshotPath: String?
    /// `--settings <category>`: open Settings on that category (`app`, `agent`, `container`, …)
    /// after discovery; with `--screenshot` the PNG is of the Settings window.
    private let settingsArgument: String?
    /// `--new-session <worktree|container>`: open the New session sheet on that kind (with --screenshot, the PNG is of it)
    private let newSessionArgument: String?
    /// `--demo`: the mockup's environments (DemoData) instead of kunj.
    private let demo: Bool
    /// `--demo --loading`: the startup state (spinner, "Finding kunj") instead of the demo data
    private let demoLoading: Bool
    private var windowController: MainWindowController!
    /// The kunj CLI once discovery succeeded (Tasks 4+ build the environment store on it).
    private(set) var kunj: KunjCLI?
    /// Language servers for the editor tabs (docs/specs/language-servers.md).
    private var lsp: LspCoordinator?
    private(set) var kunjStatus: KunjStatus?
    private var discovery: Task<Void, Never>?
    /// The environments (live) and the `kunj events` child that keeps them current.
    private var store: EnvironmentStore?
    private var events: EventStream?
    /// Saves and restores each environment's tabs and its `lastActivity` (not in `--demo`).
    private var layoutKeeper: LayoutKeeper?
    private var terminating = false
    /// Header buttons, the overflow menu, port links and New session.
    private let runner = ActionRunner()
    private var settings: SettingsWindow?
    private var resources: ResourcesWindow?
    /// `--resources`: open the Resources window after discovery (with --screenshot, the PNG is of it)
    private let resourcesArgument: Bool
    private var sessionsWindow: SessionsWindow?
    private var overviewWindow: OverviewWindow?
    /// `--overview`: open the Overview window after discovery (with --screenshot, the PNG is of it)
    private let overviewArgument: Bool
    /// The sidebar rows' CPU and memory: `kunj sessions list --json` (host sessions only, so no
    /// container exec) when the mouse enters the sidebar and every 5 s while it stays there.
    private var usageTimer: Timer?
    private var usageLoading = false
    private var usageFailures = 0
    private var usageTicks = 0
    private var newSessionSheet: NewSessionSheet?
    private var cloneSheet: CloneRepoSheet?
    /// `--theme <name>`: this run's theme (not saved), for screenshots against light.png/graphite.png.
    private let themeArgument: ThemeChoice?
    /// `--changes` / `--no-changes`: the Changes column open or closed for this run (not saved).
    private let changesArgument: Bool?
    /// `--files` / `--no-files`: the Files column open or closed for this run (not saved).
    private let filesArgument: Bool?

    /// The app-wide Changes column setting (default closed).
    static let showChangesKey = "showChanges"
    /// The app-wide Files column setting (default closed).
    static let showFilesKey = "showFiles"
    /// Off by default: the sidebar lists only repositories with an open session.
    /// `showAllRepos`, not the earlier `showEmptyRepos`: the sidebar started listing only active
    /// repositories with the repositories menu, so everyone starts there (the old key is ignored).
    static let showEmptyReposKey = "showAllRepos"
    /// The environment selected when the app last ran, selected again after the first listing.
    static let selectedEnvironmentKey = "selectedEnvironment"
    /// The widths the window's dividers were dragged to (`PaneSizes` as JSON).
    static let paneSizesKey = "paneSizes"

    nonisolated init(arguments: [String]) {
        if let i = arguments.firstIndex(of: "--screenshot"), i + 1 < arguments.count {
            screenshotPath = arguments[i + 1]
        } else {
            screenshotPath = nil
        }
        if let i = arguments.firstIndex(of: "--theme"), i + 1 < arguments.count {
            themeArgument = ThemeChoice(rawValue: arguments[i + 1])
        } else {
            themeArgument = nil
        }
        changesArgument = arguments.contains("--changes") ? true : (arguments.contains("--no-changes") ? false : nil)
        filesArgument = arguments.contains("--files") ? true : (arguments.contains("--no-files") ? false : nil)
        if let i = arguments.firstIndex(of: "--settings"), i + 1 < arguments.count {
            settingsArgument = arguments[i + 1]
        } else {
            settingsArgument = nil
        }
        if let i = arguments.firstIndex(of: "--new-session"), i + 1 < arguments.count {
            newSessionArgument = arguments[i + 1]
        } else {
            newSessionArgument = nil
        }
        resourcesArgument = arguments.contains("--resources")
        overviewArgument = arguments.contains("--overview")
        demo = arguments.contains("--demo")
        demoLoading = arguments.contains("--loading")
        super.init()
    }

    func applicationDidFinishLaunching(_ notification: Notification) {
        logFonts()
        if let themeArgument {
            ThemeManager.shared.override = themeArgument
        } else if demo && UserDefaults.standard.volatileDomain(forName: UserDefaults.argumentDomain)["theme"] == nil {
            ThemeManager.shared.override = .warm
        }
        NSApp.mainMenu = buildMenu()
        windowController = MainWindowController()
        windowController.onHeaderAction = { [weak self] action, env in self?.headerAction(action, env) }
        windowController.terminalColumn.onNewTab = { [weak self] in self?.openTab(.shell) }
        wireEditors()
        windowController.onNewSession = { [weak self] in self?.newSession(nil) }
        windowController.sidebar.rowMenu = { [weak self] env in self?.runner.rowMenu(env: env) }
        windowController.sidebar.bulkMenu = { [weak self] envs in self?.runner.bulkMenu(envs: envs) }
        windowController.onToggleChanges = { [weak self] in self?.toggleChanges(nil) }
        windowController.sidebar.search.onEscape = { [weak self] in self?.windowController.terminalColumn.focusActive() }
        // --demo renders the mockup at the design's widths and saves nothing
        if !demo, let data = UserDefaults.standard.data(forKey: Self.paneSizesKey),
           let sizes = try? JSONDecoder().decode(PaneSizes.self, from: data) {
            windowController.paneSizes = sizes
        }
        windowController.onPaneSizesChanged = { [weak self] sizes in
            guard self?.demo == false, let data = try? JSONEncoder().encode(sizes) else { return }
            UserDefaults.standard.set(data, forKey: Self.paneSizesKey)
        }
        // --demo renders the mockup, which shows the column; otherwise the saved setting (closed by default)
        let changesOpen = changesArgument ?? (demo || UserDefaults.standard.bool(forKey: Self.showChangesKey))
        windowController.setChangesVisible(changesOpen, animated: false)
        windowController.onToggleFiles = { [weak self] in self?.toggleFiles(nil) }
        // the mockup has no Files column, so --demo leaves it closed unless --files
        let filesOpen = filesArgument ?? (!demo && UserDefaults.standard.bool(forKey: Self.showFilesKey))
        windowController.setFilesVisible(filesOpen, animated: false)
        wireRunner()
        windowController.showWindow(nil)
        windowController.window?.makeKeyAndOrderFront(nil)
        NSApp.activate(ignoringOtherApps: true)

        if demo && demoLoading {
            windowController.showLoading(.findingKunj)
        } else if demo {
            windowController.changesColumn.source = DemoChanges()
            windowController.filesColumn.source = DemoFiles()
            windowController.lastActivity = DemoData.lastActivity
            windowController.sidebar.lastUsed = { DemoData.lastActivity($0.id) }
            windowController.render(repos: DemoData.repos, selected: DemoData.selectedId)
            windowController.setKunjVersion(DemoData.version)
            DemoData.openTabs(in: windowController.terminalColumn)
        } else {
            discovery = Task { await self.discoverKunj() }
        }
        // --overview without --screenshot: open the window once kunj answered, to try it by hand
        if overviewArgument && screenshotPath == nil {
            Task { @MainActor [weak self] in
                await self?.discovery?.value
                self?.showOverview(nil)
            }
        }

        if let screenshotPath {
            // After discovery (so the sidebar shows the kunj version and the list) and the next layout pass
            Task { @MainActor [weak self] in
                await self?.discovery?.value
                // Monaco loads in about a second; give the diff time to render (at most 8 s)
                for _ in 0..<80 where self?.windowController.changesVisible == true
                    && self?.windowController.changesColumn.diffView.ready != true {
                    try? await Task.sleep(nanoseconds: 100_000_000)
                }
                // -searchOpen: the search and the editor tab's Monaco page come after discovery
                let wait: UInt64 = UserDefaults.standard.bool(forKey: "searchOpen") ? 4 : 1
                try? await Task.sleep(nanoseconds: wait * 1_000_000_000)
                if let category = self?.settingsArgument {
                    self?.showSettings(nil)
                    self?.settings?.select(category: category)
                    // the schema and the config come from kunj (about a second each)
                    @MainActor func settle() async {
                        try? await Task.sleep(nanoseconds: 200_000_000)
                        for _ in 0..<150 where self?.settings?.isSettled != true {
                            try? await Task.sleep(nanoseconds: 100_000_000)
                        }
                    }
                    await settle()
                    let arguments = UserDefaults.standard.volatileDomain(forName: UserDefaults.argumentDomain)
                    if let name = arguments["settingsScope"] as? String {
                        log("settings scope \(name): \(self?.settings?.perform(scope: name) == true)")
                        await settle()
                    }
                    if let assignment = arguments["settingsSet"] as? String {
                        log("settings set: \(self?.settings?.perform(set: assignment) == true)")
                        await settle()
                    }
                    if let key = arguments["settingsReset"] as? String {
                        log("settings reset \(key): \(self?.settings?.perform(reset: key) == true)")
                        await settle()
                    }
                    try? await Task.sleep(nanoseconds: 500_000_000)
                    if let data = self?.settings?.snapshotPNG() {
                        FileManager.default.createFile(atPath: screenshotPath, contents: data)
                        log("settings screenshot written to \(screenshotPath)")
                    } else {
                        log("settings screenshot failed")
                    }
                    NSApp.terminate(nil)
                    return
                }
                // -overviewInline YES: the main window with its Overview item selected (the usual screenshot below)
                if self?.overviewArgument == true, UserDefaults.standard.bool(forKey: "overviewInline") {
                    // -windowWidth <n>: a narrower window, to see the lanes scroll sideways
                    let width = UserDefaults.standard.double(forKey: "windowWidth")
                    if width > 0, let window = self?.windowController.window {
                        var frame = window.frame
                        frame.size.width = max(width, window.minSize.width)
                        window.setFrame(frame, display: true)
                    }
                    self?.windowController.showOverview()
                    for _ in 0..<300 where self?.windowController.overview.isSettled != true {
                        try? await Task.sleep(nanoseconds: 100_000_000)
                    }
                } else if self?.overviewArgument == true {
                    self?.showOverview(nil)
                    for _ in 0..<300 where self?.overviewWindow?.isSettled != true {
                        try? await Task.sleep(nanoseconds: 100_000_000)
                    }
                    try? await Task.sleep(nanoseconds: 400_000_000)
                    if let data = self?.overviewWindow?.snapshotPNG() {
                        FileManager.default.createFile(atPath: screenshotPath, contents: data)
                        log("overview screenshot written to \(screenshotPath)")
                    } else {
                        log("overview screenshot failed")
                    }
                    NSApp.terminate(nil)
                    return
                }
                if self?.resourcesArgument == true {
                    self?.showResources(nil)
                    for _ in 0..<400 where self?.resources?.isSettled != true {
                        try? await Task.sleep(nanoseconds: 100_000_000)
                    }
                    try? await Task.sleep(nanoseconds: 400_000_000)
                    if let data = self?.resources?.snapshotPNG() {
                        FileManager.default.createFile(atPath: screenshotPath, contents: data)
                        log("resources screenshot written to \(screenshotPath)")
                    } else {
                        log("resources screenshot failed")
                    }
                    NSApp.terminate(nil)
                    return
                }
                if let kind = self?.newSessionArgument {
                    self?.newSession(nil)
                    if kind == "container" { self?.newSessionSheet?.selectContainer() }
                    try? await Task.sleep(nanoseconds: 800_000_000)
                    if let data = self?.newSessionSheet?.snapshotPNG() {
                        FileManager.default.createFile(atPath: screenshotPath, contents: data)
                        log("new session screenshot written to \(screenshotPath)")
                    } else {
                        log("new session screenshot failed")
                    }
                    // A window with a sheet up does not let the app quit
                    if let panel = self?.newSessionSheet?.window { self?.windowController.window?.endSheet(panel) }
                    NSApp.terminate(nil)
                    return
                }
                self?.windowController.snapshotPNG { data in
                    if let data {
                        FileManager.default.createFile(atPath: screenshotPath, contents: data)
                        log("screenshot written to \(screenshotPath)")
                    } else {
                        log("screenshot failed")
                    }
                    NSApp.terminate(nil)
                }
            }
        }
    }

    /// Resolves the login-shell PATH, then runs `kunj -V` (both off the main thread) and shows the
    /// version at the sidebar's foot (`kunj 1.4.2`, `kunj 1.0.0 dev`), or the window's error state
    /// (`kunj not found on your PATH: npm install -g kunj`). The command is the `kunjCommand`
    /// default (`defaults write <bundle id> kunjCommand "node /path/dist/index.js"`), else `kunj`.
    private func discoverKunj() async {
        let configured = UserDefaults.standard.string(forKey: SettingsWindow.kunjCommandKey)?
            .trimmingCharacters(in: .whitespaces)
        let command = (configured?.isEmpty ?? true) ? "kunj" : configured!
        await MainActor.run { self.windowController.showLoading(.findingKunj) }
        let login = await ShellEnvironment.resolveLoginPath()
        let path = login.path
        if login.timedOut { log("login shell: -l -i timed out, PATH from -l: \(path)") }
        do {
            let (cli, status) = try await KunjCLI.discover(command: command, path: path)
            // Settings changed the command while this ran: the new discovery owns the window
            if Task.isCancelled { return }
            log("kunj: \(status.binary) \(status.version)\(status.dev ? " (dev build)" : "")")
            await MainActor.run {
                self.kunj = cli
                self.kunjStatus = status
                self.windowController.setKunjVersion(status.label)
                self.windowController.changesColumn.source = DiffService(cli: cli)
                self.windowController.filesColumn.source = FileListerSource(cli: cli)
                self.windowController.filesColumn.searchPanel.source = KunjSearchSource(cli: cli)
                self.windowController.terminalColumn.registry.fileAccess = FileAccess(cli: cli)
                self.windowController.terminalColumn.registry.fileLister = FileLister(cli: cli)
                self.startLanguageServers(cli: cli)
                self.settings?.cli = cli
                self.sessionsWindow?.cli = cli
                self.windowController.overview.cli = cli
                self.windowController.header.show(self.windowController.selectedEnvironment)
            }
            await loadEnvironments(cli: cli)
        } catch {
            let message = (error as? KunjCLIError)?.message ?? "\(error)"
            let detail = (error as? KunjCLIError).flatMap { discoveryErrorDetail($0, loginPath: login) }
            log("kunj: \(message) (command \(command), PATH \(path))")
            await MainActor.run {
                self.windowController.showLoading(nil)
                self.windowController.showDiscoveryError(message, detail: detail)
            }
        }
    }

    /// The EnvironmentStore: one full listing, then `kunj events --json` keeps it current (each
    /// change re-renders the window).
    @MainActor
    private func loadEnvironments(cli: KunjCLI) async {
        let store = EnvironmentStore(cli: cli)
        self.store = store
        let keeper = makeLayoutKeeper(store: store)
        store.onChange = { [weak self, weak store] in
            guard let self, let store else { return }
            keeper.listed(store.repos)
            self.windowController.render(repos: store.repos)
            self.runner.listed(store.repos)
            self.windowController.terminalColumn.registry.update(store.repos.flatMap(\.environments))
            self.windowController.terminalColumn.registry.nameAgents(store.repos.flatMap(\.environments))
            self.windowController.showListingError(store.lastError?.message)
            // a selected environment that could not restore its tabs (stopped) may now
            keeper.selected(self.windowController.selectedEnvironment)
            // an agent started, ended, or began waiting: the Overview window, when open, follows
            self.windowController.overview.planChanged()
        }
        // an agent handed off with /handoff (kunj agent start --open-in-app): its tab, selected and focused
        store.onOpenAgent = { [weak self] env, id in self?.openHandedOffAgent(env: env, id: id) }
        // an agent's plan record changed: the Overview window, when open, reads the plans again
        store.onPlanChanged = { [weak self] _ in self?.windowController.overview.planChanged() }
        // the Changes column follows git events and container status changes of its repository
        store.onRepoChanged = { [weak windowController] change in
            windowController?.changesColumn.repoChanged(change)
            windowController?.filesColumn.repoChanged(change)
        }
        windowController.showLoading(.listing)
        await store.refreshAll()
        // a change of the kunj command (reconnect) dropped this store while it listed: starting
        // its event stream now would leave a second `kunj events` running that nothing stops
        guard self.store === store else { return }
        windowController.showLoading(nil)
        // pick up where the last run left off: its environment, whose tabs then reattach
        if windowController.selectedEnvironment == nil,
           let last = UserDefaults.standard.string(forKey: Self.selectedEnvironmentKey),
           let env = findEnvironment(id: last, in: store.repos) {
            windowController.select(env.id)
        }
        windowController.render(repos: store.repos)
        windowController.showListingError(store.lastError?.message)
        guard !terminating else { return }
        startUsagePoll(cli: cli)
        let events = store.makeEventStream()
        self.events = events
        store.start(events: events)
        openTabsFromArguments()
        searchFromArguments()
    }

    /// The layout file's keeper, wired to the store, the registry and the window: selecting an
    /// environment restores its tabs, tab changes are saved, listings and key presses bump
    /// `lastActivity`, which the sidebar shows.
    private func makeLayoutKeeper(store: EnvironmentStore) -> LayoutKeeper {
        // after a change of the kunj command the keeper stays (its restored set, its chained
        // registry handler) and only reads the new store
        if let keeper = layoutKeeper {
            keeper.environment = { [weak store] id in store?.environment(id: id) }
            return keeper
        }
        let keeper = LayoutKeeper()
        layoutKeeper = keeper
        let registry = windowController.terminalColumn.registry
        keeper.environment = { [weak store] id in store?.environment(id: id) }
        keeper.tabs = { [weak registry] id in
            guard let registry else { return ([], nil) }
            let tabs = registry.tabs(for: id)
            let active = registry.active(for: id)
            return (tabs.map { SavedTab(kind: $0.kind, title: $0.title, path: ($0 as? EditorTab)?.path,
                                        session: ($0 as? TerminalTab)?.spec?.session,
                                        agent: ($0 as? TerminalTab)?.spec?.agent) },
                    tabs.firstIndex { $0 === active })
        }
        keeper.open = { [weak self] env, tab, suspended in
            if tab.kind == .editor {
                if let path = tab.path { self?.windowController.terminalColumn.registry.openEditor(env: env, path: path) }
            } else {
                // a tab saved before sessions has none: the default agent session, a plain shell.
                // An agent whose session ended (Close All on quit, a restart) comes back suspended,
                // and Resume Session continues its conversation
                _ = self?.startTab(env: env, kind: tab.kind, session: tab.session,
                                   agent: tab.agent.flatMap(AgentChoice.init(rawValue:)), resume: true, suspended: suspended)
            }
        }
        keeper.hasSuspendedTabs = { [weak registry] id in !(registry?.suspendedTabs(for: id).isEmpty ?? true) }
        keeper.activate = { [weak registry] id, index in
            guard let registry else { return }
            let tabs = registry.tabs(for: id)
            if tabs.indices.contains(index) { registry.activate(tabs[index]) }
        }
        keeper.onActivity = { [weak self] in self?.windowController.sidebar.activityChanged() }
        windowController.sidebar.lastUsed = { [weak keeper] env in keeper?.lastUsed(env) }
        // the column already listens to the registry: keep its handler and add the keeper's
        let columnHandler = registry.onChange
        registry.onChange = { [weak keeper, weak self] id in
            columnHandler?(id)
            keeper?.tabsChanged(id)
            // a tab opened or the last one closed changes which sessions the sidebar lists
            self?.windowController.sidebar.reloadRows()
        }
        windowController.sidebar.hideEmptyRepos = !UserDefaults.standard.bool(forKey: Self.showEmptyReposKey)
        windowController.sidebar.onShowAllRepos = { [weak self] on in self?.setViewPreference(Self.showEmptyReposKey, on) }
        windowController.sidebar.isSuspended = { [weak keeper] env in keeper?.isSuspended(env) ?? false }
        windowController.sidebar.isOpen = { [weak keeper, weak registry] env in
            !(registry?.tabs(for: env.id).isEmpty ?? true) || keeper?.hasSavedTabs(env) == true
        }
        registry.onInput = { [weak keeper] id in keeper?.input(id) }
        windowController.lastActivity = { [weak keeper] id in keeper?.lastActivity(id) }
        windowController.onSelect = { [weak keeper, weak self] env in
            keeper?.selected(env)
            self?.lsp?.selectedEnvId = env?.id
            if let env { UserDefaults.standard.set(env.id, forKey: Self.selectedEnvironmentKey) }
        }
        return keeper
    }

    /// `-openTabs "<environment id, or its repo|kind|branch>#<kind>,…"` (e.g. `kunj|worktree|main#shell,kunj|worktree|main#agent`)
    /// selects each environment and opens the tab after the first listing: a way to check
    /// terminals without a person at the keyboard. An entry without `#<kind>` only selects (which
    /// restores the environment's saved tabs).
    private func openTabsFromArguments() {
        guard let raw = UserDefaults.standard.volatileDomain(forName: UserDefaults.argumentDomain)["openTabs"] as? String
        else { return }
        let select = { (id: String) in
            self.windowController.select(findEnvironment(id: id, in: self.store?.repos ?? [])?.id ?? id)
        }
        for entry in raw.split(separator: ",") {
            guard let hash = entry.lastIndex(of: "#"), let kind = TabKind(rawValue: String(entry[entry.index(after: hash)...]))
            else {
                select(String(entry))
                continue
            }
            select(String(entry[..<hash]))
            openTab(kind)
        }
    }

    /// `-searchQuery "<text>"` opens Find in Files with `text` searched in the selected environment
    /// (or `-searchScope worktrees|everywhere`) after the first listing (with `--screenshot`, to check
    /// the panel without a person at the keyboard); `-searchOpen YES` then opens the first match.
    private func searchFromArguments() {
        let arguments = UserDefaults.standard.volatileDomain(forName: UserDefaults.argumentDomain)
        guard let text = arguments["searchQuery"] as? String else { return }
        findInFiles(nil)
        let scope = (arguments["searchScope"] as? String).flatMap(SearchScope.init(rawValue:)) ?? .environment
        windowController.filesColumn.searchPanel.search(text, scope: scope,
                                                         openFirst: UserDefaults.standard.bool(forKey: "searchOpen"))
    }

    func applicationShouldTerminateAfterLastWindowClosed(_ sender: NSApplication) -> Bool { true }

    /// Ends every tab's process and the `kunj events` child before quitting, so nothing the app
    /// started outlives it. With shell or agent tabs open it asks whether to leave their tmux
    /// sessions running (the answer after 20 s) or end them; the tabs are saved either way.
    func applicationShouldTerminate(_ sender: NSApplication) -> NSApplication.TerminateReply {
        guard !terminating else { return .terminateLater }
        guard confirmQuitWithUnsavedEditors() else { return .terminateCancel }
        let sessions = demo ? [] : sessionTabs()
        var kills: [(Environment, [String])] = []
        if !sessions.isEmpty {
            switch askAboutSessions(sessions) {
            case .cancel: return .terminateCancel
            case .closeAll:
                kills = sessions.map { ($0.env, sessionKillArguments(env: $0.env, kind: $0.kind, session: $0.session)) }
                // their tabs come back suspended: Resume Session in the sidebar starts each again
                layoutKeeper?.markSuspended(sessions.map(\.env.id))
            case .leaveRunning: break
            }
        }
        terminating = true
        lsp?.stopAll()
        windowController?.terminalColumn.registry.closeAll()
        layoutKeeper?.flush()
        let cli = kunj
        guard events != nil || !kills.isEmpty else { return .terminateNow }
        let events = self.events
        // terminate may be called from a main-actor job (the --screenshot path); the main queue
        // is then busy for as long as AppKit waits for the reply, so neither stop() nor the
        // reply may need the main actor: the reply goes through the run loop, not GCD.
        Task.detached {
            if let cli, !kills.isEmpty {
                await withTaskGroup(of: Void.self) { group in
                    for (env, args) in kills {
                        group.addTask {
                            let r = try? await cli.runRaw(args, cwd: env.repo.root, stdin: nil, timeout: 10)
                            log("quit: kunj \(args.joined(separator: " ")) exited \(r.map { "\($0.exit)" } ?? "with an error")")
                        }
                    }
                }
            }
            await events?.stop()
            log("kunj events stopped")
            let main = CFRunLoopGetMain()
            CFRunLoopPerformBlock(main, CFRunLoopMode.commonModes.rawValue) {
                MainActor.assumeIsolated { NSApp.reply(toApplicationShouldTerminate: true) }
            }
            CFRunLoopWakeUp(main)
        }
        return .terminateLater
    }

    // MARK: tabs

    private func headerAction(_ action: HeaderAction, _ env: Environment) {
        switch action {
        case .shell: openTab(.shell)
        case .agent: openTab(.agent)
        case .open: runner.perform(env.kind == .container ? .ctOpen : .worktreeOpen, env: env)
        case .createPR: runner.perform(.createPR, env: env)
        case .more(let anchor):
            let menu = runner.overflowMenu(env: env)
            menu.popUp(positioning: nil, at: NSPoint(x: 0, y: anchor.bounds.height + 4), in: anchor)
        }
    }

    /// The runner's view of the app: the store's environments, action tabs in the terminal column,
    /// alerts on the window. The header asks it which buttons are enabled.
    private func wireRunner() {
        runner.cli = { [weak self] in self?.kunj }
        runner.repos = { [weak self] in self?.store?.repos ?? self?.windowController.repos ?? [] }
        runner.window = { [weak self] in self?.windowController.window }
        runner.openAction = { [weak self] env, spec, onFinish in
            guard let column = self?.windowController.terminalColumn else { return }
            column.registry.open(spec: spec, env: env, kind: .action, onFinish: onFinish)
            DispatchQueue.main.async { column.focusActive() }
        }
        runner.showMessage = { [weak self] text in self?.windowController.terminalColumn.showMessage(text) }
        runner.select = { [weak self] id in self?.windowController.select(id) }
        runner.openShell = { [weak self] env in
            self?.windowController.select(env.id)
            self?.openTab(.shell)
        }
        runner.closeSession = { [weak self] env in
            let item = NSMenuItem()
            item.representedObject = env
            self?.closeSession(item)
        }
        runner.openAgent = { [weak self] env, agent in
            self?.windowController.select(env.id)
            self?.openTab(.agent, agent: agent)
        }
        runner.sessionToggle = { [weak self] env in
            guard let self, let keeper = self.layoutKeeper else { return nil }
            if keeper.isSuspended(env) { return .resume }
            return self.canSuspend(env) ? .suspend : nil
        }
        runner.suspendSession = { [weak self] env in self?.suspendSession(env) }
        runner.isSuspended = { [weak self] env in self?.layoutKeeper?.isSuspended(env) ?? false }
        runner.canSuspend = { [weak self] env in self?.canSuspend(env) ?? false }
        runner.isOpen = { [weak self] env in
            guard let self else { return false }
            return !self.windowController.terminalColumn.registry.tabs(for: env.id).isEmpty
                || self.layoutKeeper?.hasSavedTabs(env) == true
        }
        runner.clearMarks = { [weak self] in self?.windowController.sidebar.clearMarks() }
        runner.resumeSession = { [weak self] env in self?.resumeSession(env) }
        configure(windowController.overview)
        runner.resumeAgent = { [weak self] env in
            self?.windowController.select(env.id)
            self?.showSavedAgents(env)
        }
        // --demo renders the mockup, whose buttons are all enabled (its container has no host
        // worktree in DemoData, and nothing runs without kunj anyway)
        let demo = self.demo
        windowController.header.plan = { [weak self] action, env in
            if demo { return .run(args: []) }
            return self?.runner.plan(action, env) ?? .disabled(reason: "kunj is not ready")
        }
    }

    @objc func openShell(_ sender: Any?) { openTab(.shell) }
    @objc func openAgent(_ sender: Any?) { openTab(.agent) }
    @objc func openClaudeAgent(_ sender: Any?) { openTab(.agent, agent: .claude) }
    @objc func openAntigravityAgent(_ sender: Any?) { openTab(.agent, agent: .antigravity) }

    @objc func resumeAgent(_ sender: Any?) {
        if let env = windowController.selectedEnvironment { showSavedAgents(env) }
    }

    /// Session > Suspend Session / Resume Session (⌘⇧U), whichever applies to the selected environment.
    @objc func toggleSuspended(_ sender: Any?) {
        guard let env = windowController.selectedEnvironment else { return }
        if layoutKeeper?.isSuspended(env) == true { resumeSession(env) } else { suspendSession(env) }
    }

    /// The environment has shell or agent tabs with something running (Suspend Session applies).
    private func canSuspend(_ env: Environment) -> Bool {
        windowController.terminalColumn.registry.tabs(for: env.id).contains {
            guard let t = $0 as? TerminalTab else { return false }
            return (t.kind == .shell || t.kind == .agent) && !t.suspended && t.exited == nil
        }
    }

    /// Suspend Session: ends the processes and tmux sessions of the environment's shell and agent
    /// tabs, keeping the tabs (suspended, saved so) and the editors. Resume Session starts them again,
    /// agents in their conversation.
    private func suspendSession(_ env: Environment) {
        guard let cli = kunj else { return }
        let registry = windowController.terminalColumn.registry
        var kills: [[String]] = []
        for case let tab as TerminalTab in registry.tabs(for: env.id)
        where (tab.kind == .shell || tab.kind == .agent) && !tab.suspended {
            guard let spec = tab.spec else { continue }
            if let session = spec.session {
                kills.append(sessionKillArguments(env: env, kind: tab.kind, session: session))
            } else if tab.kind == .agent {
                // a tab saved before sessions: the branch's default agent session
                kills.append(env.kind == .worktree ? ["agent", "stop", env.target]
                             : ["ct", "agent", env.branch, "--kill"] + env.remoteArguments)
            }
            registry.replace(tab, env: env, spec: spec, start: false)
        }
        log("suspended \(env.id): \(kills.count) session(s)")
        let tasks = kills.map { runQuietly(cli, $0, in: env) }
        // Resume waits for these: a session started before its kill lands would be ended by it
        suspending[env.id] = Task { for t in tasks { await t.value } }
        windowController.sidebar.reloadRows()
    }

    /// The kills of a Suspend Session still running, by environment id.
    private var suspending: [String: Task<Void, Never>] = [:]

    /// Resume Session: every suspended tab of the environment starts again in its place, agents
    /// with `--resume` (restoring its tabs first when it was not opened yet in this run).
    private func resumeSession(_ env: Environment) {
        if let pending = suspending.removeValue(forKey: env.id) {
            Task { @MainActor [weak self] in
                await pending.value
                self?.resumeSession(env)
            }
            return
        }
        guard let cli = kunj else { return }
        let column = windowController.terminalColumn
        windowController.select(env.id)
        layoutKeeper?.selected(env)
        let tabs = column.registry.suspendedTabs(for: env.id)
        guard !tabs.isEmpty else {
            inform("\(env.branch) has nothing to resume", detail: env.state == .stopped
                   ? "Start the container first; its tabs come back once it runs." : "Its shell and agent tabs are already running.")
            return
        }
        for tab in tabs {
            do {
                let spec = try terminalSpec(cli: cli, env: env, kind: tab.kind, shell: Self.loginShell,
                                            terminalEnv: ProcessInfo.processInfo.environment, session: tab.spec?.session,
                                            agent: tab.spec?.agent.flatMap(AgentChoice.init(rawValue:)), resume: true)
                column.registry.replace(tab, env: env, spec: spec, start: true)
            } catch let error as TerminalSpecError {
                column.showMessage(error.message)
                return
            } catch {
                column.showMessage("\(error)")
                return
            }
        }
        log("resumed \(env.id): \(tabs.count) tab(s)")
        windowController.sidebar.reloadRows()
        DispatchQueue.main.async { column.focusActive() }
    }

    /// Resume Agent…: lists the worktree's closed conversations (`kunj agent saved`) in a menu
    /// at the top of the terminal column; picking one opens its agent tab with `--resume`.
    private func showSavedAgents(_ env: Environment) {
        let column = windowController.terminalColumn
        guard let cli = kunj, let args = savedAgentsArguments(env) else { return }
        Task { @MainActor [weak self] in
            let saved: SavedAgentsJson
            do {
                saved = try await cli.run(args, cwd: env.repo.root, timeout: 20)
            } catch {
                self?.inform("Could not list the saved agents of \(env.branch)", detail: "\(error)")
                return
            }
            guard let self else { return }
            guard !saved.items.isEmpty else {
                self.inform("No closed agent to resume in \(env.branch)",
                            detail: "An agent's conversation is saved as it starts; once its session ends (a closed tab, Close All Sessions, a restart) it is listed here.")
                return
            }
            let menu = NSMenu()
            menu.autoenablesItems = false
            let header = NSMenuItem(title: "Resume an agent in \(env.branch)", action: nil, keyEquivalent: "")
            header.isEnabled = false
            menu.addItem(header)
            for item in saved.items.prefix(25) {
                let entry = MenuAction(title: savedAgentTitle(item)) { [weak self] in self?.resume(item, in: env) }
                entry.toolTip = AgentChoice.mark(item.agent) == nil ? "claude --resume \(item.conversation)" : "agy --conversation \(item.conversation)"
                menu.addItem(entry)
            }
            if let forget = forgetSavedAgentsArguments(env) {
                menu.addItem(.separator())
                menu.addItem(MenuAction(title: "Forget These") {
                    Task { @MainActor [weak self] in
                        do {
                            let _: AgentForgetJson = try await cli.run(forget, cwd: env.repo.root, timeout: 20)
                        } catch {
                            self?.inform("Could not forget the saved agents of \(env.branch)", detail: "\(error)")
                        }
                    }
                })
            }
            menu.popUp(positioning: menu.items.dropFirst().first, at: NSPoint(x: 16, y: 40), in: column)
        }
    }

    /// Opens the saved conversation's agent tab: an exited tab of that session is replaced, a running one selected.
    private func resume(_ item: SavedAgent, in env: Environment) {
        let column = windowController.terminalColumn
        windowController.select(env.id)
        log("resume agent \(item.id ?? "default") in \(env.id) (conversation \(item.conversation))")
        if let tab = column.registry.allTerminals.first(where: { $0.envId == env.id && $0.kind == .agent && $0.spec?.session == item.id }) {
            guard tab.exited != nil || tab.suspended else { column.registry.activate(tab); return }
            // an exited or suspended tab starts again in its place
            guard let cli = kunj, let spec = try? terminalSpec(cli: cli, env: env, kind: .agent, shell: Self.loginShell,
                                                                 terminalEnv: ProcessInfo.processInfo.environment,
                                                                 session: item.id, agent: .mark(item.agent), resume: true) else { return }
            column.registry.replace(tab, env: env, spec: spec, start: true)
        } else if !startTab(env: env, kind: .agent, session: item.id, agent: .mark(item.agent), resume: true) {
            return
        }
        DispatchQueue.main.async { column.focusActive() }
    }

    private func inform(_ message: String, detail: String) {
        let alert = NSAlert()
        alert.messageText = message
        alert.informativeText = detail
        if let window = windowController.window { alert.beginSheetModal(for: window) } else { alert.runModal() }
    }

    @objc func openInEditor(_ sender: Any?) {
        guard let env = windowController.selectedEnvironment else { return }
        runner.perform(env.kind == .container ? .ctOpen : .worktreeOpen, env: env)
    }

    @objc func createPR(_ sender: Any?) {
        guard let env = windowController.selectedEnvironment else { return }
        runner.perform(.createPR, env: env)
    }

    /// New Session (⌘N): the sheet over the window; Create runs it through the runner.
    @objc func newSession(_ sender: Any?) {
        guard newSessionSheet == nil, let window = windowController.window else { return }
        let repos = store?.repos ?? windowController.repos
        guard !repos.isEmpty else { NSSound.beep(); return }
        let sheet = NewSessionSheet(repos: repos, preferred: windowController.selectedEnvironment?.repo,
                                    theme: ThemeManager.shared.current)
        sheet.onCreate = { [weak self] request in
            guard let self else { return }
            log("new session: \(request.kind.rawValue) \(request.branch) in \(request.repo.name)")
            self.runner.newSession(request, fallback: self.windowController.selectedEnvironment)
        }
        newSessionSheet = sheet
        guard let panel = sheet.window else { return }
        window.beginSheet(panel) { [weak self] _ in self?.newSessionSheet = nil }
    }

    /// Clone from GitHub (⌥⌘N): the sheet lists what gh can clone; a clone registers the
    /// repository, so the environments are reloaded to show it.
    @objc func cloneFromGitHub(_ sender: Any?) {
        guard cloneSheet == nil, let cli = kunj, let window = windowController.window else { return }
        let sheet = CloneRepoSheet(cli: cli, theme: ThemeManager.shared.current)
        sheet.onCloned = { [weak self] _ in
            guard let store = self?.store else { return }
            Task { await store.refreshAll() }
        }
        cloneSheet = sheet
        guard let panel = sheet.window else { return }
        window.beginSheet(panel) { [weak self] _ in self?.cloneSheet = nil }
    }

    /// File ▸ Open Repository… (⌥⌘O): pick a folder, register it with `kunj repos add`
    /// (a folder inside a repository or a worktree adds that repository), reload, and select the
    /// repository's first environment so it shows even when the sidebar hides repositories without sessions.
    @objc func openRepository(_ sender: Any?) {
        guard let cli = kunj, let window = windowController.window else { return }
        let panel = NSOpenPanel()
        panel.canChooseDirectories = true
        panel.canChooseFiles = false
        panel.allowsMultipleSelection = false
        panel.prompt = "Open"
        panel.message = "Choose a git repository (or a folder inside one)"
        panel.beginSheetModal(for: window) { [weak self] response in
            guard response == .OK, let url = panel.url else { return }
            Task { @MainActor [weak self] in
                do {
                    let added: ReposAddJson = try await cli.run(["repos", "add", url.path], cwd: url.path, timeout: 30)
                    guard let self, let store = self.store else { return }
                    await store.refreshAll()
                    let listed = store.repos.first { $0.repo.root == added.repo.root }
                    if let env = listed?.environments.first(where: { $0.kind == .worktree }) ?? listed?.environments.first {
                        self.windowController.select(env.id)
                    }
                    log("opened repository \(added.repo.name) (\(added.repo.root))")
                } catch {
                    self?.inform("Could not open \(url.lastPathComponent)", detail: (error as? KunjCLIError)?.message ?? "\(error)")
                }
            }
        }
    }

    /// ⌘K: the sidebar's search field.
    @objc func focusSearch(_ sender: Any?) { windowController.sidebar.search.focus() }

    /// ⌘1–9: the nth row the search leaves.
    @objc func switchSession(_ sender: NSMenuItem) {
        let ids = windowController.visibleEnvironmentIds
        let n = sender.tag
        guard n >= 1, n <= ids.count else { NSSound.beep(); return }
        windowController.select(ids[n - 1])
        windowController.terminalColumn.focusActive()
    }

    /// View > Find in Files (⌘⇧F): the Files column (opened when closed) in Search mode, the query
    /// field focused.
    @objc func findInFiles(_ sender: Any?) {
        if !windowController.filesVisible {
            windowController.setFilesVisible(true, animated: true)
            // -searchQuery opens it for this run only, like --files
            if sender != nil {
                UserDefaults.standard.set(true, forKey: Self.showFilesKey)
                NotificationCenter.default.post(name: .viewPreferenceChanged, object: Self.showFilesKey)
            }
        }
        windowController.filesColumn.setMode(.search)
        windowController.filesColumn.searchPanel.focus()
    }

    /// View > Show Repositories Without Sessions: the sidebar lists every repository, or (the
    /// default) only those with an open session; saved app-wide.
    @objc func toggleEmptyRepos(_ sender: Any?) {
        setViewPreference(Self.showEmptyReposKey, !UserDefaults.standard.bool(forKey: Self.showEmptyReposKey))
    }

    /// View > Group Sessions By and Sort Sessions By; also in the sidebar's list menu.
    @objc func chooseSidebarGrouping(_ sender: NSMenuItem) {
        (sender.representedObject as? String).flatMap(SidebarGrouping.init).map { windowController.sidebar.grouping = $0 }
    }
    @objc func chooseSidebarSort(_ sender: NSMenuItem) {
        (sender.representedObject as? String).flatMap(SidebarSort.init).map { windowController.sidebar.sort = $0 }
    }

    /// View > Show/Hide Files (⌘⇧E) and the tab bar's pill; saved app-wide.
    @objc func toggleFiles(_ sender: Any?) {
        setViewPreference(Self.showFilesKey, !windowController.filesVisible)
    }

    /// View > Show/Hide Changes (⌘⇧C) and the tab bar's pill; saved app-wide.
    @objc func toggleChanges(_ sender: Any?) {
        setViewPreference(Self.showChangesKey, !windowController.changesVisible)
    }

    /// One path for the three view preferences, from the View menu and from Settings › App: saves
    /// the default, changes the window and tells the other place (`.viewPreferenceChanged`).
    func setViewPreference(_ key: String, _ on: Bool) {
        switch key {
        case Self.showEmptyReposKey:
            windowController.sidebar.hideEmptyRepos = !on
        case Self.showFilesKey:
            windowController.setFilesVisible(on, animated: true)
        case Self.showChangesKey:
            windowController.setChangesVisible(on, animated: true)
        default:
            return
        }
        UserDefaults.standard.set(on, forKey: key)
        NotificationCenter.default.post(name: .viewPreferenceChanged, object: key)
    }

    /// Window ▸ Resources (⌥⌘R): everything kunj manages, listed anew each time it is opened.
    @objc func showResources(_ sender: Any?) {
        if resources == nil { resources = ResourcesWindow() }
        resources?.cli = kunj
        resources?.showWindow(nil)
        resources?.window?.makeKeyAndOrderFront(nil)
        resources?.refresh(nil)
    }

    @objc func showSettings(_ sender: Any?) {
        if settings == nil {
            let s = SettingsWindow()
            s.onKunjCommandChanged = { [weak self] in self?.reconnect() }
            s.onViewPreference = { [weak self] key, on in self?.setViewPreference(key, on) }
            // every repository kunj knows that is listed, even with no session open
            s.repositories = { [weak self] in (self?.store?.repos ?? []).map { (root: $0.repo.root, name: $0.repo.name) } }
            s.selectedEnvironment = { [weak self] in self?.windowController.selectedEnvironment }
            // the action tab is in the main window, which comes forward so the prompt can be answered
            s.openAction = { [weak self] env, spec, onFinish in
                guard let self else { return }
                self.windowController.window?.makeKeyAndOrderFront(nil)
                self.runner.openAction(env, spec, onFinish)
            }
            settings = s
        }
        settings?.cli = kunj
        settings?.showWindow(nil)
        settings?.window?.makeKeyAndOrderFront(nil)
    }

    private func startUsagePoll(cli: KunjCLI) {
        usageTimer?.invalidate()
        usageFailures = 0
        usageTicks = 0
        windowController.sidebar.onHover = { [weak self] inside in
            if inside { self?.pollUsage(cli: cli, now: true) }
        }
        usageTimer = Timer.scheduledTimer(withTimeInterval: 5, repeats: true) { [weak self] _ in
            MainActor.assumeIsolated { self?.pollUsage(cli: cli) }
        }
    }

    private func stopUsagePoll() {
        usageTimer?.invalidate()
        usageTimer = nil
        windowController.sidebar.onHover = { _ in }
        windowController.sidebar.usage = [:]
    }

    /// One listing while the mouse is over the sidebar (skipped while the last one runs or the window
    /// is hidden); `now` is the one on entering, which a failure streak does not hold back. After three failures
    /// in a row (a kunj older than `kunj sessions`, a hung tmux) the rows show none and it retries
    /// once a minute.
    private func pollUsage(cli: KunjCLI, now: Bool = false) {
        guard windowController.sidebar.hovering else { return }
        if !now {
            usageTicks += 1
            guard usageFailures < 3 || usageTicks % 12 == 0 else { return }
        }
        guard !usageLoading, kunj === cli, windowController.window?.occlusionState.contains(.visible) == true,
              let cwd = store?.repos.first?.repo.root else { return }
        usageLoading = true
        Task { [weak self] in
            let json: SessionsJson? = try? await cli.run(sessionsListArguments(containers: false), cwd: cwd, timeout: 30)
            guard let self else { return }
            self.usageLoading = false
            guard self.kunj === cli else { return }
            if let json {
                self.usageFailures = 0
                self.windowController.sidebar.usage = sessionUsageByWorktree(json.sessions)
            } else {
                self.usageFailures += 1
                if self.usageFailures >= 3 { self.windowController.sidebar.usage = [:] }
            }
        }
    }

    /// Window > Sessions (⌘⇧S): kunj's tmux sessions, their terminals, CPU and memory, and orphans.
    @objc func showSessions(_ sender: Any?) {
        if sessionsWindow == nil {
            let w = SessionsWindow()
            w.cwd = { [weak self] in
                guard let self else { return nil }
                return self.windowController.selectedEnvironment?.repo.root
                    ?? (self.store?.repos ?? self.windowController.repos).first?.repo.root
            }
            w.tabSessionIds = { [weak self] in
                Set(self?.windowController.terminalColumn.registry.allTerminals.compactMap { $0.spec?.session } ?? [])
            }
            sessionsWindow = w
        }
        sessionsWindow?.cli = kunj
        sessionsWindow?.showWindow(nil)
        sessionsWindow?.window?.makeKeyAndOrderFront(nil)
    }

    /// Window > Overview (⌘⇧O): every running agent as a line of its plan's steps. A click on a line
    /// opens that agent's tab in the main window.
    @objc func showOverview(_ sender: Any?) {
        let panel = windowController.overview
        panel.cli = kunj
        // --overview --screenshot: a window of its own that grows to every row
        if overviewArgument && screenshotPath != nil && !UserDefaults.standard.bool(forKey: "overviewInline") {
            if overviewWindow == nil {
                let w = OverviewWindow()
                configure(w.panel)
                overviewWindow = w
            }
            overviewWindow?.panel.cli = kunj
            overviewWindow?.showWindow(nil)
            return
        }
        windowController.showOverview()
        windowController.showWindow(nil)
    }

    /// Wires an Overview panel to the store: the listed repositories, which have an open session
    /// (the sidebar's rule: tabs open, or saved from an earlier run), and a click on a line.
    private func configure(_ panel: OverviewPanel) {
        panel.repositories = { [weak self] in (self?.store?.repos ?? []).map { $0.repo } }
        panel.openRepositories = { [weak self] in
            guard let self, let store = self.store else { return [] }
            let registry = self.windowController.terminalColumn.registry
            return Set(store.repos.filter { listed in
                listed.environments.contains { env in
                    !registry.tabs(for: env.id).isEmpty || self.layoutKeeper?.hasSavedTabs(env) == true
                }
            }.map(\.repo.root))
        }
        panel.onOpen = { [weak self] lane, repo in self?.openAgent(of: lane, inRepository: repo.root) }
        if demo { panel.demoRepos = DemoPlans.overviews }
    }

    /// The environment an Overview line belongs to: the container by its name, a worktree by its path.
    private func openAgent(of lane: OverviewLane, inRepository root: String) {
        guard !demo, let listed = (store?.repos ?? []).first(where: { $0.repo.root == root }) else { return }
        guard let env = overviewEnvironment(of: lane, in: listed.environments) else { return }
        openHandedOffAgent(env: env, id: lane.id)
    }

    /// The kunj command changed in Settings: stop the event stream, drop the store and discover
    /// kunj again with the new command (open tabs keep running with the command they started with).
    private func reconnect() {
        guard !demo, !terminating else { return }
        log("kunj command changed: rediscovering")
        discovery?.cancel()
        let oldEvents = events
        events = nil
        store?.onChange = nil
        store?.onRepoChanged = nil
        store = nil
        kunj = nil
        kunjStatus = nil
        lsp?.stopAll()
        lsp = nil
        windowController.statusBar.showLanguageServers(nil)
        windowController.sidebar.lspMemory = [:]
        settings?.cli = nil
        sessionsWindow?.cli = nil
        windowController.overview.cli = nil
        stopUsagePoll()
        windowController.render(repos: [])
        windowController.setKunjVersion("")
        windowController.showListingError(nil)
        windowController.showDiscoveryError(nil)
        discovery = Task {
            if let oldEvents { await oldEvents.stop() }
            await self.discoverKunj()
        }
    }

    /// Opens a new shell or agent in the selected environment, each in its own tmux session (an
    /// environment can run many agents); a refused spec (missing worktree, stopped container)
    /// shows inline in the column.
    private func openTab(_ kind: TabKind, agent: AgentChoice? = nil) {
        guard let env = windowController.selectedEnvironment else { return }
        let column = windowController.terminalColumn
        if startTab(env: env, kind: kind, session: newTabSession(), agent: agent) {
            DispatchQueue.main.async { column.focusActive() }
        }
    }

    /// Opens a `kind` tab in `env` (also one restored from the layout file); a refused spec shows
    /// inline in the column and opens nothing.
    @discardableResult
    private func startTab(env: Environment, kind: TabKind, session: String?, agent: AgentChoice? = nil,
                          resume: Bool = false, suspended: Bool = false) -> Bool {
        let column = windowController.terminalColumn
        guard let cli = kunj else { return false }
        do {
            let spec = try terminalSpec(cli: cli, env: env, kind: kind, shell: Self.loginShell,
                                        terminalEnv: ProcessInfo.processInfo.environment, session: session, agent: agent,
                                        resume: resume)
            if suspended {
                column.registry.openSuspended(spec: spec, env: env, kind: kind)
                log("opened suspended \(kind.rawValue) in \(env.id)")
                return true
            }
            column.registry.open(spec: spec, env: env, kind: kind)
            log("opened \(kind.rawValue) in \(env.id): \(spec.executable) \(spec.arguments.joined(separator: " ")) (cwd \(spec.cwd))")
            return true
        } catch let error as TerminalSpecError {
            column.showMessage(error.message)
        } catch {
            column.showMessage("\(error)")
        }
        return false
    }

    /// Opens (or finds) the agent tab of session `id` in `env`, selects `env` and brings the window
    /// forward with that tab focused.
    private func openHandedOffAgent(env: Environment, id: String?) {
        let column = windowController.terminalColumn
        log("handed-off agent \(id ?? "default") in \(env.id)")
        if let tab = column.registry.allTerminals.first(where: { $0.envId == env.id && $0.kind == .agent && $0.spec?.session == id }) {
            column.registry.activate(tab)
        } else if !startTab(env: env, kind: .agent, session: id, agent: listedAgent(session: id, in: env)) {
            return
        }
        windowController.select(env.id)
        windowController.showWindow(nil)
        NSApp.activate(ignoringOtherApps: true)
        DispatchQueue.main.async { column.focusActive() }
    }

    @objc func nextTab(_ sender: Any?) { cycleTab(1) }
    @objc func previousTab(_ sender: Any?) { cycleTab(-1) }

    private func cycleTab(_ step: Int) {
        guard let env = windowController.selectedEnvironment else { return }
        windowController.terminalColumn.registry.cycle(envId: env.id, by: step)
        windowController.terminalColumn.focusActive()
    }

    @objc func closeTab(_ sender: Any?) {
        let column = windowController.terminalColumn
        guard let tab = column.activeTab else { return }
        column.registry.close(tab)
        column.focusActive()
    }

    /// A kunj call whose output nobody reads (ending tmux sessions); failures are only logged.
    @discardableResult
    private func runQuietly(_ cli: KunjCLI, _ args: [String], in env: Environment) -> Task<Void, Never> {
        Task.detached {
            do {
                let r = try await cli.runRaw(args, cwd: env.repo.root, stdin: nil, timeout: 30)
                if r.exit != 0 { log("kunj \(args.joined(separator: " ")) exited \(r.exit): \(r.stderr)") }
            } catch {
                log("kunj \(args.joined(separator: " ")): \(error)")
            }
        }
    }

    /// Environment > Close Session (and the sidebar row's menu): closes every tab of the
    /// environment (an unsaved editor asks first) and ends all its shell and agent tmux sessions,
    /// the ones started outside the app too; the row leaves the list of open sessions.
    @objc func closeSession(_ sender: Any?) {
        let env = (sender as? NSMenuItem)?.representedObject as? Environment ?? windowController.selectedEnvironment
        guard let env, kunj != nil else { return }
        let registry = windowController.terminalColumn.registry
        // unsaved editors are asked about once, before anything closes: Cancel leaves every tab
        // and tmux session as it was
        let dirty = registry.tabs(for: env.id).compactMap { $0 as? EditorTab }.filter(\.dirty)
        guard !dirty.isEmpty else { finishClosingSession(env); return }
        let alert = NSAlert()
        alert.messageText = dirty.count == 1 ? "Save changes to \(dirty[0].title)?" : "Save changes to \(dirty.count) files?"
        alert.informativeText = "Closing the session closes its tabs; your changes are lost if you don't save them."
        alert.addButton(withTitle: "Save")
        alert.addButton(withTitle: "Don't Save")
        alert.addButton(withTitle: "Cancel")
        switch alert.runModal() {
        case .alertFirstButtonReturn:
            Task { @MainActor in
                for editor in dirty {
                    // a failed save (it says why) keeps the session open
                    guard await registry.save(editor) else { return }
                }
                self.finishClosingSession(env)
            }
        case .alertSecondButtonReturn:
            finishClosingSession(env)
        default:
            break
        }
    }

    /// Session > Close All Sessions: Close Session for every environment with tabs, after one
    /// confirmation; an unsaved editor stops it.
    @objc func closeAllSessions(_ sender: Any?) {
        guard kunj != nil, let registry = windowController?.terminalColumn.registry else { return }
        var ids: [String] = []
        for tab in registry.allTabs where !ids.contains(tab.envId) { ids.append(tab.envId) }
        let envs = ids.compactMap { store?.environment(id: $0) }
        guard !envs.isEmpty else { return }
        let alert = NSAlert()
        if let dirty = registry.allEditors.first(where: \.dirty) {
            alert.messageText = "Save \(dirty.title) first"
            alert.informativeText = "Closing all sessions closes their editor tabs."
            alert.runModal()
            return
        }
        alert.messageText = "Close all \(envs.count) session\(envs.count == 1 ? "" : "s")?"
        alert.informativeText = "Their tabs close and every shell and agent of those worktrees and containers ends."
        alert.addButton(withTitle: "Close All")
        alert.addButton(withTitle: "Cancel")
        guard alert.runModal() == .alertFirstButtonReturn else { return }
        for env in envs { finishClosingSession(env) }
    }

    /// Closes every tab of the environment without asking (unsaved editors were dealt with), ends
    /// all its tmux sessions and drops it from the open sessions.
    private func finishClosingSession(_ env: Environment) {
        guard let cli = kunj else { return }
        let registry = windowController.terminalColumn.registry
        for tab in registry.tabs(for: env.id) { registry.discard(tab) }
        for args in closeEnvironmentArguments(env: env) { runQuietly(cli, args, in: env) }
        layoutKeeper?.closed(env.id)
        if UserDefaults.standard.string(forKey: Self.selectedEnvironmentKey) == env.id {
            UserDefaults.standard.removeObject(forKey: Self.selectedEnvironmentKey)
        }
        windowController.sessionClosed(env.id)
    }

    /// The user's login shell: `$SHELL`, else the account's, else zsh.
    static var loginShell: String {
        if let s = ProcessInfo.processInfo.environment["SHELL"], !s.isEmpty { return s }
        if let pw = getpwuid(getuid()), let sh = pw.pointee.pw_shell { return String(cString: sh) }
        return "/bin/zsh"
    }

    /// The bundled fonts register through ATSApplicationFontsPath (only inside the .app).
    private func logFonts() {
        for name in ["Inter-Regular", "Inter-Medium", "Inter-SemiBold", "JetBrainsMono-Regular"] {
            log("font \(name): \(NSFont(name: name, size: 12) != nil ? "available" : "missing (system fallback)")")
        }
    }

    // MARK: menus (one function per menu, so later tasks add items in separate places)

    private func buildMenu() -> NSMenu {
        let main = NSMenu()
        for menu in [appMenu(), fileMenu(), editMenu(), viewMenu(), environmentMenu(), tabsMenu(), windowMenu()] {
            let item = NSMenuItem()
            item.submenu = menu
            main.addItem(item)
        }
        return main
    }

    private func appMenu() -> NSMenu {
        let menu = NSMenu(title: "Kunj Workspace")
        menu.addItem(withTitle: "Settings…", action: #selector(showSettings(_:)), keyEquivalent: ",").target = self
        menu.addItem(.separator())
        menu.addItem(withTitle: "Hide Kunj Workspace", action: #selector(NSApplication.hide(_:)), keyEquivalent: "h")
        menu.addItem(.separator())
        menu.addItem(withTitle: "Quit Kunj Workspace", action: #selector(NSApplication.terminate(_:)), keyEquivalent: "q")
        return menu
    }

    // MARK: editor tabs and File > Save

    /// File: Save ⌘S (the active editor tab; ⌘S inside the editor page posts the same save).
    private func fileMenu() -> NSMenu {
        let menu = NSMenu(title: "File")
        let open = menu.addItem(withTitle: "Open Repository…", action: #selector(openRepository(_:)), keyEquivalent: "o")
        open.keyEquivalentModifierMask = [.command, .option]
        open.target = self
        menu.addItem(.separator())
        menu.addItem(withTitle: "Save", action: #selector(saveFile(_:)), keyEquivalent: "s").target = self
        return menu
    }

    @objc func saveFile(_ sender: Any?) {
        let column = windowController.terminalColumn
        guard let editor = column.activeEditor else { return }
        Task { await column.registry.save(editor) }
    }

    /// Edit (or a double-click) in the Changes column opens the file in an editor tab; a save
    /// reloads the column (its counts), since a working-tree edit makes no `git` event.
    private func wireEditors() {
        let column = windowController.terminalColumn
        // a shell or agent tab closed by the user ends its tmux session (quitting keeps them)
        column.registry.onSessionClosed = { [weak self] tab in
            guard let self, let cli = self.kunj, let session = tab.spec?.session,
                  let env = self.store?.environment(id: tab.envId) else { return }
            self.runQuietly(cli, sessionKillArguments(env: env, kind: tab.kind, session: session), in: env)
        }
        let open: (Environment, String) -> Void = { [weak column] env, path in
            guard let column else { return }
            column.showMessage(nil)
            column.registry.openEditor(env: env, path: path) { [weak column] reason in column?.showMessage(reason) }
            DispatchQueue.main.async { column.focusActive() }
        }
        windowController.changesColumn.onEdit = open
        // ⌘-click or F12 on a name in an editor tab or the diff
        column.registry.onDefinition = { [weak self] env, word, path, line in
            self?.goToDefinition(env: env, word: word, fromPath: path, fromLine: line)
        }
        windowController.changesColumn.onDefinition = column.registry.onDefinition
        // a double-click (or Return) on a file in the Files column
        windowController.filesColumn.onOpen = open
        // Show Diff in its row menu: the Changes column (opened when closed) on that file, against the base
        windowController.filesColumn.onShowDiff = { [weak self] env, path in
            guard let self else { return }
            if !self.windowController.changesVisible { self.setViewPreference(Self.showChangesKey, true) }
            self.windowController.changesColumn.showDiff(env: env, path: path)
        }
        windowController.filesColumn.baseName = { [weak self] env in
            self?.windowController.changesColumn.baseName(for: env)
        }
        // a match in the Search panel: in its environment (the selected one, or another worktree or
        // container of the repository when the scope is wider), at its line
        windowController.filesColumn.searchPanel.onOpen = { [weak self, weak column] target, from in
            guard let self, let column else { return }
            let id = target.worktree.map { worktreeId(repo: from.repo.name, path: $0) }
                ?? environmentId(repo: from.repo.name, kind: target.kind, branch: target.branch)
            guard let env = id == from.id ? from : self.store?.environment(id: id) else {
                column.showMessage("\(target.branch) is not in the list of environments")
                return
            }
            if env.id != self.windowController.selectedEnvironment?.id { self.windowController.select(env.id) }
            column.showMessage(nil)
            column.registry.openEditor(env: env, path: target.path,
                                       at: (target.line, target.column, target.length)) { [weak column] reason in
                column?.showMessage(reason)
            }
            DispatchQueue.main.async { column.focusActive() }
        }
        windowController.filesColumn.searchPanel.onEscape = { [weak column] in column?.focusActive() }
        // a ⌘-click on a file path in a terminal, at its line (`token.ts:33`)
        let openAt: (Environment, String, (line: Int, column: Int)?) -> Void = { [weak column] env, path, spot in
            guard let column else { return }
            column.showMessage(nil)
            column.registry.openEditor(env: env, path: path, at: spot.map { ($0.line, $0.column, 0) }) { [weak column] reason in
                column?.showMessage(reason)
            }
            DispatchQueue.main.async { column.focusActive() }
        }
        column.registry.onOpenFile = openAt
        column.registry.onLinkMessage = { [weak column] text in column?.showMessage(text) }
        column.registry.onChooseFile = { [weak self] env, paths, spot in
            self?.linkFileMenu = FileMenu(paths: paths, line: spot?.line) { path in openAt(env, path, spot) }
            self?.linkFileMenu?.show(at: NSEvent.mouseLocation)
        }
        column.registry.onSaved = { [weak windowController] tab in
            windowController?.changesColumn.repoChanged(RepoChange(env: tab.env))
        }
    }

    /// Searches `env` for the declaration of `word` (`kunj search`, see Definition.swift) and opens
    /// it in an editor tab at the name; when several lines could be it, a menu at the pointer lists
    /// them. A word that is not a plain identifier is ignored.
    private func goToDefinition(env: Environment, word: String, fromPath: String?, fromLine: Int?) {
        guard isDefinitionWord(word), let cli = kunj else { return }
        let column = windowController.terminalColumn
        let at = NSEvent.mouseLocation
        Task { @MainActor in
            do {
                let result: SearchJson = try await cli.run(searchArguments(definitionQuery(word), env: env),
                                                           cwd: env.repo.root)
                let found = definitionCandidates(result, word: word, fromPath: fromPath, fromLine: fromLine)
                guard let best = found.first else {
                    column.showMessage("No declaration of \(word) found in \(env.branch)")
                    return
                }
                if definitionIsUnambiguous(found) {
                    self.openDefinition(best, in: env)
                } else {
                    self.definitionMenu = DefinitionMenu(word: word, candidates: found) { [weak self] c in
                        self?.openDefinition(c, in: env)
                    }
                    self.definitionMenu?.show(at: at)
                }
            } catch {
                column.showMessage(searchFailureMessage(error))
            }
        }
    }

    private var definitionMenu: DefinitionMenu?
    private var linkFileMenu: FileMenu?

    private lazy var languageServersMenu = LanguageServersMenu { [weak self] in self?.lsp }

    private func startLanguageServers(cli: KunjCLI) {
        lsp?.stopAll()
        let column = windowController.terminalColumn
        let coordinator = LspCoordinator(cli: cli, registry: column.registry)
        coordinator.onStatus = { [weak self] text in self?.windowController.statusBar.showLanguageServers(text) }
        coordinator.onMemory = { [weak self] memory in self?.windowController.sidebar.lspMemory = memory }
        coordinator.onMessage = { [weak column] text in column?.showMessage(text) }
        column.registry.lsp = coordinator
        coordinator.selectedEnvId = windowController.selectedEnvironment?.id
        lsp = coordinator
    }

    private func openDefinition(_ c: DefinitionCandidate, in env: Environment) {
        let column = windowController.terminalColumn
        column.showMessage(nil)
        column.registry.openEditor(env: env, path: c.path, at: (c.line, c.column, c.length)) { [weak column] reason in
            column?.showMessage(reason)
        }
        DispatchQueue.main.async { column.focusActive() }
    }

    /// Quitting with unsaved editor tabs asks first; true to quit.
    private struct SessionTab {
        let env: Environment
        let kind: TabKind
        let session: String
    }

    /// The open shell and agent tabs that have a tmux session.
    private func sessionTabs() -> [SessionTab] {
        guard let registry = windowController?.terminalColumn.registry else { return [] }
        return registry.allTerminals.compactMap { tab in
            // a suspended tab runs nothing: there is no session to leave running or end
            guard tab.kind == .shell || tab.kind == .agent, !tab.suspended, let session = tab.spec?.session,
                  let env = store?.environment(id: tab.envId) else { return nil }
            return SessionTab(env: env, kind: tab.kind, session: session)
        }
    }

    /// Leave Running (default, and the answer after `QuitSessionsChoice.timeout` seconds), Close
    /// All Sessions, or Cancel; the text counts down.
    private func askAboutSessions(_ sessions: [SessionTab]) -> QuitSessionsChoice {
        let alert = NSAlert()
        alert.messageText = QuitSessionsChoice.message(shells: sessions.filter { $0.kind == .shell }.count,
                                                       agents: sessions.filter { $0.kind == .agent }.count)
        var left = QuitSessionsChoice.timeout
        alert.informativeText = QuitSessionsChoice.detail(secondsLeft: left)
        alert.addButton(withTitle: "Leave Running")
        alert.addButton(withTitle: "Close All Sessions")
        alert.addButton(withTitle: "Cancel")
        let timer = Timer(timeInterval: 1, repeats: true) { timer in
            MainActor.assumeIsolated {
                left -= 1
                if left <= 0 {
                    timer.invalidate()
                    NSApp.stopModal(withCode: .alertFirstButtonReturn)
                } else {
                    alert.informativeText = QuitSessionsChoice.detail(secondsLeft: left)
                }
            }
        }
        RunLoop.main.add(timer, forMode: .modalPanel)
        let response = alert.runModal()
        timer.invalidate()
        switch response {
        case .alertFirstButtonReturn: return .leaveRunning
        case .alertSecondButtonReturn: return .closeAll
        default: return .cancel
        }
    }

    private func confirmQuitWithUnsavedEditors() -> Bool {
        let dirty = windowController?.terminalColumn.registry.allEditors.filter(\.dirty) ?? []
        guard !dirty.isEmpty else { return true }
        let alert = NSAlert()
        alert.alertStyle = .warning
        alert.messageText = dirty.count == 1 ? "\(dirty[0].title) has unsaved changes"
            : "\(dirty.count) files have unsaved changes"
        alert.informativeText = dirty.map(\.path).joined(separator: "\n")
        alert.addButton(withTitle: "Cancel")
        alert.addButton(withTitle: "Quit Without Saving")
        return alert.runModal() == .alertSecondButtonReturn
    }

    private func editMenu() -> NSMenu {
        let menu = NSMenu(title: "Edit")
        menu.addItem(withTitle: "Undo", action: Selector(("undo:")), keyEquivalent: "z")
        menu.addItem(withTitle: "Redo", action: Selector(("redo:")), keyEquivalent: "Z")
        menu.addItem(.separator())
        menu.addItem(withTitle: "Cut", action: #selector(NSText.cut(_:)), keyEquivalent: "x")
        menu.addItem(withTitle: "Copy", action: #selector(NSText.copy(_:)), keyEquivalent: "c")
        menu.addItem(withTitle: "Paste", action: #selector(NSText.paste(_:)), keyEquivalent: "v")
        menu.addItem(withTitle: "Select All", action: #selector(NSText.selectAll(_:)), keyEquivalent: "a")
        return menu
    }

    /// View > Theme: Auto (light ↔ warm with the system), Warm, Light, Graphite.
    private func viewMenu() -> NSMenu {
        let menu = NSMenu(title: "View")
        let themeItem = NSMenuItem(title: "Theme", action: nil, keyEquivalent: "")
        let themes = NSMenu(title: "Theme")
        for choice in ThemeChoice.allCases {
            let item = NSMenuItem(title: choice.title, action: #selector(chooseTheme(_:)), keyEquivalent: "")
            item.target = self
            item.representedObject = choice.rawValue
            themes.addItem(item)
        }
        themeItem.submenu = themes
        menu.addItem(themeItem)
        menu.addItem(.separator())
        menu.addItem(withTitle: "Show Changes", action: #selector(toggleChanges(_:)), keyEquivalent: "C").target = self
        menu.addItem(withTitle: "Show Files", action: #selector(toggleFiles(_:)), keyEquivalent: "E").target = self
        menu.addItem(withTitle: "Find in Files", action: #selector(findInFiles(_:)), keyEquivalent: "F").target = self
        menu.addItem(.separator())
        menu.addItem(withTitle: "Show Repositories Without Sessions", action: #selector(toggleEmptyRepos(_:)),
                     keyEquivalent: "").target = self
        menu.addItem(submenu("Group Sessions By", SidebarGrouping.allCases.map { ($0.title, $0.rawValue) },
                             #selector(chooseSidebarGrouping(_:))))
        menu.addItem(submenu("Sort Sessions By", SidebarSort.allCases.map { ($0.title, $0.rawValue) },
                             #selector(chooseSidebarSort(_:))))
        return menu
    }

    private func submenu(_ title: String, _ choices: [(title: String, value: String)], _ action: Selector) -> NSMenuItem {
        let item = NSMenuItem(title: title, action: nil, keyEquivalent: "")
        let menu = NSMenu(title: title)
        for choice in choices {
            let i = NSMenuItem(title: choice.title, action: action, keyEquivalent: "")
            i.target = self
            i.representedObject = choice.value
            menu.addItem(i)
        }
        item.submenu = menu
        return item
    }

    /// Environment: the header's buttons (Shell ⌘T, Agent ⌘⇧A, Open in VS Code ⌘O, Create PR ⌘⇧P),
    /// Claude Agent and Antigravity Agent ⌘⌥A (worktrees only),
    /// New Session ⌘N, Search ⌘K and Switch to Session ⌘1–9.
    private func environmentMenu() -> NSMenu {
        let menu = NSMenu(title: "Environment")
        menu.addItem(withTitle: "New Shell", action: #selector(openShell(_:)), keyEquivalent: "t").target = self
        menu.addItem(withTitle: "Agent", action: #selector(openAgent(_:)), keyEquivalent: "A").target = self
        menu.addItem(withTitle: "Claude Agent", action: #selector(openClaudeAgent(_:)), keyEquivalent: "").target = self
        let antigravity = menu.addItem(withTitle: "Antigravity Agent", action: #selector(openAntigravityAgent(_:)),
                                       keyEquivalent: "a")
        antigravity.keyEquivalentModifierMask = [.command, .option]
        antigravity.target = self
        menu.addItem(withTitle: "Resume Agent…", action: #selector(resumeAgent(_:)), keyEquivalent: "R").target = self
        menu.addItem(withTitle: "Open in VS Code", action: #selector(openInEditor(_:)), keyEquivalent: "o").target = self
        menu.addItem(withTitle: "Create PR", action: #selector(createPR(_:)), keyEquivalent: "P").target = self
        menu.addItem(.separator())
        menu.addItem(withTitle: "New Session…", action: #selector(newSession(_:)), keyEquivalent: "n").target = self
        let clone = menu.addItem(withTitle: "Clone from GitHub…", action: #selector(cloneFromGitHub(_:)), keyEquivalent: "n")
        clone.keyEquivalentModifierMask = [.command, .option]
        clone.target = self
        menu.addItem(withTitle: "Search Sessions", action: #selector(focusSearch(_:)), keyEquivalent: "k").target = self
        menu.addItem(withTitle: "Suspend Session", action: #selector(toggleSuspended(_:)), keyEquivalent: "U").target = self
        menu.addItem(withTitle: "Close Session", action: #selector(closeSession(_:)), keyEquivalent: "W").target = self
        menu.addItem(withTitle: "Close All Sessions…", action: #selector(closeAllSessions(_:)), keyEquivalent: "").target = self
        // the running language servers, each with Stop (filled when the menu opens)
        let servers = NSMenuItem(title: "Language Servers", action: nil, keyEquivalent: "")
        let serversMenu = NSMenu(title: "Language Servers")
        serversMenu.delegate = languageServersMenu
        servers.submenu = serversMenu
        menu.addItem(servers)
        let switchItem = NSMenuItem(title: "Switch to Session", action: nil, keyEquivalent: "")
        let switches = NSMenu(title: "Switch to Session")
        for n in 1...9 {
            let item = NSMenuItem(title: "Session \(n)", action: #selector(switchSession(_:)), keyEquivalent: "\(n)")
            item.tag = n
            item.target = self
            switches.addItem(item)
        }
        switchItem.submenu = switches
        menu.addItem(switchItem)
        return menu
    }

    /// Tabs: next ⌘⇧], previous ⌘⇧[, close ⌘W.
    private func tabsMenu() -> NSMenu {
        let menu = NSMenu(title: "Tabs")
        menu.addItem(withTitle: "Next Tab", action: #selector(nextTab(_:)), keyEquivalent: "}").target = self
        menu.addItem(withTitle: "Previous Tab", action: #selector(previousTab(_:)), keyEquivalent: "{").target = self
        menu.addItem(.separator())
        menu.addItem(withTitle: "Close Tab", action: #selector(closeTab(_:)), keyEquivalent: "w").target = self
        return menu
    }

    private func windowMenu() -> NSMenu {
        let menu = NSMenu(title: "Window")
        menu.addItem(withTitle: "Minimize", action: #selector(NSWindow.performMiniaturize(_:)), keyEquivalent: "m")
        menu.addItem(withTitle: "Zoom", action: #selector(NSWindow.performZoom(_:)), keyEquivalent: "")
        menu.addItem(.separator())
        menu.addItem(withTitle: "Overview", action: #selector(showOverview(_:)), keyEquivalent: "O").target = self
        menu.addItem(withTitle: "Sessions", action: #selector(showSessions(_:)), keyEquivalent: "S").target = self
        let resourcesItem = menu.addItem(withTitle: "Resources", action: #selector(showResources(_:)), keyEquivalent: "r")
        resourcesItem.keyEquivalentModifierMask = [.command, .option]
        resourcesItem.target = self
        NSApp.windowsMenu = menu
        return menu
    }

    @objc private func chooseTheme(_ sender: NSMenuItem) {
        guard let raw = sender.representedObject as? String, let choice = ThemeChoice(rawValue: raw) else { return }
        ThemeManager.shared.override = nil
        ThemeManager.shared.choice = choice
    }
}

extension AppDelegate: NSMenuItemValidation {
    func validateMenuItem(_ item: NSMenuItem) -> Bool {
        if item.action == #selector(chooseTheme(_:)) {
            item.state = (item.representedObject as? String) == ThemeManager.shared.choice.rawValue ? .on : .off
        }
        let env = windowController?.selectedEnvironment
        switch item.action {
        case #selector(openShell(_:)), #selector(openAgent(_:)):
            return env != nil && kunj != nil && env?.state != .missing && env?.state != .stopped
        case #selector(toggleSuspended(_:)):
            guard let env, kunj != nil, let keeper = layoutKeeper else { item.title = "Suspend Session"; return false }
            let suspended = keeper.isSuspended(env)
            item.title = suspended ? "Resume Session" : "Suspend Session"
            return suspended || canSuspend(env)
        case #selector(openClaudeAgent(_:)), #selector(openAntigravityAgent(_:)), #selector(resumeAgent(_:)):
            return env?.kind == .worktree && kunj != nil && env?.state != .missing
        case #selector(nextTab(_:)), #selector(previousTab(_:)):
            return env.map { windowController.terminalColumn.registry.tabs(for: $0.id).count > 1 } ?? false
        case #selector(closeSession(_:)):
            return kunj != nil && windowController?.selectedEnvironment != nil
        case #selector(closeTab(_:)):
            return windowController?.terminalColumn.activeTab != nil
        case #selector(saveFile(_:)):
            return windowController?.terminalColumn.activeEditor?.loaded == true
        case #selector(openInEditor(_:)):
            guard let env else { return false }
            if case .disabled = runner.plan(env.kind == .container ? .ctOpen : .worktreeOpen, env) { return false }
            return kunj != nil
        case #selector(createPR(_:)):
            guard let env else { return false }
            if case .disabled = runner.plan(.createPR, env) { return false }
            return kunj != nil
        case #selector(newSession(_:)):
            return kunj != nil && !(store?.repos.isEmpty ?? true) && newSessionSheet == nil
        case #selector(closeAllSessions(_:)):
            return kunj != nil && !(windowController?.terminalColumn.registry.allTabs.isEmpty ?? true)
        case #selector(openRepository(_:)):
            return kunj != nil
        case #selector(cloneFromGitHub(_:)):
            return kunj != nil && cloneSheet == nil && newSessionSheet == nil
        case #selector(switchSession(_:)):
            return item.tag <= (windowController?.visibleEnvironmentIds.count ?? 0)
        case #selector(toggleEmptyRepos(_:)):
            item.state = UserDefaults.standard.bool(forKey: Self.showEmptyReposKey) ? .on : .off
            return true
        case #selector(chooseSidebarGrouping(_:)):
            item.state = (item.representedObject as? String) == windowController?.sidebar.grouping.rawValue ? .on : .off
            return true
        case #selector(chooseSidebarSort(_:)):
            item.state = (item.representedObject as? String) == windowController?.sidebar.sort.rawValue ? .on : .off
            return true
        case #selector(toggleChanges(_:)):
            item.title = windowController?.changesVisible == true ? "Hide Changes" : "Show Changes"
            return true
        case #selector(toggleFiles(_:)):
            item.title = windowController?.filesVisible == true ? "Hide Files" : "Show Files"
            return true
        default:
            return true
        }
    }
}

func log(_ s: String) {
    FileHandle.standardError.write(Data(("[workspace] " + s + "\n").utf8))
}
