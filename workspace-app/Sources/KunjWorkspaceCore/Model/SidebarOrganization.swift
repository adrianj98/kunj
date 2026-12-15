import Foundation

/// How the sidebar lists its sessions: under their repository, or in one list.
public enum SidebarGrouping: String, CaseIterable, Sendable {
    case repository, none

    public var title: String {
        switch self {
        case .repository: return "Repository"
        case .none: return "No Grouping"
        }
    }
}

/// The order of the sidebar's sessions (and of its repositories).
public enum SidebarSort: String, CaseIterable, Sendable {
    case name, lastUsed

    public var title: String {
        switch self {
        case .name: return "Name"
        case .lastUsed: return "Last Used"
        }
    }
}

/// The key of the one group an ungrouped sidebar has, in `expanded`.
public let ungroupedRoot = ""

/// `sidebarGroups`, grouped and sorted as the user picked. By name: repositories and, in each, the
/// branches. By last use: the most recently used session first, a repository as recent as its most
/// recent session (collapsed or not); sessions never used come last, by name. Ungrouped, there is
/// one group without a header (`flat`), so nothing can be collapsed and `N more…` counts the
/// sessions of every repository that are not open.
public func organizedSidebarGroups(_ repos: [RepoEnvironments], query: String, isOpen: (Environment) -> Bool,
                                   expanded: Set<String>, hideEmpty: Bool = false,
                                   collapsed: Set<String> = [], pinned: Set<String> = [],
                                   grouping: SidebarGrouping, sort: SidebarSort,
                                   lastUsed: (Environment) -> Date?) -> [SidebarGroup] {
    // Read once per environment: a sort would ask many times
    var used: [String: Date] = [:]
    if sort == .lastUsed {
        for env in repos.flatMap(\.environments) { used[env.id] = lastUsed(env) }
    }
    func sorted(_ envs: [Environment]) -> [Environment] {
        envs.sorted { a, b in
            let (ua, ub) = (used[a.id] ?? .distantPast, used[b.id] ?? .distantPast)
            return ua != ub ? ua > ub : nameOrder(a, b)
        }
    }

    switch grouping {
    case .none:
        let all = expanded.contains(ungroupedRoot)
        let groups = sidebarGroups(repos, query: query, isOpen: isOpen,
                                   expanded: all ? Set(repos.map(\.repo.root)) : [])
        guard !groups.isEmpty else { return [] }
        return [SidebarGroup(repo: RepoRef(name: "", root: ungroupedRoot, bare: false),
                             environments: sorted(groups.flatMap(\.environments)),
                             more: groups.reduce(0) { $0 + $1.more }, expanded: all,
                             openCount: groups.reduce(0) { $0 + $1.openCount }, flat: true)]
    case .repository:
        var groups = sidebarGroups(repos, query: query, isOpen: isOpen, expanded: expanded, hideEmpty: hideEmpty,
                                   collapsed: collapsed, pinned: pinned)
        for i in groups.indices { groups[i].environments = sorted(groups[i].environments) }
        // from every session of the repository: a collapsed group lists none
        var recent: [String: Date] = [:]
        for r in repos { recent[r.repo.root] = r.environments.compactMap { used[$0.id] }.max() }
        return groups.sorted { a, b in
            let (ua, ub) = (recent[a.repo.root] ?? .distantPast, recent[b.repo.root] ?? .distantPast)
            if ua != ub { return ua > ub }
            let order = a.repo.name.localizedStandardCompare(b.repo.name)
            return order == .orderedSame ? a.repo.root < b.repo.root : order == .orderedAscending
        }
    }
}

/// By branch; one branch's worktree before its container, then by repository.
private func nameOrder(_ a: Environment, _ b: Environment) -> Bool {
    let branch = a.branch.localizedStandardCompare(b.branch)
    if branch != .orderedSame { return branch == .orderedAscending }
    if a.repo.name != b.repo.name { return a.repo.name.localizedStandardCompare(b.repo.name) == .orderedAscending }
    if a.kind != b.kind { return a.kind == .worktree }
    return a.id < b.id
}

/// What a row names after its kind icon: `sidebarFolder`, and in an ungrouped list the repository
/// too (`kunj/handoff-2`, `kunj · box`; only `kunj` for a main worktree in a folder of that name).
public func sidebarPlace(_ env: Environment, showsRepo: Bool) -> String? {
    let folder = sidebarFolder(env)
    guard showsRepo else { return folder }
    guard let folder, folder != env.repo.name else { return env.repo.name }
    return env.kind == .container ? "\(env.repo.name) · \(folder)" : "\(env.repo.name)/\(folder)"
}
