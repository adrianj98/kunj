import Foundation

// Resume Agent…: `kunj agent saved <branch> --json` (AgentSavedJson in src/lib/json-types.ts) lists
// the conversations of a worktree's agent sessions that no longer run (a closed tab, an
// ended session, a reboot); picking one opens an agent tab with `--session <id> --resume`.

public struct SavedAgentsJson: Decodable, Equatable, Sendable {
    public var branch: String
    public var worktree: String
    public var items: [SavedAgent]
}

public struct SavedAgent: Decodable, Equatable, Sendable {
    /// The tmux session the agent ran in
    public var session: String
    /// Its `--session <id>`; nil for the worktree's default agent session
    public var id: String?
    /// `claude` or `antigravity`; nil from a kunj that saved only Claude's
    public var agent: String?
    /// The agent's own id for the conversation
    public var conversation: String
    /// ISO 8601
    public var savedAt: String
    /// The first prompt, shortened; nil when the conversation has none yet
    public var title: String?

    public init(session: String, id: String?, conversation: String, savedAt: String, title: String?, agent: String? = nil) {
        self.agent = agent
        self.session = session
        self.id = id
        self.conversation = conversation
        self.savedAt = savedAt
        self.title = title
    }
}

/// `kunj agent forget --json`
public struct AgentForgetJson: Decodable, Equatable, Sendable {
    public var branch: String
    public var forgotten: [String]
}

/// `kunj agent saved <branch>` for a worktree; nil for a container (agents there do not save one yet).
public func savedAgentsArguments(_ env: Environment) -> [String]? {
    guard env.kind == .worktree else { return nil }
    return ["agent", "saved", env.branch]
}

/// `kunj agent forget <branch> --all`: empties the list.
public func forgetSavedAgentsArguments(_ env: Environment) -> [String]? {
    guard env.kind == .worktree else { return nil }
    return ["agent", "forget", env.branch, "--all"]
}

/// The menu line: the first prompt (or "New conversation"), the agent when it is not Claude, and how
/// long ago it was saved.
public func savedAgentTitle(_ item: SavedAgent, now: Date = Date()) -> String {
    let title = (item.title ?? "New conversation") + (AgentChoice.mark(item.agent) == nil ? "" : "  ·  Antigravity")
    guard let date = parseDate(item.savedAt) else { return title }
    return "\(title)  ·  \(relativeTime(date, now: now))"
}

/// Whether an agent tab's conversation can be resumed: a worktree agent (`kunj agent …`, not `ct agent`).
public func canResumeAgent(_ spec: TerminalSpec) -> Bool {
    spec.arguments.contains("agent") && !spec.arguments.contains("ct")
}
