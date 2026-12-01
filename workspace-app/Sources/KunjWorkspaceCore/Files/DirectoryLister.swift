import Foundation

/// One entry of a folder in the Files column, `path` relative to the environment's root.
public struct DirectoryEntry: Equatable, Sendable {
    public var name: String
    public var path: String
    public var isDirectory: Bool

    public init(name: String, path: String, isDirectory: Bool) {
        self.name = name
        self.path = path
        self.isDirectory = isDirectory
    }
}

/// The entries of one folder as they are on disk, git or not: hidden files, ignored folders
/// (`node_modules`), nested repositories and empty folders included. The Files column lists a folder
/// only when it is opened, so a large folder costs nothing until then.
public struct DirectoryLister: Sendable {
    public let cli: KunjCLI
    let runner: CommandRunner

    public init(cli: KunjCLI, runner: CommandRunner = ProcessRunner()) {
        self.cli = cli
        self.runner = runner
    }

    /// Prints `d/<name>` or `f/<name>` and a NUL for each entry of the folder `$1` (relative to
    /// the working directory, /workspace in a container), hidden ones included; a symlink to a folder
    /// is a folder. Exit 3: no such folder.
    static let listScript = """
        cd -- "$1" 2>/dev/null || exit 3
        for f in .[!.]* ..?* *; do
          [ -e "$f" ] || [ -L "$f" ] || continue
          if [ -d "$f" ]; then printf 'd/%s\\0' "$f"; else printf 'f/%s\\0' "$f"; fi
        done
        """

    /// The entries of `directory` ("" for the root), folders first, then by name ignoring case. A
    /// path that leaves the root is refused.
    public func list(env: Environment, directory: String) async throws -> [DirectoryEntry] {
        guard isInsideRoot(directory) else { throw DiffError.unavailable("Not a folder of this environment: \(directory)") }
        let target = try gitTarget(for: env)
        var raw: [(name: String, isDirectory: Bool)] = []
        switch target {
        case .worktree(let root):
            let dir = directory.isEmpty ? root : (root as NSString).appendingPathComponent(directory)
            let names: [String]
            do { names = try FileManager.default.contentsOfDirectory(atPath: dir) } catch {
                throw DiffError.unavailable("Cannot read \(directory.isEmpty ? "the worktree" : directory)")
            }
            for name in names {
                var isDir: ObjCBool = false
                // follows symlinks; a dangling one is a file
                let exists = FileManager.default.fileExists(atPath: (dir as NSString).appendingPathComponent(name),
                                                            isDirectory: &isDir)
                raw.append((name, exists && isDir.boolValue))
            }
        case .container:
            let spec = execArgv(target, cli: cli, ["sh", "-c", Self.listScript, "sh", directory.isEmpty ? "." : directory])
            let result = try await runner.run(spec.argv, cwd: spec.cwd, env: spec.env, stdin: nil)
            if result.exit == 3 { throw DiffError.unavailable("Cannot read \(directory.isEmpty ? "/workspace" : directory)") }
            guard result.exit == 0 else { throw DiffError.commandFailed("Listing the folder exited with code \(result.exit)") }
            raw = parseEntries(result.stdout)
        }
        let prefix = directory.isEmpty ? "" : directory + "/"
        return raw.map { DirectoryEntry(name: $0.name, path: prefix + $0.name, isDirectory: $0.isDirectory) }
            .sorted(by: entryOrder)
    }
}

/// Folders first, then by name ignoring case (ties by the exact name).
public func entryOrder(_ a: DirectoryEntry, _ b: DirectoryEntry) -> Bool {
    if a.isDirectory != b.isDirectory { return a.isDirectory }
    let c = a.name.caseInsensitiveCompare(b.name)
    return c == .orderedSame ? a.name < b.name : c == .orderedAscending
}

/// A relative path with no `..`, `.` or empty component ("" is the root).
func isInsideRoot(_ path: String) -> Bool {
    if path.isEmpty { return true }
    if path.hasPrefix("/") { return false }
    return path.split(separator: "/", omittingEmptySubsequences: false).allSatisfy { !$0.isEmpty && $0 != "." && $0 != ".." }
}

/// The output of `listScript`: `d/` or `f/`, the name, a NUL.
func parseEntries(_ data: Data) -> [(name: String, isDirectory: Bool)] {
    data.split(separator: 0).compactMap { raw in
        let entry = String(decoding: raw, as: UTF8.self)
        guard entry.count > 2, entry.hasPrefix("d/") || entry.hasPrefix("f/") else { return nil }
        return (String(entry.dropFirst(2)), entry.hasPrefix("d/"))
    }
}
