import ArcAPI
import ArcTestSupport
import Foundation
import Observation
import Synchronization
import Testing
@testable import ArcShow

// Reads and a pick in flight at the same time: a read that was on its way
// before the pick must not undo it, a read that lands during the write must
// not change the picked value but does update everything else, and a
// rollback alone redraws the page.

/// The airing fixture with some of its text replaced.
func airing(_ replacements: [(String, String)]) -> String {
    replacements.reduce(ShowFixtures.airing) { text, pair in
        precondition(text.contains(pair.0), "fixture has no \(pair.0)")
        return text.replacingOccurrences(of: pair.0, with: pair.1)
    }
}

let onHoldStatus = [(#""list_status":"watching""#, #""list_status":"on_hold""#),
                    (#""status":"watching","progress":4"#, #""status":"on_hold","progress":4"#)]
let rescored = [(#""progress":4,"score":8"#, #""progress":4,"score":6"#)]
let progressed = [(#""progress":4,"score":8"#, #""progress":5,"score":8"#)]
let syncPending = [(#""mal_sync":{"state":"synced","error":null,"last_write_at":"2026-12-19T21:41:00Z"}"#,
                    #""mal_sync":{"state":"pending","error":null,"last_write_at":null}"#)]

@MainActor
@Suite("ShowModel reads during a pick")
struct ShowWriteRaceTests {
    /// S1 (a): a read started before the pick and answered after it, with
    /// the pre-pick entry, is ignored.
    @Test func aReadOnItsWayBeforeAPickCannotUndoIt() async throws {
        let held = Gate()
        // The second GET (the poll) is held and then answered with the
        // entry as it was before the pick: "watching".
        let server = ShowServer(hold: .init(get: 2, gate: held, reply: .json(ShowFixtures.airing)))
        let model = makeModel(server)
        await model.refresh()

        let poll = Task { await model.refresh() }
        try await held.arrived()
        // The server now holds the pick.
        server.answer("GET \(showPath)", .json(airing(onHoldStatus)))
        await model.pickStatus(.on_hold)
        #expect(model.sections?.list.status == .on_hold)

        held.open()
        await poll.value

        #expect(model.show?.list_status == .on_hold)
        #expect(model.sections?.list.status == .on_hold)
        #expect(model.state == .loaded)
        #expect(server.writes.count == 1)
        #expect(server.keys() == ["GET \(showPath)", "GET \(showPath)", "PUT \(listPath)", "GET \(showPath)"])
    }

    /// S1 (b): a read that lands while the PUT is in flight does not change
    /// the picked value; once the PUT settles the page shows the server's
    /// answer to the read after it.
    @Test func aReadDuringTheWriteKeepsThePickThenTheServerHasTheLastWord() async throws {
        let gate = Gate()
        let server = ShowServer(gate: gate)
        let model = makeModel(server)
        await model.refresh()

        let pick = Task { await model.pickStatus(.on_hold) }
        try await gate.arrived()
        // A poll answers with the entry as it was before the pick.
        await model.refresh()
        #expect(model.show?.list_status == .on_hold)
        #expect(model.sections?.list.status == .on_hold)
        #expect(model.sections?.list.isWriting == true)

        // After the write the server says on hold, rated 6 (the PUT's own
        // answer says 8): the page must end on the read.
        server.answer("GET \(showPath)", .json(airing(onHoldStatus + rescored)))
        gate.open()
        await pick.value

        #expect(model.sections?.list == ListControls(status: .on_hold, showsScore: true, score: 6, isWriting: false, error: nil))
        #expect(server.writes.count == 1)
        // The load, the held PUT, the poll during it, the read after it.
        #expect(server.keys() == ["GET \(showPath)", "PUT \(listPath)", "GET \(showPath)", "GET \(showPath)"])
    }

    /// M3: during a write, the fields the pick does not touch follow the
    /// latest answer (progress, MAL sync); only the picked field is held.
    @Test func fieldsThePickDoesNotTouchFollowReadsDuringTheWrite() async throws {
        let gate = Gate()
        let server = ShowServer(gate: gate)
        let model = makeModel(server)
        await model.refresh()
        #expect(model.sections?.malSync == .synced)

        let pick = Task { await model.pickScore(3) }
        try await gate.arrived()
        server.answer("GET \(showPath)", .json(airing(progressed + syncPending)))
        await model.refresh()

        #expect(model.show?.list_entry?.progress == 5)
        #expect(model.show?.list_entry?.score == 3)
        #expect(model.sections?.list.score == 3)
        #expect(model.sections?.list.status == .watching)
        #expect(model.sections?.malSync == .pending)

        gate.open()
        await pick.value
        #expect(server.writes.count == 1)
    }

    /// M4: a failed pick's rollback is seen by observers of `show` without
    /// any other change to the page.
    @Test func aRollbackAloneRedrawsThePage() async throws {
        let gate = Gate()
        let server = ShowServer(["PUT \(listPath)": .json(500, #"{"detail":"boom"}"#)], gate: gate)
        let model = makeModel(server)
        await model.refresh()

        let pick = Task { await model.pickStatus(.dropped) }
        try await gate.arrived()
        #expect(model.show?.list_status == .dropped)

        let changed = Mutex(false)
        withObservationTracking {
            _ = model.show
        } onChange: {
            changed.withLock { $0 = true }
        }
        gate.open()
        await pick.value

        #expect(changed.withLock { $0 })
        #expect(model.show?.list_status == .watching)
        #expect(model.sections?.list.error == "Could not save that change. Try again.")
        // No read after a failed write: the rollback alone did it.
        #expect(server.keys() == ["GET \(showPath)", "PUT \(listPath)"])
    }
}
