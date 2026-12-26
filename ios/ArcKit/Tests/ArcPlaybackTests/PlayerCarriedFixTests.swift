import ArcAPI
import ArcAuth
import ArcTestSupport
import Foundation
import Testing
@testable import ArcPlayback

// Fixes carried from the T6a second review (M23 T6b), each first written as
// a failing test.

/// Episode 9 on its way (searching) for a window, not demanded by the
/// viewer: the waiting view polls and offers Fetch.
private let searchingNotDemanded = PlaybackFixtures.playSearchingDemanded
    .replacingOccurrences(of: #""pending":{"state":"searching","progress":null,"seeders":null,"demanded":true"#,
                          with: #""pending":{"state":"searching","progress":null,"seeders":null,"demanded":false"#)

private let refusedPaused = #"{"detail":{"code":"acquisition_paused","message":"Arc isn’t fetching anything right now."}}"#

@MainActor
@Suite("Carried fixes: a late demand answer")
struct LateDemandAnswerTests {
    /// The Fetch press is in flight when a poll finds the episode ready and
    /// starts it; the press's answer then arrives. Accepted or refused, it
    /// must not touch the phase, read `/play` again or stop the stream.
    @Test(arguments: [true, false])
    func aDemandAnswerAfterPlaybackStartedChangesNothing(accepted: Bool) async throws {
        let gate = Gate()
        let h = makePlayer(episodeID: 1309, [
            "GET \(playPath(1309))": .json(searchingNotDemanded),
            "POST \(demandPath(1309))": accepted
                ? .json(202, PlaybackFixtures.demandAccepted) : .json(409, refusedPaused),
        ], hold: (key: "POST \(demandPath(1309))", gate: gate))
        await h.model.open()
        #expect(h.model.phase == .waiting)
        #expect(h.model.waiting?.offersFetch == true)

        let model = h.model
        let press = Task { await model.pressFetch() }
        try await gate.arrived()

        // Meanwhile the poll finds it ready: the stream starts.
        h.server.answer("GET \(playPath(1309))", .json(PlaybackFixtures.playReadyAfterDemand))
        h.clock.advance(by: PendingRules.pollInterval)
        await model.settled()
        #expect(model.phase == .playing)
        let readsBefore = h.server.keys().filter { $0.hasPrefix("GET ") }.count

        gate.open()
        await press.value
        await model.settled()

        #expect(model.phase == .playing)
        #expect(model.refusal == nil)
        #expect(model.fetchError == nil)
        #expect(h.engine.loaded.count == 1)
        #expect(h.server.keys().filter { $0.hasPrefix("GET ") }.count == readsBefore)
        #expect(h.server.writes() == ["POST \(demandPath(1309))"])
        model.close()
        await model.settled()
    }

    /// The same answer after the player closed: nothing at all.
    @Test func aDemandAnswerAfterCloseChangesNothing() async throws {
        let gate = Gate()
        let h = makePlayer(episodeID: 1309, [
            "GET \(playPath(1309))": .json(searchingNotDemanded),
            "POST \(demandPath(1309))": .json(409, refusedPaused),
        ], hold: (key: "POST \(demandPath(1309))", gate: gate))
        await h.model.open()
        let model = h.model
        let press = Task { await model.pressFetch() }
        try await gate.arrived()
        model.close()
        gate.open()
        await press.value
        await model.settled()
        #expect(model.phase == .closed)
        #expect(model.refusal == nil)
        #expect(h.server.keys() == ["GET \(playPath(1309))", "POST \(demandPath(1309))"])
    }
}

@MainActor
@Suite("Carried fixes: flush ends a settling seek")
struct FlushCancelsSeekTests {
    /// Leaving the app while a seek settles: the flush sends the settled
    /// position once, and the seek's debounce sends nothing after it (the
    /// background time may already be over).
    @Test func aSeekSettlingWhenTheAppLeavesIsNotReportedAfterTheFlush() {
        let clock = ManualClock()
        var sent: [Double] = []
        let reporter = ProgressReporter(clock: clock) { position, _ in sent.append(position) }
        reporter.play(100, 1420)
        #expect(sent == [100])
        reporter.seek(400, 1420)
        reporter.flush()
        #expect(sent == [100, 400])
        // Well past the debounce, short of the 10 s tick.
        clock.advance(by: 5)
        #expect(sent == [100, 400])
    }
}
