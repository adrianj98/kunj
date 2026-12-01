import Foundation
import Testing
@testable import KunjWorkspaceCore

private final class ScriptRunner: CommandRunner, @unchecked Sendable {
    let lock = NSLock()
    var calls: [[String]] = []
    let stdout: String
    let exit: Int32
    init(_ stdout: String, exit: Int32 = 0) { self.stdout = stdout; self.exit = exit }
    func run(_ argv: [String], cwd: String, env: [String: String], stdin: Data?) async throws -> (stdout: Data, exit: Int32) {
        lock.lock(); calls.append(argv); lock.unlock()
        return (Data(stdout.utf8), exit)
    }
}

@Suite struct DirectoryListerTests {
    let cli = KunjCLI(command: "kunj", path: "/usr/bin:/bin")

    /// Everything on disk: hidden files, ignored folders, nested repositories, empty folders
    @Test func worktreeListsTheDiskGitOrNot() async throws {
        let dir = try tempDirectory()
        for name in [".env", "README.md", "node_modules/m/i.js", "nested/.git/HEAD", "b.txt", "Src/a.ts"] {
            let url = dir.appendingPathComponent(name)
            try FileManager.default.createDirectory(at: url.deletingLastPathComponent(), withIntermediateDirectories: true)
            try "x".write(to: url, atomically: true, encoding: .utf8)
        }
        try FileManager.default.createDirectory(at: dir.appendingPathComponent("empty"), withIntermediateDirectories: true)
        try "node_modules/\n".write(to: dir.appendingPathComponent(".gitignore"), atomically: true, encoding: .utf8)
        let lister = DirectoryLister(cli: cli)
        let env = diffTestEnvironment(path: dir.path)
        let root = try await lister.list(env: env, directory: "")
        #expect(root.map(\.name) == ["empty", "nested", "node_modules", "Src", ".env", ".gitignore", "b.txt", "README.md"])
        #expect(root.filter(\.isDirectory).count == 4)
        let modules = try await lister.list(env: env, directory: "node_modules/m")
        #expect(modules == [DirectoryEntry(name: "i.js", path: "node_modules/m/i.js", isDirectory: false)])
        let nested = try await lister.list(env: env, directory: "nested")
        #expect(nested.map(\.path) == ["nested/.git"])
        #expect(try await lister.list(env: env, directory: "empty").isEmpty)
    }

    @Test func pathsOutsideTheRootAreRefused() async throws {
        let lister = DirectoryLister(cli: cli)
        let env = diffTestEnvironment(path: try tempDirectory().path)
        for bad in ["..", "a/../..", "/etc", "a//b", "./a"] {
            await #expect(throws: DiffError.self) { _ = try await lister.list(env: env, directory: bad) }
        }
    }

    @Test func containerListsThroughKunjCtExec() async throws {
        let runner = ScriptRunner("f/b.txt\u{0}d/node_modules\u{0}f/.env\u{0}junk\u{0}")
        let lister = DirectoryLister(cli: cli, runner: runner)
        let entries = try await lister.list(env: diffTestEnvironment(kind: .container, branch: "feature/x", path: nil),
                                            directory: "src")
        #expect(entries.map(\.path) == ["src/node_modules", "src/.env", "src/b.txt"])
        #expect(entries[0].isDirectory)
        let call = try #require(runner.calls.first)
        #expect(Array(call.prefix(8)) == ["/usr/bin/env", "kunj", "ct", "exec", "feature/x", "--remote", "local", "--"])
        #expect(Array(call.suffix(5)) == ["sh", "-c", DirectoryLister.listScript, "sh", "src"])
    }

    @Test func containerMissingFolderIsAnError() async {
        let lister = DirectoryLister(cli: cli, runner: ScriptRunner("", exit: 3))
        await #expect(throws: DiffError.self) {
            _ = try await lister.list(env: diffTestEnvironment(kind: .container, path: nil), directory: "gone")
        }
    }

    /// The container script itself, run by sh against a real folder
    @Test func listScriptPrintsEveryEntry() async throws {
        let dir = try tempDirectory()
        for name in [".hidden", "..dots", "plain", "sub/x"] {
            let url = dir.appendingPathComponent(name)
            try FileManager.default.createDirectory(at: url.deletingLastPathComponent(), withIntermediateDirectories: true)
            try "x".write(to: url, atomically: true, encoding: .utf8)
        }
        let out = try await ProcessRunner().run(["/bin/sh", "-c", DirectoryLister.listScript, "sh", "."],
                                                cwd: dir.path, env: [:], stdin: nil)
        #expect(out.exit == 0)
        let parsed = parseEntries(out.stdout)
        #expect(Set(parsed.map(\.name)) == [".hidden", "..dots", "plain", "sub"])
        #expect(parsed.first { $0.name == "sub" }?.isDirectory == true)
        let missing = try await ProcessRunner().run(["/bin/sh", "-c", DirectoryLister.listScript, "sh", "nope"],
                                                    cwd: dir.path, env: [:], stdin: nil)
        #expect(missing.exit == 3)
    }
}
