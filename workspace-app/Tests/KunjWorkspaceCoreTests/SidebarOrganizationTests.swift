import Foundation
import Testing
@testable import KunjWorkspaceCore

@Suite struct SidebarOrganizationTests {
    func env(_ repo: RepoRef, _ branch: String, _ kind: EnvironmentKind = .worktree) -> Environment {
        Environment(
            id: "\(repo.name)|\(kind.rawValue)|\(branch)", kind: kind, repo: repo, branch: branch,
            path: kind == .worktree ? "/w/\(branch)" : nil, containerName: nil, state: kind == .worktree ? .ok : .running,
            agent: .none, agentSession: nil, dirty: nil, changedFiles: nil, ahead: nil, behind: nil, upstream: nil,
            pullRequest: nil, ports: [], services: [], createdAt: nil, exists: true, isMain: false)
    }
    let web = RepoRef(name: "web", root: "/r/web", bare: false)
    let api = RepoRef(name: "api", root: "/r/api", bare: false)

    var repos: [RepoEnvironments] {
        [RepoEnvironments(repo: web, backend: .docker, environments: [env(web, "b"), env(web, "main"), env(web, "a", .container)]),
         RepoEnvironments(repo: api, backend: .docker, environments: [env(api, "c"), env(api, "main")])]
    }
    /// minutes ago
    let used: [String: Double] = ["web|worktree|b": 30, "web|container|a": 5, "api|worktree|c": 10]

    func groups(_ grouping: SidebarGrouping, _ sort: SidebarSort, query: String = "", expanded: Set<String> = [],
                collapsed: Set<String> = [], hideEmpty: Bool = false, isOpen: (Environment) -> Bool = { _ in true }) -> [SidebarGroup] {
        organizedSidebarGroups(repos, query: query, isOpen: isOpen, expanded: expanded, hideEmpty: hideEmpty, collapsed: collapsed,
                               grouping: grouping, sort: sort,
                               lastUsed: { used[$0.id].map { Date(timeIntervalSince1970: 1e9 - $0 * 60) } })
    }
    func names(_ g: [SidebarGroup]) -> [[String]] { g.map { $0.environments.map { "\($0.repo.name)/\($0.branch)" } } }

    @Test func byRepositoryAndName() {
        let g = groups(.repository, .name)
        #expect(g.map(\.repo.name) == ["api", "web"])
        #expect(names(g) == [["api/c", "api/main"], ["web/a", "web/b", "web/main"]])
        #expect(g.allSatisfy { !$0.flat })
    }

    /// The most recent first, in each repository and among them; never used last
    @Test func byRepositoryAndLastUse() {
        #expect(names(groups(.repository, .lastUsed)) == [["web/a", "web/b", "web/main"], ["api/c", "api/main"]])
        // a collapsed repository keeps its place
        let folded = groups(.repository, .lastUsed, collapsed: ["/r/web"])
        #expect(folded.map(\.repo.name) == ["web", "api"] && folded[0].collapsed && folded[0].environments.isEmpty)
    }

    @Test func ungrouped() {
        let byName = groups(.none, .name)
        #expect(byName.count == 1 && byName[0].flat)
        #expect(names(byName) == [["web/a", "web/b", "api/c", "api/main", "web/main"]])
        #expect(names(groups(.none, .lastUsed)) == [["web/a", "api/c", "web/b", "api/main", "web/main"]])
        // nothing can be collapsed without headers
        #expect(names(groups(.none, .name, collapsed: ["/r/web"])) == names(byName))
        #expect(names(groups(.none, .name, query: "main")) == [["api/main", "web/main"]])
        #expect(groups(.none, .name, query: "nothing").isEmpty)
    }

    /// One `N more…` row for every repository's sessions that are not open
    @Test func ungroupedMore() {
        let open: (Environment) -> Bool = { $0.branch == "main" }
        let g = groups(.none, .name, isOpen: open)
        #expect(names(g) == [["api/main", "web/main"]] && g[0].more == 3 && !g[0].expanded)
        let all = groups(.none, .name, expanded: [ungroupedRoot], isOpen: open)
        #expect(all[0].environments.count == 5 && all[0].more == 3 && all[0].expanded)
    }

    @Test func anUngroupedRowNamesItsRepository() {
        var e = env(web, "feat")
        #expect(sidebarPlace(e, showsRepo: false) == nil)
        #expect(sidebarPlace(e, showsRepo: true) == "web")
        e.path = "/w/handoff-2"
        #expect(sidebarPlace(e, showsRepo: false) == "handoff-2")
        #expect(sidebarPlace(e, showsRepo: true) == "web/handoff-2")
        e.path = "/r/web"
        #expect(sidebarPlace(e, showsRepo: true) == "web")
        var box = env(web, "feat", .container)
        box.remote = "box"
        #expect(sidebarPlace(box, showsRepo: true) == "web · box")
    }
}
