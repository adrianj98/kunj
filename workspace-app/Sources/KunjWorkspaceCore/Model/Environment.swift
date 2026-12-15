import Foundation

public enum EnvironmentKind: String, Codable, Sendable {
    case worktree, container
}

/// What the environment's agent is doing. `unknown` when kunj could not tell (no tmux).
public enum AgentActivity: Equatable, Sendable {
    case none, running, waiting, unknown
}

/// The sidebar's status dot: amber waiting for input, green agent running, idle otherwise.
public enum DotColor: Equatable, Sendable {
    case green, amber, idle
}

/// `running`/`stopped` for a container, `ok`/`missing` for a worktree.
public enum EnvState: Equatable, Sendable {
    case running, stopped, ok, missing
}

public struct PortInfo: Equatable, Sendable {
    public var container: Int
    public var host: Int
    /// `publish` or `forward`
    public var kind: String
    public var service: String?

    public init(container: Int, host: Int, kind: String, service: String?) {
        self.container = container
        self.host = host
        self.kind = kind
        self.service = service
    }
}

public struct RepoRef: Equatable, Hashable, Sendable {
    public var name: String
    /// What every kunj call runs in: the repository's root (the git dir for a bare repo).
    public var root: String
    public var bare: Bool
    /// kunj's directory for the repository, `~/.kunj/<dirName>` (where workspace.json goes): named
    /// after origin, so it can differ from `name` for a bare clone or a renamed checkout
    public var dirName: String

    public init(name: String, root: String, bare: Bool, dirName: String? = nil) {
        self.name = name
        self.root = root
        self.bare = bare
        self.dirName = dirName ?? folderDirName(name)
    }
}

/// The `--remote` value that means this Mac's Docker, whatever `container.remote` says.
public let localRemote = "local"

/// A worktree's id, `"<repo>|worktree|<path>"`: the path is what a worktree is. Its branch changes
/// with every checkout (and is gone during a rebase), and its tabs, layout, selection and agents
/// have to stay with it.
public func worktreeId(repo: String, path: String) -> String {
    "\(repo)|\(EnvironmentKind.worktree.rawValue)|\(path)"
}

/// `"<repo>|<kind>|<branch>"`: a container's id (it lives and dies with its branch), and how a
/// worktree is named where only its branch is known (`findEnvironment`). A branch may contain `/`,
/// so the branch is last and the id is never split on it.
public func environmentId(repo: String, kind: EnvironmentKind, branch: String) -> String {
    "\(repo)|\(kind.rawValue)|\(branch)"
}

/// The worktree folder a sidebar row names after its kind icon: the last component of its path,
/// which after a checkout no longer matches the branch. Nil for a container, a worktree without a
/// path, or a folder named like the branch (the same letters and digits, any case), which says
/// nothing the branch does not.
public func sidebarFolder(_ env: Environment) -> String? {
    // A container on a remote names the remote there: which machine it is on is what its row adds
    if env.kind == .container { return env.remote }
    guard env.kind == .worktree, let path = env.path else { return nil }
    let name = URL(fileURLWithPath: path).lastPathComponent
    guard !name.isEmpty, name != "/", alphanumerics(name) != alphanumerics(env.branch) else { return nil }
    return name
}

/// The letters and digits of `s`, lowercased: `feature/x` and `Feature-X` compare equal.
private func alphanumerics(_ s: String) -> String {
    String(s.lowercased().unicodeScalars.filter(CharacterSet.alphanumerics.contains).map(Character.init))
}

/// An agent's `state` counts only while it runs: a crashed agent never fires SessionEnd and leaves
/// its last state behind.
public func agentActivity(running: Bool?, state: String?) -> AgentActivity {
    switch running {
    case .none: return .unknown
    case .some(false): return .none
    case .some(true): return state == "waiting" ? .waiting : .running
    }
}

/// One row of the sidebar: a worktree or a branch container of a repository.
public struct Environment: Equatable, Identifiable, Sendable {
    public var id: String
    public var kind: EnvironmentKind
    public var repo: RepoRef
    public var branch: String
    /// The worktree's path (nil for a container)
    public var path: String?
    public var containerName: String?
    public var state: EnvState
    public var agent: AgentActivity
    /// The host tmux session of `kunj agent` (worktrees only)
    public var agentSession: String?
    /// The running agent sessions (worktrees and running containers); nil when not known
    public var agentSessions: [AgentSessionInfo]?
    public var dirty: Bool?
    public var changedFiles: Int?
    public var ahead: Int?
    public var behind: Int?
    public var upstream: String?
    public var pullRequest: PullRequestInfo?
    public var ports: [PortInfo]
    public var services: [ServiceState]
    public var createdAt: Date?
    public var exists: Bool
    public var isMain: Bool
    /// The `kunj serve` remote a container is on (a name from `kunj remote add`); nil on this Mac's
    /// Docker and for a worktree
    public var remote: String? = nil
    /// The cloud machine a container is on (one machine per branch); nil elsewhere. A row whose
    /// machine is asleep is a stopped container: starting it wakes the machine.
    public var machine: MachineInfo? = nil
    /// The worktree has no branch checked out (a rebase, a tag): `branch` is kunj's
    /// `detached@<sha>`, a name to show and nothing git knows.
    public var detached = false

    /// What names this environment to kunj: a worktree's path, which stays right when its branch
    /// changes between a listing and the command; a container's branch.
    public var target: String { kind == .worktree ? path ?? branch : branch }

    /// The id by branch (`environmentId`), whatever `id` is.
    public var branchId: String { KunjWorkspaceCore.environmentId(repo: repo.name, kind: kind, branch: branch) }

    /// What every `kunj ct …` for this container carries so kunj never has to look for it:
    /// `--remote <name>`, or `--remote local` on this Mac. Empty for a worktree.
    public var remoteArguments: [String] {
        kind == .container ? ["--remote", remote ?? localRemote] : []
    }

    public init(id: String, kind: EnvironmentKind, repo: RepoRef, branch: String, path: String?,
                containerName: String?, state: EnvState, agent: AgentActivity, agentSession: String?,
                dirty: Bool?, changedFiles: Int?, ahead: Int?, behind: Int?, upstream: String?,
                pullRequest: PullRequestInfo?, ports: [PortInfo], services: [ServiceState], createdAt: Date?,
                exists: Bool, isMain: Bool, agentSessions: [AgentSessionInfo]? = nil) {
        self.id = id
        self.kind = kind
        self.repo = repo
        self.branch = branch
        self.path = path
        self.containerName = containerName
        self.state = state
        self.agent = agent
        self.agentSession = agentSession
        self.agentSessions = agentSessions
        self.dirty = dirty
        self.changedFiles = changedFiles
        self.ahead = ahead
        self.behind = behind
        self.upstream = upstream
        self.pullRequest = pullRequest
        self.ports = ports
        self.services = services
        self.createdAt = createdAt
        self.exists = exists
        self.isMain = isMain
    }

    public static func environmentId(repo: String, kind: EnvironmentKind, branch: String) -> String {
        KunjWorkspaceCore.environmentId(repo: repo, kind: kind, branch: branch)
    }

    /// The sidebar's status verb, first match wins: missing worktree, stopped container, agent
    /// waiting, agent running, PR merged, PR open, dirty, ahead, clean.
    public var statusVerb: String {
        if state == .missing { return "Missing" }
        if state == .stopped { return "Stopped" }
        if agent == .waiting { return "Waiting for input" }
        if agent == .running { return "Running" }
        if let pr = pullRequest {
            if pr.state == "merged" { return "Merged #\(pr.number)" }
            if pr.state == "open" { return "PR #\(pr.number) \(pr.draft ? "draft" : "open")" }
        }
        if dirty == true {
            // a container reports dirty without a count
            guard let n = changedFiles, n > 0 else { return "Changed files" }
            return n == 1 ? "1 changed file" : "\(n) changed files"
        }
        if let ahead, ahead > 0 { return "↑\(ahead) unpushed" }
        return "Clean"
    }

    public var dot: DotColor {
        switch agent {
        case .waiting: return .amber
        case .running: return .green
        case .none, .unknown: return .idle
        }
    }

    /// The header's mono meta line: `repo / branch`, kind, ahead/behind, PR, ports (empty parts left out).
    public var metaLine: [String] {
        var parts = ["\(repo.name) / \(branch)", remote.map { "\(kind.rawValue) on \($0)" } ?? kind.rawValue]
        if let machine { parts.append(machine.asleep ? "machine \(machine.state)" : "machine \(machine.size)") }
        var counts: [String] = []
        if let ahead, ahead > 0 { counts.append("↑\(ahead)") }
        if let behind, behind > 0 { counts.append("↓\(behind)") }
        if !counts.isEmpty {
            parts.append(counts.joined(separator: " ") + (upstream.map { " from \($0)" } ?? ""))
        }
        if let pr = pullRequest {
            let state = pr.state == "open" && pr.draft ? "draft" : pr.state
            var s = "#\(pr.number) \(state)"
            if pr.state == "open" {
                switch pr.checks {
                case "success": s += " ✓"
                case "failure": s += " ✗"
                case "pending": s += " …"
                default: break
                }
            }
            parts.append(s)
        }
        parts += ports.map { ":\($0.host)" }
        return parts
    }
}

/// The environment with this id, else the one it names by branch: an id saved by an earlier build
/// (`repo|worktree|<branch>`), `-openTabs`, a new session kunj was asked to make.
public func findEnvironment(id: String, in repos: [RepoEnvironments]) -> Environment? {
    let all = repos.lazy.flatMap(\.environments)
    return all.first { $0.id == id } ?? all.first { $0.branchId == id }
}
