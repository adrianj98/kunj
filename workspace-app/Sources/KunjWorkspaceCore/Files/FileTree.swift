import Foundation

/// The files of an environment as git sees them, for resolving file names in terminal links and the
/// worktree watcher's filter (the Files column lists the disk itself, `DirectoryLister`): tracked,
/// untracked and ignored ones (`.env`). Ignored folders (`node_modules`, build output) are listed as
/// one entry without their contents, the way `git status --ignored=matching` reports them. One `git ls-files` and one `git status` in the
/// worktree, or through `kunj ct exec` in a running container (read-only, `GIT_OPTIONAL_LOCKS=0`).
public struct FileLister: Sendable {
    public struct Listing: Equatable, Sendable {
        /// Files, ignored ones included
        public var paths: [String]
        /// More than `limit` files: only the first `limit` (sorted) are listed
        public var truncated: Bool
        /// Ignored folders, without a trailing slash
        public var ignoredDirectories: [String]
        /// Ignored files and folders
        public var ignored: Set<String>

        public init(paths: [String], truncated: Bool, ignoredDirectories: [String] = [], ignored: Set<String> = []) {
            self.paths = paths
            self.truncated = truncated
            self.ignoredDirectories = ignoredDirectories
            self.ignored = ignored
        }
    }

    public let cli: KunjCLI
    let runner: CommandRunner
    let limit: Int

    public init(cli: KunjCLI, runner: CommandRunner = ProcessRunner(), limit: Int = 50_000) {
        self.cli = cli
        self.runner = runner
        self.limit = limit
    }

    public func list(env: Environment) async throws -> Listing {
        let target = try gitTarget(for: env)
        let spec = gitArgv(target, cli: cli, ["--no-optional-locks", "-c", "core.quotePath=false",
                                              "ls-files", "-z", "--cached", "--others", "--exclude-standard"])
        let ignoredSpec = gitArgv(target, cli: cli, ["--no-optional-locks", "-c", "core.quotePath=false",
                                                     "status", "--porcelain=v1", "-z", "--ignored=matching"])
        async let ignoredResult = runner.run(ignoredSpec.argv, cwd: ignoredSpec.cwd, env: ignoredSpec.env, stdin: nil)
        let result = try await runner.run(spec.argv, cwd: spec.cwd, env: spec.env, stdin: nil)
        guard result.exit == 0 else { throw DiffError.commandFailed("git ls-files exited with code \(result.exit)") }
        // The ignored entries are extra: without them the listing is still the tracked and untracked files
        let ignored = (try? await ignoredResult).flatMap { $0.exit == 0 ? parseIgnored($0.stdout) : nil } ?? []
        var files = Set(result.stdout.split(separator: 0).map { String(decoding: $0, as: UTF8.self) })
        var directories: [String] = []
        for path in ignored {
            if path.hasSuffix("/") { directories.append(String(path.dropLast())) } else { files.insert(path) }
        }
        let all = files.sorted()
        let names = Set(ignored.map { $0.hasSuffix("/") ? String($0.dropLast()) : $0 })
        return Listing(paths: Array(all.prefix(limit)), truncated: all.count > limit,
                       ignoredDirectories: directories.sorted(), ignored: names)
    }
}

extension FileLister {
    /// What git ignores, for the Files column's faint rows: the `!!` entries of one `git status
    /// --ignored=matching`, folders without their trailing slash (`isIgnored` covers what is inside).
    public func ignoredPaths(env: Environment) async throws -> Set<String> {
        let target = try gitTarget(for: env)
        let spec = gitArgv(target, cli: cli, ["--no-optional-locks", "-c", "core.quotePath=false",
                                              "status", "--porcelain=v1", "-z", "--ignored=matching"])
        let result = try await runner.run(spec.argv, cwd: spec.cwd, env: spec.env, stdin: nil)
        guard result.exit == 0 else { throw DiffError.commandFailed("git status exited with code \(result.exit)") }
        return Set(parseIgnored(result.stdout).map { $0.hasSuffix("/") ? String($0.dropLast()) : $0 })
    }

    /// The ignored folders only (`node_modules`, build output), without a trailing slash: one
    /// `git ls-files --others --ignored --directory` (folders end in a slash), for the worktree
    /// watcher's filter.
    public func ignoredDirectories(env: Environment) async throws -> [String] {
        let target = try gitTarget(for: env)
        let spec = gitArgv(target, cli: cli, ["--no-optional-locks", "-c", "core.quotePath=false", "ls-files", "-z",
                                              "--others", "--ignored", "--exclude-standard", "--directory"])
        let result = try await runner.run(spec.argv, cwd: spec.cwd, env: spec.env, stdin: nil)
        guard result.exit == 0 else { throw DiffError.commandFailed("git ls-files exited with code \(result.exit)") }
        return result.stdout.split(separator: 0).map { String(decoding: $0, as: UTF8.self) }
            .filter { $0.hasSuffix("/") }.map { String($0.dropLast()) }.sorted()
    }
}

/// The folders that hold a changed file (every ancestor of a path that still exists), so the Files
/// column can mark a closed folder with changes inside. A deleted file marks nothing: it is not listed.
public func foldersWithChanges(_ changes: [String: FileStatus]) -> Set<String> {
    var out = Set<String>()
    for (path, status) in changes where status != .deleted {
        var parts = path.split(separator: "/").dropLast()
        while !parts.isEmpty {
            let folder = parts.joined(separator: "/")
            if !out.insert(folder).inserted { break }
            parts = parts.dropLast()
        }
    }
    return out
}

/// Whether a file event at `path` (relative to the worktree root) may change what the Files and
/// Changes columns show: not inside `.git` (the main checkout's git directory, whose changes come as
/// `git` events and which holds kunj's other worktrees) and not inside an ignored folder.
public func worktreeEventMatters(_ path: String, ignoredDirectories: [String]) -> Bool {
    if path == ".git" || path.hasPrefix(".git/") { return false }
    for dir in ignoredDirectories where path == dir || path.hasPrefix(dir + "/") { return false }
    return true
}

/// Whether `path` is drawn as ignored: in `ignored`, inside an ignored folder, or git's own `.git`.
public func isIgnored(_ path: String, in ignored: Set<String>) -> Bool {
    if path == ".git" || path.hasPrefix(".git/") { return true }
    if ignored.isEmpty { return false }
    var current = Substring(path)
    while true {
        if ignored.contains(String(current)) { return true }
        guard let slash = current.lastIndex(of: "/") else { return false }
        current = current[..<slash]
    }
}

/// The `!!` entries of `git status --porcelain=v1 -z --ignored`, folders with a trailing slash. A
/// rename or copy entry is followed by its source path, which is skipped.
func parseIgnored(_ data: Data) -> [String] {
    var out: [String] = []
    var skipNext = false
    for raw in data.split(separator: 0) {
        if skipNext { skipNext = false; continue }
        let entry = String(decoding: raw, as: UTF8.self)
        guard entry.count > 3 else { continue }
        let code = entry.prefix(2)
        if code.first == "R" || code.first == "C" { skipNext = true }
        if code == "!!" { out.append(String(entry.dropFirst(3))) }
    }
    return out
}
