import Foundation
import Testing
@testable import KunjWorkspaceCore

@Suite struct RowSelectionTests {
    let order = ["a", "b", "c", "d", "e"]

    @Test func toggleAddsTheSelectedRowFirst() {
        var s = RowSelection()
        s.click("c", .toggle, order: order, selectedId: "a")
        #expect(s.marked == ["a", "c"])
        s.click("d", .toggle, order: order, selectedId: "a")
        #expect(s.marked == ["a", "c", "d"])
        s.click("c", .toggle, order: order, selectedId: "a")
        #expect(s.marked == ["a", "d"])
    }

    @Test func plainClickClears() {
        var s = RowSelection(marked: ["a", "b"], anchor: "b")
        s.click("d", .plain, order: order, selectedId: "a")
        #expect(s.isEmpty)
        #expect(s.anchor == "d")
    }

    @Test func extendSelectsARangeFromTheAnchor() {
        var s = RowSelection()
        s.click("b", .plain, order: order, selectedId: "b")
        s.click("d", .extend, order: order, selectedId: "b")
        #expect(s.marked == ["b", "c", "d"])
        // the anchor stays: a second ⇧-click moves the range's far end
        s.click("a", .extend, order: order, selectedId: "b")
        #expect(s.marked == ["a", "b"])
    }

    @Test func extendWithoutAnchorStartsAtTheSelection() {
        var s = RowSelection()
        s.click("e", .extend, order: order, selectedId: "c")
        #expect(s.marked == ["c", "d", "e"])
    }

    @Test func onlyTheSelectedRowLeftIsNoMarks() {
        var s = RowSelection()
        s.click("b", .toggle, order: order, selectedId: "a")
        s.click("b", .toggle, order: order, selectedId: "a")
        #expect(s.isEmpty)
    }

    @Test func keepDropsHiddenRows() {
        var s = RowSelection(marked: ["a", "c", "e"], anchor: "e")
        s.keep(only: ["a", "b", "c"])
        #expect(s.marked == ["a", "c"])
        #expect(s.anchor == nil)
    }

    @Test func bulkTargetsSortEnvironmentsByAction() {
        let wt = testWorktree("one", path: "/w/one")
        let main = testWorktree("main", path: "/r/app", isMain: true)
        let running = testContainer("two")
        let stopped = testContainer("three", running: false)
        let t = BulkTargets([wt, main, running, stopped],
                            isSuspended: { $0.id == wt.id },
                            canSuspend: { $0.id == running.id },
                            isOpen: { $0.id == running.id || $0.id == main.id })
        #expect(t.resume == [wt])
        #expect(t.suspend == [running])
        #expect(t.close == [wt, main, running])
        #expect(t.stopContainers == [running])
        #expect(t.startContainers == [stopped])
        #expect(t.delete == [wt, running, stopped])
        #expect(BulkTargets.describe(t.delete) == "1 worktree and 2 containers")
        #expect(BulkTargets.describe([wt]) == "1 worktree")
    }

    @Test func deleteArguments() {
        #expect(BulkTargets.deleteArguments(testWorktree("one", path: "/w/one"), force: true)
            == ["worktree", "remove", "/w/one", "--force"])
        #expect(BulkTargets.deleteArguments(testContainer("two"), force: false)
            == ["ct", "remove", "two", "--remote", "local"])
        #expect(BulkTargets.deleteArguments(testWorktree("main", isMain: true), force: true) == nil)
    }
}
