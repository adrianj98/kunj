import Foundation

/// The sidebar's multi-selection: rows picked with ⌘-click (toggle) and ⇧-click (range), for the
/// bulk row menu (Suspend, Resume, Close, Start/Stop, Delete…). The selected environment (the one
/// the panel shows) is separate: a plain click selects one row and clears the marks.
public struct RowSelection: Equatable, Sendable {
    /// Marked environment ids, in the order they were marked.
    public private(set) var marked: [String] = []
    /// Where a ⇧-click range starts: the last row clicked.
    public private(set) var anchor: String?

    public enum Click: Sendable { case plain, toggle, extend }

    public init(marked: [String] = [], anchor: String? = nil) {
        self.marked = marked
        self.anchor = anchor
    }

    public var isEmpty: Bool { marked.isEmpty }
    public func contains(_ id: String) -> Bool { marked.contains(id) }

    /// A click on `id`. `order` is the rows as the sidebar shows them; `selectedId` is the row the
    /// panel shows, which joins the marks on the first ⌘- or ⇧-click (as in Finder).
    public mutating func click(_ id: String, _ kind: Click, order: [String], selectedId: String?) {
        switch kind {
        case .plain:
            marked = []
            anchor = id
        case .toggle:
            if marked.isEmpty, let selectedId, selectedId != id, order.contains(selectedId) { marked = [selectedId] }
            if let i = marked.firstIndex(of: id) { marked.remove(at: i) } else { marked.append(id) }
            anchor = id
        case .extend:
            let start = anchor.flatMap { order.firstIndex(of: $0) }
                ?? selectedId.flatMap { order.firstIndex(of: $0) }
            guard let start, let end = order.firstIndex(of: id) else {
                marked = [id]
                anchor = id
                return
            }
            // the anchor stays, so a second ⇧-click changes the range rather than growing it
            marked = Array(order[min(start, end)...max(start, end)])
            if anchor == nil { anchor = order[start] }
        }
        if marked.count == 1, marked[0] == selectedId { marked = [] }
    }

    /// Drops ids no longer shown (a deleted worktree, a collapsed repository).
    public mutating func keep(only shown: [String]) {
        let set = Set(shown)
        marked.removeAll { !set.contains($0) }
        if let a = anchor, !set.contains(a) { anchor = nil }
    }

    public mutating func clear() {
        marked = []
        anchor = nil
    }
}

/// Which of the marked environments each bulk action applies to; an empty list leaves the item out.
public struct BulkTargets: Equatable, Sendable {
    public var suspend: [Environment] = []
    public var resume: [Environment] = []
    /// Environments with an open session (tabs in the app) to close.
    public var close: [Environment] = []
    public var startContainers: [Environment] = []
    public var stopContainers: [Environment] = []
    /// Worktrees (never the main one) and containers to delete.
    public var delete: [Environment] = []
    public var all: [Environment] = []

    public init(_ envs: [Environment], isSuspended: (Environment) -> Bool, canSuspend: (Environment) -> Bool,
                isOpen: (Environment) -> Bool) {
        all = envs
        for e in envs {
            if isSuspended(e) { resume.append(e) } else if canSuspend(e) { suspend.append(e) }
            if isOpen(e) || isSuspended(e) { close.append(e) }
            if e.kind == .container {
                if case .run = actionPlan(.ctStop, env: e, worktreeOfSameBranch: nil) { stopContainers.append(e) }
                if case .terminal = actionPlan(.ctStart, env: e, worktreeOfSameBranch: nil) { startContainers.append(e) }
                delete.append(e)
            } else if case .terminal = actionPlan(.worktreeRemove(force: false), env: e, worktreeOfSameBranch: nil) {
                delete.append(e)
            }
        }
    }

    /// "2 worktrees and 1 container", for the delete confirmation.
    public static func describe(_ envs: [Environment]) -> String {
        let w = envs.filter { $0.kind == .worktree }.count, c = envs.count - w
        func n(_ k: Int, _ word: String) -> String { "\(k) \(word)\(k == 1 ? "" : "s")" }
        switch (w, c) {
        case (_, 0): return n(w, "worktree")
        case (0, _): return n(c, "container")
        default: return "\(n(w, "worktree")) and \(n(c, "container"))"
        }
    }

    /// `kunj <args>` (run with `--json`) that deletes `env`, nil when it cannot be deleted.
    public static func deleteArguments(_ env: Environment, force: Bool) -> [String]? {
        let action: EnvAction = env.kind == .container ? .ctRemove(force: force) : .worktreeRemove(force: force)
        guard case .terminal(let args, _, _) = actionPlan(action, env: env, worktreeOfSameBranch: nil) else { return nil }
        return args
    }
}
