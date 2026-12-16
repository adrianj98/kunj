import AppKit
import KunjWorkspaceCore

/// Where the Files column's listing comes from: `DirectoryLister` in the app, `DemoFiles` for `--demo`.
protocol FilesSource: AnyObject {
    /// The entries of one folder ("" for the root), folders first
    func entries(env: Environment, directory: String) async throws -> [DirectoryEntry]
    /// The branch's changed files against its base (working tree included), for the tree's colours
    func changes(env: Environment) async throws -> [String: FileStatus]
    /// What git ignores (files and folders), for the faint rows
    func ignored(env: Environment) async throws -> Set<String>
    /// The ignored folders, for the worktree watcher's filter; nil when git failed (asked again on the watcher's next `watch` of it, a `.gitignore` change or a new folder)
    func ignoredDirectories(env: Environment) async -> [String]?
    /// Create, rename, move, duplicate or delete (the row menu, ⌘⌫, a drag)
    func perform(_ operation: FileOperation, env: Environment) async throws
}

final class FileListerSource: FilesSource {
    let directories: DirectoryLister
    let lister: FileLister
    let diff: DiffService
    let operations: FileOperations
    init(cli: KunjCLI) {
        directories = DirectoryLister(cli: cli); lister = FileLister(cli: cli); diff = DiffService(cli: cli)
        operations = FileOperations(cli: cli)
    }
    func perform(_ operation: FileOperation, env: Environment) async throws { try await operations.perform(operation, env: env) }
    func entries(env: Environment, directory: String) async throws -> [DirectoryEntry] {
        try await directories.list(env: env, directory: directory)
    }
    func changes(env: Environment) async throws -> [String: FileStatus] { try await diff.changedPaths(env: env) }
    func ignored(env: Environment) async throws -> Set<String> { try await lister.ignoredPaths(env: env) }
    func ignoredDirectories(env: Environment) async -> [String]? { try? await lister.ignoredDirectories(env: env) }
}

/// A node of the outline view (it needs objects, and the same object for the same path across
/// `reloadData`, so folders keep their open state). A folder's `children` are nil until it is listed.
private final class FileItem: NSObject {
    let entry: DirectoryEntry
    var children: [FileItem]?
    var loading = false
    init(_ entry: DirectoryEntry) { self.entry = entry }
}

/// The file explorer at the window's right edge (opened with the tab bar's Files pill or View >
/// Show Files ⌘⇧E; closed by default): the Files bar (40 px like the Changes bar: the `Files` and
/// `Search` modes, a `border` hairline under it) over the environment's folder as it is on disk,
/// git or not (`DirectoryLister`: hidden files, ignored folders, nested repositories and empty
/// folders included; folders first). A folder is listed when it is opened. A
/// double-click (or Return) on a file opens it in an editor tab; on a folder opens or closes it.
/// Open folders are kept per environment and listed again on every reload. A file the branch changed against its base (committed,
/// modified or untracked, as the Changes column's `vs base`) is drawn in `green` (added) or `amber`
/// (modified, renamed) with its status letter at the right, and a folder holding one in `amber`
/// with a dot. It reloads when the environment changes and 1 s after a `git` event of its
/// repository or a file event in the worktree (`WorktreeWatcher`); closed, it lists nothing. In Search mode (Find in Files ⌘⇧F) the
/// `SearchPanel` takes the place of the tree.
///
/// The tree also changes the folder (`FileOperations`, plain file operations, never git): the row
/// menu has Open, Show Diff from the base branch (a changed file, in the Changes column), New File…
/// and New Folder… (in the clicked folder, a file's folder, or the root on empty space), Rename…
/// (in place; F2 too), Duplicate, Move to Trash (⌘⌫; a container's files are deleted after a
/// confirmation), Copy Path, Copy Relative Path and Show in Finder (worktrees). Several rows can be
/// selected. Dragging rows onto a folder (or the empty space, the root) moves them, with ⌥ copies
/// them; a worktree's rows drag out as files and files dropped from Finder are copied in. Nothing
/// is overwritten; a failure is a sheet.
///
/// A file being written (a file event of the watched worktree in the last 4 s, `RecentEdits`) has its
/// name pulsing, and so has a closed folder that holds one, so an agent's edits show where they
/// happen; with Reduce Motion the name is steady and underlined instead. Containers have no file
/// events, so nothing pulses there.
final class FilesColumn: NSView, NSOutlineViewDataSource, NSOutlineViewDelegate, NSMenuDelegate, NSTextFieldDelegate {
    enum Mode { case files, search }

    var theme: Theme { didSet { apply() } }
    private(set) var mode = Mode.files
    private(set) var environment: Environment?
    /// Set once kunj is discovered (or by `--demo`).
    var source: FilesSource? { didSet { reload() } }
    var isActive = false {
        didSet {
            guard isActive != oldValue else { return }
            searchPanel.isActive = isActive && mode == .search
            if isActive {
                reload()
            } else {
                pendingReload?.cancel(); pendingReload = nil; generation += 1; reloader.cancelPending()
                stopPulse()
            }
        }
    }
    let searchPanel: SearchPanel
    /// A file was opened (double-click or Return): show it in an editor tab.
    var onOpen: ((Environment, String) -> Void)?
    /// Show Diff in the row menu: the file against the base branch, in the Changes column.
    var onShowDiff: ((Environment, String) -> Void)?
    /// The base branch's name for that menu item (`origin/main`), when the Changes column knows it.
    var baseName: ((Environment) -> String?)?
    /// The × at the bar's right: close the column.
    var onClose: () -> Void = {}
    private let closeButton = BarIconButton(.close, label: "Close Files")
    /// Rows dragged inside the tree carry their path as this type (a worktree's also as a file URL).
    static let dragType = NSPasteboard.PasteboardType("ai.kunj.workspace.file-path")
    /// What the open row menu (or a key) acts on
    private var acting: [FileItem] = []
    private var renameField: NSTextField?
    /// The files written a moment ago, and the timer that pulses their rows (only while there are any)
    private var edits = RecentEdits()
    private var pulseTimer: Timer?
    static let pulsePeriod: TimeInterval = 1.1
    private var renaming: FileItem?

    static let rowHeight: CGFloat = 24
    static let debounce: TimeInterval = 1

    private let bar = FillView(.clear)
    private let barLine = FillView(.clear)
    private let filesTab = HeaderTextButton("Files")
    private let searchTab = HeaderTextButton("Search")
    private let message = makeLabel("", font: Theme.sans(DesignTokens.TypeScale.small), color: .clear)
    private let outline = NSOutlineView()
    private let scroll = NSScrollView()

    private var items: [FileItem] = []
    /// Every listed item by path, to keep the same object across reloads
    private var itemsByPath: [String: FileItem] = [:]
    /// The branch's changes (path → status) and the folders that hold one, from the last listing
    private var changes: [String: FileStatus] = [:]
    private var changedFolders: Set<String> = []
    /// What git ignores, from the last listing
    private var ignored: Set<String> = []
    private var listedId: String?
    private var expanded: [String: Set<String>] = [:]
    private var restoring = false
    private var generation = 0
    private var pendingReload: DispatchWorkItem?
    /// Lists the files, one listing at a time; skipped while the window is hidden.
    private lazy var reloader = SerialReloader { [weak self] in await self?.loadFiles() }

    init(theme: Theme) {
        self.theme = theme
        searchPanel = SearchPanel(theme: theme)
        super.init(frame: .zero)
        translatesAutoresizingMaskIntoConstraints = false
        buildOutline()
        for v in [bar, barLine, scroll, message, searchPanel] as [NSView] { addSubview(v) }
        for v in [filesTab, searchTab, closeButton] as [NSView] { bar.addSubview(v) }
        filesTab.toolTip = "Files (⌘⇧E)"
        searchTab.toolTip = "Search in files (⌘⇧F)"
        filesTab.onPress = { [weak self] in self?.setMode(.files) }
        searchTab.onPress = { [weak self] in self?.setMode(.search) }
        searchPanel.isHidden = true
        closeButton.toolTip = "Close the Files column (⌘⇧E)"
        closeButton.onPress = { [weak self] in self?.onClose() }
        message.alignment = .center
        message.lineBreakMode = .byWordWrapping
        message.maximumNumberOfLines = 4
        NSLayoutConstraint.activate([
            bar.topAnchor.constraint(equalTo: topAnchor),
            bar.leadingAnchor.constraint(equalTo: leadingAnchor),
            bar.trailingAnchor.constraint(equalTo: trailingAnchor),
            bar.heightAnchor.constraint(equalToConstant: DesignTokens.Layout.tabbarHeight),
            filesTab.leadingAnchor.constraint(equalTo: bar.leadingAnchor, constant: 8),
            filesTab.centerYAnchor.constraint(equalTo: bar.centerYAnchor),
            searchTab.leadingAnchor.constraint(equalTo: filesTab.trailingAnchor, constant: 2),
            searchTab.centerYAnchor.constraint(equalTo: bar.centerYAnchor),
            closeButton.trailingAnchor.constraint(equalTo: bar.trailingAnchor, constant: -10),
            closeButton.centerYAnchor.constraint(equalTo: bar.centerYAnchor),
            barLine.topAnchor.constraint(equalTo: bar.bottomAnchor),
            barLine.leadingAnchor.constraint(equalTo: leadingAnchor),
            barLine.trailingAnchor.constraint(equalTo: trailingAnchor),
            barLine.heightAnchor.constraint(equalToConstant: 1),
            scroll.topAnchor.constraint(equalTo: barLine.bottomAnchor),
            scroll.leadingAnchor.constraint(equalTo: leadingAnchor),
            scroll.trailingAnchor.constraint(equalTo: trailingAnchor),
            scroll.bottomAnchor.constraint(equalTo: bottomAnchor),
            message.centerXAnchor.constraint(equalTo: centerXAnchor),
            message.centerYAnchor.constraint(equalTo: centerYAnchor, constant: -20),
            message.leadingAnchor.constraint(greaterThanOrEqualTo: leadingAnchor, constant: 24),
            message.trailingAnchor.constraint(lessThanOrEqualTo: trailingAnchor, constant: -24),
            searchPanel.topAnchor.constraint(equalTo: barLine.bottomAnchor),
            searchPanel.leadingAnchor.constraint(equalTo: leadingAnchor),
            searchPanel.trailingAnchor.constraint(equalTo: trailingAnchor),
            searchPanel.bottomAnchor.constraint(equalTo: bottomAnchor),
        ])
        updateTabs()
        apply()
    }

    /// Files (the tree) or Search; the hidden one stops loading.
    func setMode(_ mode: Mode) {
        guard mode != self.mode else { return }
        self.mode = mode
        updateTabs()
        searchPanel.isActive = isActive && mode == .search
        if mode == .search { searchPanel.focus() } else { reload() }
    }

    private func updateTabs() {
        filesTab.isOn = mode == .files
        searchTab.isOn = mode == .search
        searchPanel.isHidden = mode != .search
        for v in [scroll, message] as [NSView] { v.isHidden = mode != .files }
    }
    required init?(coder: NSCoder) { fatalError() }
    override var isFlipped: Bool { true }

    private func buildOutline() {
        let column = NSTableColumn(identifier: NSUserInterfaceItemIdentifier("file"))
        column.resizingMask = .autoresizingMask
        outline.addTableColumn(column)
        outline.outlineTableColumn = column
        outline.headerView = nil
        outline.style = .plain
        outline.rowHeight = Self.rowHeight
        outline.intercellSpacing = NSSize(width: 0, height: 0)
        outline.indentationPerLevel = 12
        outline.selectionHighlightStyle = .none
        outline.backgroundColor = .clear
        outline.columnAutoresizingStyle = .uniformColumnAutoresizingStyle
        outline.focusRingType = .none
        outline.dataSource = self
        outline.delegate = self
        outline.setAccessibilityLabel("Files")
        outline.target = self
        outline.doubleAction = #selector(activate)
        outline.allowsMultipleSelection = true
        let menu = NSMenu()
        menu.delegate = self
        menu.autoenablesItems = false
        outline.menu = menu
        outline.registerForDraggedTypes([Self.dragType, .fileURL])
        outline.setDraggingSourceOperationMask([.move, .copy], forLocal: true)
        outline.setDraggingSourceOperationMask(.copy, forLocal: false)
        scroll.documentView = outline
        scroll.drawsBackground = false
        scroll.hasVerticalScroller = true
        scroll.autohidesScrollers = true
        scroll.scrollerStyle = .overlay
        scroll.automaticallyAdjustsContentInsets = false
        scroll.contentInsets = NSEdgeInsets(top: 6, left: 0, bottom: 6, right: 0)
        scroll.translatesAutoresizingMaskIntoConstraints = false
    }

    // MARK: inputs

    /// The selected environment. The same one again reloads only when it became available or not.
    func show(_ env: Environment?) {
        let previous = environment
        environment = env
        searchPanel.show(env)
        guard let env else {
            generation += 1
            pendingReload?.cancel()
            finishRename(commit: false)
            setItems([], listed: nil)
            return
        }
        if previous?.id == env.id {
            if previous?.state != env.state || previous?.exists != env.exists || previous?.branch != env.branch {
                scheduleReload()
            }
            return
        }
        stopPulse()
        // a name still being typed belongs to the earlier environment
        finishRename(commit: false)
        setItems([], listed: nil)
        message.stringValue = ""
        reload()
    }

    /// A `git` event, a container status change or a save: reload when it concerns this environment.
    func repoChanged(_ change: RepoChange) {
        guard let env = environment, change.concerns(env) else { return }
        scheduleReload()
    }

    /// The window went off screen or came back: no listings while it is hidden, and one when it is
    /// shown again if anything asked for one meanwhile.
    func windowVisibilityChanged(_ visible: Bool) {
        reloader.isVisible = visible
        if !visible { stopPulse() }
    }

    /// File events of the watched worktree: these files are being written now.
    func filesEdited(_ env: Environment, _ paths: [String]) {
        guard isActive, mode == .files, environment?.id == env.id, window?.occlusionState.contains(.visible) == true else { return }
        edits.touch(paths, at: Date())
        guard pulseTimer == nil, !edits.isEmpty else { return }
        let timer = Timer(timeInterval: 0.05, repeats: true) { [weak self] _ in self?.pulse() }
        RunLoop.main.add(timer, forMode: .common)
        pulseTimer = timer
    }

    private func stopPulse() {
        pulseTimer?.invalidate()
        pulseTimer = nil
        edits = RecentEdits()
        outline.enumerateAvailableRowViews { _, row in
            (self.outline.view(atColumn: 0, row: row, makeIfNecessary: false) as? FileRowView)?.pulse = nil
        }
    }

    /// One frame: the rows of files being written (and closed folders holding one) get the phase, the rest none.
    private func pulse() {
        let now = Date()
        edits.prune(at: now)
        guard !edits.isEmpty else { stopPulse(); return }
        let steady = NSWorkspace.shared.accessibilityDisplayShouldReduceMotion
        let phase = steady ? 1 : 0.5 + 0.5 * sin(now.timeIntervalSinceReferenceDate * 2 * .pi / Self.pulsePeriod)
        outline.enumerateAvailableRowViews { _, row in
            guard let view = self.outline.view(atColumn: 0, row: row, makeIfNecessary: false) as? FileRowView,
                  let item = self.outline.item(atRow: row) as? FileItem else { return }
            let folder = item.entry.isDirectory
            let on = self.edits.isActive(item.entry.path, isDirectory: folder) && !(folder && self.outline.isItemExpanded(item))
            let value: CGFloat? = on ? CGFloat(phase) : nil
            view.steadyPulse = steady
            if view.pulse != value { view.pulse = value }
        }
    }

    private func scheduleReload() {
        guard isActive, mode == .files else { return }
        pendingReload?.cancel()
        // the same environment: a listing already running may finish and apply
        let work = DispatchWorkItem { [weak self] in
            guard let self, self.isActive, self.mode == .files else { return }
            self.pendingReload = nil
            self.reloader.request()
        }
        pendingReload = work
        DispatchQueue.main.asyncAfter(deadline: .now() + Self.debounce, execute: work)
    }

    /// The environment changed (or the column opened): a listing still running for the earlier one is
    /// not applied.
    private func reload() {
        pendingReload?.cancel()
        pendingReload = nil
        guard isActive, mode == .files, environment != nil, source != nil else { return }
        generation += 1
        if items.isEmpty { message.stringValue = "Loading files…" }
        reloader.request()
    }

    /// Lists the root and every open folder again (concurrently), reusing the items of paths still
    /// there so open folders stay open; an open folder that is gone is forgotten.
    private func loadFiles() async {
        guard isActive, mode == .files, let env = environment, let source else { return }
        let gen = generation
        // only folders the tree shows open: every ancestor open too (one under a closed folder
        // waits until that folder is opened, so a deleted one is never listed again and again)
        let saved = expanded[env.id] ?? []
        let open = saved.filter { path in
            var parent = (path as NSString).deletingLastPathComponent
            while !parent.isEmpty {
                if !saved.contains(parent) { return false }
                parent = (parent as NSString).deletingLastPathComponent
            }
            return true
        }
        do {
            // the colours are extra: without a base or on a failure the tree is still listed
            async let changed: [String: FileStatus]? = try? await source.changes(env: env)
            async let ignoredPaths: Set<String>? = try? await source.ignored(env: env)
            async let folders: [String: [DirectoryEntry]] = withTaskGroup(of: (String, [DirectoryEntry]?).self) { group in
                for path in open { group.addTask { (path, try? await source.entries(env: env, directory: path)) } }
                var out: [String: [DirectoryEntry]] = [:]
                for await (path, entries) in group { if let entries { out[path] = entries } }
                return out
            }
            let root = try await source.entries(env: env, directory: "")
            let changes = await changed ?? [:]
            let ignored = await ignoredPaths ?? []
            let listed = await folders
            guard gen == generation else { return }
            // a name is being typed over a row: list again afterwards
            if renameField != nil { scheduleReload(); return }
            self.changes = changes
            changedFolders = foldersWithChanges(changes)
            self.ignored = ignored
            // forget an open folder only when its parent was listed without it: a failed listing
            // (a transient `kunj ct exec` error) keeps it, and folders opened meanwhile are kept
            for path in open where listed[path] == nil {
                let parent = (path as NSString).deletingLastPathComponent
                let siblings = parent.isEmpty ? root : listed[parent]
                if let siblings, !siblings.contains(where: { $0.path == path }) { expanded[env.id]?.remove(path) }
            }
            let previous = listedId == env.id ? itemsByPath : [:]
            var byPath: [String: FileItem] = [:]
            func build(_ entries: [DirectoryEntry]) -> [FileItem] {
                entries.map { entry in
                    let item = previous[entry.path].flatMap { $0.entry == entry ? $0 : nil } ?? FileItem(entry)
                    item.children = entry.isDirectory ? listed[entry.path].map(build) : nil
                    item.loading = false
                    byPath[entry.path] = item
                    return item
                }
            }
            let items = build(root)
            itemsByPath = byPath
            message.stringValue = root.isEmpty ? "Empty folder" : ""
            setItems(items, listed: env.id)
        } catch {
            guard gen == generation else { return }
            setItems([], listed: nil)
            switch error {
            case let e as DiffError: message.stringValue = e.description
            case let e as KunjCLIError: message.stringValue = e.message
            default: message.stringValue = error.localizedDescription
            }
        }
    }

    /// A folder was opened before it was listed: list it, then open the folders under it that were
    /// open before. On a failure it closes again unlisted (still remembered as open), so opening it
    /// or the next reload tries again.
    private func loadChildren(_ item: FileItem) {
        guard item.children == nil, !item.loading, let env = environment, let source, listedId == env.id else { return }
        item.loading = true
        let gen = generation
        Task { @MainActor [weak self] in
            let entries = try? await source.entries(env: env, directory: item.entry.path)
            guard let self, gen == self.generation, self.itemsByPath[item.entry.path] === item else { return }
            item.loading = false
            guard let entries else {
                self.restoring = true
                self.outline.collapseItem(item)
                self.restoring = false
                return
            }
            let children = entries.map(FileItem.init)
            for child in children { self.itemsByPath[child.entry.path] = child }
            item.children = children
            self.restoring = true
            self.outline.reloadItem(item, reloadChildren: true)
            if let open = self.expanded[env.id] { self.expandSaved(children, open) }
            self.restoring = false
        }
    }

    private func setItems(_ items: [FileItem], listed id: String?) {
        self.items = items
        listedId = id
        if id == nil { itemsByPath = [:] }
        restoring = true
        outline.reloadData()
        if let id, let open = expanded[id] { expandSaved(items, open) }
        restoring = false
    }

    private func expandSaved(_ items: [FileItem], _ open: Set<String>) {
        for item in items where item.entry.isDirectory && open.contains(item.entry.path) {
            outline.expandItem(item)
            if let children = item.children { expandSaved(children, open) }
        }
    }

    @objc private func activate() {
        let row = outline.clickedRow >= 0 ? outline.clickedRow : outline.selectedRow
        guard row >= 0, let item = outline.item(atRow: row) as? FileItem, let env = environment else { return }
        if item.entry.isDirectory {
            if outline.isItemExpanded(item) { outline.collapseItem(item) } else { outline.expandItem(item) }
        } else {
            onOpen?(env, item.entry.path)
        }
    }

    override func keyDown(with event: NSEvent) {
        let selection = outline.selectedRowIndexes.compactMap { outline.item(atRow: $0) as? FileItem }
        if event.keyCode == 36 || event.keyCode == 76 {
            activate()
        } else if event.keyCode == 51, event.modifierFlags.contains(.command), !selection.isEmpty {
            acting = selection
            deletePicked()
        } else if event.keyCode == 120, selection.count == 1 {
            beginRename(selection[0])
        } else {
            super.keyDown(with: event)
        }
    }

    // MARK: row menu

    func menuNeedsUpdate(_ menu: NSMenu) {
        menu.removeAllItems()
        acting = []
        guard let env = environment, listedId == env.id, source != nil else { return }
        // the clicked row when it is outside the selection, else the selection; none on empty space
        let clicked = outline.clickedRow
        var rows = IndexSet()
        if clicked >= 0 { rows = outline.selectedRowIndexes.contains(clicked) ? outline.selectedRowIndexes : IndexSet(integer: clicked) }
        acting = rows.compactMap { outline.item(atRow: $0) as? FileItem }
        let one = acting.count == 1 ? acting[0] : nil
        func add(_ title: String, _ action: Selector, enabled: Bool = true) {
            let item = NSMenuItem(title: title, action: action, keyEquivalent: "")
            item.target = self
            item.isEnabled = enabled
            menu.addItem(item)
        }
        if let one, !one.entry.isDirectory {
            add("Open", #selector(openPicked))
            add("Show Diff from \(baseName?(env) ?? "Base Branch")", #selector(showDiffPicked),
                enabled: changes[one.entry.path] != nil)
            menu.addItem(.separator())
        }
        add("New File…", #selector(newFile))
        add("New Folder…", #selector(newFolder))
        if !acting.isEmpty {
            menu.addItem(.separator())
            if one != nil {
                add("Rename…", #selector(renamePicked))
                add("Duplicate", #selector(duplicatePicked))
            }
            add(env.kind == .worktree ? "Move to Trash" : "Delete…", #selector(deletePicked))
            menu.addItem(.separator())
            add(acting.count == 1 ? "Copy Path" : "Copy Paths", #selector(copyPath))
            add(acting.count == 1 ? "Copy Relative Path" : "Copy Relative Paths", #selector(copyRelativePath))
        }
        if env.kind == .worktree {
            if acting.isEmpty { menu.addItem(.separator()) }
            add("Show in Finder", #selector(showInFinder))
        }
    }

    @objc private func openPicked() {
        guard let env = environment, let item = acting.first else { return }
        onOpen?(env, item.entry.path)
    }

    @objc private func showDiffPicked() {
        guard let env = environment, let item = acting.first else { return }
        onShowDiff?(env, item.entry.path)
    }

    /// New items go in the picked folder, next to a picked file, or in the root.
    private func pickedFolder() -> String {
        guard let item = acting.first else { return "" }
        return item.entry.isDirectory ? item.entry.path : (item.entry.path as NSString).deletingLastPathComponent
    }

    @objc private func newFile() { create(folder: false) }
    @objc private func newFolder() { create(folder: true) }

    private func create(folder isFolder: Bool) {
        guard let env = environment, let window else { return }
        let parent = pickedFolder()
        let alert = NSAlert()
        alert.messageText = isFolder ? "New Folder" : "New File"
        alert.informativeText = "In \(parent.isEmpty ? "the root of \(env.branch)" : parent). A name like a/b makes the folders on the way."
        let field = NSTextField(frame: NSRect(x: 0, y: 0, width: 260, height: 24))
        field.placeholderString = isFolder ? "folder" : "file.ts"
        alert.accessoryView = field
        alert.addButton(withTitle: "Create")
        alert.addButton(withTitle: "Cancel")
        alert.window.initialFirstResponder = field
        alert.beginSheetModal(for: window) { [weak self] response in
            guard let self, response == .alertFirstButtonReturn else { return }
            let name = field.stringValue.trimmingCharacters(in: .whitespaces)
            if let problem = fileNameProblem(name, allowFolders: true) { self.fail(problem); return }
            let path = parent.isEmpty ? name : parent + "/" + name
            self.run([isFolder ? .createFolder(path) : .createFile(path)]) { [weak self] in
                guard let self else { return }
                // show it: every folder down to it open
                var open = isFolder ? path : (path as NSString).deletingLastPathComponent
                while !open.isEmpty {
                    self.expanded[env.id, default: []].insert(open)
                    open = (open as NSString).deletingLastPathComponent
                }
                if !isFolder { self.onOpen?(env, path) }
            }
        }
    }

    @objc private func renamePicked() {
        if let item = acting.first { beginRename(item) }
    }

    /// A text field over the row, the name selected up to its extension. Return or a click
    /// elsewhere renames, Esc leaves it.
    private func beginRename(_ item: FileItem) {
        let row = outline.row(forItem: item)
        guard row >= 0, renameField == nil, environment != nil else { return }
        outline.scrollRowToVisible(row)
        let cell = outline.frameOfCell(atColumn: 0, row: row)
        let field = NSTextField(string: item.entry.name)
        field.frame = NSRect(x: cell.minX + 2, y: (cell.midY - 10).rounded(), width: max(40, cell.width - 6), height: 20)
        field.font = Theme.sans(DesignTokens.TypeScale.small)
        field.isBordered = false
        field.drawsBackground = true
        field.backgroundColor = theme.color(\.bg)
        field.textColor = theme.color(\.text)
        field.focusRingType = .default
        field.cell?.usesSingleLineMode = true
        field.cell?.isScrollable = true
        field.delegate = self
        field.setAccessibilityLabel("Name")
        outline.addSubview(field)
        renameField = field
        renaming = item
        window?.makeFirstResponder(field)
        let name = item.entry.name as NSString
        let stem = item.entry.isDirectory || name.pathExtension.isEmpty ? name.length : (name.deletingPathExtension as NSString).length
        field.currentEditor()?.selectedRange = NSRange(location: 0, length: stem == 0 ? name.length : stem)
    }

    func controlTextDidEndEditing(_ notification: Notification) {
        finishRename(commit: true)
    }

    func control(_ control: NSControl, textView: NSTextView, doCommandBy selector: Selector) -> Bool {
        guard selector == #selector(NSResponder.cancelOperation(_:)) else { return false }
        finishRename(commit: false)
        return true
    }

    private func finishRename(commit: Bool) {
        guard let field = renameField, let item = renaming else { return }
        // first: taking the field away ends its editing once more
        renameField = nil
        renaming = nil
        let name = field.stringValue.trimmingCharacters(in: .whitespaces)
        field.removeFromSuperview()
        window?.makeFirstResponder(outline)
        guard commit, name != item.entry.name else { return }
        if let problem = fileNameProblem(name) { fail(problem); return }
        let parent = (item.entry.path as NSString).deletingLastPathComponent
        move([(item.entry.path, parent.isEmpty ? name : parent + "/" + name)])
    }

    @objc private func duplicatePicked() {
        guard let item = acting.first else { return }
        let parent = (item.entry.path as NSString).deletingLastPathComponent
        let name = duplicateName(of: item.entry.name, isDirectory: item.entry.isDirectory, taken: names(in: parent))
        run([.copy(from: item.entry.path, to: parent.isEmpty ? name : parent + "/" + name)])
    }

    /// The names the tree has listed in a folder ("" for the root); empty when it is not listed.
    private func names(in folder: String) -> Set<String> {
        Set((folder.isEmpty ? items : itemsByPath[folder]?.children ?? []).map(\.entry.name))
    }

    @objc private func deletePicked() {
        guard let env = environment else { return }
        let paths = topLevelPaths(acting.map(\.entry.path))
        guard !paths.isEmpty else { return }
        let operations = paths.map(FileOperation.delete)
        // a worktree's files go to the Trash and can be put back; a container's are gone
        guard env.kind == .container, let window else { run(operations); return }
        let alert = NSAlert()
        alert.alertStyle = .warning
        alert.messageText = paths.count == 1 ? "Delete “\(paths[0])”?" : "Delete \(paths.count) items?"
        alert.informativeText = "This removes \(paths.count == 1 ? "it" : "them") from the container. It cannot be undone."
        alert.addButton(withTitle: "Delete").hasDestructiveAction = true
        alert.addButton(withTitle: "Cancel")
        alert.beginSheetModal(for: window) { [weak self] response in
            if response == .alertFirstButtonReturn { self?.run(operations) }
        }
    }

    @objc private func copyPath() {
        guard let env = environment else { return }
        let root = env.kind == .worktree ? (env.path ?? "") : "/workspace"
        copy(acting.map { (root as NSString).appendingPathComponent($0.entry.path) })
    }

    @objc private func copyRelativePath() { copy(acting.map(\.entry.path)) }

    private func copy(_ lines: [String]) {
        NSPasteboard.general.clearContents()
        NSPasteboard.general.setString(lines.joined(separator: "\n"), forType: .string)
    }

    /// The picked rows selected in a Finder window; the worktree's folder with none.
    @objc private func showInFinder() {
        guard let env = environment, env.kind == .worktree, let root = env.path else { return }
        let urls = acting.map { URL(fileURLWithPath: root).appendingPathComponent($0.entry.path) }
        if urls.isEmpty {
            NSWorkspace.shared.selectFile(nil, inFileViewerRootedAtPath: root)
        } else {
            NSWorkspace.shared.activateFileViewerSelecting(urls)
        }
    }

    // MARK: changing files

    /// Runs the operations in order, stopping at the first that fails (a sheet says why), then
    /// lists again. `done` runs first when all of them worked.
    private func run(_ operations: [FileOperation], done: (() -> Void)? = nil) {
        guard let env = environment, let source, !operations.isEmpty else { return }
        Task { @MainActor [weak self] in
            var failure: String?
            for operation in operations {
                do {
                    try await source.perform(operation, env: env)
                } catch {
                    failure = (error as? FileOperationError)?.description ?? error.localizedDescription
                    break
                }
            }
            guard let self else { return }
            if let failure { self.fail(failure) } else { done?() }
            if self.environment?.id == env.id { self.reload() }
        }
    }

    /// Renames and moves; open folders stay open under their new path.
    private func move(_ pairs: [(from: String, to: String)], opening folder: String? = nil) {
        guard let env = environment else { return }
        run(pairs.map { .move(from: $0.from, to: $0.to) }) { [weak self] in
            guard let self else { return }
            var open = self.expanded[env.id] ?? []
            for pair in pairs { open = Set(open.map { remappedPath($0, from: pair.from, to: pair.to) }) }
            if let folder, !folder.isEmpty { open.insert(folder) }
            self.expanded[env.id] = open
        }
    }

    private func fail(_ text: String) {
        guard let window else { return }
        let alert = NSAlert()
        alert.alertStyle = .warning
        alert.messageText = text
        alert.beginSheetModal(for: window)
    }

    // MARK: drag and drop

    func outlineView(_ outlineView: NSOutlineView, pasteboardWriterForItem item: Any) -> NSPasteboardWriting? {
        guard let item = item as? FileItem, let env = environment, renameField == nil else { return nil }
        let board = NSPasteboardItem()
        board.setString(item.entry.path, forType: Self.dragType)
        if env.kind == .worktree, let root = env.path {
            board.setString(URL(fileURLWithPath: root).appendingPathComponent(item.entry.path).absoluteString, forType: .fileURL)
        }
        return board
    }

    /// The tree's own rows on the pasteboard (nil: a drag from elsewhere), without those inside another.
    private func draggedPaths(_ info: NSDraggingInfo) -> [String]? {
        guard (info.draggingSource as? NSOutlineView) === outline else { return nil }
        return topLevelPaths(info.draggingPasteboard.pasteboardItems?.compactMap { $0.string(forType: Self.dragType) } ?? [])
    }

    private func droppedFiles(_ info: NSDraggingInfo) -> [URL] {
        info.draggingPasteboard.readObjects(forClasses: [NSURL.self], options: [.urlReadingFileURLsOnly: true]) as? [URL] ?? []
    }

    func outlineView(_ outlineView: NSOutlineView, validateDrop info: NSDraggingInfo, proposedItem item: Any?,
                     proposedChildIndex index: Int) -> NSDragOperation {
        guard let env = environment, listedId == env.id, source != nil else { return [] }
        // on a folder or among its entries: that folder; on a file: the folder it is in; else the root
        var folder = item as? FileItem
        if let file = folder, !file.entry.isDirectory { folder = outlineView.parent(forItem: file) as? FileItem }
        let target = folder?.entry.path ?? ""
        let operation: NSDragOperation
        if let paths = draggedPaths(info) {
            // ⌥ leaves only copy in the mask
            let copying = info.draggingSourceOperationMask == .copy
            let fits = paths.contains { path in
                copying ? target != path && !target.hasPrefix(path + "/") : moveDestination(of: path, into: target) != nil
            }
            guard fits else { return [] }
            operation = copying ? .copy : .move
        } else {
            guard env.kind == .worktree, !droppedFiles(info).isEmpty else { return [] }
            operation = .copy
        }
        outlineView.setDropItem(folder, dropChildIndex: NSOutlineViewDropOnItemIndex)
        return operation
    }

    func outlineView(_ outlineView: NSOutlineView, acceptDrop info: NSDraggingInfo, item: Any?, childIndex index: Int) -> Bool {
        guard let env = environment else { return false }
        let target = (item as? FileItem)?.entry.path ?? ""
        func inTarget(_ name: String) -> String { target.isEmpty ? name : target + "/" + name }
        let reveal: () -> Void = { [weak self] in
            if !target.isEmpty { self?.expanded[env.id, default: []].insert(target) }
        }
        guard let paths = draggedPaths(info) else {
            let files = droppedFiles(info)
            guard env.kind == .worktree, !files.isEmpty else { return false }
            run(files.map { .importItem(source: $0.path, to: inTarget($0.lastPathComponent)) }, done: reveal)
            return true
        }
        if info.draggingSourceOperationMask == .copy {
            var taken = names(in: target)
            let copies: [FileOperation] = paths.filter { target != $0 && !target.hasPrefix($0 + "/") }.map { path in
                var name = (path as NSString).lastPathComponent
                if taken.contains(name) {
                    name = duplicateName(of: name, isDirectory: itemsByPath[path]?.entry.isDirectory ?? false, taken: taken)
                }
                taken.insert(name)
                return .copy(from: path, to: inTarget(name))
            }
            run(copies, done: reveal)
            return !copies.isEmpty
        }
        let moves = paths.compactMap { path in moveDestination(of: path, into: target).map { (from: path, to: $0) } }
        move(moves, opening: target)
        return !moves.isEmpty
    }

    // MARK: outline

    func outlineView(_ outlineView: NSOutlineView, numberOfChildrenOfItem item: Any?) -> Int {
        guard let item = item as? FileItem else { return items.count }
        return item.children?.count ?? 0
    }

    func outlineView(_ outlineView: NSOutlineView, child index: Int, ofItem item: Any?) -> Any {
        guard let item = item as? FileItem else { return items[index] }
        return item.children?[index] ?? items[index]
    }

    func outlineView(_ outlineView: NSOutlineView, isItemExpandable item: Any) -> Bool {
        (item as? FileItem)?.entry.isDirectory ?? false
    }

    func outlineView(_ outlineView: NSOutlineView, viewFor tableColumn: NSTableColumn?, item: Any) -> NSView? {
        guard let item = item as? FileItem else { return nil }
        let id = NSUserInterfaceItemIdentifier("FileRow")
        let view = (outlineView.makeView(withIdentifier: id, owner: nil) as? FileRowView) ?? {
            let v = FileRowView(theme: theme)
            v.identifier = id
            return v
        }()
        view.theme = theme
        view.status = item.entry.isDirectory ? nil : changes[item.entry.path]
        view.holdsChanges = item.entry.isDirectory && changedFolders.contains(item.entry.path)
        view.ignored = isIgnored(item.entry.path, in: ignored)
        view.node = item.entry
        view.pulse = nil
        view.selected = outlineView.selectedRowIndexes.contains(outlineView.row(forItem: item))
        return view
    }

    func outlineViewSelectionDidChange(_ notification: Notification) {
        markSelection()
    }

    func outlineViewItemDidExpand(_ notification: Notification) {
        remember(notification, open: true)
        if let item = notification.userInfo?["NSObject"] as? FileItem { loadChildren(item) }
    }
    func outlineViewItemDidCollapse(_ notification: Notification) { remember(notification, open: false) }

    private func remember(_ notification: Notification, open: Bool) {
        guard !restoring, let id = listedId,
              let item = notification.userInfo?["NSObject"] as? FileItem else { return }
        if open { expanded[id, default: []].insert(item.entry.path) } else { expanded[id]?.remove(item.entry.path) }
    }

    private func markSelection() {
        outline.enumerateAvailableRowViews { _, row in
            (self.outline.view(atColumn: 0, row: row, makeIfNecessary: false) as? FileRowView)?.selected =
                self.outline.selectedRowIndexes.contains(row)
        }
    }

    private func apply() {
        bar.color = theme.color(\.bg)
        barLine.color = theme.color(\.border)
        filesTab.theme = theme
        searchTab.theme = theme
        searchPanel.theme = theme
        closeButton.color = theme.color(\.muted)
        closeButton.hoverFill = theme.color(\.raised)
        message.textColor = theme.color(\.muted)
        outline.reloadData()
        if let id = listedId, let open = expanded[id] {
            restoring = true
            expandSaved(items, open)
            restoring = false
        }
    }
}

/// One row of the Files column (24 px): the name in sans 12 (`text` when selected, else `text2`;
/// folders in `muted`, ignored entries and everything inside them in `faint`; a changed file in `green` (added) or `amber`
/// with its letter in mono 10 at the right, a folder holding changes in `amber` with a 5 px dot),
/// truncated with an ellipsis; the selected row is filled with `raised`, radius
/// 5, inset 6 px. Drawn in draw(_:) so cacheDisplay renders it.
private final class FileRowView: NSTableCellView {
    var node: DirectoryEntry? {
        didSet {
            needsDisplay = true
            toolTip = node.map { n in
                status.map { s in "\(n.path) (\(Self.word(s)) on this branch)" }
                    ?? (holdsChanges ? "\(n.path) (holds changes)" : ignored ? "\(n.path) (ignored by git)" : n.path)
            }
            setAccessibilityLabel(node.map { n in status.map { "\(n.name), \(Self.word($0))" } ?? n.name })
        }
    }
    /// Set before `node`: the file's change on the branch
    var status: FileStatus?
    /// Set before `node`: a folder with a changed file inside
    var holdsChanges = false
    /// Set before `node`: git ignores it (or it is inside an ignored folder, or `.git`)
    var ignored = false
    var selected = false { didSet { needsDisplay = true } }
    /// The file is being written: 0…1, how bright its name is in this frame; nil when it is not
    var pulse: CGFloat? { didSet { needsDisplay = true } }
    /// Reduce Motion: no pulsing, the name is underlined
    var steadyPulse = false
    var theme: Theme { didSet { needsDisplay = true } }

    init(theme: Theme) {
        self.theme = theme
        super.init(frame: .zero)
    }
    required init?(coder: NSCoder) { fatalError() }
    override var isFlipped: Bool { true }
    override func accessibilityRole() -> NSAccessibility.Role? { .row }

    override func draw(_ dirtyRect: NSRect) {
        guard let node else { return }
        if selected {
            theme.color(\.raised).setFill()
            let r = DesignTokens.Radius.control
            NSBezierPath(roundedRect: bounds.insetBy(dx: 2, dy: 1), xRadius: r, yRadius: r).fill()
        }
        let style = NSMutableParagraphStyle()
        style.lineBreakMode = .byTruncatingTail
        let changeColor: NSColor? = status.map {
            $0 == .added ? theme.color(\.green) : $0 == .deleted ? theme.color(\.red) : theme.color(\.amber)
        } ?? (holdsChanges ? theme.color(\.amber) : nil)
        var color = changeColor ?? (selected ? theme.color(\.text)
            : theme.color(ignored ? \.faint : node.isDirectory ? \.muted : \.text2))
        // being written: the name breathes between a quarter and full strength of the accent colour
        if let pulse {
            color = (changeColor ?? theme.color(\.amber)).withAlphaComponent(steadyPulse ? 1 : 0.25 + 0.75 * pulse)
        }
        // the status letter (or a folder's dot) at the right
        var right = bounds.width - 10
        if let status, let changeColor {
            let attrs: [NSAttributedString.Key: Any] = [
                .font: Theme.mono(10), .foregroundColor: changeColor,
            ]
            let size = (status.rawValue as NSString).size(withAttributes: attrs)
            right -= ceil(size.width)
            (status.rawValue as NSString).draw(at: NSPoint(x: right, y: (bounds.midY - size.height / 2).rounded()),
                                               withAttributes: attrs)
            right -= 6
        } else if holdsChanges, let changeColor {
            changeColor.withAlphaComponent(0.8).setFill()
            right -= 5
            NSBezierPath(ovalIn: NSRect(x: right, y: (bounds.midY - 2.5).rounded(), width: 5, height: 5)).fill()
            right -= 6
        }
        var attrs: [NSAttributedString.Key: Any] = [
            .font: Theme.sans(DesignTokens.TypeScale.small), .foregroundColor: color, .paragraphStyle: style,
        ]
        if pulse != nil, steadyPulse { attrs[.underlineStyle] = NSUnderlineStyle.single.rawValue }
        let h = ceil((node.name as NSString).size(withAttributes: attrs).height)
        (node.name as NSString).draw(
            with: NSRect(x: 6, y: (bounds.midY - h / 2).rounded(), width: max(0, right - 6), height: h),
            options: [.usesLineFragmentOrigin, .truncatesLastVisibleLine], attributes: attrs)
    }

    private static func word(_ s: FileStatus) -> String {
        switch s {
        case .added: return "added"
        case .modified: return "modified"
        case .deleted: return "deleted"
        case .renamed: return "renamed"
        }
    }
}
