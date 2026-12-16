import Foundation
import Testing
@testable import KunjWorkspaceCore

private final class ExitRunner: CommandRunner, @unchecked Sendable {
    let lock = NSLock()
    var calls: [[String]] = []
    let exit: Int32
    init(exit: Int32 = 0) { self.exit = exit }
    func run(_ argv: [String], cwd: String, env: [String: String], stdin: Data?) async throws -> (stdout: Data, exit: Int32) {
        lock.lock(); calls.append(argv); lock.unlock()
        return (Data(), exit)
    }
}

@Suite struct FileOperationsTests {
    let cli = KunjCLI(command: "kunj", path: "/usr/bin:/bin")
    let fm = FileManager.default

    private func operations() -> FileOperations {
        FileOperations(cli: cli, trash: { try FileManager.default.removeItem(at: $0) })
    }

    private func worktree(_ files: [String] = []) throws -> (URL, Environment) {
        // realpath: /var is a link to /private/var
        let dir = URL(fileURLWithPath: try #require(realPath(try tempDirectory().path)))
        for name in files {
            let url = dir.appendingPathComponent(name)
            try fm.createDirectory(at: url.deletingLastPathComponent(), withIntermediateDirectories: true)
            try name.write(to: url, atomically: true, encoding: .utf8)
        }
        return (dir, diffTestEnvironment(path: dir.path))
    }

    private func exists(_ dir: URL, _ path: String) -> Bool {
        (try? fm.attributesOfItem(atPath: dir.appendingPathComponent(path).path)) != nil
    }

    @Test func createsFilesAndFoldersWithTheFoldersOnTheWay() async throws {
        let (dir, env) = try worktree(["a.ts"])
        let ops = operations()
        try await ops.perform(.createFile("src/lib/b.ts"), env: env)
        try await ops.perform(.createFolder("docs/specs"), env: env)
        #expect(try Data(contentsOf: dir.appendingPathComponent("src/lib/b.ts")).isEmpty)
        var isDir: ObjCBool = false
        #expect(fm.fileExists(atPath: dir.appendingPathComponent("docs/specs").path, isDirectory: &isDir) && isDir.boolValue)
        await #expect(throws: FileOperationError.exists("a.ts")) { try await ops.perform(.createFile("a.ts"), env: env) }
        await #expect(throws: FileOperationError.exists("src")) { try await ops.perform(.createFolder("src"), env: env) }
        #expect(try String(contentsOf: dir.appendingPathComponent("a.ts"), encoding: .utf8) == "a.ts")
    }

    @Test func movesRenamesAndNeverOverwrites() async throws {
        let (dir, env) = try worktree(["a.ts", "b.ts", "src/c.ts"])
        let ops = operations()
        try await ops.perform(.move(from: "a.ts", to: "src/a.ts"), env: env)
        try await ops.perform(.move(from: "src", to: "lib"), env: env)
        #expect(exists(dir, "lib/a.ts") && exists(dir, "lib/c.ts") && !exists(dir, "src") && !exists(dir, "a.ts"))
        await #expect(throws: FileOperationError.exists("lib/a.ts")) {
            try await ops.perform(.move(from: "b.ts", to: "lib/a.ts"), env: env)
        }
        await #expect(throws: FileOperationError.notFound("gone.ts")) {
            try await ops.perform(.move(from: "gone.ts", to: "x.ts"), env: env)
        }
        #expect(try String(contentsOf: dir.appendingPathComponent("lib/a.ts"), encoding: .utf8) == "a.ts")
        // only the case changes
        try await ops.perform(.move(from: "b.ts", to: "B.ts"), env: env)
        #expect(try fm.contentsOfDirectory(atPath: dir.path).contains("B.ts"))
    }

    @Test func copiesDeletesAndImports() async throws {
        let (dir, env) = try worktree(["src/c.ts", "a.ts"])
        let outside = try tempDirectory().appendingPathComponent("drop.txt")
        try "dropped".write(to: outside, atomically: true, encoding: .utf8)
        let ops = operations()
        try await ops.perform(.copy(from: "src", to: "src copy"), env: env)
        #expect(exists(dir, "src copy/c.ts") && exists(dir, "src/c.ts"))
        await #expect(throws: FileOperationError.exists("a.ts")) { try await ops.perform(.copy(from: "src/c.ts", to: "a.ts"), env: env) }
        try await ops.perform(.delete("src"), env: env)
        #expect(!exists(dir, "src"))
        await #expect(throws: FileOperationError.notFound("src")) { try await ops.perform(.delete("src"), env: env) }
        try await ops.perform(.importItem(source: outside.path, to: "drop.txt"), env: env)
        #expect(try String(contentsOf: dir.appendingPathComponent("drop.txt"), encoding: .utf8) == "dropped")
        #expect(fm.fileExists(atPath: outside.path))
        await #expect(throws: FileOperationError.exists("drop.txt")) {
            try await ops.perform(.importItem(source: outside.path, to: "drop.txt"), env: env)
        }
    }

    @Test func refusesGitPathsOutsideTheRootAndSymlinkedFolders() async throws {
        let (dir, env) = try worktree(["a.ts", ".git/HEAD"])
        let outside = URL(fileURLWithPath: try #require(realPath(try tempDirectory().path)))
        try "keep".write(to: outside.appendingPathComponent("keep.txt"), atomically: true, encoding: .utf8)
        try fm.createSymbolicLink(at: dir.appendingPathComponent("link"), withDestinationURL: outside)
        let ops = operations()
        for bad in [".git", ".git/HEAD", "../x", "/etc/hosts", ""] {
            await #expect(throws: FileOperationError.self) { try await ops.perform(.delete(bad), env: env) }
        }
        await #expect(throws: FileOperationError.self) { try await ops.perform(.move(from: "a.ts", to: ".git/a.ts"), env: env) }
        await #expect(throws: FileOperationError.self) { try await ops.perform(.delete("link/keep.txt"), env: env) }
        await #expect(throws: FileOperationError.self) { try await ops.perform(.createFile("link/new.txt"), env: env) }
        #expect(fm.fileExists(atPath: outside.appendingPathComponent("keep.txt").path))
        #expect(!fm.fileExists(atPath: outside.appendingPathComponent("new.txt").path))
        #expect(exists(dir, ".git/HEAD") && exists(dir, "a.ts"))
        // `.GIT` is `.git` on a case-insensitive disk, and so is a link to it
        try fm.createSymbolicLink(atPath: dir.appendingPathComponent("gitlink").path, withDestinationPath: ".git")
        for sneaky in [".GIT/hooks/pre-commit", ".Git/config", "gitlink/hooks/pre-commit"] {
            await #expect(throws: FileOperationError.self) { try await ops.perform(.createFile(sneaky), env: env) }
        }
        await #expect(throws: FileOperationError.self) { try await ops.perform(.delete(".GIT"), env: env) }
        #expect(!exists(dir, ".git/hooks") && exists(dir, ".git/HEAD"))
        // the link itself is an entry of the worktree: deleting it leaves what it points at
        try await ops.perform(.delete("link"), env: env)
        #expect(!exists(dir, "link") && fm.fileExists(atPath: outside.appendingPathComponent("keep.txt").path))
    }

    @Test func containerRunsTheScriptThroughKunjCtExec() async throws {
        let env = diffTestEnvironment(kind: .container, branch: "feature/x", path: nil)
        let runner = ExitRunner()
        let ops = FileOperations(cli: cli, runner: runner)
        try await ops.perform(.move(from: "-rf", to: "src/b.ts"), env: env)
        try await ops.perform(.delete("a.ts"), env: env)
        #expect(Array(runner.calls[0].prefix(8)) == ["/usr/bin/env", "kunj", "ct", "exec", "feature/x", "--remote", "local", "--"])
        #expect(Array(runner.calls[0].suffix(7)) == ["sh", "-c", FileOperations.script, "sh", "move", "./-rf", "./src/b.ts"])
        #expect(Array(runner.calls[1].suffix(3)) == ["delete", "./a.ts", ""])
        await #expect(throws: FileOperationError.exists("b.ts")) {
            try await FileOperations(cli: cli, runner: ExitRunner(exit: 4)).perform(.move(from: "a.ts", to: "b.ts"), env: env)
        }
        await #expect(throws: FileOperationError.notFound("a.ts")) {
            try await FileOperations(cli: cli, runner: ExitRunner(exit: 3)).perform(.delete("a.ts"), env: env)
        }
        await #expect(throws: FileOperationError.self) { try await ops.perform(.delete(".git"), env: env) }
        await #expect(throws: FileOperationError.self) { try await ops.perform(.importItem(source: "/etc/hosts", to: "hosts"), env: env) }
        #expect(runner.calls.count == 2)
    }

    /// The script itself, run by /bin/sh in a scratch folder
    @Test func scriptDoesEachOperation() async throws {
        let dir = try tempDirectory()
        try "a".write(to: dir.appendingPathComponent("a.ts"), atomically: true, encoding: .utf8)
        func run(_ args: String...) async throws -> Int32 {
            try await ProcessRunner().run(["/bin/sh", "-c", FileOperations.script, "sh"] + args, cwd: dir.path, env: [:], stdin: nil).exit
        }
        #expect(try await run("file", "./src/-n.ts", "") == 0)
        #expect(try await run("file", "./a.ts", "") == 4)
        #expect(try await run("folder", "./docs", "") == 0)
        #expect(try await run("move", "./a.ts", "./docs/b.ts") == 0)
        #expect(try await run("move", "./a.ts", "./c.ts") == 3)
        #expect(try await run("copy", "./docs", "./docs copy") == 0)
        #expect(try await run("copy", "./docs", "./src") == 4)
        #expect(try await run("delete", "./docs", "") == 0)
        #expect(try await run("delete", "./docs", "") == 3)
        #expect(try String(contentsOf: dir.appendingPathComponent("docs copy/b.ts"), encoding: .utf8) == "a")
        #expect(try fm.contentsOfDirectory(atPath: dir.path).sorted() == ["docs copy", "src"])
        #expect(fm.fileExists(atPath: dir.appendingPathComponent("src/-n.ts").path))
    }

    @Test func names() {
        #expect(fileNameProblem("a.ts") == nil)
        #expect(fileNameProblem("src/a.ts", allowFolders: true) == nil)
        for bad in ["", "a/b", ".", "..", "a\nb"] { #expect(fileNameProblem(bad) != nil) }
        for bad in ["/a", "a/", "a//b", "../a", "a/./b"] { #expect(fileNameProblem(bad, allowFolders: true) != nil) }
        #expect(duplicateName(of: "a.ts", isDirectory: false, taken: []) == "a copy.ts")
        #expect(duplicateName(of: "a.ts", isDirectory: false, taken: ["a copy.ts", "a copy 2.ts"]) == "a copy 3.ts")
        #expect(duplicateName(of: "src.d", isDirectory: true, taken: []) == "src.d copy")
        #expect(duplicateName(of: ".env", isDirectory: false, taken: []) == ".env copy")
        #expect(duplicateName(of: "Makefile", isDirectory: false, taken: ["Makefile copy"]) == "Makefile copy 2")
    }

    @Test func pathHelpers() {
        #expect(topLevelPaths(["src/a.ts", "src", "b.ts", "src/lib/c.ts", "b.ts", "srcx/d.ts"]) == ["src", "b.ts", "srcx/d.ts"])
        #expect(moveDestination(of: "src/a.ts", into: "") == "a.ts")
        #expect(moveDestination(of: "a.ts", into: "src/lib") == "src/lib/a.ts")
        #expect(moveDestination(of: "a.ts", into: "") == nil)
        #expect(moveDestination(of: "src", into: "src") == nil)
        #expect(moveDestination(of: "src", into: "src/lib") == nil)
        #expect(moveDestination(of: "src", into: "srcx") == "srcx/src")
        #expect(remappedPath("src/lib/a.ts", from: "src", to: "lib/src") == "lib/src/lib/a.ts")
        #expect(remappedPath("src", from: "src", to: "x") == "x")
        #expect(remappedPath("srcx/a.ts", from: "src", to: "x") == "srcx/a.ts")
    }
}
