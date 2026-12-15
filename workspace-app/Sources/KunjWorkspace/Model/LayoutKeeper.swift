import Foundation
import KunjWorkspaceCore

/// Keeps `~/.kunj/<repo>/workspace.json` in step with the open tabs and the environments'
/// `lastActivity`: an environment's tabs are restored the first time it is selected in a session
/// (once it can run them), and saved on every change of its tabs after that, never before, so a
/// stopped container selected before it starts keeps its saved tabs. `lastActivity` is bumped when
/// a listing shows the environment changed and when one of its tabs gets input.
@MainActor
final class LayoutKeeper {
    let layouts: LayoutStore
    /// The environment of an id, from the store.
    var environment: (String) -> Environment? = { _ in nil }
    /// The tabs of an environment, in order, and the active one (the registry's).
    var tabs: (String) -> (tabs: [SavedTab], active: Int?) = { _ in ([], nil) }
    /// Opens a restored tab (a refused spec opens nothing); called in the saved order. `suspended`:
    /// a tab without a process, until Resume Session.
    var open: (Environment, SavedTab, _ suspended: Bool) -> Void = { _, _, _ in }
    /// Whether an environment has suspended tabs open (the registry's).
    var hasSuspendedTabs: (String) -> Bool = { _ in false }
    /// Makes the environment's `index`th tab active once its tabs are restored.
    var activate: (String, Int) -> Void = { _, _ in }
    /// A `lastActivity` changed (the sidebar refreshes its times).
    var onActivity: () -> Void = {}

    /// Environments whose saved tabs were restored (or that had none) in this session.
    private var restored: Set<String> = []
    private var tracker = ActivityTracker()
    private var lastInputBump: [String: Date] = [:]
    /// Input bumps closer together than this are dropped: the sidebar shows `now` for 45 s anyway.
    private static let inputBumpInterval: TimeInterval = 5

    init(layouts: LayoutStore = LayoutStore()) {
        self.layouts = layouts
    }

    func lastActivity(_ envId: String) -> Date? {
        guard let env = environment(envId) else { return nil }
        return layouts.layout(repo: env.repo.dirName, fallback: env.repo.name).branches[key(env)]?.lastActivity
    }

    /// The environment was selected (or the store changed while it is): restores its saved tabs
    /// the first time it can run them.
    func selected(_ env: Environment?) {
        guard let env, !restored.contains(env.id) else { return }
        guard let entry = layouts.layout(repo: env.repo.dirName, fallback: env.repo.name).branches[key(env)] else {
            restored.insert(env.id)
            return
        }
        guard let plan = restorePlan(entry, env: env, kinds: [.shell, .agent, .editor]) else { return }
        restored.insert(env.id)
        let before = tabs(env.id).tabs.count
        for (i, tab) in plan.tabs.enumerated() { open(env, tab, plan.suspended.contains(i)) }
        if let active = plan.active, before + active < tabs(env.id).tabs.count {
            activate(env.id, before + active)
        }
        log("restored \(plan.tabs.count) tab(s) in \(env.id)")
        tabsChanged(env.id)
    }

    /// The registry's tabs of `envId` changed: saved once the environment was restored.
    func tabsChanged(_ envId: String) {
        guard restored.contains(envId), let env = environment(envId) else { return }
        let open = tabs(envId)
        let saved = tabsToSave(open.tabs, active: open.active)
        let suspended = hasSuspendedTabs(envId)
        let entry = layouts.layout(repo: env.repo.dirName, fallback: env.repo.name).branches[key(env)]
        guard entry?.tabs != saved.tabs || entry?.active != saved.active || (entry?.suspended ?? false) != suspended else { return }
        layouts.update(repo: env.repo.dirName, fallback: env.repo.name, key: key(env)) {
            $0.tabs = saved.tabs
            $0.active = saved.active
            $0.suspended = suspended
        }
    }

    /// Whether the environment's session is suspended: its open tabs once restored, else the layout file.
    func isSuspended(_ env: Environment) -> Bool {
        if restored.contains(env.id) { return hasSuspendedTabs(env.id) }
        return layoutSuspended(layouts.layout(repo: env.repo.dirName, fallback: env.repo.name).branches[key(env)], env: env)
    }

    /// Close All Sessions on quit: these environments' tabs come back suspended next time.
    func markSuspended(_ envIds: [String]) {
        for id in Set(envIds) {
            guard let env = environment(id) else { continue }
            layouts.update(repo: env.repo.dirName, fallback: env.repo.name, key: key(env)) { $0.suspended = true }
        }
    }

    /// Whether the environment has tabs saved in the layout file (an open session from an earlier
    /// run, listed in the sidebar before it is restored).
    func hasSavedTabs(_ env: Environment) -> Bool {
        !(layouts.layout(repo: env.repo.dirName, fallback: env.repo.name).branches[key(env)]?.tabs.isEmpty ?? true)
    }

    /// The environment's session was closed: no tabs are saved for it any more.
    func closed(_ envId: String) {
        guard let env = environment(envId) else { return }
        restored.insert(envId)
        layouts.update(repo: env.repo.dirName, fallback: env.repo.name, key: key(env)) {
            $0.tabs = []
            $0.active = nil
            $0.suspended = false
        }
    }

    /// A listing: environments whose state changed since the last one are active now.
    func listed(_ repos: [RepoEnvironments]) {
        let envs = repos.flatMap(\.environments)
        for env in envs { adoptBranchEntry(env) }
        let changed = tracker.changed(repos)
        let now = Date()
        for id in changed { bump(id, now: now) }
        for env in envs { startLastUsed(env) }
        if !changed.isEmpty { onActivity() }
    }

    /// Worktrees whose entry was looked for under their branch (once each: later, the branch a
    /// worktree checks out may have an old entry that is not its own).
    private var adopted: Set<String> = []

    /// A worktree's entry saved by a build that kept them by branch becomes its own.
    private func adoptBranchEntry(_ env: Environment) {
        // a detached one is looked up when it is back on a branch
        guard env.kind == .worktree, !env.detached, adopted.insert(env.id).inserted else { return }
        layouts.adopt(repo: env.repo.dirName, fallback: env.repo.name,
                      from: layoutKey(kind: env.kind, branch: env.branch), to: key(env))
    }

    /// An environment nobody typed in yet counts as used when it was first seen active (a new
    /// session is recent). Set once: what its agent does afterwards must not move its row.
    private func startLastUsed(_ env: Environment) {
        guard let entry = layouts.layout(repo: env.repo.dirName, fallback: env.repo.name).branches[key(env)],
              entry.lastUsed == nil, let active = entry.lastActivity else { return }
        layouts.update(repo: env.repo.dirName, fallback: env.repo.name, key: key(env)) { $0.lastUsed = active }
    }

    /// When the user last typed in one of the environment's tabs.
    func lastUsed(_ env: Environment) -> Date? {
        layouts.layout(repo: env.repo.dirName, fallback: env.repo.name).branches[key(env)]?.lastUsed
    }

    /// A tab of `envId` got input (a key press, a paste).
    func input(_ envId: String) {
        let now = Date()
        if let last = lastInputBump[envId], now.timeIntervalSince(last) < Self.inputBumpInterval { return }
        lastInputBump[envId] = now
        bump(envId, now: now)
        if let env = environment(envId) {
            layouts.update(repo: env.repo.dirName, fallback: env.repo.name, key: key(env)) { $0.lastUsed = now }
        }
        onActivity()
    }

    /// Writes pending changes now (the app is quitting).
    func flush() {
        layouts.flush()
    }

    private func bump(_ envId: String, now: Date) {
        guard let env = environment(envId) else { return }
        layouts.update(repo: env.repo.dirName, fallback: env.repo.name, key: key(env)) { $0.lastActivity = now }
    }

    private func key(_ env: Environment) -> String {
        layoutKey(env)
    }
}
