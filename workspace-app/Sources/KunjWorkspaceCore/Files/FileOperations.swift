import Foundation

/// One change the Files column makes to an environment's folder. Paths are relative to its root.
public enum FileOperation: Equatable, Sendable {
    /// An empty file; missing folders on the way are created
    case createFile(String)
    case createFolder(String)
    /// Rename or move; never onto something that exists
    case move(from: String, to: String)
    /// Duplicate (folders with their contents); never onto something that exists
    case copy(from: String, to: String)
    /// A worktree's file goes to the Trash; a container's is removed
    case delete(String)
    /// Copy a file or folder from anywhere on the Mac (`source`, absolute) into a worktree: a drop from Finder
    case importItem(source: String, to: String)
}

public enum FileOperationError: Error, Equatable, CustomStringConvertible {
    /// Leaves the root (by `..`, an absolute path or a symlinked folder), or is `.git`
    case badPath(String)
    case notFound(String)
    case exists(String)
    case unsupported(String)
    case failed(String)

    public var description: String {
        switch self {
        case .badPath(let p): return "“\(p)” cannot be changed from here"
        case .notFound(let p): return "“\(p)” is gone"
        case .exists(let p): return "“\(p)” already exists"
        case .unsupported(let m), .failed(let m): return m
        }
    }
}

/// Creates, renames, moves, duplicates and deletes files of an environment: `FileManager` in a
/// worktree (deletes go to the Trash), one `sh` script through `kunj ct exec` in a running container
/// (as the sandbox user, in /workspace). Nothing is ever overwritten, a path that leaves the root is
/// refused, and `.git` at the root is never touched. Plain file operations, not git ones: a rename
/// shows up in git as git sees it.
public struct FileOperations: Sendable {
    public let cli: KunjCLI
    let runner: CommandRunner
    /// How a worktree's file is deleted (the Trash; tests remove it)
    let trash: @Sendable (URL) throws -> Void

    public init(cli: KunjCLI, runner: CommandRunner = ProcessRunner(),
                trash: @escaping @Sendable (URL) throws -> Void = { try FileManager.default.trashItem(at: $0, resultingItemURL: nil) })
    {
        self.cli = cli
        self.runner = runner
        self.trash = trash
    }

    /// `$1` is the operation, `$2` and `$3` its paths (given as `./…`, so a name is never an option).
    /// Exit 3: the source is gone; 4: the destination exists.
    static let script = """
        a="$2"; b="$3"
        has() { [ -e "$1" ] || [ -L "$1" ]; }
        case "$1" in
          file) has "$a" && exit 4; mkdir -p -- "$(dirname -- "$a")" && : > "$a" ;;
          folder) has "$a" && exit 4; mkdir -p -- "$a" ;;
          move) has "$a" || exit 3; has "$b" && exit 4; mkdir -p -- "$(dirname -- "$b")" && mv -- "$a" "$b" ;;
          copy) has "$a" || exit 3; has "$b" && exit 4; cp -RP -- "$a" "$b" ;;
          delete) has "$a" || exit 3; rm -rf -- "$a" ;;
          *) exit 2 ;;
        esac
        """

    public func perform(_ operation: FileOperation, env: Environment) async throws {
        let target: GitContext.Target
        do { target = try gitTarget(for: env) } catch let e as DiffError { throw FileOperationError.unsupported(e.description) }
        switch target {
        case .worktree(let root): try performOnDisk(operation, root: root)
        case .container: try await performInContainer(operation, target: target)
        }
    }

    // MARK: worktree

    private func performOnDisk(_ operation: FileOperation, root: String) throws {
        let fm = FileManager.default
        func has(_ path: String) -> Bool { (try? fm.attributesOfItem(atPath: path)) != nil }
        do {
            switch operation {
            case .createFile(let path):
                let file = try location(root, path, createParents: true)
                guard !has(file) else { throw FileOperationError.exists(path) }
                guard fm.createFile(atPath: file, contents: nil) else { throw FileOperationError.failed("Cannot create “\(path)”") }
            case .createFolder(let path):
                let folder = try location(root, path, createParents: true)
                guard !has(folder) else { throw FileOperationError.exists(path) }
                try fm.createDirectory(atPath: folder, withIntermediateDirectories: false)
            case .move(let from, let to):
                let source = try location(root, from)
                guard has(source) else { throw FileOperationError.notFound(from) }
                let destination = try location(root, to, createParents: true)
                // `Readme.md` to `README.md` on a case-insensitive disk: the destination "exists" and is the source
                guard !has(destination) || sameFile(source, destination) else { throw FileOperationError.exists(to) }
                guard source != destination else { return }
                try fm.moveItem(atPath: source, toPath: destination)
            case .copy(let from, let to):
                let source = try location(root, from)
                guard has(source) else { throw FileOperationError.notFound(from) }
                let destination = try location(root, to, createParents: true)
                guard !has(destination) else { throw FileOperationError.exists(to) }
                try fm.copyItem(atPath: source, toPath: destination)
            case .delete(let path):
                let file = try location(root, path)
                guard has(file) else { throw FileOperationError.notFound(path) }
                try trash(URL(fileURLWithPath: file))
            case .importItem(let source, let to):
                guard source.hasPrefix("/"), has(source) else { throw FileOperationError.notFound(source) }
                let destination = try location(root, to)
                guard !has(destination) else { throw FileOperationError.exists(to) }
                try fm.copyItem(atPath: source, toPath: destination)
            }
        } catch let error as FileOperationError {
            throw error
        } catch {
            throw FileOperationError.failed(error.localizedDescription)
        }
    }

    /// Where `path` is on disk: its folder with every symlink resolved (refused when that lands
    /// outside the worktree) plus its last component, which is not resolved, so a symlink is renamed
    /// or deleted itself. With `createParents` the missing folders on the way are created.
    private func location(_ root: String, _ path: String, createParents: Bool = false) throws -> String {
        let path = try checkedOperationPath(path)
        guard let realRoot = realPath(root) else { throw FileOperationError.notFound(root) }
        let folder = (path as NSString).deletingLastPathComponent
        var existing = folder
        var missing: [String] = []
        var resolved = realPath(existing.isEmpty ? realRoot : realRoot + "/" + existing)
        while resolved == nil {
            guard createParents, !existing.isEmpty else { throw FileOperationError.notFound(folder) }
            missing.insert((existing as NSString).lastPathComponent, at: 0)
            existing = (existing as NSString).deletingLastPathComponent
            resolved = realPath(existing.isEmpty ? realRoot : realRoot + "/" + existing)
        }
        guard let parent = resolved, parent == realRoot || parent.hasPrefix(realRoot + "/") else {
            throw FileOperationError.badPath(path)
        }
        let full = ([parent] + missing).joined(separator: "/")
        let last = (path as NSString).lastPathComponent
        // `.git` by any spelling: `.GIT` on a case-insensitive disk, or through a link to it
        if let git = realPath(realRoot + "/.git")?.lowercased() {
            let item = full + "/" + last
            for candidate in [parent, item, realPath(item) ?? item] {
                let c = candidate.lowercased()
                if c == git || c.hasPrefix(git + "/") { throw FileOperationError.badPath(path) }
            }
        }
        if !missing.isEmpty { try FileManager.default.createDirectory(atPath: full, withIntermediateDirectories: true) }
        return full + "/" + last
    }

    private func sameFile(_ a: String, _ b: String) -> Bool {
        var x = stat(), y = stat()
        return lstat(a, &x) == 0 && lstat(b, &y) == 0 && x.st_ino == y.st_ino && x.st_dev == y.st_dev
    }

    // MARK: container

    private func performInContainer(_ operation: FileOperation, target: GitContext.Target) async throws {
        let verb: String, first: String, second: String?
        switch operation {
        case .createFile(let p): (verb, first, second) = ("file", p, nil)
        case .createFolder(let p): (verb, first, second) = ("folder", p, nil)
        case .move(let from, let to): (verb, first, second) = ("move", from, to)
        case .copy(let from, let to): (verb, first, second) = ("copy", from, to)
        case .delete(let p): (verb, first, second) = ("delete", p, nil)
        case .importItem: throw FileOperationError.unsupported("Files cannot be dropped into a container")
        }
        let a = try checkedOperationPath(first)
        let b = try second.map(checkedOperationPath)
        let spec = execArgv(target, cli: cli, ["sh", "-c", Self.script, "sh", verb, "./" + a, b.map { "./" + $0 } ?? ""])
        let result: (stdout: Data, exit: Int32)
        do { result = try await runner.run(spec.argv, cwd: spec.cwd, env: spec.env, stdin: nil) } catch {
            throw FileOperationError.failed(error.localizedDescription)
        }
        switch result.exit {
        case 0: return
        case 3: throw FileOperationError.notFound(a)
        case 4: throw FileOperationError.exists(b ?? a)
        default: throw FileOperationError.failed("The container refused it (exit code \(result.exit))")
        }
    }
}

/// `checkedPath`, and never `.git` at the root or anything inside it (`location` also refuses what resolves there).
func checkedOperationPath(_ path: String) throws -> String {
    guard let checked = try? checkedPath(path) else { throw FileOperationError.badPath(path) }
    // any case: `.GIT` is `.git` on a Mac's disk
    let first = checked.split(separator: "/").first.map { $0.lowercased() }
    guard first != ".git" else { throw FileOperationError.badPath(checked) }
    return checked
}

/// Why `name` cannot be a file's name, nil when it can. A new file or folder may be given as
/// `a/b.ts` (`allowFolders`); a rename may not.
public func fileNameProblem(_ name: String, allowFolders: Bool = false) -> String? {
    if name.isEmpty { return "A name is needed" }
    if name.contains("\0") || name.contains("\n") { return "That name cannot be used" }
    let parts = name.split(separator: "/", omittingEmptySubsequences: false)
    if parts.count > 1 && !allowFolders { return "A name cannot contain “/”" }
    if parts.contains(where: { $0.isEmpty || $0 == "." || $0 == ".." }) { return "That name cannot be used" }
    return nil
}

/// The name of a duplicate, as Finder has it: `a copy.ts`, then `a copy 2.ts`; a folder or a dotfile
/// gets it at the end (`src copy`, `.env copy`).
public func duplicateName(of name: String, isDirectory: Bool, taken: Set<String>) -> String {
    let ext = isDirectory ? "" : (name as NSString).pathExtension
    let stem = ext.isEmpty ? name : (name as NSString).deletingPathExtension
    // `.env`: the "extension" is the whole name
    let (base, suffix) = stem.isEmpty || ext.isEmpty ? (name, "") : (stem, "." + ext)
    var n = 1
    while true {
        let candidate = base + (n == 1 ? " copy" : " copy \(n)") + suffix
        if !taken.contains(candidate) { return candidate }
        n += 1
    }
}

/// `paths` without those inside another of them: moving or deleting a folder takes its files along.
public func topLevelPaths(_ paths: [String]) -> [String] {
    let all = Set(paths)
    var seen = Set<String>()
    return paths.filter { path in
        guard seen.insert(path).inserted else { return false }
        var parent = (path as NSString).deletingLastPathComponent
        while !parent.isEmpty {
            if all.contains(parent) { return false }
            parent = (parent as NSString).deletingLastPathComponent
        }
        return true
    }
}

/// Where `path` lands when it is dropped on `folder` ("" for the root); nil when it is there
/// already, or `folder` is the item itself or inside it.
public func moveDestination(of path: String, into folder: String) -> String? {
    if folder == path || folder.hasPrefix(path + "/") { return nil }
    if (path as NSString).deletingLastPathComponent == folder { return nil }
    let name = (path as NSString).lastPathComponent
    return folder.isEmpty ? name : folder + "/" + name
}

/// `path` after `from` became `to`: itself when it is neither `from` nor inside it.
public func remappedPath(_ path: String, from: String, to: String) -> String {
    if path == from { return to }
    if path.hasPrefix(from + "/") { return to + path.dropFirst(from.count) }
    return path
}
