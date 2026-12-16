import Foundation
import Testing
@testable import KunjWorkspaceCore

@Suite struct RecentEditsTests {
    let start = Date(timeIntervalSinceReferenceDate: 1000)

    @Test func aFileStaysUntilItsLastEventIsOld() {
        var edits = RecentEdits()
        #expect(edits.isEmpty)
        edits.touch(["src/lib/a.ts", "b.ts"], at: start)
        edits.touch(["src/lib/a.ts"], at: start.addingTimeInterval(3))
        #expect(edits.isActive("src/lib/a.ts", isDirectory: false) && edits.isActive("b.ts", isDirectory: false))
        #expect(edits.isActive("src", isDirectory: true) && edits.isActive("src/lib", isDirectory: true))
        #expect(!edits.isActive("sr", isDirectory: true) && !edits.isActive("src/lib/a.ts", isDirectory: true))
        edits.prune(at: start.addingTimeInterval(RecentEdits.hold + 1))
        #expect(!edits.isActive("b.ts", isDirectory: false) && edits.isActive("src/lib/a.ts", isDirectory: false))
        #expect(edits.isActive("src", isDirectory: true))
        edits.prune(at: start.addingTimeInterval(3 + RecentEdits.hold))
        #expect(edits.isEmpty && !edits.isActive("src", isDirectory: true))
    }

    @Test func aBurstIsNotEditing() {
        var edits = RecentEdits()
        edits.touch((0...RecentEdits.burstLimit).map { "f\($0).ts" }, at: start)
        #expect(edits.isEmpty)
        edits.touch((1...RecentEdits.burstLimit).map { "f\($0).ts" }, at: start)
        #expect(edits.isActive("f1.ts", isDirectory: false))
    }
}
