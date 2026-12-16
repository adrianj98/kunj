import Foundation

/// The files written a moment ago (file events of the watched worktree), which the Files column
/// pulses: a file stays for `hold` seconds after its last event, and a folder counts while it holds
/// one. A burst of more than `burstLimit` files at once (a checkout, an install) is not editing and
/// is left out.
public struct RecentEdits: Sendable {
    public static let hold: TimeInterval = 4
    public static let burstLimit = 200

    private var last: [String: Date] = [:]
    private var folders: Set<String> = []

    public init() {}

    public var isEmpty: Bool { last.isEmpty }

    public mutating func touch(_ paths: [String], at now: Date) {
        guard !paths.isEmpty, paths.count <= Self.burstLimit else { return }
        for path in paths where !path.isEmpty { last[path] = now }
        folders = Self.ancestors(of: last.keys)
    }

    /// Forgets the files whose last event is `hold` seconds old.
    public mutating func prune(at now: Date) {
        let before = last.count
        last = last.filter { now.timeIntervalSince($0.value) < Self.hold }
        if last.count != before { folders = Self.ancestors(of: last.keys) }
    }

    /// A file written a moment ago, or a folder holding one.
    public func isActive(_ path: String, isDirectory: Bool) -> Bool {
        isDirectory ? folders.contains(path) : last[path] != nil
    }

    private static func ancestors(of paths: some Sequence<String>) -> Set<String> {
        var out = Set<String>()
        for path in paths {
            var parent = (path as NSString).deletingLastPathComponent
            while !parent.isEmpty, out.insert(parent).inserted {
                parent = (parent as NSString).deletingLastPathComponent
            }
        }
        return out
    }
}
